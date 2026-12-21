"use strict";

// iPaidThat, en lecture seule : Nova recopie les factures d'achat et de vente de l'entreprise, propose un chantier
// pour chacune (le bureau valide d'un clic), suit les règlements et nourrit le CA encaissé des objectifs.
// Nova n'écrit jamais chez iPaidThat (seul l'échange de la clé contre un jeton n'est pas un GET) et n'efface rien :
// une facture disparue est marquée, un rattachement se retire avec un motif.

const test = require("node:test");
const assert = require("node:assert/strict");
const { startTestServer, loggedInClient } = require("./helpers");

const KEY = "cle-organisation-de-test";
const BASE = "https://ipaidthat.test";
const day = (n) => new Date(Date.now() + n * 86400000).toLocaleDateString("sv-SE", { timeZone: "Europe/Paris" });
const ok = (response, status = 200) => {
  assert.equal(response.status, status, JSON.stringify(response.data));
  return response.data;
};

const STATE = {
  projects: [
    { id: "ch-1", name: "Maison Test", client: "M. Test", status: "En cours", lots: [{ id: "l1", name: "Plomberie", sale: 3000 }], documents: [], invoices: [] },
    { id: "ch-2", name: "Maison Bleue", client: "Mme Bleue", status: "En cours", lots: [], documents: [], invoices: [] },
  ],
  subcontractors: [],
  suppliers: [],
};

function entry(id, fields) {
  return {
    id, type: "Debit", label: "", invoice_number: "", provider: { id: id + 1000 }, provider_computed_name: "", date: day(-20), duedate: null,
    total: 100, amount_to_pay: 100, currency: { code: "EUR" }, status: "TO_PAY", status_group: "TO_PAY", status_description: "À payer", is_deleted: false,
    detail: { vat: 0, tags: [], category: { name: "Achats" }, associated_bank_transactions: [], is_marked_as_paid_without_bank: false },
    ...fields,
  };
}

// Faux iPaidThat : pagination limit/offset, jeton d'accès obtenu en échange de la clé, journal de chaque appel.
function fakeIpaidthat() {
  const fake = {
    calls: [],
    access: "acces-1",
    failAuth: false,
    emptyList: false,
    entries: [
      entry(1, { provider_computed_name: "SARL Plomberie Dupont", invoice_number: "F-2026-12", total: 1200, amount_to_pay: 1200, duedate: day(-5) }),
      entry(2, { type: "Credit", provider_computed_name: "M. Test", invoice_number: "V-001", total: 6000, amount_to_pay: 6000, duedate: day(20), detail: { vat: 1000, tags: [], category: { name: "Ventes" }, associated_bank_transactions: [] } }),
      entry(3, { provider_computed_name: "Leroy Merlin", total: 300, amount_to_pay: 300, detail: { vat: 50, tags: [{ id: 9, name: "Maison Bleue" }], associated_bank_transactions: [] } }),
      entry(4, { provider_computed_name: "Orange", total: 60, amount_to_pay: 60 }),
      ...Array.from({ length: 101 }, (_, i) => entry(100 + i, { provider_computed_name: `Fournisseur ${i}`, total: 10, amount_to_pay: 0, status: "PAID", status_group: "VALIDATED" })),
    ],
  };
  fake.fetch = async (input, init = {}) => {
    const url = new URL(String(input));
    const method = init.method || "GET";
    fake.calls.push({ method, path: url.pathname });
    const json = (status, body) => ({ ok: status >= 200 && status < 300, status, headers: new Map(), json: async () => body, text: async () => JSON.stringify(body) });
    if (url.origin !== BASE) throw new Error(`appel inattendu : ${url.origin}`);
    if (url.pathname === "/api/jwt/auth/token/refresh/" && method === "POST") {
      if (fake.failAuth || JSON.parse(init.body).refresh !== KEY) return json(401, { detail: "Token non valide." });
      return json(200, { access: fake.access });
    }
    if (init.headers?.authorization !== `Bearer ${fake.access}`) return json(401, { detail: "Token non valide." });
    if (url.pathname === "/api/v5/entries/") {
      const list = fake.emptyList ? [] : fake.entries;
      const limit = Number(url.searchParams.get("limit"));
      const offset = Number(url.searchParams.get("offset"));
      const results = list.slice(offset, offset + limit).map(({ detail, ...rest }) => rest);
      return json(200, { count: list.length, next: offset + limit < list.length ? "page-suivante" : null, previous: null, results });
    }
    const match = url.pathname.match(/^\/api\/v5\/entries\/(\d+)\/$/);
    if (match) {
      const found = fake.entries.find((e) => e.id === Number(match[1]));
      if (!found) return json(404, {});
      const { detail, ...rest } = found;
      return json(200, { ...rest, ...detail });
    }
    return json(404, {});
  };
  return fake;
}

