"use strict";

// Retour d'Otar (17/12) : « le même doc que sur les devis » pour le PV de réception. Le PV reprend les
// travaux du devis du chantier, lot par lot (lignes du devis, sans montants), avec l'état de chaque lot
// (sans réserve, ou les numéros de ses réserves). Pour un PV signé à distance, la liste est figée à
// l'envoi : le client signe exactement ce qu'il a reçu, même si le chantier est modifié entre-temps.

const fs = require("fs");
const zlib = require("zlib");
const test = require("node:test");
const assert = require("node:assert/strict");
const { startTestServer, loggedInClient } = require("./helpers");

const PNG = `data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==`;
const ok = (response, status = 200) => {
  assert.equal(response.status, status, JSON.stringify(response.data));
  return response.data;
};

// Texte d'un PDF pdfkit : flux décompressés, chaînes hexadécimales en WinAnsi (accents compris).
function pdfText(buffer) {
  const raw = buffer.toString("latin1");
  const parts = [];
  for (const match of raw.matchAll(/stream\r?\n([\s\S]*?)\r?\nendstream/g)) {
    let content;
    try {
      content = zlib.inflateSync(Buffer.from(match[1], "latin1")).toString("latin1");
    } catch {
      continue;
    }
    for (const hex of content.matchAll(/<([0-9a-fA-F]+)>/g)) parts.push(Buffer.from(hex[1], "hex").toString("latin1"));
    parts.push("\n");
  }
  return parts.join("").replace(/\u0092/g, "'");
}

async function signedPdf(server, projectId) {
  const [row] = await server.app.db.query("SELECT pdf_key FROM site_receptions WHERE project_id = $1 AND status = 'signed'", [projectId]);
  return pdfText(fs.readFileSync(server.app.fileStore.resolve(row.pdf_key)));
}

const lines = (lot, labels) => labels.map((label, index) => ({ label, lot, amount: 100 + index, confidence: 90 }));
const STATE = {
  projects: [
    {
      id: "ch-1", name: "Maison Test", client: "M. Test", address: "12 rue de Paris, Douai", status: "En cours",
      quoteFile: "devis-maison-test.pdf",
      amendments: [{ id: "av-1", fileName: "avenant-1-maison-test.pdf", amount: 500, createdAt: "2026-12-01T10:00:00Z" }],
      lots: [
        { id: "l1", name: "Plomberie", sale: 3000, progress: 100, laborType: "subcontractor", subcontractorId: "st-a", extractedLines: lines("Plomberie", ["Pose réseau PER + nourrice sanitaire", "Remplacement ballon d'eau chaude"]) },
        { id: "l2", name: "Peinture", sale: 1000, progress: 100, extractedLines: lines("Peinture", ["Préparation supports peinture", "Peinture murs et plafonds séjour"]) },
        { id: "l3", name: "Frais chantier", sale: 780, progress: 100, source: "Évacuation gravats et benne" },
        { id: "l4", name: "Remise commerciale", sale: -200, progress: 0, extractedLines: [{ label: "Geste commercial fidélité", lot: "Remise commerciale", amount: -200 }] },
      ],
      documents: [],
      invoices: [],
    },
    {
      id: "ch-2", name: "Maison Distance", client: "Mme Loin", address: "3 rue Haute, Lille", status: "En cours",
      quoteFile: "devis-maison-distance.pdf",
      lots: [
        { id: "m1", name: "Menuiserie", sale: 4000, progress: 100, extractedLines: lines("Menuiserie", ["Fourniture et pose fenêtre PVC salon"]) },
      ],
      documents: [],
      invoices: [],
    },
  ],
  subcontractors: [{ id: "st-a", companyName: "Plomberie Dupont", email: "dupont@st.test" }],
  suppliers: [],
};

