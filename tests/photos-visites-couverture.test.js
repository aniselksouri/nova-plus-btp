"use strict";

// Retours HSM du 17/12 (Otar et Hans) : supprimer une visite sans rien effacer (restaurable), photo de couverture
// du chantier, plusieurs photos d'un coup (une saisie par photo, chacune rejouable sans doublon).

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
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
      lots: [{ id: "l1", name: "Plomberie", sale: 3000, progress: 0 }],
      documents: [], invoices: [],
    },
    { id: "ch-2", name: "Autre chantier", client: "Mme Autre", address: "Lille", status: "En cours", lots: [], documents: [], invoices: [] },
  ],
  subcontractors: [],
  suppliers: [],
};

test("visite supprimée : marquée, jamais effacée, cachée partout, restaurable", async (t) => {
  const server = await startTestServer({ stateJson: STATE });
  t.after(() => server.close());
  const hans = (await loggedInClient(server, { email: "hans@test.fr", role: "conducteur_travaux", name: "Hans" })).client;
  const sarah = (await loggedInClient(server, { email: "secretariat@test.fr", role: "secretariat", name: "Sarah" })).client;
  const guest = server.client();
  const base = "/api/terrain/chantiers/ch-1/visites";

  // Un brouillon vide (le « + Visite » touché par erreur) et une visite clôturée, partagée au client.
  const empty = ok(await hans.post(base, { visitedOn: "2026-12-15" }), 201);
  const real = ok(await hans.post(base, { visitedOn: "2026-12-16" }), 201);
  const obs = ok(await hans.post(`${base}/${real.id}/observations`, { observation: "Placo posé", photo: { dataUrl: PNG } }), 201);
  ok(await hans.post(`${base}/${real.id}/cloture`, {}));
  const clientLink = ok(await hans.post("/api/terrain/chantiers/ch-1/liens", { kind: "client" }), 201);
  const token = clientLink.url.split("#")[1];
  let shared = ok(await guest.post("/api/invite/view", { token }));
  assert.equal(shared.visits.length, 1);
  const pdfUrl = shared.visits[0].url;
  assert.equal((await guest.get(pdfUrl)).status, 200);
  const countBefore = (await server.app.db.query("SELECT count(*)::int AS n FROM site_visits"))[0].n;

  // Droits : le secrétariat lit mais ne supprime pas ; une visite d'un autre chantier est introuvable.
  assert.equal((await sarah.post(`${base}/${empty.id}/supprimer`, {})).status, 403);
  assert.equal((await hans.post(`/api/terrain/chantiers/ch-2/visites/${empty.id}/supprimer`, {})).status, 404);

  const removedEmpty = ok(await hans.post(`${base}/${empty.id}/supprimer`, {}));
  assert.ok(removedEmpty.removedAt);
  assert.equal(removedEmpty.removedBy, "Hans");
  assert.equal((await hans.post(`${base}/${empty.id}/supprimer`, {})).status, 409, "déjà supprimée");
  ok(await hans.post(`${base}/${real.id}/supprimer`, {}));

  // Rien n'est effacé : lignes, observation et PDF toujours là.
  assert.equal((await server.app.db.query("SELECT count(*)::int AS n FROM site_visits"))[0].n, countBefore);
  const [item] = await server.app.db.query("SELECT removed_at FROM site_visit_items WHERE id = $1", [obs.id]);
  assert.equal(item.removed_at, null, "les observations ne sont pas touchées");

  // Cachée de la liste, du compteur de la fiche et de l'espace client (liste et PDF).
  let list = ok(await hans.get(base));
  assert.deepEqual(list.visits.map((v) => v.id), []);
  assert.deepEqual(list.removed.map((v) => v.id).sort(), [empty.id, real.id].sort());
  assert.deepEqual(ok(await sarah.get(base)).removed, [], "seuls ceux qui suppriment voient la corbeille");
  assert.equal(ok(await hans.get("/api/terrain/chantiers/ch-1")).visits, 0);
  shared = ok(await guest.post("/api/invite/view", { token }));
  assert.equal(shared.visits.length, 0);
  assert.equal((await guest.get(pdfUrl)).status, 404);

  // Une visite supprimée est figée : ni modification, ni observation, ni envoi.
  const detail = ok(await hans.get(`${base}/${empty.id}`));
  assert.ok(detail.visit.removedAt);
  assert.equal((await hans.patch(`${base}/${empty.id}`, { summary: "x" })).status, 409);
  assert.equal((await hans.post(`${base}/${empty.id}/observations`, { observation: "x" })).status, 409);
  assert.equal((await hans.post(`${base}/${empty.id}/cloture`, {})).status, 409);
  assert.equal((await hans.post(`${base}/${real.id}/envoi`, { recipients: [{ email: "client@test.fr" }] })).status, 409);

  // Restauration : tout revient, y compris le PDF côté client.
  assert.equal((await sarah.post(`${base}/${real.id}/restaurer`, {})).status, 403);
  const back = ok(await hans.post(`${base}/${real.id}/restaurer`, {}));
  assert.equal(back.removedAt, null);
  assert.equal((await hans.post(`${base}/${real.id}/restaurer`, {})).status, 409, "pas supprimée");
  list = ok(await hans.get(base));
  assert.deepEqual(list.visits.map((v) => v.id), [real.id]);
  assert.equal(list.visits[0].observations, 1);
  assert.deepEqual(list.removed.map((v) => v.id), [empty.id]);
  assert.equal((await guest.get(pdfUrl)).status, 200);

  const audit = await server.app.db.query("SELECT action FROM audit_log WHERE action LIKE 'terrain.visit.re%' ORDER BY id");
  assert.deepEqual(audit.map((row) => row.action), ["terrain.visit.remove", "terrain.visit.remove", "terrain.visit.restore"]);
});

