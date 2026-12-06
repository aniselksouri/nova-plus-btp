"use strict";

// Phase 4 du cahier des charges : paiements et trésorerie (§ 8), commissions au prorata, vue patron (§ 11).

const test = require("node:test");
const assert = require("node:assert/strict");
const { startTestServer, loggedInClient } = require("./helpers");

const FAKE_PDF = { name: "f.pdf", type: "application/pdf", dataUrl: `data:application/pdf;base64,${Buffer.from("%PDF-1.4\n% test\n").toString("base64")}` };
const ok = (response, status = 200) => {
  assert.equal(response.status, status, JSON.stringify(response.data));
  return response.data;
};
const day = (n) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);

test("paiements (§ 8) : pas d'encaissement, pas de sortie ; 30/30/30/10 à 30 jours ; commission au prorata ; validation du lundi par le patron", async (t) => {
  const server = await startTestServer({ stateJson: { projects: [], subcontractors: [], suppliers: [], library: [] } });
  t.after(() => server.close());
  const admin = (await loggedInClient(server, { email: "patron@test.fr" })).client;
  const compta = (await loggedInClient(server, { email: "compta@test.fr", role: "comptabilite", name: "Nadia" })).client;
  const karim = await loggedInClient(server, { email: "karim@test.fr", role: "commercial", name: "Karim" });
  await server.app.db.query("UPDATE users SET commission_rate = 5 WHERE email = 'karim@test.fr'");

  // Devis de 10 000 € HT (TVA 10 %), commission 5 % = 500 €, échéancier client 30/40/30.
  const { dossier } = ok(await karim.client.post("/api/dossiers", { clientName: "M. ROUX", siteAddress: "3 rue Neuve, 59500 Douai", commercialId: karim.user.id }));
  const { quote } = ok(await karim.client.post(`/api/dossiers/${dossier.id}/quotes`, { executionDelay: "3 semaines" }));
  const line = { lotName: "Plâtrerie", label: "Cloisons", unit: "m²", quantity: 100, mode: "labor", stScope: "labor", laborCost: 50, laborCostSource: "manual", laborMargin: 50, vatRate: 10 };
  const saved = ok(await admin.put(`/api/quotes/${quote.id}`, { lines: [line], workStartOn: day(-60), schedule: [{ label: "Acompte", percent: 30 }, { label: "Situation", percent: 40 }, { label: "Solde", percent: 30 }] })).quote;
  assert.equal(saved.computed.sale, 10000);
  assert.equal(saved.computed.commission, 500);
  ok(await admin.post(`/api/quotes/${quote.id}/sign`, { force: true, method: "upload", reducedVatCertified: true, file: FAKE_PDF }));

  // Lot confié à 4 000 € HT, contrat signé.
  const st = ok(await admin.post("/api/st", { name: "Plâtres du Nord", lots: ["Plâtrerie"], siret: "12345678900011", address: "1 rue A, Lille", legalForm: "SARL", representative: "Paul, gérant" })).subcontractor;
  for (const doc of [{ kind: "decennale", expiresOn: "2099-12-31", insurer: "X", policyNumber: "1" }, { kind: "rc_pro", expiresOn: "2099-12-31" }, { kind: "urssaf" }, { kind: "kbis" }]) ok(await admin.post(`/api/st/${st.id}/documents`, doc));
  ok(await admin.put("/api/admin/company", { name: "Rénov Nord", legalForm: "SAS", capital: "10 000 €", siret: "98765432100019", rcsCity: "Douai", representative: "Otto, président", address: { line: "2 place d'Armes", postalCode: "59500", city: "Douai" } }));
  const q = ok(await admin.post(`/api/quotes/${quote.id}/assignments`, { lots: ["Plâtrerie"], subcontractorId: st.id, scope: "labor", price: 4000 })).quote;
  const contractId = q.stAssignments[0].contractId;
  ok(await admin.put(`/api/contracts/${contractId}`, { endsOn: day(-5) }));
  ok(await admin.post(`/api/contracts/${contractId}/sent`));

  // Droits : la commerciale ne voit pas les paiements ; la comptable saisit mais ne valide pas.
  assert.equal((await karim.client.get("/api/payments")).status, 403);
  let state = ok(await compta.get("/api/payments"));
  let d = state.dossiers[0];
  assert.deepEqual(d.client.map((s) => s.amount), [3300, 4400, 3300]);
  assert.deepEqual(d.st.map((s) => s.amount), [1200, 1200, 1200, 400]);
  assert.ok(d.st[0].blocked.includes("Contrat non signé"), "pas de paiement ST tant que le contrat n'est pas signé");
  assert.ok(d.st[0].blocked.includes("Facture du ST non reçue"));
  ok(await admin.post(`/api/contracts/${contractId}/signed`, { file: FAKE_PDF }));

  // Facture ST de l'acompte 1, datée d'il y a 40 jours → due il y a 10 jours ; bloquée tant que rien n'est encaissé.
  ok(await compta.post("/api/payments/st-invoice", { contractId, stepIndex: 0, invoiceRef: "F-101", invoiceOn: day(-40), file: FAKE_PDF }));
  assert.equal((await compta.post("/api/payments/st-invoice", { contractId, stepIndex: 0, invoiceRef: "F-101", invoiceOn: day(-40) })).status, 409);
  d = ok(await compta.get("/api/payments")).dossiers[0];
  assert.equal(d.st[0].dueOn, day(-10));
  assert.match(d.st[0].blocked.join(), /Encaissement client insuffisant : 0 %/);

  // Acompte client de 30 % encaissé → acompte ST 1 payable, commission 150 € (30 % de 500 €).
  assert.equal((await karim.client.post("/api/payments/client", { dossierId: dossier.id, stepKey: d.client[0].key })).status, 403);
  assert.equal((await compta.post("/api/payments/client", { dossierId: dossier.id, stepKey: d.client[0].key, paidOn: day(3) })).status, 400, "pas d'encaissement dans le futur");
  d = ok(await compta.post("/api/payments/client", { dossierId: dossier.id, stepKey: d.client[0].key, paidOn: day(-1) })).dossier;
  assert.equal(d.commission, undefined, "pas de commission pour la comptable");
  d = ok(await admin.get(`/api/payments?dossier=${dossier.id}`)).dossiers[0];
  assert.equal(d.collectedRate, 30);
  assert.equal(d.commission.earned, 150);
  assert.equal(d.commission.due, 150);
  assert.equal(d.st[0].status, "this_week");
  // Acompte ST 2 facturé : 60 % payé au ST pour 30 % encaissé → bloqué.
  d = ok(await compta.post("/api/payments/st-invoice", { contractId, stepIndex: 1, invoiceRef: "F-102", invoiceOn: day(-35) })).dossier;
  assert.equal(d.st[1].status, "blocked");
  assert.match(d.st[1].blocked.join(), /30 % encaissé pour 60 % payé au ST/);
  assert.match(d.st[3].blocked.join(), /PV de fin de chantier/);

  // La comptable ne voit pas les commissions (§ 3.2 : patron seul).
  const seen = ok(await compta.get("/api/payments"));
  assert.equal(seen.dossiers[0].commission, undefined);
  assert.deepEqual(seen.week.map((item) => item.type), ["st"]);
  // Liste « à payer cette semaine » : acompte ST 1 + commission ; le patron valide en un clic.
  state = ok(await admin.get("/api/payments"));
  assert.deepEqual(state.week.map((item) => [item.type, item.amount]).sort(), [["commission", 150], ["st", 1200]]);
  assert.equal(state.totals.thisWeek, 1350);
  const items = state.week.map(({ type, id }) => ({ type, id }));
  assert.equal((await compta.post("/api/payments/validate", { items })).status, 403);
  const validated = ok(await admin.post("/api/payments/validate", { items }));
  assert.deepEqual([validated.validated, validated.total], [2, 1350]);
  assert.equal((await admin.post("/api/payments/validate", { items })).status, 409, "déjà payé");
  d = ok(await admin.get(`/api/payments?dossier=${dossier.id}`)).dossiers[0];
  assert.equal(d.st[0].status, "paid");
  assert.deepEqual([d.commission.paid, d.commission.due], [150, 0]);
  // Le commercial voit son versement sur sa page commissions.
  assert.equal(ok(await karim.client.get("/api/crm/commissions")).commissions.paid, 150);

  // Facture matériaux : coût réel mis à jour ; marge réelle sur prix ST convenu (4 000 au lieu de 5 000 prévus).
  const supplier = ok(await compta.post("/api/payments/supplier", { dossierId: dossier.id, lotName: "Plâtrerie", supplier: "Négoce Nord", invoiceRef: "N-55", invoiceOn: day(-2), amount: "800", vatRate: 20 }));
  assert.equal(supplier.dossier.margin, undefined, "pas de marge en € pour la comptable");
  d = ok(await admin.get(`/api/payments?dossier=${dossier.id}`)).dossiers[0];
  assert.equal(d.suppliers[0].amountTtc, 960);
  assert.deepEqual([d.margin.plannedNet, d.margin.realSt, d.margin.invoicedMaterials, d.margin.realNet, d.margin.realRate], [4500, 4000, 800, 4700, 47]);

  // Vue patron : chiffres, trésorerie, alertes.
  assert.equal((await compta.get("/api/payments/overview")).status, 403);
  const { overview } = ok(await admin.get("/api/payments/overview"));
  assert.equal(overview.figures.signedSale, 10000);
  assert.equal(overview.figures.collected, 3300);
  assert.equal(overview.figures.remainingToCollect, 7700);
  assert.equal(overview.figures.remainingSt, 2800);
  assert.equal(overview.figures.remainingCommissions, 350);
  assert.equal(overview.sites[0].realRate, 47);
  assert.deepEqual(overview.treasury.horizons.map((h) => h.days), [30, 60, 90]);

  // Annulation d'une saisie : jamais d'effacement ; un paiement validé ne s'annule que par le patron.
  assert.equal((await compta.post(`/api/payments/${supplier.id}/cancel`, {})).status, 400, "motif obligatoire");
  ok(await compta.post(`/api/payments/${supplier.id}/cancel`, { reason: "Facture d'un autre chantier" }));
  d = ok(await admin.get(`/api/payments?dossier=${dossier.id}`)).dossiers[0];
  assert.equal(d.suppliers.length, 0);
  const [{ count }] = await server.app.db.query("SELECT count(*)::int AS count FROM payments WHERE id = $1 AND cancelled_at IS NOT NULL", [supplier.id]);
  assert.equal(count, 1);
  assert.equal((await compta.post(`/api/payments/${d.st[0].paymentId}/cancel`, { reason: "erreur" })).status, 403);
});
