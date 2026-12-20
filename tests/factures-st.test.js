"use strict";

// Devis et factures des sous-traitants (retour HSM du 17/12, Hans ; réponses d'Anis du 17/12) : le chargé de
// projet saisit le devis du ST puis ses factures, le patron reçoit un e-mail et donne le bon à payer,
// le secrétariat note le paiement. Comparaisons : Prix ST max, échéancier, avancement.

const test = require("node:test");
const assert = require("node:assert/strict");
const { startTestServer, loggedInClient } = require("./helpers");

const ok = (response, status = 200) => {
  assert.equal(response.status, status, JSON.stringify(response.data));
  return response.data;
};

const STATE = {
  settings: { targetMargin: 45 },
  projects: [{
    id: "ch-1", name: "Maison Test", client: "M. Test", address: "Douai", status: "En cours",
    lots: [
      { id: "l1", name: "Plomberie", sale: 10000, material: 1000, progress: 0, laborType: "subcontractor", subcontractorId: "st-a" },
      { id: "l2", name: "Peinture", sale: 2000, progress: 0 },
    ],
    documents: [], invoices: [],
  }],
  subcontractors: [{ id: "st-a", companyName: "Plomberie Dupont", email: "dupont@st.test", phone: "0600000000" }],
  suppliers: [],
};
const today = () => new Date().toLocaleDateString("sv-SE", { timeZone: "Europe/Paris" });
const PDF = { name: "facture.pdf", type: "application/pdf", dataUrl: `data:application/pdf;base64,${Buffer.from("%PDF-1.4 test").toString("base64")}` };