test("iPaidThat : synchronisation en lecture seule, propositions de chantier, rattachement validé par le bureau, règlements et CA encaissé", async (t) => {
  const fake = fakeIpaidthat();
  const server = await startTestServer({ stateJson: STATE, env: { IPAIDTHAT_API_KEY: KEY, IPAIDTHAT_BASE_URL: BASE }, fetch: fake.fetch, sleep: async () => {} });
  t.after(() => server.close());
  const otar = (await loggedInClient(server, { email: "otar@test.fr", role: "admin", name: "Otar" })).client;
  const sarah = (await loggedInClient(server, { email: "secretariat@test.fr", role: "secretariat", name: "Sarah" })).client;
  const hans = (await loggedInClient(server, { email: "hans@test.fr", role: "conducteur_travaux", name: "Hans" })).client;
  const karim = (await loggedInClient(server, { email: "karim@test.fr", role: "commercial", name: "Karim" })).client;
  const db = server.app.db;

  // Facture ST saisie dans Nova (devis et factures ST) : même numéro que la facture d'achat n° 1.
  const [st] = await db.query("INSERT INTO subcontractors (name, lots) VALUES ('Plomberie Dupont', '{}'::text[]) RETURNING id");
  const [stInvoice] = await db.query("INSERT INTO site_st_invoices (project_id, subcontractor_id, ref, invoice_on, amount) VALUES ('ch-1', $1, 'F-2026-12', $2, 1000) RETURNING id", [st.id, day(-10)]);

  // Droits : le bureau qui paie voit iPaidThat ; le chargé de projet et la commerciale non.
  ok(await hans.get("/api/ipaidthat"), 403);
  ok(await karim.get("/api/ipaidthat"), 403);
  let view = ok(await sarah.get("/api/ipaidthat"));
  assert.equal(view.configured, true);
  assert.equal(view.lastSync, null);
  assert.equal(view.documents.length, 0);
  // Avant toute synchronisation réussie, le CA encaissé reste inconnu (null), pas zéro.
  assert.equal(ok(await otar.get("/api/crm/dashboard")).dashboard.team.collected, null);

  // Première synchronisation (manuelle) : 105 factures sur deux pages, une fiche détaillée chacune.
  const first = ok(await otar.post("/api/ipaidthat/synchroniser", {}));
  assert.equal(first.counts.listed, 105);
  assert.equal(first.counts.added, 105);
  assert.equal(first.counts.details, 105);
  // Lecture seule : tout appel aux données est un GET ; le seul POST est l'échange de la clé.
  assert.deepEqual([...new Set(fake.calls.filter((c) => c.method !== "GET").map((c) => `${c.method} ${c.path}`))], ["POST /api/jwt/auth/token/refresh/"]);
  assert.equal(fake.calls.filter((c) => c.path === "/api/v5/entries/").length, 2, "deux pages de 100");
  ok(await otar.post("/api/ipaidthat/synchroniser", {}), 429);

  view = ok(await sarah.get("/api/ipaidthat"));
  assert.equal(view.lastSync.ok, true);
  assert.equal(view.totals.toPay, 1560);
  assert.equal(view.totals.toPayLate, 1200);
  assert.equal(view.totals.toCollect, 6000);
  assert.equal(view.totals.bankLinked, 0, "aucune banque rapprochée");
  assert.equal(view.totals.unlinked, 105);
  const doc = (id) => view.documents.find((d) => d.id === id);
  assert.equal(doc(1).kind, "achat");
  assert.equal(doc(1).late, true);
  assert.equal(doc(2).kind, "vente");
  assert.equal(doc(2).vat, 1000);
  assert.equal(doc(100).paid, true, "statut payé lu dans iPaidThat");
  assert.equal(doc(100).paidOn, null, "date de règlement inconnue à la première synchronisation");
  // Propositions : facture ST au même numéro, même client que le chantier, étiquette au nom du chantier ; rien pour Orange.
  assert.deepEqual(doc(1).suggestion && [doc(1).suggestion.projectId, doc(1).suggestion.stInvoiceId], ["ch-1", Number(stInvoice.id)]);
  assert.equal(doc(2).suggestion.projectId, "ch-1");
  assert.match(doc(2).suggestion.reason, /client/);
  assert.equal(doc(3).suggestion.projectId, "ch-2");
  assert.match(doc(3).suggestion.reason, /Maison Bleue/);
  assert.equal(doc(4).suggestion, undefined);
  assert.equal(doc(1).link, null, "une proposition n'est jamais appliquée seule");

  // Rattachement par le bureau (proposition acceptée), contrôles, changement de chantier, retrait avec motif.
  ok(await hans.post("/api/ipaidthat/factures/1/chantier", { projectId: "ch-1" }), 403);
  ok(await sarah.post("/api/ipaidthat/factures/1/chantier", { projectId: "ch-inconnu" }), 400);
  ok(await sarah.post("/api/ipaidthat/factures/1/chantier", { projectId: "ch-2", stInvoiceId: stInvoice.id }), 400);
  ok(await sarah.post("/api/ipaidthat/factures/999/chantier", { projectId: "ch-1" }), 404);
  ok(await sarah.post("/api/ipaidthat/factures/1/chantier", { projectId: "ch-1", stInvoiceId: stInvoice.id, source: "suggestion" }));
  ok(await sarah.post("/api/ipaidthat/factures/1/chantier", { projectId: "ch-1", stInvoiceId: stInvoice.id, source: "suggestion" }));
  ok(await sarah.post("/api/ipaidthat/factures/2/chantier", { projectId: "ch-2" }));
  ok(await sarah.post("/api/ipaidthat/factures/2/chantier", { projectId: "ch-1" }));
  ok(await sarah.post("/api/ipaidthat/factures/3/detacher", {}), 400);
  ok(await sarah.post("/api/ipaidthat/factures/3/detacher", { reason: "test" }), 404);
  ok(await sarah.post("/api/ipaidthat/factures/3/chantier", { projectId: "ch-2" }));
  ok(await sarah.post("/api/ipaidthat/factures/3/detacher", {}), 400);
  ok(await sarah.post("/api/ipaidthat/factures/3/detacher", { reason: "Facture générale du dépôt" }));
  const links = await db.query("SELECT ipt_id, project_id, st_invoice_id, source, removed_at IS NOT NULL AS removed, remove_reason FROM ipaidthat_links ORDER BY id");
  assert.deepEqual(links.map((l) => [l.ipt_id, l.project_id, l.removed, l.remove_reason]), [
    [1, "ch-1", false, null],
    [2, "ch-2", true, "Rattachée à un autre chantier"],
    [2, "ch-1", false, null],
    [3, "ch-2", true, "Facture générale du dépôt"],
  ]);
  assert.equal(links[0].source, "suggestion");
  assert.equal(Number(links[0].st_invoice_id), Number(stInvoice.id));
  const audit = await db.query("SELECT action FROM audit_log WHERE action LIKE 'ipaidthat.%' ORDER BY id");
  assert.deepEqual([...new Set(audit.map((a) => a.action))], ["ipaidthat.sync", "ipaidthat.link", "ipaidthat.unlink"]);
  view = ok(await sarah.get("/api/ipaidthat"));
  const fresh = (id) => view.documents.find((d) => d.id === id);
  assert.equal(fresh(1).link.projectName, "Maison Test");
  assert.equal(fresh(1).link.by, "Sarah");
  assert.equal(fresh(3).link, null);
  assert.equal(fresh(3).suggestion.projectId, "ch-2", "détachée : la proposition revient");

  // Règlements : vente soldée et rapprochée de la banque aujourd'hui, achat réglé en partie sans banque ;
  // Orange disparaît d'iPaidThat ; jeton d'accès renouvelé entre-temps.
  const two = fake.entries.find((e) => e.id === 2);
  Object.assign(two, { amount_to_pay: 0, status: "PAID", status_group: "VALIDATED" });
  two.detail.associated_bank_transactions = [{ id: 77, date: day(0), amount: 6000 }];
  Object.assign(fake.entries.find((e) => e.id === 1), { amount_to_pay: 200 });
  fake.entries = fake.entries.filter((e) => e.id !== 4);
  fake.access = "acces-2";
  const second = await server.app.ipaidthat.sync({ trigger: "test" });
  assert.equal(second.ok, true, second.error);
  assert.equal(second.counts.gone, 1);
  assert.equal(second.counts.newlyPaid, 2);
  assert.equal(second.counts.details, 2, "seules les factures modifiées sont relues en détail");
  view = ok(await sarah.get("/api/ipaidthat"));
  assert.equal(fresh(2).paid, true);
  assert.equal(fresh(2).bank, true);
  assert.equal(fresh(2).paidOn, day(0));
  assert.equal(fresh(1).paidAmount, 1000);
  assert.equal(fresh(1).paidOn, day(0), "règlement vu aujourd'hui, sans date bancaire");
  assert.equal(fresh(4), undefined, "facture disparue et non rattachée : masquée");
  assert.equal(view.totals.collectedMonth, 6000);
  assert.equal(view.totals.bankLinked, 1);
  const [orange] = await db.query("SELECT gone_at IS NOT NULL AS gone FROM ipaidthat_documents WHERE ipt_id = 4");
  assert.equal(orange.gone, true, "marquée, jamais effacée");
  // CA encaissé des objectifs : HT (6000 TTC dont 1000 de TVA).
  assert.equal(ok(await otar.get("/api/crm/dashboard")).dashboard.team.collected, 5000);

  // Panne côté iPaidThat (liste vide) : rien n'est marqué disparu. Clé refusée : échec noté, données gardées.
  fake.emptyList = true;
  const empty = await server.app.ipaidthat.sync({ trigger: "test" });
  assert.equal(empty.ok, true);
  assert.equal(empty.counts.gone, 0);
  assert.equal(empty.counts.goneSkipped, true);
  fake.emptyList = false;
  fake.failAuth = true;
  fake.access = "acces-3";
  const failed = await server.app.ipaidthat.sync({ trigger: "test" });
  assert.equal(failed.ok, false);
  assert.match(failed.error, /refuse la clé/);
  view = ok(await sarah.get("/api/ipaidthat"));
  assert.equal(view.lastSync.ok, false);
  assert.ok(view.lastOkAt);
  const [{ n }] = await db.query("SELECT count(*)::int AS n FROM ipaidthat_documents WHERE gone_at IS NULL");
  assert.equal(n, 104);
});

test("iPaidThat non branché : la page le dit, aucune synchronisation, aucun appel réseau", async (t) => {
  const calls = [];
  const server = await startTestServer({ stateJson: STATE, fetch: async (url) => { calls.push(String(url)); throw new Error("aucun appel attendu"); } });
  t.after(() => server.close());
  const otar = (await loggedInClient(server, { email: "otar@test.fr", role: "admin", name: "Otar" })).client;
  const view = ok(await otar.get("/api/ipaidthat"));
  assert.equal(view.configured, false);
  assert.equal(view.canSync, false);
  ok(await otar.post("/api/ipaidthat/synchroniser", {}), 409);
  assert.deepEqual(await server.app.ipaidthat.sync(), { ok: false, status: "off" });
  assert.equal(ok(await otar.get("/api/crm/dashboard")).dashboard.team.collected, null);
  assert.deepEqual(calls, []);
});
