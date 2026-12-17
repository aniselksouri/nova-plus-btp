"use strict";

// Retours HSM du 17/12 (Hans) :
// - importer un devis juste après « Nouveau chantier » ne laisse plus un chantier vide en double ;
// - hors administrateur, on peut supprimer un chantier vide ou un faux devis importé récemment,
//   jamais un chantier qui a des données (avancement, facture réglée, terrain). Tout part dans la corbeille.

const test = require("node:test");
const assert = require("node:assert/strict");
const vm = require("node:vm");
const fs = require("node:fs");
const crypto = require("node:crypto");
const { startTestServer, loggedInClient } = require("./helpers");
const { grantsFor } = require("../lib/permissions");

function app(user = { role: "conducteur_travaux" }) {
  const nodes = new Map();
  const document = { querySelector: (selector) => { if (!nodes.has(selector)) nodes.set(selector, { textContent: "", innerHTML: "", value: "", appendChild() {} }); return nodes.get(selector); }, createElement: () => ({}) };
  const context = vm.createContext({ window: { location: { protocol: "file:" }, NovaQuoteParser: require("../quote-parser"), NovaSession: { user, can: (action) => grantsFor(user).includes(action) } }, document,
    localStorage: { getItem: () => null, setItem() {} }, structuredClone, Intl, Date, crypto, console, setTimeout, clearTimeout,
    alert: (message) => context.alerts.push(message), alerts: [] });
  vm.runInContext(fs.readFileSync(require.resolve("../app.js"), "utf8").replace(/initApp\(\);\s*$/, ""), context);
  vm.runInContext("state = structuredClone(defaultState); renderAll = () => {}; saveState = () => {};", context);
  return { context, run: (code) => JSON.parse(JSON.stringify(vm.runInContext(code, context))) };
}

const pending = (target) => `{ fileName: 'Devis-MAGURU.pdf', mode: 'new', targetProjectId: ${target ? `'${target}'` : "null"}, totalVerified: true, detectedTotal: 1500,
  lines: [{ label: 'Dalle béton', amount: 1000, lot: 'Gros oeuvre' }, { label: 'Prises', amount: 500, lot: 'Électricité' }], rawText: '' }`;

test("import d'un devis juste après « Nouveau chantier » : le chantier vide est complété, pas dupliqué", () => {
  const { run } = app();
  const result = run(`
    state.projects = [];
    const blank = createNewProject(); blank.client = 'Mme Durand'; state.projects.push(blank); state.activeProjectId = blank.id;
    state.pendingImport = ${pending("TARGET")}; state.pendingImport.targetProjectId = blank.id;
    validatePendingImport();
    [state.projects.length, state.projects[0].id === blank.id, state.projects[0].name, state.projects[0].client, state.projects[0].quoteFile,
     state.projects[0].lots.map((lot) => [lot.name, lot.sale])]`);
  assert.deepEqual(result, [1, true, "Devis Maguru - à qualifier", "Mme Durand", "Devis-MAGURU.pdf", [["Gros oeuvre", 1000], ["Électricité", 500]]]);
});

test("un chantier qui a déjà un devis n'est jamais écrasé : l'import crée un nouveau chantier", () => {
  const { run } = app();
  const result = run(`
    state.projects = [{ id: 'p1', name: 'ESSIR', client: 'X', address: 'Y', quoteFile: 'essir.pdf', documents: [], lots: [{ id: 'l1', name: 'Plâtrerie', sale: 8600 }], invoices: [] }];
    state.activeProjectId = 'p1';
    state.pendingImport = ${pending("p1")};
    validatePendingImport();
    [state.projects.length, state.projects.map((p) => p.name), state.projects.find((p) => p.id === 'p1').lots.length]`);
  assert.deepEqual(result, [2, ["Devis Maguru - à qualifier", "ESSIR"], 1]);
});

test("« Nouveau chantier » rouvre le chantier vide jamais renseigné au lieu d'en empiler un autre", () => {
  const { run } = app();
  const result = run(`
    state.projects = [];
    const first = createNewProject(); state.projects.push(first);
    const reuse = state.projects.find((project) => !project.archived && isBlankProject(project) && /^Nouveau chantier \\d+$/.test(project.name)
      && project.client === PLACEHOLDER_CLIENT && project.address === PLACEHOLDER_ADDRESS);
    [Boolean(reuse), isBlankProject(first), isBlankProject({ ...first, quoteFile: 'a.pdf' }), isBlankProject({ ...first, lots: [{ sale: 10 }] })]`);
  assert.deepEqual(result, [true, true, false, false]);
});

