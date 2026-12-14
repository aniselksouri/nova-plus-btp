"use strict";

// Nova Prod, Prod 1 : avancement par lot sur le terrain (paliers de 25 %, photo obligatoire),
// galerie du chantier, lecture par le bureau sans écriture dans le suivi, paliers → Paiements.

const test = require("node:test");
const assert = require("node:assert/strict");
const { startTestServer, loggedInClient } = require("./helpers");

const PNG = `data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==`;
const JPEG = `data:image/jpeg;base64,${Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00, 0xff, 0xd9]).toString("base64")}`;
const FAKE_PDF = `data:application/pdf;base64,${Buffer.from("%PDF-1.4\n% devis signé\n").toString("base64")}`;
const ok = (response, status = 200) => {
  assert.equal(response.status, status, JSON.stringify(response.data));
  return response.data;
};

const STATE = {
  projects: [
    {
      id: "ch-1", name: "Maison Test", client: "M. Test", address: "Douai", status: "En cours", startDate: "2026-11-02",
      lots: [
        { id: "l1", name: "Plomberie", sale: 3000, progress: 60 },
        { id: "l2", name: "Peinture", sale: 1000, progress: 0 },
      ],
      documents: [{ id: "d1", label: "Plan cuisine", category: "Plans", files: [{ name: "plan.pdf", url: "/uploads/plan.pdf", type: "application/pdf" }] }],
      invoices: [],
    },
    { id: "ch-archive", name: "Ancien chantier", archived: true, lots: [] },
  ],
  subcontractors: [],
  suppliers: [],
};

test("terrain : avancement libre de 0 à 100 %, photo obligatoire sur le terrain, saisie bureau sans photo, droits, et le suivi n'est pas réécrit", async (t) => {
  const server = await startTestServer({ stateJson: STATE, uploads: { "plan.pdf": "%PDF-1.4 plan" } });
  t.after(() => server.close());
  const admin = (await loggedInClient(server, { email: "patron@test.fr" })).client;
  const hans = (await loggedInClient(server, { email: "hans@test.fr", role: "conducteur_travaux", name: "Hans" })).client;
  const secretaire = (await loggedInClient(server, { email: "secretariat@test.fr", role: "secretariat", name: "Sarah" })).client;
  const commerciale = (await loggedInClient(server, { email: "karim@test.fr", role: "commercial", name: "Karim" })).client;
  const before = await server.app.stateStore.get();

  // Liste : chantiers non archivés, avancement pondéré par le montant des lots (60 % × 3 000 + 0 % × 1 000).
  const { chantiers } = ok(await hans.get("/api/terrain/chantiers"));
  assert.deepEqual(chantiers.map((c) => c.id), ["ch-1"]);
  assert.equal(chantiers[0].progress, 45);
  assert.equal((await commerciale.get("/api/terrain/chantiers")).status, 403, "la commerciale n'a pas le terrain");

  const detail = ok(await hans.get("/api/terrain/chantiers/ch-1"));
  assert.deepEqual(detail.lots.map((lot) => [lot.name, lot.progress, lot.fromTerrain]), [["Plomberie", 60, false], ["Peinture", 0, false]]);
  assert.equal(detail.documents.length, 1);
  assert.equal(detail.canWrite, true);
  assert.equal(detail.lots[0].sale, undefined, "aucun montant envoyé au terrain");
  assert.equal(ok(await secretaire.get("/api/terrain/chantiers/ch-1")).canWrite, false);

  const url = "/api/terrain/chantiers/ch-1/lots/l2/avancement";
  assert.equal((await hans.post(url, { percent: 50 })).status, 400, "photo obligatoire");
  assert.equal((await hans.post(url, { percent: 30.5, photo: { dataUrl: PNG } })).status, 400, "pourcentage entier");
  assert.equal((await hans.post(url, { percent: 101, photo: { dataUrl: PNG } })).status, 400, "100 % au plus");
  assert.equal((await secretaire.post(url, { percent: 50, source: "bureau" })).status, 403, "la saisie bureau garde les mêmes droits");
  assert.equal((await secretaire.post(url, { percent: 50, photo: { dataUrl: PNG } })).status, 403, "le bureau ne saisit pas l'avancement");
  assert.equal((await hans.post(url, { percent: 50, photo: { dataUrl: "data:text/plain;base64,aGVsbG8=" } })).status, 415);
  assert.equal((await hans.post(url, { percent: 50, photo: { dataUrl: `data:image/png;base64,${Buffer.from("pas une image").toString("base64")}` } })).status, 415);
  assert.equal((await hans.post("/api/terrain/chantiers/ch-1/lots/inconnu/avancement", { percent: 50, photo: { dataUrl: PNG } })).status, 404);

  const saved = ok(await hans.post(url, { percent: 100, photo: { dataUrl: PNG }, note: "Deux couches faites" }), 201);
  assert.equal(saved.lotProgress, 100);
  assert.equal(saved.progress, 70);
  assert.equal((await hans.post(url, { percent: 100, photo: { dataUrl: PNG } })).status, 409, "déjà à 100 %");

  const after = ok(await hans.get("/api/terrain/chantiers/ch-1"));
  const peinture = after.lots.find((lot) => lot.id === "l2");
  assert.equal(peinture.progress, 100);
  assert.equal(peinture.fromTerrain, true);
  assert.deepEqual([peinture.history[0].percent, peinture.history[0].previous, peinture.history[0].note, peinture.history[0].by], [100, 0, "Deux couches faites", "Hans"]);
  const image = await fetch(server.base + peinture.history[0].photoUrl, { headers: { Cookie: hans.cookie } });
  assert.equal(image.status, 200);
  assert.equal(image.headers.get("content-type"), "image/png");
  assert.equal(after.photos.length, 1);
  assert.equal(after.photos[0].kind, "progress");

  // Le bureau reçoit la valeur terrain ; le suivi enregistré n'est pas réécrit (aucun conflit pour le bureau).
  const office = await admin.get("/api/state");
  assert.equal(office.data.projects[0].lots.find((lot) => lot.id === "l2").progress, 100);
  const stored = await server.app.stateStore.get();
  assert.equal(stored.version, before.version, "aucune écriture dans le suivi du bureau");
  assert.equal(stored.data.projects[0].lots.find((lot) => lot.id === "l2").progress, 0);

  // Galerie : photo libre, sur le chantier ou un lot.
  const photo = ok(await hans.post("/api/terrain/chantiers/ch-1/photos", { photo: { dataUrl: JPEG }, lotId: "l1", caption: "Nourrice posée", internal: true }), 201);
  assert.deepEqual([photo.lotName, photo.caption, photo.internal, photo.kind], ["Plomberie", "Nourrice posée", true, "photo"]);
  assert.equal((await secretaire.post("/api/terrain/chantiers/ch-1/photos", { photo: { dataUrl: JPEG } })).status, 403);
  assert.equal((await hans.get("/api/terrain/chantiers/ch-inconnu")).status, 404);

  // Retours HSM du 14/12 : depuis la fiche chantier, au pourcentage près et sans photo.
  const office67 = ok(await hans.post("/api/terrain/chantiers/ch-1/lots/l1/avancement", { percent: 67, source: "bureau" }), 201);
  assert.equal(office67.lotProgress, 67);
  assert.equal(office67.photoId, null);
  const plomberie = ok(await hans.get("/api/terrain/chantiers/ch-1")).lots.find((lot) => lot.id === "l1");
  assert.deepEqual([plomberie.progress, plomberie.history[0].percent, plomberie.history[0].previous, plomberie.history[0].source, plomberie.history[0].photoUrl], [67, 67, 60, "bureau", null]);
  assert.equal(ok(await hans.post("/api/terrain/chantiers/ch-1/lots/l1/avancement", { percent: 23, photo: { dataUrl: PNG } }), 201).lotProgress, 23, "terrain au pourcentage près");

  const [{ n: progressRows }] = await server.app.db.query("SELECT count(*)::int AS n FROM site_progress");
  const [{ n: photoRows }] = await server.app.db.query("SELECT count(*)::int AS n FROM site_photos");
  assert.deepEqual([progressRows, photoRows], [3, 3]);
});

