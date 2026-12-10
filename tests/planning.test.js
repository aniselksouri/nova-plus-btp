"use strict";

// Nova Prod, Prod 1 : planning des lots et des sous-traitants. Dates par lot, proposé / confirmé,
// décalage de la suite, alertes (capacité du ST, matériel, retard, rétractation), vue par ST,
// et fiche D des contrats ST qui suit le planning tant qu'ils sont en brouillon.

const test = require("node:test");
const assert = require("node:assert/strict");
const { startTestServer, loggedInClient } = require("./helpers");

const FAKE_PDF = { name: "devis-signe.pdf", type: "application/pdf", dataUrl: `data:application/pdf;base64,${Buffer.from("%PDF-1.4\n% devis signé\n").toString("base64")}` };
const day = (n) => new Date(Date.now() + n * 86400000).toLocaleDateString("sv-SE", { timeZone: "Europe/Paris" });
const ok = (response, status = 200) => {
  assert.equal(response.status, status, JSON.stringify(response.data));
  return response.data;
};

const STATE = {
  subcontractors: [
    { id: "st-plomb", companyName: "Plomb'Nord", maxProjects: 1 },
    { id: "st-elec", companyName: "Elec Pro", maxProjects: 2 },
  ],
  projects: [
    {
      id: "ch-1", name: "Maison Test", client: "M. Test", address: "Douai", status: "En cours",
      lots: [
        { id: "l1", name: "Démolition", sale: 1000, laborType: "employee" },
        { id: "l2", name: "Plomberie", sale: 3000, laborType: "subcontractor", subcontractorId: "st-plomb" },
        { id: "l3", name: "Électricité", sale: 2000, laborType: "subcontractor", subcontractorId: "st-elec" },
        { id: "l4", name: "Plâtrerie", sale: 2000, laborType: "subcontractor", subcontractorId: "st-plomb" },
      ],
      supplyOrders: [{ id: "o1", category: "Plomberie", label: "Chauffe-eau", supplier: "Cedeo", status: "to_order" }],
    },
    { id: "ch-2", name: "Appartement Lille", status: "En cours", lots: [{ id: "m1", name: "Plomberie", sale: 500, laborType: "subcontractor", subcontractorId: "st-plomb" }] },
    { id: "ch-old", name: "Archivé", archived: true, lots: [{ id: "z1", name: "Plomberie", laborType: "subcontractor", subcontractorId: "st-plomb" }] },
  ],
  suppliers: [],
};

