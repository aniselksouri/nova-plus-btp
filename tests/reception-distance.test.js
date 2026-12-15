"use strict";

// Nova Prod 2 : PV de réception signé à distance par le client, par le moteur de signature Nova+ (lien
// personnel, code à usage unique, signature à main levée, certificat). Tant que l'envoi court, le PV est
// figé : le client signe exactement ce qu'il a reçu. Annuler l'envoi rouvre le brouillon ; rien ne s'efface.

const test = require("node:test");
const assert = require("node:assert/strict");
const { startTestServer, loggedInClient } = require("./helpers");

const PNG = `data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==`;
const ok = (response, status = 200) => {
  assert.equal(response.status, status, JSON.stringify(response.data));
  return response.data;
};
async function lastMessage(server, { recipient, category }) {
  const [row] = await server.app.db.query("SELECT * FROM outbound_messages WHERE recipient = $1 AND category = $2 ORDER BY created_at DESC LIMIT 1", [recipient, category]);
  return row;
}
const tokenIn = (message) => JSON.stringify(message).match(/signer\.html#([A-Za-z0-9_-]{40,})/)[1];

const STATE = {
  projects: [{
    id: "ch-1", name: "Maison Test", client: "M. Test", address: "12 rue de Paris, Douai", status: "En cours",
    lots: [
      { id: "l1", name: "Plomberie", sale: 3000, progress: 100, laborType: "subcontractor", subcontractorId: "st-a" },
      { id: "l2", name: "Peinture", sale: 1000, progress: 100 },
    ],
    documents: [],
    invoices: [],
  }],
  subcontractors: [{ id: "st-a", companyName: "Plomberie Dupont", email: "dupont@st.test" }],
  suppliers: [],
};

test("PV de réception à distance : envoi, PV figé, relance, annulation, signature du client avec certificat", async (t) => {
  const server = await startTestServer({ stateJson: STATE });
  t.after(() => server.close());
  const admin = (await loggedInClient(server, { email: "patron@test.fr" })).client;
  ok(await admin.put("/api/admin/company", { name: "Rénov Nord", email: "contact@renov.test", address: { line: "2 place d'Armes", postalCode: "59500", city: "Douai" } }));
  const hans = (await loggedInClient(server, { email: "hans@test.fr", role: "conducteur_travaux", name: "Hans" })).client;
  const sarah = (await loggedInClient(server, { email: "secretariat@test.fr", role: "secretariat", name: "Sarah" })).client;
  const visitor = server.client();
  const before = await server.app.stateStore.get();
  const base = "/api/terrain/chantiers/ch-1/reception";

  ok(await hans.post(base, { attendees: "M. Test, Hans" }), 201);
  ok(await hans.post(`${base}/reserves`, { description: "Joint silicone douche à refaire", lotId: "l1", photo: { dataUrl: PNG } }), 201);
  const draft = ok(await hans.get(base));
  assert.equal(draft.remoteReady, true);
  assert.equal(draft.remote, null);

  // Droits et contrôles : le secrétariat ne fait pas signer ; signataire et e-mail obligatoires.
  const payload = { signerName: "M. Test", email: "client@test.fr" };
  assert.equal((await sarah.post(`${base}/distance`, payload)).status, 403);
  assert.equal((await hans.post(`${base}/distance`, { ...payload, signerName: "" })).status, 400);
  assert.equal((await hans.post(`${base}/distance`, { ...payload, email: "pas-un-mail" })).status, 400);
  assert.equal((await hans.post(`${base}/distance/relancer`, {})).status, 409, "rien à relancer avant l'envoi");

  // Envoi : le client reçoit son lien, le PV est figé (ni réserve, ni date, ni signature sur place, ni abandon).
  const sent = ok(await hans.post(`${base}/distance`, payload), 201);
  assert.equal(sent.remote.status, "pending");
  assert.ok(sent.reception.remoteSentAt);
  const firstMail = await lastMessage(server, { recipient: "client@test.fr", category: "signature" });
  assert.match(firstMail.subject, /PV de réception à signer · Rénov Nord/);
  const firstToken = tokenIn(firstMail);
  const frozen = /chez le client pour signature/;
  assert.match((await hans.post(`${base}/reserves`, { description: "Rayure", lotId: "l2", photo: { dataUrl: PNG } })).data.error, frozen);
  assert.match((await hans.patch(base, { attendees: "Autre" })).data.error, frozen);
  assert.match((await hans.post(`${base}/signer`, { signerName: "M. Test", accept: true, signatureImage: PNG })).data.error, frozen);
  assert.match((await hans.post(`${base}/annuler`, {})).data.error, frozen);
  const reserveId = sent.reserves[0].id;
  assert.match((await hans.post(`${base}/reserves/${reserveId}/retirer`, {})).data.error, frozen);
  assert.equal((await hans.post(`${base}/distance`, payload)).status, 409, "un seul envoi à la fois");

  // Ce que voit le client : le PV, la mention « bon pour réception » qui cite la réserve.
  const view = ok(await visitor.post("/api/sign/view", { token: firstToken }));
  assert.deepEqual([view.status, view.kind, view.title], ["pending", "Procès-verbal de réception", "PV de réception · Maison Test"]);
  assert.match(view.consentLabel, /avec les 1 réserve listée/);

  // Annuler l'envoi : le lien ne marche plus, le brouillon se rouvre, la demande reste en base.
  const cancelled = ok(await hans.post(`${base}/distance/annuler`, {}));
  assert.equal(cancelled.remote, null);
  assert.equal((await visitor.post("/api/sign/view", { token: firstToken })).status >= 400 || (await visitor.post("/api/sign/view", { token: firstToken })).data.status !== "pending", true);
  ok(await hans.post(`${base}/reserves`, { description: "Rayure porte chambre", lotId: "l2", photo: { dataUrl: PNG } }), 201);
  const kept = await server.app.db.query("SELECT status FROM signature_requests WHERE document_type = 'site_reception'");
  assert.deepEqual(kept.map((row) => row.status), ["cancelled"]);

  // Nouvel envoi, puis relance : l'ancien lien est désactivé, le PV présenté est le même.
  ok(await hans.post(`${base}/distance`, payload), 201);
  const secondToken = tokenIn(await lastMessage(server, { recipient: "client@test.fr", category: "signature" }));
  const resent = ok(await hans.post(`${base}/distance/relancer`, {}));
  assert.equal(resent.remote.status, "pending");
  const reminder = await lastMessage(server, { recipient: "client@test.fr", category: "signature" });
  assert.match(reminder.subject, /^Rappel : PV de réception à signer/);
  const token = tokenIn(reminder);
  assert.notEqual(token, secondToken);
  const hashes = await server.app.db.query("SELECT DISTINCT document_sha256 FROM signature_requests WHERE document_type = 'site_reception' AND document_id = (SELECT remote_id FROM site_receptions WHERE project_id = 'ch-1')");
  assert.equal(hashes.length, 1, "relance = exactement le même PV");

  // Signature par le client : code par e-mail, accord explicite.
  const view2 = ok(await visitor.post("/api/sign/view", { token }));
  assert.match(view2.consentLabel, /avec les 2 réserves listées/);
  ok(await visitor.post("/api/sign/code", { token }));
  const code = (await lastMessage(server, { recipient: "client@test.fr", category: "signature-code" })).body.match(/(\d{6})/)[1];
  assert.match((await visitor.post("/api/sign/complete", { token, accepted: false, signatureImage: PNG, code })).data.error, /Cochez/);
  const done = ok(await visitor.post("/api/sign/complete", { token, accepted: true, signatureImage: PNG, code }));
  assert.equal(done.status, "signed");
  assert.equal((await visitor.post("/api/sign/complete", { token, accepted: true, signatureImage: PNG, code })).status, 409);

  // PV signé et figé, comme une signature sur place : ST relus, PDF rangé, exemplaire envoyé au client.
  const signed = ok(await hans.get(base));
  assert.equal(signed.reception.status, "signed");
  assert.equal(signed.reception.signedRemotely, true);
  assert.equal(signed.reception.signerName, "M. Test");
  assert.ok(signed.reception.pdfUrl);
  assert.equal(signed.reserves.length, 2);
  assert.equal(signed.reserves.find((reserve) => reserve.lotId === "l1").subcontractor, "Plomberie Dupont");
  const copy = await lastMessage(server, { recipient: "client@test.fr", category: "signature" });
  assert.match(copy.subject, /signature enregistrée/);
  const [row] = await server.app.db.query("SELECT signature, signed_by, remote_sha256 FROM site_receptions WHERE project_id = 'ch-1' AND status = 'signed'");
  assert.equal(row.signature.method, "remote");
  assert.equal(row.signature.presentedSha256, row.remote_sha256);
  assert.equal(row.signed_by, null, "signé par le client, pas par un compte Nova+");
  assert.match((await hans.post(`${base}/reserves`, { description: "Encore", lotId: "l2", photo: { dataUrl: PNG } })).data.error, /signé/);
  assert.equal((await hans.post(`${base}/distance/annuler`, {})).status, 409);

  // Les réserves se lèvent ensuite comme d'habitude ; le suivi du bureau n'est jamais réécrit.
  const after = await server.app.stateStore.get();
  assert.deepEqual(after.data.projects, before.data.projects);
});
