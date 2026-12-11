"use strict";

// Nova Prod 2 : « Faire signer » depuis le terrain par le moteur de signature Nova+ (lien personnel, code à
// usage unique, signature à main levée, certificat). Le fichier d'origine n'est jamais modifié, une demande
// annulée reste en base, le suivi du bureau n'est pas écrit. Règle menuiserie : plan signé → commande possible.

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const { startTestServer, loggedInClient } = require("./helpers");

const PNG = `data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==`;
const BUREAU_KEY = "1700000000000-11111111-2222-3333-4444-555555555555-metre.pdf";
const BUREAU_PDF = "%PDF-1.4\n% métré du bureau\n";
const ok = (response, status = 200) => {
  assert.equal(response.status, status, JSON.stringify(response.data));
  return response.data;
};
const sha = (value) => crypto.createHash("sha256").update(value).digest("hex");
const tokenOf = (url) => url.split("#")[1];
async function lastMessage(server, { recipient, category }) {
  const [row] = await server.app.db.query("SELECT * FROM outbound_messages WHERE recipient = $1 AND category = $2 ORDER BY created_at DESC LIMIT 1", [recipient, category]);
  return row;
}

const STATE = {
  projects: [{
    id: "ch-1", name: "Maison Test", client: "M. Test", address: "12 rue de Paris, Douai", status: "En cours",
    lots: [{ id: "l1", name: "Menuiserie", sale: 3000, progress: 0 }],
    documents: [{ id: "d1", label: "Métré cuisine", category: "Plans", files: [{ name: "metre.pdf", type: "application/pdf", url: `/uploads/${BUREAU_KEY}` }] }],
    supplyOrders: [{ id: "o1", category: "Menuiserie", label: "Fenêtre PVC 120x135", status: "to_order" }],
    invoices: [],
  }],
  subcontractors: [],
  suppliers: [],
};

