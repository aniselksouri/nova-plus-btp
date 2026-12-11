"use strict";

// Nova Prod : compte rendu de visite (socle Archireport). Observations attribuées aux lots, photo de la
// galerie ou nouvelle, version annotée à part (l'original n'est jamais touché), clôture → PDF figé,
// envoi au client et aux ST concernés, rien d'effacé.

const test = require("node:test");
const assert = require("node:assert/strict");
const { startTestServer, loggedInClient } = require("./helpers");

const PNG = `data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==`;
const ok = (response, status = 200) => {
  assert.equal(response.status, status, JSON.stringify(response.data));
  return response.data;
};

const STATE = {
  projects: [
    {
      id: "ch-1", name: "Maison Test", client: "M. Test", address: "Douai", status: "En cours",
      lots: [
        { id: "l1", name: "Plomberie", sale: 3000, progress: 60, laborType: "subcontractor", subcontractorId: "st-a" },
        { id: "l2", name: "Peinture", sale: 1000, progress: 0 },
      ],
      documents: [],
      invoices: [],
    },
  ],
  subcontractors: [{ id: "st-a", companyName: "Plomberie Dupont", email: "dupont@st.test", phone: "0600000000" }],
  suppliers: [],
};

test("visite : observations par lot, photo annotée à part, clôture en PDF figé, envoi, rien d'effacé", async (t) => {
  const server = await startTestServer({ stateJson: STATE });
  t.after(() => server.close());
  const hans = (await loggedInClient(server, { email: "hans@test.fr", role: "conducteur_travaux", name: "Hans" })).client;
  const secretaire = (await loggedInClient(server, { email: "secretariat@test.fr", role: "secretariat", name: "Sarah" })).client;
  const commerciale = (await loggedInClient(server, { email: "karim@test.fr", role: "commercial", name: "Karim" })).client;
  const before = await server.app.stateStore.get();
  const base = "/api/terrain/chantiers/ch-1/visites";

  // Droits : le bureau lit, seul le terrain crée ; la commerciale n'a pas le terrain.
  assert.equal((await secretaire.post(base, {})).status, 403);
  assert.equal((await commerciale.get(base)).status, 403);
  assert.equal((await hans.post("/api/terrain/chantiers/inconnu/visites", {})).status, 404);

  const visit = ok(await hans.post(base, { visitedOn: "2026-12-10", attendees: "Hans, M. Test" }), 201);
  assert.deepEqual([visit.status, visit.visitedOn, visit.attendees, visit.pdfUrl], ["draft", "2026-12-10", "Hans, M. Test", null]);
  const url = `${base}/${visit.id}`;
  ok(await hans.patch(url, { summary: "Réseaux d'eau posés, reprise peinture à prévoir." }));

  // Photo interne de la galerie : refusée (le compte rendu part au client).
  const internal = ok(await hans.post("/api/terrain/chantiers/ch-1/photos", { photo: { dataUrl: PNG }, internal: true }), 201);
  assert.equal((await hans.post(`${url}/observations`, { observation: "Fuite", photoId: internal.id })).status, 409);
  assert.equal((await hans.post(`${url}/observations`, { observation: "" })).status, 400, "observation obligatoire");
  assert.equal((await hans.post(`${url}/observations`, { observation: "x", lotId: "inconnu" })).status, 404);
  assert.equal((await secretaire.post(`${url}/observations`, { observation: "x" })).status, 403);

  // Nouvelle photo annotée : l'original rejoint la galerie, la version annotée est un fichier à part.
  const fuite = ok(await hans.post(`${url}/observations`, {
    lotId: "l1", level: "urgent", observation: "Fuite sur la nourrice, à reprendre avant fermeture des cloisons.",
    photo: { dataUrl: PNG }, annotated: { dataUrl: PNG },
    annotations: [{ type: "arrow", x1: 0.1, y1: 0.2, x2: 0.5, y2: 0.6, color: "#ff3b30" }, { type: "bogus" }, { type: "text", x1: 2, y1: -1, text: "ICI" }],
  }), 201);
  assert.equal(fuite.annotated, true);
  assert.notEqual(fuite.photoUrl, fuite.originalUrl, "l'annotation ne remplace jamais la photo d'origine");
  const [stored] = await server.app.db.query("SELECT annotations FROM site_visit_items WHERE id = $1", [fuite.id]);
  assert.deepEqual(stored.annotations.map((shape) => [shape.type, shape.x1, shape.y1]), [["arrow", 0.1, 0.2], ["text", 1, 0]]);
  const gallery = ok(await hans.get("/api/terrain/chantiers/ch-1"));
  assert.ok(gallery.photos.some((photo) => photo.id === fuite.photoId && photo.lotName === "Plomberie" && !photo.internal));

  const general = ok(await hans.post(`${url}/observations`, { observation: "Chantier propre.", level: "info" }), 201);
  const removed = ok(await hans.post(`${url}/observations`, { lotId: "l2", observation: "Erreur de saisie" }), 201);
  ok(await hans.post(`${url}/observations/${removed.id}/retirer`, {}));
  assert.equal((await hans.post(`${url}/observations/${removed.id}/retirer`, {})).status, 404, "déjà retirée");

  let detail = ok(await hans.get(url));
  assert.deepEqual(detail.items.map((item) => item.id), [fuite.id, general.id]);
  assert.deepEqual(detail.recipients.map((r) => [r.email, r.role]), [["dupont@st.test", "ST · Plomberie"]], "ST des lots observés");
  assert.equal(ok(await secretaire.get(url)).canWrite, false);
  assert.equal(ok(await hans.get(base)).visits[0].observations, 2);

  // Envoi impossible avant clôture ; clôture → PDF, visite figée.
  assert.equal((await hans.post(`${url}/envoi`, { recipients: [{ email: "dupont@st.test" }] })).status, 409);
  const closed = ok(await hans.post(`${url}/cloture`, {}));
  assert.equal(closed.status, "closed");
  const file = await fetch(server.base + closed.pdfUrl, { headers: { Cookie: hans.cookie } });
  assert.equal(file.status, 200);
  const bytes = Buffer.from(await file.arrayBuffer());
  assert.equal(bytes.subarray(0, 5).toString(), "%PDF-");
  assert.ok(bytes.length > 2000);
  assert.equal((await hans.post(`${url}/observations`, { observation: "Trop tard" })).status, 409, "visite figée");
  assert.equal((await hans.patch(url, { summary: "modif" })).status, 409);
  assert.equal((await hans.post(`${url}/cloture`, {})).status, 409);

  // Envoi (mode test : simulé et journalisé), adresses invalides écartées.
  assert.equal((await hans.post(`${url}/envoi`, { recipients: [{ email: "pas-une-adresse" }] })).status, 400);
  const sent = ok(await hans.post(`${url}/envoi`, { recipients: [{ email: "dupont@st.test", name: "Dupont" }, { email: "client@test.fr" }, { email: "DUPONT@st.test" }] }));
  assert.deepEqual(sent.results.map((r) => [r.email, r.ok]), [["dupont@st.test", true], ["client@test.fr", true]]);
  detail = ok(await hans.get(url));
  assert.equal(detail.sends.length, 2);
  assert.match(detail.sends[0].subject, /Compte rendu de visite du 10\/12\/2026/);

  // Rien d'effacé, suivi du bureau jamais réécrit.
  const [{ n: itemRows }] = await server.app.db.query("SELECT count(*)::int AS n FROM site_visit_items");
  assert.equal(itemRows, 3, "l'observation retirée est gardée");
  assert.equal((await server.app.stateStore.get()).version, before.version);
});
