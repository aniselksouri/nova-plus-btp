"use strict";

// Signature électronique intégrée (lien + code SMS), envois Brevo, relances automatiques,
// avenant client → avenant ST (§ 7), contrats à signer sur les cartes chantier (§ 3.1).

const test = require("node:test");
const assert = require("node:assert/strict");
const { startTestServer, loggedInClient } = require("./helpers");
const { createMessaging, normalizePhone, maskPhone } = require("../lib/messaging");

const FAKE_PDF = { name: "f.pdf", type: "application/pdf", dataUrl: `data:application/pdf;base64,${Buffer.from("%PDF-1.4\n% test\n").toString("base64")}` };
const SIGNATURE = `data:image/png;base64,${Buffer.from("89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c636060606000000005000162d0b5a40000000049454e44ae426082", "hex").toString("base64")}`;
const ok = (response, status = 200) => {
  assert.equal(response.status, status, JSON.stringify(response.data));
  return response.data;
};
const day = (n) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);

async function lastMessage(server, { recipient, category }) {
  const [row] = await server.app.db.query("SELECT * FROM outbound_messages WHERE recipient = $1 AND category = $2 ORDER BY created_at DESC LIMIT 1", [recipient, category]);
  return row;
}
const tokenOf = (message) => message.body.match(/signer\.html#([A-Za-z0-9_-]+)/)[1];
const codeOf = (message) => message.body.match(/(\d{6})/)[1];

async function setup(server) {
  const admin = (await loggedInClient(server, { email: "patron@test.fr" })).client;
  ok(await admin.put("/api/admin/company", { name: "Rénov Nord", legalForm: "SAS", capital: "10 000 €", siret: "98765432100019", rcsCity: "Douai", representative: "Otto Martin, président", email: "contact@renov.test", address: { line: "2 place d'Armes", postalCode: "59500", city: "Douai" } }));
  const { dossier } = ok(await admin.post("/api/dossiers", { clientName: "M. ROUX", clientEmail: "roux@client.test", clientPhone: "06 12 34 56 78", siteAddress: "3 rue Neuve, 59500 Douai" }));
  const { quote } = ok(await admin.post(`/api/dossiers/${dossier.id}/quotes`, { executionDelay: "3 semaines" }));
  const line = { lotName: "Plâtrerie", label: "Cloisons", unit: "m²", quantity: 100, mode: "labor", stScope: "labor", laborCost: 50, laborCostSource: "manual", laborMargin: 50, vatRate: 20, forced: true };
  ok(await admin.put(`/api/quotes/${quote.id}`, { lines: [line], workStartOn: day(-30) }));
  return { admin, dossier, quote, line };
}

test("signature à distance d'un devis : lien par e-mail, code par SMS, preuves, PDF signé", async (t) => {
  const server = await startTestServer({ stateJson: { projects: [], subcontractors: [], suppliers: [], library: [] } });
  t.after(() => server.close());
  const { admin, quote } = await setup(server);

  const sent = ok(await admin.post(`/api/quotes/${quote.id}/esign`, {}));
  assert.equal(sent.quote.status, "sent");
  assert.equal(sent.request.status, "pending");
  assert.equal(sent.request.channel, "sms");
  const mail = await lastMessage(server, { recipient: "roux@client.test", category: "signature" });
  assert.equal(mail.status, "simulated", "sans clé Brevo hors production : rien ne part, tout est journalisé");
  assert.match(mail.subject, /Devis n° .* à signer/);
  const token = tokenOf(mail);
  assert.equal((await server.app.db.query("SELECT count(*)::int AS n FROM signature_requests WHERE token_hash = $1", [token]))[0].n, 0, "le lien n'est jamais stocké en clair");

  // Page publique, sans compte.
  const visitor = server.client();
  assert.equal((await visitor.post("/api/sign/view", { token: "x".repeat(43) })).status, 404);
  const view = ok(await visitor.post("/api/sign/view", { token }));
  assert.equal(view.status, "pending");
  assert.match(view.amount, /^12\s000,00\s€ TTC$/);
  assert.equal(view.sentTo, "06 •• •• •• 78");
  const pdf = await fetch(`${server.base}/api/sign/document/${token}`);
  assert.equal(pdf.headers.get("content-type"), "application/pdf");
  assert.equal(Buffer.from(await pdf.arrayBuffer()).subarray(0, 4).toString(), "%PDF");

  // Code : envoi, anti-rafale, vérification.
  assert.match((await visitor.post("/api/sign/complete", { token, accepted: true, signatureImage: SIGNATURE, code: "000000" })).data.error, /Demandez d'abord/);
  ok(await visitor.post("/api/sign/code", { token }));
  assert.equal((await visitor.post("/api/sign/code", { token })).status, 429);
  const sms = await lastMessage(server, { recipient: "33612345678", category: "signature-code" });
  const code = codeOf(sms);
  assert.match((await visitor.post("/api/sign/complete", { token, accepted: false, signatureImage: SIGNATURE, code })).data.error, /Cochez/);
  const wrong = code === "111111" ? "222222" : "111111";
  assert.match((await visitor.post("/api/sign/complete", { token, accepted: true, signatureImage: SIGNATURE, code: wrong })).data.error, /4 essais/);
  const done = ok(await visitor.post("/api/sign/complete", { token, accepted: true, signatureImage: SIGNATURE, code }));
  assert.equal(done.status, "signed");

  // Devis signé avec la preuve à distance ; copie au client ; lien désormais inactif.
  const signed = ok(await admin.get(`/api/quotes/${quote.id}`)).quote;
  assert.equal(signed.status, "signed");
  assert.equal(signed.signature.method, "remote");
  assert.equal(signed.signature.remote.otpChannel, "sms");
  assert.equal(signed.signatureRequest.status, "signed");
  assert.deepEqual(signed.events.map((e) => e.event).filter((e) => e !== "sent"), ["opened", "signed"]);
  const [request] = await server.app.db.query("SELECT * FROM signature_requests WHERE document_id = $1", [quote.id]);
  assert.deepEqual(request.evidence.timeline.map((e) => e.event), ["sent", "viewed", "code_sent", "signed"]);
  assert.equal(request.otp_hash, null, "code consommé");
  assert.equal(signed.signature.documentSha256, request.document_sha256, "le certificat cite l'empreinte du PDF présenté");
  const copy = await lastMessage(server, { recipient: "roux@client.test", category: "signature" });
  assert.match(copy.subject, /signature enregistrée/);
  assert.equal(ok(await visitor.post("/api/sign/view", { token })).status, "signed");
  assert.equal((await visitor.post("/api/sign/complete", { token, accepted: true, signatureImage: SIGNATURE, code })).status, 409);
});

test("signature à distance : nouveau lien = ancien annulé ; 5 erreurs de code = lien bloqué", async (t) => {
  const server = await startTestServer({ stateJson: { projects: [], subcontractors: [], suppliers: [], library: [] } });
  t.after(() => server.close());
  const { admin, quote } = await setup(server);
  ok(await admin.post(`/api/quotes/${quote.id}/esign`, {}));
  const first = tokenOf(await lastMessage(server, { recipient: "roux@client.test", category: "signature" }));
  ok(await admin.post(`/api/quotes/${quote.id}/esign`, { email: "autre@client.test", phone: "" }));
  const second = tokenOf(await lastMessage(server, { recipient: "autre@client.test", category: "signature" }));
  const visitor = server.client();
  assert.equal(ok(await visitor.post("/api/sign/view", { token: first })).status, "cancelled");
  const view = ok(await visitor.post("/api/sign/view", { token: second }));
  assert.equal(view.channel, "email", "sans mobile, le code part par e-mail");
  ok(await visitor.post("/api/sign/code", { token: second }));
  const codeMail = await lastMessage(server, { recipient: "autre@client.test", category: "signature-code" });
  const code = codeOf(codeMail);
  const wrong = code === "111111" ? "222222" : "111111";
  for (let i = 0; i < 4; i += 1) assert.equal((await visitor.post("/api/sign/complete", { token: second, accepted: true, signatureImage: SIGNATURE, code: wrong })).status, 400);
  assert.equal((await visitor.post("/api/sign/complete", { token: second, accepted: true, signatureImage: SIGNATURE, code: wrong })).status, 423);
  assert.equal((await visitor.post("/api/sign/complete", { token: second, accepted: true, signatureImage: SIGNATURE, code })).status, 409, "bloqué même avec le bon code");
  assert.equal(ok(await admin.get(`/api/quotes/${quote.id}`)).quote.status, "sent");
});

test("contrat ST : signature à distance du ST, contre-signature du patron, annexe 1 du client ; avenants ST (§ 7)", async (t) => {
  const server = await startTestServer({ stateJson: { projects: [], subcontractors: [], suppliers: [], library: [] } });
  t.after(() => server.close());
  const { admin, quote, line } = await setup(server);
  const compta = (await loggedInClient(server, { email: "compta@test.fr", role: "comptabilite", name: "Nadia" })).client;
  ok(await admin.put(`/api/quotes/${quote.id}`, { schedule: [{ label: "Acompte", percent: 30 }, { label: "Situation", percent: 40 }, { label: "Solde", percent: 30 }] }));
  ok(await admin.post(`/api/quotes/${quote.id}/sign`, { force: true, method: "upload", file: FAKE_PDF }));
  const st = ok(await admin.post("/api/st", { name: "Plâtres du Nord", lots: ["Plâtrerie"], siret: "12345678900011", address: "1 rue A, Lille", legalForm: "SARL", representative: "Paul Durand, gérant", email: "paul@platres.test", phone: "07 11 22 33 44" })).subcontractor;
  for (const doc of [{ kind: "decennale", expiresOn: "2099-12-31", insurer: "X", policyNumber: "1" }, { kind: "rc_pro", expiresOn: "2099-12-31" }, { kind: "urssaf" }, { kind: "kbis" }]) ok(await admin.post(`/api/st/${st.id}/documents`, doc));
  const q = ok(await admin.post(`/api/quotes/${quote.id}/assignments`, { lots: ["Plâtrerie"], subcontractorId: st.id, scope: "labor", price: 4000 })).quote;
  const contractId = q.stAssignments[0].contractId;
  ok(await admin.put(`/api/contracts/${contractId}`, { endsOn: day(10) }));
  assert.deepEqual(ok(await admin.get("/api/contracts/to-sign")).contracts.map((c) => c.statusLabel), ["à envoyer"]);

  // Envoi pour signature depuis le brouillon : la fiche est figée, le ST reçoit le lien.
  let contract = ok(await admin.post(`/api/contracts/${contractId}/esign`, {})).contract;
  assert.equal(contract.status, "sent");
  assert.equal(contract.signatureRequest.status, "pending");
  const token = tokenOf(await lastMessage(server, { recipient: "paul@platres.test", category: "signature" }));
  const visitor = server.client();
  const view = ok(await visitor.post("/api/sign/view", { token }));
  assert.match(view.title, /Contrat de sous-traitance/);
  assert.match(view.amount, /^4\s000,00\s€ HT$/);
  ok(await visitor.post("/api/sign/code", { token }));
  const code = codeOf(await lastMessage(server, { recipient: "33711223344", category: "signature-code" }));
  ok(await visitor.post("/api/sign/complete", { token, accepted: true, signatureImage: SIGNATURE, code }));
  contract = ok(await admin.get(`/api/contracts/${contractId}`)).contract;
  assert.equal(contract.status, "sent");
  assert.equal(contract.statusLabel, "Signé par le ST · à contresigner");
  assert.equal(contract.stSignature.signerName, "Paul Durand");
  assert.ok(await lastMessage(server, { recipient: "contact@renov.test", category: "signature" }), "le patron est prévenu");
  assert.deepEqual(ok(await admin.get("/api/contracts/to-sign")).contracts.map((c) => c.statusLabel), ["à contresigner"]);
  assert.ok(ok(await admin.get("/api/payments")).dossiers[0].st[0].blocked.includes("Contrat non signé"));

  // Contre-signature : le patron seul ; le ST reçoit l'exemplaire définitif.
  assert.equal((await compta.post(`/api/contracts/${contractId}/countersign`, { signatureImage: SIGNATURE })).status, 403);
  contract = ok(await admin.post(`/api/contracts/${contractId}/countersign`, { signatureImage: SIGNATURE })).contract;
  assert.equal(contract.status, "signed");
  assert.ok(contract.signedUrl);
  const finalPdf = await admin.get(contract.signedUrl);
  assert.equal(finalPdf.status, 200);
  assert.match((await lastMessage(server, { recipient: "paul@platres.test", category: "signature" })).subject, /signé/);
  assert.deepEqual(ok(await admin.get("/api/contracts/to-sign")).contracts, []);

  // Annexe 1 : acceptation du ST par le client.
  ok(await admin.post(`/api/contracts/${contractId}/acceptance-esign`, {}));
  const acceptToken = tokenOf(await lastMessage(server, { recipient: "roux@client.test", category: "signature" }));
  assert.match(ok(await visitor.post("/api/sign/view", { token: acceptToken })).consentLabel, /J'accepte l'entreprise Plâtres du Nord/);
  ok(await visitor.post("/api/sign/code", { token: acceptToken }));
  const acceptCode = codeOf(await lastMessage(server, { recipient: "33612345678", category: "signature-code" }));
  ok(await visitor.post("/api/sign/complete", { token: acceptToken, accepted: true, signatureImage: SIGNATURE, code: acceptCode }));
  contract = ok(await admin.get(`/api/contracts/${contractId}`)).contract;
  assert.ok(contract.clientAcceptedAt);
  assert.ok(contract.clientAcceptanceUrl);

  // Avenant client en plus-value sur le lot confié → proposition d'avenant ST au coût des lignes.
  const plus = ok(await admin.post(`/api/quotes/${quote.id}/amendment`, { title: "Cloisons en plus" })).quote;
  ok(await admin.put(`/api/quotes/${plus.id}`, { lines: [{ ...line, quantity: 20 }] }));
  ok(await admin.post(`/api/quotes/${plus.id}/sign`, { force: true, method: "upload", file: FAKE_PDF }));
  let amendment = ok(await admin.get(`/api/quotes/${plus.id}`)).quote;
  assert.equal(amendment.stAmendmentProposals.length, 1);
  const proposal = amendment.stAmendmentProposals[0];
  assert.deepEqual([proposal.parentNumber, proposal.subcontractorName, proposal.lots, proposal.suggestedPrice, proposal.minus], [contract.number, "Plâtres du Nord", ["Plâtrerie"], 1000, false]);
  amendment = ok(await admin.post(`/api/quotes/${plus.id}/assignments`, { lots: proposal.lots, subcontractorId: st.id, scope: "labor", price: 1000, parentContractId: proposal.parentContractId })).quote;
  assert.equal(amendment.stAmendmentProposals.length, 0, "proposition traitée");
  const plusContract = ok(await admin.get(`/api/contracts/${amendment.stAssignments[0].contractId}`)).contract;
  assert.equal(plusContract.number, `${contract.number}-A1`);
  assert.equal(plusContract.isAmendment, true);
  assert.equal(plusContract.parentPrice, 4000);
  assert.deepEqual(plusContract.missing, [], "dates reprises du contrat initial");
  assert.deepEqual(plusContract.fiche.E.map((step) => step.amount), [300, 300, 300, 100]);
  const amendmentPdf = await admin.get(`/api/contracts/${plusContract.id}/pdf`);
  assert.equal(amendmentPdf.status, 200);

  // Avenant en moins-value : déduit des dernières échéances non payées du contrat initial, une fois signé.
  const minus = ok(await admin.post(`/api/quotes/${quote.id}/amendment`, { title: "Cloisons retirées" })).quote;
  ok(await admin.put(`/api/quotes/${minus.id}`, { lines: [{ ...line, quantity: -10 }] }));
  ok(await admin.post(`/api/quotes/${minus.id}/sign`, { force: true, method: "upload", file: FAKE_PDF }));
  const minusProposal = ok(await admin.get(`/api/quotes/${minus.id}`)).quote.stAmendmentProposals[0];
  assert.deepEqual([minusProposal.suggestedPrice, minusProposal.minus], [-500, true]);
  assert.equal((await admin.post(`/api/quotes/${minus.id}/assignments`, { lots: ["Plâtrerie"], subcontractorId: st.id, scope: "labor", price: -500 })).status, 400, "montant négatif : seulement en avenant");
  const minusQuote = ok(await admin.post(`/api/quotes/${minus.id}/assignments`, { lots: ["Plâtrerie"], subcontractorId: st.id, scope: "labor", price: -500, parentContractId: minusProposal.parentContractId, reason: "Moins-value au coût du ST" })).quote;
  const minusId = minusQuote.stAssignments[0].contractId;
  const minusContract = ok(await admin.get(`/api/contracts/${minusId}`)).contract;
  assert.equal(minusContract.number, `${contract.number}-A2`);
  assert.equal(minusContract.parentPrice, 5000);
  assert.deepEqual(minusContract.fiche.E, []);
  ok(await admin.post(`/api/contracts/${minusId}/sent`));
  ok(await admin.post(`/api/contracts/${minusId}/signed`, { file: FAKE_PDF }));
  const steps = ok(await admin.get("/api/payments")).dossiers[0].st.filter((step) => step.contractId === contractId);
  assert.deepEqual(steps.map((step) => step.amount), [1200, 1200, 1100, 0], "500 € déduits : solde (400) puis acompte 3 (100)");
  assert.deepEqual(steps.map((step) => step.deducted), [0, 0, 100, 400]);
  assert.equal(steps[3].status === "blocked" && steps[3].blocked.some((reason) => /PV/.test(reason)), true);
  assert.equal((await admin.post(`/api/contracts/${plusContract.id}/completion`, { visitOn: day(0), file: FAKE_PDF })).status, 409, "le PV se fait sur le contrat initial");

  // Sauvegarde : contrats ST, avenants (références en boucle), attributions, signatures, paiements inclus ;
  // restauration réelle à l'identique.
  const db = server.app.db;
  const snapshot = async () => ({
    contracts: await db.query("SELECT id, number, parent_contract_id, status FROM st_contracts ORDER BY number"),
    assignments: await db.query("SELECT id, parent_contract_id, status FROM st_assignments ORDER BY id"),
    counts: Object.fromEntries(await Promise.all(["payments", "signature_requests", "outbound_messages"].map(async (table) => [table, (await db.query(`SELECT count(*)::int AS n FROM ${table}`))[0].n]))),
  });
  const original = await snapshot();
  assert.ok(original.contracts.some((row) => row.parent_contract_id), "des avenants référencent le contrat initial");
  const backup = await server.app.backups.create({ kind: "manuel" });
  const tested = await server.app.backups.restoreTest(backup.name);
  assert.equal(tested.ok, true, JSON.stringify(tested));
  for (const table of ["st_contracts", "st_assignments"]) assert.ok(tested.tables[table].expected >= 3 && tested.tables[table].ok, table);
  await server.app.backups.restore(backup.name);
  assert.deepEqual(await snapshot(), original);

  // Une sauvegarde d'avant ces tables ne peut pas les vider.
  const fs = require("node:fs");
  const os = require("node:os");
  const path = require("node:path");
  const zlib = require("node:zlib");
  const old = server.app.backups.read(backup.name);
  const addedTables = ["st_assignments", "st_contracts", "payments", "outbound_messages", "reminders", "signature_requests", "job_runs", "site_photos", "site_progress", "site_schedule", "site_schedule_history"];
  for (const table of addedTables) {
    delete old.tables[table];
    delete old.counts[table];
  }
  const oldPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "nova-old-")), "nova-manuel-2026-01-01T00-00-00Z.json.gz");
  fs.writeFileSync(oldPath, zlib.gzipSync(JSON.stringify(old)));
  const oldTest = await server.app.backups.restoreTest(oldPath);
  assert.equal(oldTest.ok, false);
  assert.deepEqual(oldTest.missingTables.map((item) => item.table).filter((table) => ["st_assignments", "st_contracts"].includes(table)), ["st_assignments", "st_contracts"]);
  await assert.rejects(server.app.backups.restore(oldPath), (error) => error.status === 409 && /trop ancienne/.test(error.message));
  assert.deepEqual(await snapshot(), original, "rien n'a bougé");
});