test("bouton Supprimer : chantier vide et faux devis récent oui, chantier avec données ou commerciale non", () => {
  const recent = Date.now() - 2 * 86400000;
  const old = Date.now() - 40 * 86400000;
  const cases = `[
    canDeleteProject({ id: 'chantier-${recent}', name: 'Nouveau chantier 25', lots: [], documents: [] }),
    canDeleteProject({ id: 'pdf-${recent}', quoteFile: 'faux.pdf', lots: [{ sale: 900, progress: 0 }], invoices: [] }),
    canDeleteProject({ id: 'pdf-${recent}', quoteFile: 'vrai.pdf', lots: [{ sale: 900, progress: 25 }], invoices: [] }),
    canDeleteProject({ id: 'pdf-${recent}', quoteFile: 'vrai.pdf', lots: [{ sale: 900 }], invoices: [{ status: 'done' }] }),
    canDeleteProject({ id: 'pdf-${old}', quoteFile: 'ancien.pdf', lots: [{ sale: 900 }], invoices: [] }),
  ]`;
  assert.deepEqual(app({ role: "conducteur_travaux" }).run(cases), [true, true, false, false, false]);
  assert.deepEqual(app({ role: "commercial" }).run(cases), [false, false, false, false, false]);
  assert.deepEqual(app({ role: "admin" }).run(cases), [true, true, true, true, true]);
});

const put = (client, data, version) => client.put("/api/state", data, { headers: { "X-Nova-State-Version": String(version) } });

test("serveur : le chargé de projet supprime un chantier vide ou un faux devis récent, jamais un chantier avec des données", async (t) => {
  const server = await startTestServer();
  t.after(() => server.close());
  const admin = await loggedInClient(server);
  const hans = await loggedInClient(server, { email: "hans@hsm.test", role: "conducteur_travaux", name: "Hans" });
  const commerciale = await loggedInClient(server, { email: "co@hsm.test", role: "commercial", name: "Commerciale" });
  const recent = Date.now() - 86400000;
  const state = () => ({
    projects: [
      { id: "p-reel", name: "ESSIR", lots: [{ id: "l1", name: "Plâtrerie", sale: 8600 }], invoices: [] },
      { id: `chantier-${recent}`, name: "Nouveau chantier 25", client: "Client à renseigner", lots: [], documents: [], invoices: [] },
      { id: `pdf-${recent}`, name: "Faux devis - à qualifier", quoteFile: "faux.pdf", lots: [{ id: "l2", name: "Peinture", sale: 1200, progress: 0 }], invoices: [] },
      { id: `pdf-${recent + 1}`, name: "Devis avec photos", quoteFile: "photos.pdf", lots: [{ id: "l3", name: "Toiture", sale: 5000, progress: 0 }], invoices: [] },
      { id: `pdf-${recent + 2}`, name: "Devis commencé", quoteFile: "c.pdf", lots: [{ id: "l4", name: "Sol", sale: 3000, progress: 50 }], invoices: [] },
    ],
    library: [], subcontractors: [], suppliers: [],
  });
  let version = (await put(admin.client, state(), 0)).data.version;
  await server.app.db.query("INSERT INTO site_photos (project_id, file_key) VALUES ($1, 'photo-test')", [`pdf-${recent + 1}`]);

  const without = (data, id) => ({ ...data, projects: data.projects.filter((project) => project.id !== id) });
  const current = async () => (await admin.client.get("/api/state")).data;

  // La commerciale ne supprime rien, même un chantier vide.
  assert.equal((await put(commerciale.client, without(await current(), `chantier-${recent}`), version)).status, 403);

  for (const id of ["p-reel", `pdf-${recent + 1}`, `pdf-${recent + 2}`]) {
    const refused = await put(hans.client, without(await current(), id), version);
    assert.equal(refused.status, 403, `${id} a des données : refusé`);
    assert.equal(refused.data.code, "delete_forbidden");
  }
  for (const id of [`chantier-${recent}`, `pdf-${recent}`]) {
    const saved = await put(hans.client, without(await current(), id), version);
    assert.equal(saved.status, 200, `${id} supprimable`);
    version = saved.data.version;
  }
  const after = await current();
  assert.deepEqual(after.projects.map((project) => project.name), ["ESSIR", "Devis avec photos", "Devis commencé"]);
  const trash = await server.app.db.query("SELECT name FROM project_trash ORDER BY id");
  assert.deepEqual(trash.map((row) => row.name), ["Nouveau chantier 25", "Faux devis - à qualifier"], "copie complète dans la corbeille");
});

test("prix ST max : calculé pour un devis importé, visible du patron et du chargé de projet seulement", () => {
  const lot = "{ id: 'l', name: 'Mise en chantier', sale: 2100, material: 0, labor: 0, other: 0, commercialRate: 0, laborType: 'subcontractor' }";
  const hans = app({ role: "conducteur_travaux" });
  assert.deepEqual(hans.run(`state.settings.targetMargin = 35; const b = stBudgetFor(${lot}); [b.value, b.frozen]`), [1365, false]);
  assert.match(hans.run(`renderStBudget(${lot})`), /Prix ST max 1[\s\u202f]?365,00/);
  assert.match(hans.run(`renderStBudget({ ...${lot}, labor: 1500 })`), /Dépassement −135,00/);
  assert.match(hans.run(`renderStBudget({ ...${lot}, laborType: 'employee', labor: 1000 })`), /Main d'œuvre max .*Reste \+365,00/s);
  assert.equal(hans.run(`stBudgetFor({ ...${lot}, stBudget: 900 }).value`), 900, "budget figé à la signature prioritaire");
  assert.equal(app({ role: "secretariat" }).run(`renderStBudget(${lot})`), "");
  assert.equal(app({ role: "commercial" }).run(`renderStBudget(${lot})`), "");
  assert.notEqual(app({ role: "admin" }).run(`renderStBudget(${lot})`), "");
});