test("terrain → Paiements : un palier d'avancement rend l'acompte suivant « à envoyer » pour la secrétaire", async (t) => {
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
  const projectId = signed.chantier.projectId;
  const project = ok(await admin.get("/api/state")).projects.find((p) => p.id === projectId);
  const lots = Object.fromEntries(project.lots.map((lot) => [lot.name.replace(/^.*?(Plomberie|Peinture)$/, "$1"), lot.id]));

  let payments = ok(await secretaire.get("/api/payments"));
  assert.equal(payments.totals.toInvoice, 0);
  const schedule = payments.dossiers[0].client.map((step) => [step.label, step.progressAt]);
  assert.deepEqual(schedule, [["Acompte", null], ["Situation 1", 50], ["Situation 2", 100], ["Solde réception", null]], "acompte à la signature, solde à la réception");

  // Plomberie (3/4 du montant) à 75 % : chantier à 56,3 % → la situation 1 devient à envoyer.
  ok(await hans.post(`/api/terrain/chantiers/${encodeURIComponent(projectId)}/lots/${encodeURIComponent(lots.Plomberie)}/avancement`, { percent: 75, photo: { dataUrl: PNG } }), 201);
  payments = ok(await secretaire.get("/api/payments"));
  assert.equal(payments.totals.toInvoice, 1);
  assert.deepEqual(payments.toInvoice.map((step) => [step.label, step.progressAt, step.projectId]), [["Situation 1", 50, projectId]]);
  assert.ok(payments.toInvoice[0].siteProgress > 56 && payments.toInvoice[0].siteProgress < 57);

  // Encaissée : elle sort de la liste. Tout à 100 % : la situation 2 suit ; le solde attend la réception.
  ok(await secretaire.post("/api/payments/client", { dossierId: dossier.id, stepKey: payments.toInvoice[0].key, paidOn: new Date().toISOString().slice(0, 10) }));
  for (const [name, percent] of [["Plomberie", 100], ["Peinture", 100]]) {
    ok(await hans.post(`/api/terrain/chantiers/${encodeURIComponent(projectId)}/lots/${encodeURIComponent(lots[name])}/avancement`, { percent, photo: { dataUrl: PNG } }), 201);
  }
  payments = ok(await secretaire.get("/api/payments"));
  assert.deepEqual(payments.toInvoice.map((step) => step.label), ["Situation 2"]);
});