test("faire signer depuis le terrain : plan menuiserie signé sur place, document du bureau, annulation, espace client", async (t) => {
  const server = await startTestServer({ stateJson: STATE, uploads: { [BUREAU_KEY]: BUREAU_PDF } });
  t.after(() => server.close());
  const admin = (await loggedInClient(server, { email: "patron@test.fr" })).client;
  ok(await admin.put("/api/admin/company", { name: "Rénov Nord", email: "contact@renov.test", address: { line: "2 place d'Armes", postalCode: "59500", city: "Douai" } }));
  const hans = (await loggedInClient(server, { email: "hans@test.fr", role: "conducteur_travaux", name: "Hans" })).client;
  const sarah = (await loggedInClient(server, { email: "secretariat@test.fr", role: "secretariat", name: "Sarah" })).client;
  const karim = (await loggedInClient(server, { email: "karim@test.fr", role: "commercial", name: "Karim" })).client;
  const visitor = server.client();
  const before = await server.app.stateStore.get();
  const base = "/api/terrain/chantiers/ch-1/signatures";

  // Droits : la commerciale ne voit rien, le secrétariat lit sans pouvoir faire signer.
  assert.equal((await karim.get(base)).status, 403);
  const empty = ok(await sarah.get(base));
  assert.deepEqual([empty.documents.length, empty.canWrite, empty.contact], [0, false, null]);
  assert.equal((await sarah.post(base, { title: "Plan", file: { name: "p.png", type: "image/png", dataUrl: PNG }, signerName: "M. Test", email: "test@client.test" })).status, 403);
  assert.deepEqual(ok(await sarah.get("/api/terrain/chantiers/ch-1/menuiserie")), { signed: false, signedAt: null, title: "", pending: 0 });

  // Contrôles : signataire, e-mail, format, document rangé sur CE chantier.
  const plan = { title: "Plan menuiseries séjour", category: "plan_menuiserie", file: { name: "plan.png", type: "image/png", dataUrl: PNG }, signerName: "M. Test", email: "test@client.test", phone: "06 12 34 56 78" };
  assert.equal((await hans.post(base, { ...plan, email: "pas-un-mail" })).status, 400);
  assert.equal((await hans.post(base, { ...plan, signerName: "" })).status, 400);
  assert.equal((await hans.post(base, { ...plan, file: { name: "plan.docx", type: "application/msword", dataUrl: `data:application/msword;base64,${Buffer.from("x").toString("base64")}` } })).status, 415);
  assert.equal((await hans.post(base, { ...plan, file: undefined, bureauFile: "/uploads/autre-chantier.pdf" })).status, 404);

  // Plan menuiserie (photo) signé sur place : le lien s'ouvre sur le téléphone du chargé de projet.
  const sent = ok(await hans.post(base, { ...plan, onSite: true }), 201);
  assert.equal(sent.document.status, "sent");
  assert.equal(sent.document.categoryLabel, "Plan menuiserie");
  assert.match(sent.signUrl, /\/signer\.html#[A-Za-z0-9_-]{40,}$/);
  const mail = await lastMessage(server, { recipient: "test@client.test", category: "signature" });
  assert.match(mail.subject, /Plan menuiseries séjour à signer/);
  assert.equal(ok(await sarah.get("/api/terrain/chantiers/ch-1/menuiserie")).pending, 1);

  // Document déjà rangé par le bureau : présenté tel quel, le fichier d'origine n'est jamais modifié.
  const metre = ok(await hans.post(base, { title: "Métré cuisine", category: "plan", bureauFile: `/uploads/${BUREAU_KEY}`, signerName: "M. Test", email: "test@client.test" }), 201);
  const [metreRow] = await server.app.db.query("SELECT * FROM site_sign_documents WHERE id = $1", [metre.document.id]);
  assert.equal(metreRow.source_key, BUREAU_KEY);
  assert.equal(metreRow.document_sha256, sha(BUREAU_PDF), "le PDF présenté est exactement celui du bureau");

  // Espace client : les deux documents à signer, en PDF par adresses signées ; rien pour un ST.
  const clientToken = tokenOf(ok(await sarah.post("/api/terrain/chantiers/ch-1/liens", { kind: "client" }), 201).url);
  let guest = ok(await visitor.post("/api/invite/view", { token: clientToken }));
  assert.deepEqual(guest.signatures.map((doc) => [doc.title, doc.status]).sort(), [["Métré cuisine", "sent"], ["Plan menuiseries séjour", "sent"]]);
  const sheet = await fetch(`${server.base}${guest.signatures.find((doc) => doc.title === "Métré cuisine").documentUrl}`);
  assert.equal(sheet.headers.get("content-type"), "application/pdf");
  assert.equal(Buffer.from(await sheet.arrayBuffer()).toString(), BUREAU_PDF);

  // Annulation : la demande reste en base, le lien ne permet plus de signer, le client ne la voit plus.
  ok(await hans.post(`${base}/${metre.document.id}/annuler`, {}));
  assert.equal((await hans.post(`${base}/${metre.document.id}/annuler`, {})).status, 409);
  assert.equal((await hans.post(`${base}/${metre.document.id}/relancer`, {})).status, 409);
  const [{ n: kept }] = await server.app.db.query("SELECT count(*)::int AS n FROM site_sign_documents WHERE status = 'cancelled'");
  assert.equal(kept, 1);
  guest = ok(await visitor.post("/api/invite/view", { token: clientToken }));
  assert.deepEqual(guest.signatures.map((doc) => doc.title), ["Plan menuiseries séjour"]);

  // Signature : page publique du moteur Nova+, code par SMS, accord explicite.
  const token = tokenOf(sent.signUrl);
  const view = ok(await visitor.post("/api/sign/view", { token }));
  assert.deepEqual([view.status, view.kind, view.title, view.subtitle], ["pending", "Plan menuiserie", "Plan menuiseries séjour", "Chantier Maison Test"]);
  assert.match(view.consentLabel, /sens d'ouverture des menuiseries/);
  ok(await visitor.post("/api/sign/code", { token }));
  const code = (await lastMessage(server, { recipient: "33612345678", category: "signature-code" })).body.match(/(\d{6})/)[1];
  assert.match((await visitor.post("/api/sign/complete", { token, accepted: false, signatureImage: PNG, code })).data.error, /Cochez/);
  const done = ok(await visitor.post("/api/sign/complete", { token, accepted: true, signatureImage: PNG, code }));
  assert.equal(done.status, "signed");
  assert.equal((await visitor.post("/api/sign/complete", { token, accepted: true, signatureImage: PNG, code })).status, 409);

  // Exemplaire signé : PDF avec certificat, envoyé au client ; la règle menuiserie est levée.
  const list = ok(await hans.get(base));
  const signed = list.documents.find((doc) => doc.id === sent.document.id);
  assert.equal(signed.status, "signed");
  assert.ok(signed.signedUrl);
  const signedPdf = await hans.get(signed.signedUrl);
  assert.equal(signedPdf.status, 200);
  const copy = await lastMessage(server, { recipient: "test@client.test", category: "signature" });
  assert.match(copy.subject, /signature enregistrée/);
  const joinery = ok(await sarah.get("/api/terrain/chantiers/ch-1/menuiserie"));
  assert.deepEqual([joinery.signed, joinery.pending, joinery.title], [true, 0, "Plan menuiseries séjour"]);
  assert.equal((await hans.post(`${base}/${sent.document.id}/relancer`, {})).status, 409);
  guest = ok(await visitor.post("/api/invite/view", { token: clientToken }));
  assert.equal(guest.signatures[0].status, "signed");
  const certificate = await fetch(`${server.base}${guest.signatures[0].signedUrl}`);
  assert.equal(Buffer.from(await certificate.arrayBuffer()).subarray(0, 4).toString(), "%PDF");

  // Preuves : jamais le lien en clair, l'audit garde l'empreinte ; le suivi du bureau est intact.
  const [{ n: clear }] = await server.app.db.query("SELECT count(*)::int AS n FROM signature_requests WHERE token_hash = $1", [token]);
  assert.equal(clear, 0);
  const [audit] = await server.app.db.query("SELECT details FROM audit_log WHERE action = 'terrain.signature.signed'");
  assert.match(audit.details.documentSha256, /^[0-9a-f]{64}$/);
  assert.deepEqual((await server.app.stateStore.get()).data, before.data, "le suivi du bureau n'est jamais réécrit");
});