test("PV de réception : travaux du devis repris lot par lot, état de chaque lot, sans montants ni remises", async (t) => {
  const server = await startTestServer({ stateJson: STATE });
  t.after(() => server.close());
  const hans = (await loggedInClient(server, { email: "hans@test.fr", role: "conducteur_travaux", name: "Hans" })).client;
  const before = await server.app.stateStore.get();
  const base = "/api/terrain/chantiers/ch-1/reception";

  ok(await hans.post(base, { attendees: "M. Test, Hans" }), 201);
  ok(await hans.post(`${base}/reserves`, { description: "Joint silicone douche à refaire", lotId: "l1", photo: { dataUrl: PNG } }), 201);
  ok(await hans.post(`${base}/reserves`, { description: "Fuite sous évier", lotId: "l1", photo: { dataUrl: PNG } }), 201);
  ok(await hans.post(`${base}/signer`, { signerName: "M. Test", accept: true, signatureImage: PNG }));

  const text = await signedPdf(server, "ch-1");
  assert.match(text, /Travaux réceptionnés/);
  assert.match(text, /devis « devis-maison-test »/);
  assert.match(text, /avenant « avenant-1-maison-test »/);
  for (const label of ["Pose réseau PER + nourrice sanitaire", "Remplacement ballon d'eau chaude", "Préparation supports peinture", "Peinture murs et plafonds séjour", "Évacuation gravats et benne"]) {
    assert.ok(text.includes(label), `ligne du devis absente du PV : ${label}`);
  }
  assert.match(text, /2 réserves/);
  assert.match(text, /n° 1, 2/);
  assert.equal((text.match(/Sans réserve/g) || []).length, 2, "Peinture et Frais chantier sans réserve");
  assert.ok(!text.includes("Remise commerciale"), "une remise n'est pas un travail réceptionné");
  assert.ok(!text.includes("Geste commercial"), "une remise n'est pas un travail réceptionné");
  assert.ok(!/3 000|1 000|€/.test(text.split("Travaux réceptionnés")[1].split("Récapitulatif des réserves")[0]), "aucun montant dans les travaux");
  assert.match(text, /Récapitulatif des réserves/);

  // Le suivi du bureau n'est jamais réécrit.
  assert.deepEqual((await server.app.stateStore.get()).data.projects, before.data.projects);
});

test("PV à distance : la liste des travaux est figée à l'envoi, le PV signé reprend celle présentée", async (t) => {
  const server = await startTestServer({ stateJson: STATE });
  t.after(() => server.close());
  const admin = (await loggedInClient(server, { email: "patron@test.fr" })).client;
  ok(await admin.put("/api/admin/company", { name: "Rénov Nord", email: "contact@renov.test", address: { line: "2 place d'Armes", postalCode: "59500", city: "Douai" } }));
  const hans = (await loggedInClient(server, { email: "hans@test.fr", role: "conducteur_travaux", name: "Hans" })).client;
  const visitor = server.client();
  const base = "/api/terrain/chantiers/ch-2/reception";

  ok(await hans.post(base, { attendees: "Mme Loin" }), 201);
  ok(await hans.post(`${base}/distance`, { signerName: "Mme Loin", email: "loin@test.fr" }), 201);

  // PDF présenté au client : il contient la liste des travaux, qui est gardée avec la demande de signature.
  const [request] = await server.app.db.query("SELECT document_file_key, evidence FROM signature_requests WHERE document_type = 'site_reception' ORDER BY created_at DESC LIMIT 1");
  assert.equal(request.evidence.works.lots[0].lines[0], "Fourniture et pose fenêtre PVC salon");
  assert.ok(request.evidence.timeline.length >= 1, "l'historique de la demande est conservé");
  const presented = pdfText(fs.readFileSync(server.app.fileStore.resolve(request.document_file_key)));
  assert.match(presented, /Fourniture et pose fenêtre PVC salon/);

  // Le bureau modifie le lot pendant l'envoi : le PV signé garde la ligne présentée.
  const current = await server.app.stateStore.get();
  const data = structuredClone(current.data);
  data.projects[1].lots[0].extractedLines[0].label = "Ligne modifiée après l'envoi";
  await server.app.stateStore.save({ data, baseVersion: current.version, user: null, source: "test" });
  assert.equal((await server.app.stateStore.get()).data.projects[1].lots[0].extractedLines[0].label, "Ligne modifiée après l'envoi");

  const link = JSON.stringify((await server.app.db.query("SELECT * FROM outbound_messages WHERE recipient = 'loin@test.fr' AND category = 'signature' ORDER BY created_at DESC LIMIT 1"))[0]);
  const token = link.match(/signer\.html#([A-Za-z0-9_-]{40,})/)[1];
  ok(await visitor.post("/api/sign/view", { token }));
  ok(await visitor.post("/api/sign/code", { token }));
  const code = (await server.app.db.query("SELECT body FROM outbound_messages WHERE recipient = 'loin@test.fr' AND category = 'signature-code' ORDER BY created_at DESC LIMIT 1"))[0].body.match(/(\d{6})/)[1];
  ok(await visitor.post("/api/sign/complete", { token, accepted: true, signatureImage: PNG, code }));

  const signed = await signedPdf(server, "ch-2");
  assert.match(signed, /Fourniture et pose fenêtre PVC salon/);
  assert.ok(!signed.includes("Ligne modifiée après l'envoi"), "le PV signé reprend la liste présentée au client");
  assert.match(signed, /Sans réserve/);
});