test("devis et factures ST : saisie par le chargé de projet, e-mail au patron, bon à payer, paiement, comparaisons", async (t) => {
  const server = await startTestServer({ stateJson: STATE });
  t.after(() => server.close());
  const otar = (await loggedInClient(server, { email: "otar@test.fr", role: "admin", name: "Otar" })).client;
  const hans = (await loggedInClient(server, { email: "hans@test.fr", role: "conducteur_travaux", name: "Hans" })).client;
  const sarah = (await loggedInClient(server, { email: "secretariat@test.fr", role: "secretariat", name: "Sarah" })).client;
  const clem = (await loggedInClient(server, { email: "clementine@test.fr", role: "commercial", name: "Clémentine" })).client;

  assert.equal((await clem.get("/api/factures-st")).status, 403, "la commerciale ne voit pas les coûts ST");
  let view = ok(await hans.get("/api/factures-st/chantiers/ch-1"));
  assert.equal(view.canWrite, true);
  assert.equal(view.canApprove, false);
  assert.equal(view.canPay, false, "Hans saisit mais ne note pas les paiements");
  const dupont = view.subcontractors.find((st) => st.name === "Plomberie Dupont");
  assert.ok(dupont, "les ST du suivi sont proposés");
  assert.deepEqual(view.lots.find((lot) => lot.id === "l1").subcontractorId, dupont.id, "le ST choisi sur le lot est prérempli");
  assert.equal(view.groups[0].lots[0].budget, 4500, "Prix ST max = 10 000 × 55 % − 1 000 de matériaux");
  assert.deepEqual(view.schedule.map((step) => step.percent), [30, 30, 30, 10]);

  // Devis du ST : 5 000 € pour un Prix ST max de 4 500 €.
  const base = "/api/factures-st/chantiers/ch-1";
  assert.equal((await clem.post(`${base}/devis`, { subcontractorId: dupont.id, amount: 5000 })).status, 403);
  assert.equal((await hans.post(`${base}/devis`, { subcontractorId: dupont.id, lotIds: ["inconnu"], amount: 5000 })).status, 400);
  view = ok(await hans.post(`${base}/devis`, { subcontractorId: dupont.id, lotIds: ["l1"], amount: "5 000,00", ref: "D-12", quoteOn: today(), file: PDF }), 201);
  let quote = view.groups[0].quotes[0];
  assert.equal(quote.amount, 5000);
  assert.equal(quote.budget, 4500);
  assert.ok(quote.fileUrl.startsWith("/uploads/"));
  assert.deepEqual(quote.tranches.map((step) => step.expected), [1500, 1500, 1500, 500]);
  assert.match(quote.alerts[0].message, /au-dessus du Prix ST max/);
  const asSarah = ok(await sarah.get(base));
  assert.equal(asSarah.groups[0].quotes[0].budget, null, "le secrétariat ne voit pas le Prix ST max");

  // Facture de la 1re échéance : e-mail au patron (pas à Hans qui l'a saisie).
  const first = ok(await hans.post(`${base}/factures`, { subcontractorId: dupont.id, quoteId: quote.id, stepIndex: 0, kind: "invoice", ref: "F-1", invoiceOn: today(), amount: 1500, file: PDF }), 201);
  assert.equal(first.notified, 1);
  const mails = await server.app.db.query("SELECT recipient, subject, body FROM outbound_messages WHERE category = 'st_invoice'");
  assert.equal(mails.length, 1);
  assert.equal(mails[0].recipient, "otar@test.fr");
  assert.match(mails[0].subject, /Facture de Plomberie Dupont à valider · Maison Test/);
  assert.match(mails[0].body, /Hans vient d'enregistrer la facture n° F-1/);
  assert.match(mails[0].body, /Prix ST max 4 500,00 €/);
  assert.match(mails[0].body, /factures-st\.html#chantier\/ch-1\/factures/);
  assert.equal((await hans.post(`${base}/factures`, { subcontractorId: dupont.id, kind: "invoice", ref: "f-1", invoiceOn: today(), amount: 10 })).status, 409, "même numéro : refusé");
  assert.equal((await hans.post(`${base}/factures`, { subcontractorId: dupont.id, kind: "invoice", invoiceOn: today(), amount: 10 })).status, 400, "numéro obligatoire");
  assert.equal(ok(await otar.get("/api/factures-st/a-valider")).count, 1);

  // Circuit : bon à payer du patron, puis paiement noté par le secrétariat.
  const invoiceId = first.id;
  assert.equal((await hans.post(`/api/factures-st/factures/${invoiceId}/valider`, {})).status, 403);
  assert.equal((await sarah.post(`/api/factures-st/factures/${invoiceId}/payer`, {})).status, 409, "pas de paiement sans bon à payer");
  assert.equal((await hans.post(`/api/factures-st/factures/${invoiceId}/payer`, {})).status, 403);
  ok(await otar.post(`/api/factures-st/factures/${invoiceId}/valider`, {}));
  view = ok(await sarah.post(`/api/factures-st/factures/${invoiceId}/payer`, { paidOn: today() }));
  let group = view.groups[0];
  assert.deepEqual([group.totals.quoted, group.totals.invoiced, group.totals.paid, group.totals.toPay, group.totals.toInvoice], [5000, 1500, 1500, 0, 3500]);
  assert.equal(group.quotes[0].tranches[0].state, "paid");
  assert.equal(group.invoices[0].paidByName, "Sarah");

  // Demande de paiement au-delà du devis et de l'avancement : alertes ; puis annulation avec motif.
  view = ok(await hans.post(`${base}/factures`, { subcontractorId: dupont.id, quoteId: quote.id, stepIndex: 1, kind: "request", invoiceOn: today(), amount: 4000 }), 201);
  quote = view.groups[0].quotes[0];
  assert.ok(quote.alerts.some((alert) => /Facturé au-delà du devis : \+500,00 €/.test(alert.message)));
  assert.ok(quote.alerts.some((alert) => /Facturé 110 % pour un avancement de 0 %/.test(alert.message)));
  const request = view.invoices.find((item) => item.kind === "request");
  assert.equal(request.gap, 2500, "écart avec l'échéance prévue (1 500 €)");
  const overview = ok(await otar.get("/api/factures-st"));
  assert.equal(overview.queue.length, 1);
  assert.equal(overview.totals.awaiting, 1);
  assert.equal(overview.projects[0].totals.toPay, 4000);
  assert.equal((await hans.post(`/api/factures-st/devis/${quote.id}/retirer`, { reason: "Erreur" })).status, 409, "devis avec factures : on ne le retire pas");
  assert.equal((await hans.post(`/api/factures-st/factures/${request.id}/annuler`, {})).status, 400, "motif obligatoire");
  view = ok(await hans.post(`/api/factures-st/factures/${request.id}/annuler`, { reason: "Doublon du ST" }));
  group = view.groups[0];
  assert.equal(group.totals.invoiced, 1500);
  assert.equal(view.invoices.find((item) => item.id === request.id).status, "cancelled", "l'annulée reste visible");
  assert.equal((await hans.post(`/api/factures-st/factures/${invoiceId}/annuler`, { reason: "test" })).status, 403, "payée : seul le patron annule");

  // Modification du devis (avenant du ST), historique dans le journal.
  view = ok(await hans.post(`/api/factures-st/devis/${quote.id}/modifier`, { amount: 4400 }));
  assert.deepEqual(view.groups[0].quotes[0].alerts.map((alert) => alert.message), ["Facturé 34,1 % pour un avancement de 0 %"], "sous le Prix ST max : seule l'avance sur le chantier reste signalée");
  assert.equal((await hans.post(`/api/factures-st/devis/${quote.id}/modifier`, { amount: 4400 })).status, 409);
  const audit = await server.app.db.query("SELECT action FROM audit_log WHERE action LIKE 'st_billing.%' ORDER BY id");
  assert.deepEqual(audit.map((row) => row.action), [
    "st_billing.quote.create", "st_billing.invoice.create", "st_billing.invoice.approve", "st_billing.invoice.pay",
    "st_billing.invoice.create", "st_billing.invoice.cancel", "st_billing.quote.update",
  ]);
  const rows = await server.app.db.query("SELECT count(*)::int AS n FROM site_st_invoices");
  assert.equal(rows[0].n, 2, "rien n'est effacé");
});

test("factures ST : aucun e-mail quand les notifications sont coupées (staging), le patron payant directement", async (t) => {
  const server = await startTestServer({ stateJson: STATE, env: { NOVA_MESSAGE_EMAILS: "off" } });
  t.after(() => server.close());
  const otar = (await loggedInClient(server, { email: "otar@test.fr", role: "admin", name: "Otar" })).client;
  const hans = (await loggedInClient(server, { email: "hans@test.fr", role: "conducteur_travaux", name: "Hans" })).client;
  const view = ok(await hans.get("/api/factures-st/chantiers/ch-1"));
  const dupont = view.subcontractors.find((st) => st.name === "Plomberie Dupont");
  const created = ok(await hans.post("/api/factures-st/chantiers/ch-1/factures", { subcontractorId: dupont.id, kind: "invoice", ref: "F-9", invoiceOn: today(), amount: 800 }), 201);
  assert.equal(created.notified, 0);
  assert.equal((await server.app.db.query("SELECT count(*)::int AS n FROM outbound_messages"))[0].n, 0);
  // Le patron peut noter le paiement d'une facture sans bon à payer préalable : il vaut bon à payer.
  const paid = ok(await otar.post(`/api/factures-st/factures/${created.id}/payer`, {}));
  const invoice = paid.invoices[0];
  assert.equal(invoice.status, "paid");
  assert.equal(invoice.approvedByName, "Otar");
  assert.equal(paid.groups[0].invoices[0].quoteId, null, "facture sans devis rattaché acceptée");
});