test("planning chantier : dates par lot, confirmation, décalage de la suite, alertes et vue par ST", async (t) => {
  const server = await startTestServer({ stateJson: STATE });
  t.after(() => server.close());
  const hans = (await loggedInClient(server, { email: "hans@test.fr", role: "conducteur_travaux", name: "Hans" })).client;
  const secretaire = (await loggedInClient(server, { email: "secretariat@test.fr", role: "secretariat", name: "Sarah" })).client;
  const commerciale = (await loggedInClient(server, { email: "karim@test.fr", role: "commercial", name: "Karim" })).client;
  const before = await server.app.stateStore.get();
  const put = (client, projectId, lotId, body) => client.put(`/api/terrain/chantiers/${projectId}/lots/${lotId}/planning`, body);

  let planning = ok(await hans.get("/api/terrain/chantiers/ch-1/planning"));
  assert.deepEqual(planning.lots.map((lot) => [lot.lotName, lot.phase, lot.subcontractor?.name || null]), [
    ["Démolition", "unscheduled", null], ["Plomberie", "unscheduled", "Plomb'Nord"], ["Électricité", "unscheduled", "Elec Pro"], ["Plâtrerie", "unscheduled", "Plomb'Nord"],
  ]);
  assert.equal(planning.canWrite, true);
  assert.equal(ok(await secretaire.get("/api/terrain/chantiers/ch-1/planning")).canWrite, false);
  assert.equal((await commerciale.get("/api/terrain/chantiers/ch-1/planning")).status, 403);

  // Contrôles de saisie et droits.
  assert.equal((await put(hans, "ch-1", "l1", { startsOn: day(4), endsOn: day(2) })).status, 400, "fin avant début");
  assert.equal((await put(hans, "ch-1", "l1", { startsOn: "2026-13-40", endsOn: day(2) })).status, 400);
  assert.equal((await put(hans, "ch-1", "l1", { startsOn: day(2) })).status, 400, "il faut les deux dates");
  assert.equal((await put(secretaire, "ch-1", "l1", { startsOn: day(2), endsOn: day(4) })).status, 403);
  assert.equal((await put(hans, "ch-1", "inconnu", { startsOn: day(2), endsOn: day(4) })).status, 404);
  assert.equal((await put(hans, "ch-1", "l1", { startsOn: day(2), endsOn: day(4), status: "termine" })).status, 400);

  // Les lots dans l'ordre : démolition, plomberie, électricité, plâtrerie.
  for (const [lotId, from, to] of [["l4", 13, 15], ["l1", 2, 4], ["l2", 5, 8], ["l3", 9, 12]]) ok(await put(hans, "ch-1", lotId, { startsOn: day(from), endsOn: day(to) }));
  planning = ok(await hans.get("/api/terrain/chantiers/ch-1/planning"));
  assert.deepEqual(planning.lots.map((lot) => [lot.lotName, lot.startsOn, lot.status, lot.phase]), [
    ["Démolition", day(2), "proposed", "proposed"], ["Plomberie", day(5), "proposed", "proposed"], ["Électricité", day(9), "proposed", "proposed"], ["Plâtrerie", day(13), "proposed", "proposed"],
  ]);
  // Matériel pas commandé pour un lot qui démarre dans 5 jours.
  const plomberie = planning.lots.find((lot) => lot.lotId === "l2");
  assert.deepEqual(plomberie.alerts.map((alert) => [alert.type, alert.level]), [["delivery", "warning"]]);
  assert.match(plomberie.alerts[0].message, /Chauffe-eau \(Cedeo\) pas encore commandé/);

  // Plomb'Nord ne fait qu'un chantier à la fois : le placer sur Lille pendant la plomberie de Douai alerte.
  ok(await put(hans, "ch-2", "m1", { startsOn: day(6), endsOn: day(7) }));
  planning = ok(await hans.get("/api/terrain/chantiers/ch-1/planning"));
  const overlap = planning.alerts.find((alert) => alert.type === "overlap");
  assert.ok(overlap, JSON.stringify(planning.alerts));
  assert.equal(overlap.level, "danger");
  assert.match(overlap.message, /Plomb'Nord est prévu sur 2 chantiers le .*1 chantier à la fois.*Maison Test, Appartement Lille|Appartement Lille, Maison Test/);
  assert.equal(planning.lots.find((lot) => lot.lotId === "l4").alerts.length, 0, "la plâtrerie, après, n'est pas concernée");

  // Le ST confirme ses dates (saisi par le chargé de projet) ; rien à changer = 409.
  let saved = ok(await put(hans, "ch-1", "l3", { status: "confirmed" }));
  assert.equal(saved.planning.lots.find((lot) => lot.lotId === "l3").phase, "confirmed");
  assert.equal((await put(hans, "ch-1", "l3", { status: "confirmed" })).status, 409);

  // La plomberie glisse de 2 jours : les lots suivants suivent, redeviennent « proposés », leurs ST sont à prévenir.
  saved = ok(await put(hans, "ch-1", "l2", { startsOn: day(7), endsOn: day(10), shiftFollowing: true, reason: "Fuite à reprendre" }));
  assert.deepEqual(saved.shifted, ["Électricité", "Plâtrerie"]);
  assert.deepEqual(saved.planning.lots.map((lot) => [lot.lotName, lot.startsOn, lot.endsOn, lot.status]), [
    ["Démolition", day(2), day(4), "proposed"], ["Plomberie", day(7), day(10), "proposed"], ["Électricité", day(11), day(14), "proposed"], ["Plâtrerie", day(15), day(17), "proposed"],
  ]);
  assert.deepEqual(saved.notify.map((item) => [item.subcontractor, item.lots.map((lot) => lot.name)]), [["Plomb'Nord", ["Plomberie", "Plâtrerie"]], ["Elec Pro", ["Électricité"]]]);
  const elec = saved.planning.lots.find((lot) => lot.lotId === "l3");
  assert.deepEqual([elec.history[0].reason, elec.history[0].previousStartsOn, elec.history[0].by], ["Décalé de +2 j avec Plomberie", day(9), "Hans"]);
  assert.equal(saved.planning.lots.find((lot) => lot.lotId === "l2").history[0].reason, "Fuite à reprendre");

  // Lot en retard : dates passées, pas fini.
  ok(await put(hans, "ch-1", "l1", { startsOn: day(-6), endsOn: day(-1) }));
  planning = ok(await hans.get("/api/terrain/chantiers/ch-1/planning"));
  const demolition = planning.lots.find((lot) => lot.lotId === "l1");
  assert.equal(demolition.phase, "late");
  assert.equal(demolition.phaseLabel, "En retard");
  assert.match(demolition.alerts[0].message, /devait finir le/);

  // Vue par ST sur la période ; l'équipe HSM (sans ST) à part, en dernier ; l'archive n'apparaît pas.
  const overview = ok(await secretaire.get(`/api/planning?from=${day(0)}&to=${day(30)}`));
  assert.deepEqual(overview.subcontractors.map((group) => [group.name, group.items.map((item) => `${item.projectName} · ${item.lotName}`)]), [
    ["Elec Pro", ["Maison Test · Électricité"]],
    ["Plomb'Nord", ["Appartement Lille · Plomberie", "Maison Test · Plomberie", "Maison Test · Plâtrerie"]],
    ["Équipe HSM / sans ST", ["Maison Test · Démolition"]],
  ]);
  assert.equal(overview.unscheduled.length, 0);
  assert.ok(overview.alerts.some((alert) => alert.type === "overlap"));
  assert.equal((await commerciale.get("/api/planning")).status, 403);
  const week = ok(await hans.get("/api/planning"));
  assert.ok(week.from <= day(0) && week.to > day(27), "par défaut : du lundi de la semaine à 5 semaines");

  // Le suivi du bureau n'est jamais réécrit.
  const stored = await server.app.stateStore.get();
  assert.equal(stored.version, before.version);
  const [{ n: historyRows }] = await server.app.db.query("SELECT count(*)::int AS n FROM site_schedule_history");
  assert.equal(historyRows, 10, "chaque changement est gardé");
});

test("planning → contrat ST : la fiche D reprend les dates en brouillon ; rétractation ; contrat signé = avertissement", async (t) => {
  const server = await startTestServer({ stateJson: { projects: [], subcontractors: [], suppliers: [], library: [] } });
  t.after(() => server.close());
  const admin = (await loggedInClient(server, { email: "patron@test.fr" })).client;
  const hans = (await loggedInClient(server, { email: "hans@test.fr", role: "conducteur_travaux", name: "Hans" })).client;
  ok(await admin.put("/api/admin/company", { name: "Rénov Nord", legalForm: "SAS", capital: "10 000 €", siret: "98765432100019", rcsCity: "Douai", representative: "Otto Martin, président", email: "contact@renov.test", address: { line: "2 place d'Armes", postalCode: "59500", city: "Douai" } }));
  const { dossier } = ok(await admin.post("/api/dossiers", { clientName: "M. ROUX", siteAddress: "3 rue Neuve, 59500 Douai", offPremises: true }));
  const { quote } = ok(await admin.post(`/api/dossiers/${dossier.id}/quotes`, { executionDelay: "3 semaines" }));
  const line = (lotName) => ({ lotName, label: `Travaux ${lotName}`, unit: "m²", quantity: 50, mode: "labor", stScope: "labor", laborCost: 50, laborCostSource: "manual", laborMargin: 50, vatRate: 20, forced: true });
  ok(await admin.put(`/api/quotes/${quote.id}`, { lines: [line("Plâtrerie"), line("Peinture")], workStartOn: day(30) }));
  const signed = ok(await admin.post(`/api/quotes/${quote.id}/sign`, { force: true, method: "upload", file: FAKE_PDF }));
  const projectId = signed.chantier.projectId;
  const project = ok(await admin.get("/api/state")).projects.find((item) => item.id === projectId);
  const lotId = (name) => project.lots.find((lot) => lot.name === name).id;
  const url = (name) => `/api/terrain/chantiers/${encodeURIComponent(projectId)}/lots/${encodeURIComponent(lotId(name))}/planning`;

  // Rétractation (contrat hors établissement) : un début dans les 14 jours sans demande du client alerte.
  let saved = ok(await hans.put(url("Plâtrerie"), { startsOn: day(3), endsOn: day(8) }));
  assert.ok(saved.planning.alerts.some((alert) => alert.type === "withdrawal" && /délai de rétractation/.test(alert.message)), JSON.stringify(saved.planning.alerts));
  saved = ok(await hans.put(url("Plâtrerie"), { startsOn: day(20), endsOn: day(25) }));
  assert.equal(saved.planning.alerts.some((alert) => alert.type === "withdrawal"), false);
  ok(await hans.put(url("Peinture"), { startsOn: day(26), endsOn: day(29) }));

  // Contrat créé après le planning : la fiche D prend directement les dates des lots du ST.
  const st = ok(await admin.post("/api/st", { name: "Plâtres du Nord", lots: ["Plâtrerie"], siret: "12345678900011", address: "1 rue A, Lille", legalForm: "SARL", representative: "Paul Durand", email: "paul@platres.test", phone: "07 11 22 33 44" })).subcontractor;
  for (const doc of [{ kind: "decennale", expiresOn: "2099-12-31", insurer: "X", policyNumber: "1" }, { kind: "rc_pro", expiresOn: "2099-12-31" }, { kind: "urssaf" }, { kind: "kbis" }]) ok(await admin.post(`/api/st/${st.id}/documents`, doc));
  const q = ok(await admin.post(`/api/quotes/${quote.id}/assignments`, { lots: ["Plâtrerie", "Peinture"], subcontractorId: st.id, scope: "labor", price: 4000 })).quote;
  const contractId = q.stAssignments[0].contractId;
  let contract = ok(await admin.get(`/api/contracts/${contractId}`)).contract;
  assert.deepEqual([contract.fiche.D.startsOn, contract.fiche.D.endsOn], [day(20), day(29)]);

  // Le planning bouge : le brouillon suit (fiche D), le ST est à prévenir.
  saved = ok(await hans.put(url("Peinture"), { startsOn: day(27), endsOn: day(33) }));
  assert.deepEqual(saved.contracts.updated.map((item) => [item.subcontractor, item.startsOn, item.endsOn]), [["Plâtres du Nord", day(20), day(33)]]);
  assert.deepEqual(saved.notify.map((item) => item.subcontractor), ["Plâtres du Nord"]);
  contract = ok(await admin.get(`/api/contracts/${contractId}`)).contract;
  assert.equal(contract.fiche.D.endsOn, day(33));

  // Une fois envoyé, le contrat ne bouge plus : le planning signale l'écart.
  ok(await admin.post(`/api/contracts/${contractId}/sent`));
  saved = ok(await hans.put(url("Peinture"), { startsOn: day(28), endsOn: day(35) }));
  assert.deepEqual(saved.contracts.updated, []);
  assert.equal(saved.contracts.mismatches.length, 1);
  assert.ok(saved.planning.alerts.some((alert) => alert.type === "contract" && /avenant/.test(alert.message)));
  contract = ok(await admin.get(`/api/contracts/${contractId}`)).contract;
  assert.equal(contract.fiche.D.endsOn, day(33), "un contrat envoyé n'est jamais modifié");
  assert.deepEqual(saved.planning.lots.map((lot) => lot.subcontractor?.name), ["Plâtres du Nord", "Plâtres du Nord"], "ST repris de l'attribution Nova+");
});