test("relances automatiques : paiement client J+10 et documents ST, jamais deux fois", async (t) => {
  const server = await startTestServer({ stateJson: { projects: [], subcontractors: [], suppliers: [], library: [] } });
  t.after(() => server.close());
  const { admin, quote } = await setup(server);
  ok(await admin.post(`/api/quotes/${quote.id}/sign`, { force: true, method: "upload", file: FAKE_PDF }));
  // Facture d'acompte envoyée il y a 12 jours (module chantier) et pas encore payée.
  const state = await admin.get("/api/state");
  const data = state.data;
  data.projects[0].invoices[0] = { ...data.projects[0].invoices[0], status: "done", date: day(-12) };
  ok(await admin.put("/api/state", data, { headers: { "X-Nova-State-Version": state.headers.get("x-nova-state-version") } }));
  // ST engagé avec une attestation URSSAF périmée.
  const st = ok(await admin.post("/api/st", { name: "Élec Plus", lots: ["Plâtrerie"], siret: "12345678900011", address: "1 rue A", legalForm: "SARL", representative: "Jean, gérant", email: "jean@elec.test" })).subcontractor;
  for (const doc of [{ kind: "decennale", expiresOn: "2099-12-31", insurer: "X", policyNumber: "1" }, { kind: "rc_pro", expiresOn: "2099-12-31" }, { kind: "urssaf", issuedOn: day(-200) }, { kind: "kbis" }]) ok(await admin.post(`/api/st/${st.id}/documents`, doc));
  ok(await admin.post(`/api/quotes/${quote.id}/assignments`, { lots: ["Plâtrerie"], subcontractorId: st.id, scope: "labor", price: 4000 }));

  // Désactivées par défaut.
  let overview = ok(await admin.get("/api/reminders"));
  assert.deepEqual(overview.settings, { clientPayments: false, stDocuments: false, stSite: false });
  assert.equal(overview.messaging.mode, "test");
  assert.deepEqual(overview.pending.map((item) => item.kind).sort(), ["client_payment", "st_document"]);
  assert.equal(ok(await admin.post("/api/reminders/run")).sent, 0);

  ok(await admin.put("/api/admin/company", { reminders: { clientPayments: true, stDocuments: true } }));
  const run = ok(await admin.post("/api/reminders/run"));
  assert.equal(run.sent, 2);
  const relance = await lastMessage(server, { recipient: "roux@client.test", category: "relance-paiement" });
  assert.match(relance.subject, /Relance de paiement/);
  assert.match(relance.body, /reste impayée/);
  const docs = await lastMessage(server, { recipient: "jean@elec.test", category: "relance-documents-st" });
  assert.match(docs.body, /Attestation de vigilance URSSAF : expirée/);
  assert.equal(ok(await admin.post("/api/reminders/run")).sent, 0, "jamais deux fois la même relance");
  overview = ok(await admin.get("/api/reminders"));
  assert.equal(overview.pending.length, 0);
  assert.equal(overview.history.length, 2);

  // Demande manuelle depuis la page Conformité ; date de la dernière demande visible.
  ok(await admin.post(`/api/st/${st.id}/request-documents`));
  const compliance = ok(await admin.get("/api/compliance/st"));
  assert.ok(compliance.alerts.find((alert) => alert.subcontractorId === st.id).lastRequestedAt);
  // Journal des envois : administrateur seulement.
  const compta = (await loggedInClient(server, { email: "compta@test.fr", role: "comptabilite", name: "Nadia" })).client;
  assert.equal((await compta.get("/api/messages")).status, 403);
  assert.equal((await compta.post("/api/reminders/run")).status, 403);
  assert.ok(ok(await admin.get("/api/messages")).messages.length >= 3);
});

