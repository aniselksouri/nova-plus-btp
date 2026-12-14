"use strict";

// Nova Prod 2 : un seul parcours de réception. Réserve = lot (donc ST) + photo + délai ; PV signé sur place,
// figé ; extrait des réserves pour chaque ST ; levée déclarée par le ST (photo), validée ou refusée par le
// chargé de projet ; Paiements : solde client exigible au PV, solde ST une fois ses réserves levées.
// Rien ne s'efface et le suivi du bureau n'est jamais réécrit.

const test = require("node:test");
const assert = require("node:assert/strict");
const { startTestServer, loggedInClient } = require("./helpers");
const { receptionStatus } = require("../lib/receptions");

const PNG = `data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==`;
const SIGNATURE = PNG;
const FAKE_PDF = `data:application/pdf;base64,${Buffer.from("%PDF-1.4\n% devis signé\n").toString("base64")}`;
const ok = (response, status = 200) => {
  assert.equal(response.status, status, JSON.stringify(response.data));
  return response.data;
};
const today = () => new Date().toLocaleDateString("sv-SE", { timeZone: "Europe/Paris" });

const STATE = {
  projects: [
    {
      id: "ch-1", name: "Maison Test", client: "M. Test", address: "12 rue de Paris, Douai", status: "En cours",
      lots: [
        { id: "l1", name: "Plomberie", sale: 3000, progress: 100, laborType: "subcontractor", subcontractorId: "st-a" },
        { id: "l2", name: "Peinture", sale: 1000, progress: 100 },
        { id: "l3", name: "Électricité", sale: 2000, progress: 100, laborType: "subcontractor", subcontractorId: "st-b" },
      ],
      documents: [],
      invoices: [],
    },
  ],
  subcontractors: [
    { id: "st-a", companyName: "Plomberie Dupont", email: "dupont@st.test" },
    { id: "st-b", companyName: "Élec Martin", email: "martin@st.test" },
  ],
  suppliers: [],
};