test("photo de couverture : nouvelle photo ou galerie, dernier choix qui fait foi, retrait sans effacement", async (t) => {
  const server = await startTestServer({ stateJson: STATE });
  t.after(() => server.close());
  const hans = (await loggedInClient(server, { email: "hans@test.fr", role: "conducteur_travaux", name: "Hans" })).client;
  const sarah = (await loggedInClient(server, { email: "secretariat@test.fr", role: "secretariat", name: "Sarah" })).client;
  const commerciale = (await loggedInClient(server, { email: "karim@test.fr", role: "commercial", name: "Karim" })).client;
  const before = await server.app.stateStore.get();
  const base = "/api/terrain/chantiers/ch-1";

  assert.equal(ok(await hans.get(base)).project.coverUrl, null);
  assert.deepEqual(ok(await sarah.get("/api/terrain/couvertures")).covers, {});
  assert.equal((await commerciale.get("/api/terrain/couvertures")).status, 403);

  // Prise directement depuis l'en-tête : la photo rejoint la galerie et devient la couverture.
  const facade = ok(await hans.post(`${base}/photos`, { photo: { dataUrl: PNG }, caption: "Façade", cover: true }), 201);
  let detail = ok(await hans.get(base));
  assert.equal(detail.project.coverPhotoId, facade.id);
  assert.equal(detail.project.coverUrl, facade.url);
  assert.ok(detail.photos.some((photo) => photo.id === facade.id));

  // Une photo ordinaire ne change pas la couverture.
  const other = ok(await hans.post(`${base}/photos`, { photo: { dataUrl: PNG } }), 201);
  assert.equal(ok(await hans.get(base)).project.coverPhotoId, facade.id);

  // Choix dans la galerie : droits, photo d'un autre chantier refusée.
  assert.equal((await sarah.post(`${base}/couverture`, { photoId: other.id })).status, 403);
  const elsewhere = ok(await hans.post("/api/terrain/chantiers/ch-2/photos", { photo: { dataUrl: PNG } }), 201);
  assert.equal((await hans.post(`${base}/couverture`, { photoId: elsewhere.id })).status, 404);
  assert.equal((await hans.post(`${base}/couverture`, { photoId: "abc" })).status, 404);
  const chosen = ok(await hans.post(`${base}/couverture`, { photoId: other.id }));
  assert.deepEqual(chosen, { coverUrl: other.url, coverPhotoId: other.id });

  const list = ok(await hans.get("/api/terrain/chantiers"));
  assert.equal(list.chantiers.find((c) => c.id === "ch-1").coverUrl, other.url);
  assert.equal(list.chantiers.find((c) => c.id === "ch-2").coverUrl, null);
  assert.deepEqual(ok(await sarah.get("/api/terrain/couvertures")).covers, { "ch-1": other.url });

  // Retrait : plus de couverture, aucune photo effacée, l'historique des choix est gardé.
  assert.deepEqual(ok(await hans.post(`${base}/couverture`, { photoId: null })), { coverUrl: null, coverPhotoId: null });
  detail = ok(await hans.get(base));
  assert.equal(detail.project.coverUrl, null);
  assert.deepEqual(detail.photos.map((photo) => photo.id).sort(), [facade.id, other.id].sort());
  assert.equal((await server.app.db.query("SELECT count(*)::int AS n FROM site_project_covers WHERE project_id = 'ch-1'"))[0].n, 3);
  assert.deepEqual(ok(await sarah.get("/api/terrain/couvertures")).covers, {});

  // Le suivi du bureau n'est jamais écrit.
  assert.equal((await server.app.stateStore.get()).version, before.version);
});

test("plusieurs photos d'un coup : une saisie par photo, rejouée sans doublon", async (t) => {
  const server = await startTestServer({ stateJson: STATE });
  t.after(() => server.close());
  const hans = (await loggedInClient(server, { email: "hans@test.fr", role: "conducteur_travaux", name: "Hans" })).client;
  const url = "/api/terrain/chantiers/ch-1/photos";
  const ids = Array.from({ length: 5 }, () => crypto.randomUUID());
  const sendAll = () => Promise.all(ids.map((id) => hans.post(url, { photo: { dataUrl: PNG }, lotId: "l1", room: "Cuisine", caption: "Avant pose" }, { headers: { "X-Nova-Request-Id": id } })));
  const first = await sendAll();
  first.forEach((response) => assert.equal(response.status, 201, JSON.stringify(response.data)));
  // Le téléphone rejoue la même série (réseau coupé pendant l'envoi) : rien n'est créé deux fois.
  const again = await sendAll();
  again.forEach((response, index) => assert.equal(response.data.id, first[index].data.id));
  const photos = ok(await hans.get("/api/terrain/chantiers/ch-1")).photos;
  assert.equal(photos.length, 5);
  assert.ok(photos.every((photo) => photo.lotName === "Plomberie" && photo.room === "Cuisine" && photo.caption === "Avant pose"));
});