test("Brevo : format des appels, numéros, mode désactivé en production sans clé", async () => {
  assert.equal(normalizePhone("06 12 34 56 78"), "33612345678");
  assert.equal(normalizePhone("+32 470 12 34 56"), "32470123456");
  assert.equal(normalizePhone("abc"), "");
  assert.equal(maskPhone("0612345678"), "06 •• •• •• 78");
  const rows = [];
  const db = { query: async (sql, params) => (sql.startsWith("INSERT") ? (rows.push(params), [{ id: "m1", status: params[8] }]) : []) };
  const company = { get: async () => ({ name: "Rénov Nord", email: "contact@renov.test" }) };

  const off = createMessaging(db, { env: {}, production: true, company });
  assert.equal(off.mode, "off");
  await assert.rejects(off.sendEmail({ to: "a@b.fr", subject: "x" }), /non configuré/);

  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, headers: options.headers, body: JSON.parse(options.body) });
    return { status: 201, json: async () => ({ messageId: url.includes("sms") ? 1511882900176220 : "<abc@relay>" }) };
  };
  const live = createMessaging(db, { env: { BREVO_API_KEY: "cle", BREVO_SENDER_EMAIL: "devis@renov.test" }, company, fetchImpl });
  assert.equal(live.mode, "live");
  await live.sendEmail({ to: "client@test.fr", toName: "M. Roux", subject: "Devis", paragraphs: ["Bonjour"], button: { label: "Signer", url: "https://x/signer.html#t" } });
  await live.sendSms({ to: "06 12 34 56 78", content: "Rénov Nord : votre code est 123456.", logContent: "code ••••••" });
  assert.equal(calls[0].url, "https://api.brevo.com/v3/smtp/email");
  assert.equal(calls[0].headers["api-key"], "cle");
  assert.deepEqual(calls[0].body.sender, { name: "Rénov Nord", email: "devis@renov.test" });
  assert.deepEqual(calls[0].body.replyTo, { email: "contact@renov.test", name: "Rénov Nord" });
  assert.match(calls[0].body.htmlContent, /href="https:\/\/x\/signer.html#t"/);
  assert.equal(calls[1].url, "https://api.brevo.com/v3/transactionalSMS/send");
  assert.deepEqual([calls[1].body.recipient, calls[1].body.sender, calls[1].body.type], ["33612345678", "RenovNord", "transactional"]);
  assert.equal(rows[1][4], "code ••••••", "le code n'est pas conservé dans le journal");

  const failing = createMessaging(db, { env: { BREVO_API_KEY: "cle", BREVO_SENDER_EMAIL: "devis@renov.test" }, company, logger: { error() {} }, fetchImpl: async () => ({ status: 400, json: async () => ({ code: "invalid_parameter", message: "sender invalide" }) }) });
  await assert.rejects(failing.sendEmail({ to: "client@test.fr", subject: "x" }), /sender invalide/);
  const soft = await failing.sendEmail({ to: "client@test.fr", subject: "x" }, { throwOnError: false });
  assert.equal(soft.failed, true);
});