test("réception : réserves par lot, PV signé et figé, levée par le ST validée, extraits ST, rien de réécrit", async (t) => {
  const server = await startTestServer({ stateJson: STATE });
  t.after(() => server.close());
  const hans = (await loggedInClient(server, { email: "hans@test.fr", role: "conducteur_travaux", name: "Hans" })).client;
  const sarah = (await loggedInClient(server, { email: "secretariat@test.fr", role: "secretariat", name: "Sarah" })).client;
  const karim = (await loggedInClient(server, { email: "karim@test.fr", role: "commercial", name: "Karim" })).client;
  const guest = server.client();
  const before = await server.app.stateStore.get();
  const base = "/api/terrain/chantiers/ch-1/reception";

  // Droits : la commerciale ne voit pas, le secrétariat lit sans saisir.
  assert.equal((await karim.get(base)).status, 403);
  assert.equal(ok(await sarah.get(base)).reception, null);
  assert.equal((await sarah.post(base, {})).status, 403);

  // Ouverture : une seule réception active, jamais datée dans le futur.
  assert.equal((await hans.post(base, { receivedOn: "2099-01-01" })).status, 400);
  const opened = ok(await hans.post(base, { attendees: "M. Test, Hans" }), 201);
  assert.deepEqual([opened.status, opened.receivedOn], ["draft", today()]);
  assert.equal((await hans.post(base, {})).status, 409);

  // Réserves : lot obligatoire (il désigne le ST), photo obligatoire, jamais une photo interne.
  const internal = ok(await hans.post("/api/terrain/chantiers/ch-1/photos", { photo: { dataUrl: PNG }, lotId: "l3", internal: true }), 201);
  const visible = ok(await hans.post("/api/terrain/chantiers/ch-1/photos", { photo: { dataUrl: PNG }, lotId: "l3" }), 201);
  assert.equal((await hans.post(`${base}/reserves`, { description: "Joint", photo: { dataUrl: PNG } })).status, 400, "lot obligatoire");
  assert.equal((await hans.post(`${base}/reserves`, { description: "Joint", lotId: "l1" })).status, 400, "photo obligatoire");
  assert.equal((await hans.post(`${base}/reserves`, { description: "Joint", lotId: "l1", photoId: internal.id })).status, 409, "photo interne refusée");
  assert.equal((await hans.post(`${base}/reserves`, { description: "Joint", lotId: "l1", photo: { dataUrl: PNG }, dueOn: "2000-01-01" })).status, 400, "délai avant la réception");
  assert.equal((await sarah.post(`${base}/reserves`, { description: "Joint", lotId: "l1", photo: { dataUrl: PNG } })).status, 403);
  ok(await hans.post(`${base}/reserves`, { description: "Fuite au raccord sous évier", lotId: "l1", photo: { dataUrl: PNG }, annotated: { dataUrl: PNG }, annotations: [{ type: "arrow", x1: 0.1, y1: 0.1, x2: 0.5, y2: 0.5 }] }), 201);
  ok(await hans.post(`${base}/reserves`, { description: "Prise du séjour sans cache", lotId: "l3", photoId: visible.id, dueOn: "2099-02-01" }), 201);
  const paint = ok(await hans.post(`${base}/reserves`, { description: "Reprise de peinture", lotId: "l2", photo: { dataUrl: PNG } }), 201);
  ok(await hans.post(`${base}/reserves/${paint.id}/retirer`, {}));
  let data = ok(await hans.get(base));
  assert.deepEqual(data.reserves.map((r) => [r.number, r.lotName, r.subcontractor, r.status]), [[1, "Plomberie", "Plomberie Dupont", "open"], [2, "Électricité", "Élec Martin", "open"]]);
  assert.equal(data.reserves[0].annotated, true);
  assert.ok(data.reserves[0].dueOn > today(), "délai par défaut après la réception");
  const [{ n: removedKept }] = await server.app.db.query("SELECT count(*)::int AS n FROM site_reserves WHERE removed_at IS NOT NULL");
  assert.equal(removedKept, 1, "la réserve retirée reste en base");

  // Liens : avant la signature, aucune réserve visible pour l'invité.
  const links = ok(await sarah.get("/api/terrain/chantiers/ch-1/liens"));
  const dupont = links.subcontractors.find((st) => st.name === "Plomberie Dupont");
  const stToken = ok(await sarah.post("/api/terrain/chantiers/ch-1/liens", { kind: "st", subcontractorKey: dupont.key }), 201).url.split("#")[1];
  const clientToken = ok(await sarah.post("/api/terrain/chantiers/ch-1/liens", { kind: "client" }), 201).url.split("#")[1];
  assert.equal(ok(await guest.post("/api/invite/view", { token: stToken })).reception, null);
  assert.equal((await hans.get(`${base}/st/${encodeURIComponent(dupont.key)}`)).status, 409, "extrait après signature seulement");

  // Signature sur place : accord explicite, signature et nom obligatoires ; le PV est produit et figé.
  assert.equal((await hans.post(`${base}/signer`, { signerName: "M. Test", signatureImage: SIGNATURE })).status, 400, "accord obligatoire");
  assert.equal((await hans.post(`${base}/signer`, { signerName: "M. Test", accept: true })).status, 400, "signature obligatoire");
  assert.equal((await sarah.post(`${base}/signer`, { signerName: "M. Test", accept: true, signatureImage: SIGNATURE })).status, 403);
  data = ok(await hans.post(`${base}/signer`, { signerName: "M. Test", accept: true, signatureImage: SIGNATURE }));
  assert.deepEqual([data.reception.status, data.reception.signerName, data.reception.signedBy], ["signed", "M. Test", "Hans"]);
  const pv = await fetch(server.base + data.reception.pdfUrl, { headers: { Cookie: hans.cookie } });
  assert.equal(pv.status, 200);
  assert.equal(pv.headers.get("content-type"), "application/pdf");
  assert.equal((await hans.post(`${base}/reserves`, { description: "Oubli", lotId: "l1", photo: { dataUrl: PNG } })).status, 409, "PV figé");
  assert.equal((await hans.post(`${base}/annuler`, {})).status, 409, "un PV signé ne s'annule pas");
  assert.equal((await hans.post(`${base}/signer`, { signerName: "M. Test", accept: true, signatureImage: SIGNATURE })).status, 409);
  assert.deepEqual(data.subcontractors.map((st) => [st.name, st.total, st.open]), [["Plomberie Dupont", 1, 1], ["Élec Martin", 1, 1]]);
  const extract = await fetch(server.base + data.subcontractors[0].pdfUrl, { headers: { Cookie: sarah.cookie } });
  assert.equal(extract.status, 200);
  assert.equal(extract.headers.get("content-type"), "application/pdf");
  assert.equal((await hans.get(`${base}/st/inconnu`)).status, 404);

  // Invité ST : uniquement les réserves de ses lots, photo et extrait par adresse signée.
  let st = ok(await guest.post("/api/invite/view", { token: stToken })).reception;
  assert.deepEqual(st.reserves.map((r) => [r.number, r.lotName, r.status]), [[1, "Plomberie", "open"]]);
  assert.equal((await fetch(server.base + st.reserves[0].photoUrl)).status, 200);
  const stPdf = await fetch(server.base + st.pdfUrl);
  assert.equal(stPdf.status, 200);
  assert.equal(stPdf.headers.get("content-type"), "application/pdf");
  // Invité client : le PV et toutes les réserves, sans nom de sous-traitant.
  const clientView = ok(await guest.post("/api/invite/view", { token: clientToken })).reception;
  assert.equal(clientView.reserves.length, 2);
  assert.equal((await fetch(server.base + clientView.pdfUrl)).headers.get("content-type"), "application/pdf");
  assert.ok(!JSON.stringify(clientView).includes("Dupont") && !JSON.stringify(clientView).includes("Martin"), "aucun ST nommé au client");
  const otherReserve = data.reserves.find((r) => r.lotId === "l3");
  assert.equal((await guest.post("/api/invite/reserve", { token: clientToken, reserveId: st.reserves[0].id, photo: { dataUrl: PNG } })).status, 403, "le client ne lève pas");

  // Levée déclarée par le ST : photo obligatoire, ses lots seulement, puis refus motivé et nouvelle déclaration.
  assert.equal((await guest.post("/api/invite/reserve", { token: stToken, reserveId: otherReserve.id, photo: { dataUrl: PNG } })).status, 404, "pas la réserve d'un autre ST");
  assert.equal((await guest.post("/api/invite/reserve", { token: stToken, reserveId: st.reserves[0].id })).status, 400);
  ok(await guest.post("/api/invite/reserve", { token: stToken, reserveId: st.reserves[0].id, photo: { dataUrl: PNG }, note: "Raccord changé" }), 201);
  assert.equal((await guest.post("/api/invite/reserve", { token: stToken, reserveId: st.reserves[0].id, photo: { dataUrl: PNG } })).status, 409, "déjà déclarée");
  assert.deepEqual(ok(await hans.get("/api/terrain/chantiers/ch-1")).reception, { status: "signed", open: 2, declared: 1, total: 2, toQualify: 0 });
  const plumbing = st.reserves[0].id;
  assert.equal((await hans.post(`${base}/reserves/${plumbing}/refuser`, {})).status, 400, "motif obligatoire");
  ok(await hans.post(`${base}/reserves/${plumbing}/refuser`, { note: "Ça goutte encore" }));
  st = ok(await guest.post("/api/invite/view", { token: stToken })).reception;
  assert.deepEqual([st.reserves[0].status, st.reserves[0].refusal], ["open", "Ça goutte encore"]);
  ok(await guest.post("/api/invite/reserve", { token: stToken, reserveId: plumbing, photo: { dataUrl: PNG }, note: "Joint refait" }), 201);
  assert.equal((await sarah.post(`${base}/reserves/${plumbing}/valider`, {})).status, 403);
  ok(await hans.post(`${base}/reserves/${plumbing}/valider`, {}));
  st = ok(await guest.post("/api/invite/view", { token: stToken })).reception;
  assert.deepEqual([st.reserves[0].status, st.open], ["lifted", 0]);
  assert.equal((await fetch(server.base + st.reserves[0].liftPhotoUrl)).status, 200);

  // Paiements (lecture) : solde du ST Dupont débloqué, Élec Martin encore bloqué.
  let status = (await receptionStatus(server.app.db, ["ch-1"])).get("ch-1");
  const martinKey = data.subcontractors.find((item) => item.name === "Élec Martin").key;
  assert.match(dupont.key, /^st:/, "clé du ST = sa fiche Nova+ (st:<id>), celle que lit Paiements");
  assert.deepEqual([status.total, status.openTotal, status.open.get(dupont.key) || 0, status.open.get(martinKey)], [2, 1, 0, 1]);

  // Levée directe par le chargé de projet, photo obligatoire.
  assert.equal((await hans.post(`${base}/reserves/${otherReserve.id}/lever`, {})).status, 400);
  ok(await hans.post(`${base}/reserves/${otherReserve.id}/lever`, { photo: { dataUrl: PNG }, note: "Cache posé" }));
  assert.equal((await hans.post(`${base}/reserves/${otherReserve.id}/lever`, { photo: { dataUrl: PNG } })).status, 409);
  status = (await receptionStatus(server.app.db, ["ch-1"])).get("ch-1");
  assert.equal(status.openTotal, 0);
  data = ok(await hans.get(base));
  assert.deepEqual(data.reserves.map((r) => r.events.map((e) => e.event)), [["declared", "rejected", "declared", "lifted"], ["lifted"]], "tout l'historique reste");

  // Envoi : PV au client, extrait à chaque ST (mode test : simulé, aucun envoi réel).
  assert.equal((await hans.post(`${base}/envoi`, { recipients: [{ email: "x@st.test", stKey: "inconnu" }] })).status, 400);
  const sent = ok(await hans.post(`${base}/envoi`, { recipients: [{ email: "client@test.fr", name: "M. Test" }, { email: "dupont@st.test", stKey: dupont.key }] }));
  assert.deepEqual(sent.results.map((r) => [r.email, r.ok]), [["client@test.fr", true], ["dupont@st.test", true]]);
  assert.equal(ok(await hans.get(base)).sends.length, 2);

  // Lien révoqué : la photo de la réserve n'est plus servie.
  const stLinkId = ok(await sarah.get("/api/terrain/chantiers/ch-1/liens")).links.find((link) => link.kind === "st").id;
  ok(await sarah.post(`/api/terrain/chantiers/ch-1/liens/${stLinkId}/revoquer`, {}));
  assert.equal((await fetch(server.base + st.reserves[0].photoUrl)).status, 404);

  // Le suivi du bureau n'a jamais été réécrit.
  assert.equal((await server.app.stateStore.get()).version, before.version);
});

test("réception : un brouillon s'annule sans rien effacer, puis une nouvelle réception peut s'ouvrir", async (t) => {
  const server = await startTestServer({ stateJson: STATE });
  t.after(() => server.close());
  const hans = (await loggedInClient(server, { email: "hans@test.fr", role: "conducteur_travaux", name: "Hans" })).client;
  const base = "/api/terrain/chantiers/ch-1/reception";
  ok(await hans.post(base, {}), 201);
  ok(await hans.post(`${base}/reserves`, { description: "Plinthe", lotId: "l2", photo: { dataUrl: PNG } }), 201);
  ok(await hans.post(`${base}/annuler`, {}));
  assert.equal(ok(await hans.get(base)).reception, null);
  ok(await hans.post(base, {}), 201);
  const rows = await server.app.db.query("SELECT status FROM site_receptions ORDER BY id");
  assert.deepEqual(rows.map((row) => row.status), ["cancelled", "draft"]);
  const [{ n }] = await server.app.db.query("SELECT count(*)::int AS n FROM site_reserves");
  assert.equal(n, 1, "la réserve du brouillon annulé est gardée");
});

test("réception → Paiements : le PV signé rend le solde client « à envoyer »", async (t) => {
  const server = await startTestServer({ stateJson: { projects: [], subcontractors: [], suppliers: [], library: [] } });
  t.after(() => server.close());
  const admin = (await loggedInClient(server, { email: "patron@test.fr" })).client;
  const hans = (await loggedInClient(server, { email: "hans@test.fr", role: "conducteur_travaux", name: "Hans" })).client;
  const secretaire = (await loggedInClient(server, { email: "secretariat@test.fr", role: "secretariat", name: "Sarah" })).client;
  const { dossier } = ok(await admin.post("/api/dossiers", { clientName: "Mme MARTIN" }));
  const { quote } = ok(await admin.post(`/api/dossiers/${dossier.id}/quotes`, { executionDelay: "4 semaines" }));
  const line = (lotName, quantity) => ({ lotName, label: `Travaux ${lotName}`, unit: "u", quantity, mode: "labor", stScope: "none", laborCost: 100, laborCostSource: "manual", laborMargin: 45, vatRate: 10 });
  ok(await admin.put(`/api/quotes/${quote.id}`, { lines: [line("Plomberie", 30), line("Peinture", 10)] }));
  const signed = ok(await admin.post(`/api/quotes/${quote.id}/sign`, { reducedVatCertified: true, method: "upload", file: { name: "devis-signe.pdf", type: "application/pdf", dataUrl: FAKE_PDF } }));
  const projectId = encodeURIComponent(signed.chantier.projectId);
  const project = ok(await admin.get("/api/state")).projects.find((p) => p.id === signed.chantier.projectId);
  const lot = project.lots[0];

  let payments = ok(await secretaire.get("/api/payments"));
  assert.equal(payments.dossiers[0].client.at(-1).label, "Solde réception");
  assert.equal(payments.dossiers[0].client.at(-1).toInvoice, false);
  ok(await hans.post(`/api/terrain/chantiers/${projectId}/reception`, {}), 201);
  ok(await hans.post(`/api/terrain/chantiers/${projectId}/reception/reserves`, { description: "Joint", lotId: lot.id, photo: { dataUrl: PNG } }), 201);
  payments = ok(await secretaire.get("/api/payments"));
  assert.equal(payments.dossiers[0].client.at(-1).toInvoice, false, "brouillon : rien d'exigible");
  ok(await hans.post(`/api/terrain/chantiers/${projectId}/reception/signer`, { signerName: "Mme MARTIN", accept: true, signatureImage: SIGNATURE }));
  payments = ok(await secretaire.get("/api/payments"));
  const balance = payments.dossiers[0].client.at(-1);
  assert.deepEqual([balance.toInvoice, balance.dueOn, balance.reception.openReserves], [true, today(), 1]);
  assert.ok(payments.toInvoice.some((step) => step.label === "Solde réception"));
  assert.deepEqual(payments.dossiers[0].reception, { receivedOn: today(), reserves: 1, openReserves: 1 });
});
