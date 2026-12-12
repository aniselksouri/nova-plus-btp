"use strict";

// Nova Prod — mode hors connexion : une saisie renvoyée avec le même identifiant (réseau coupé pendant l'envoi,
// file d'attente rejouée) n'est jamais enregistrée deux fois ; une saisie refusée peut être renvoyée ;
// l'identifiant d'un autre utilisateur ou d'une autre action est refusé. Le suivi du bureau n'est pas réécrit.

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { startTestServer, loggedInClient } = require("./helpers");

const PNG = `data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==`;
const STATE = {
  projects: [{ id: "ch-1", name: "Maison Test", client: "M. Test", status: "En cours", lots: [{ id: "l1", name: "Plomberie", sale: 3000, progress: 0 }], documents: [], invoices: [] }],
  subcontractors: [],
  suppliers: [],
};
const count = async (server, table) => (await server.app.db.query(`SELECT count(*)::int AS n FROM ${table}`))[0].n;

test("hors connexion : renvoi sans doublon, reprise après refus, identifiant réservé à son auteur", async (t) => {
  const server = await startTestServer({ stateJson: STATE });
  t.after(() => server.close());
  const hans = (await loggedInClient(server, { email: "hans@test.fr", role: "conducteur_travaux", name: "Hans" })).client;
  const paul = (await loggedInClient(server, { email: "paul@test.fr", role: "conducteur_travaux", name: "Paul" })).client;
  const before = await server.app.stateStore.get();
  const base = "/api/terrain/chantiers/ch-1";
  const withId = (id, extra = {}) => ({ headers: { "X-Nova-Request-Id": id, "X-Nova-Captured-At": new Date(Date.now() - 3600 * 1000).toISOString(), ...extra } });

  // Photo envoyée deux fois avec le même identifiant : une seule en base, même réponse rendue.
  const photoId = crypto.randomUUID();
  const first = await hans.post(`${base}/photos`, { photo: { dataUrl: PNG }, caption: "Cave" }, withId(photoId));
  assert.equal(first.status, 201, JSON.stringify(first.data));
  const again = await hans.post(`${base}/photos`, { photo: { dataUrl: PNG }, caption: "Cave" }, withId(photoId));
  assert.equal(again.status, 201);
  assert.equal(again.headers.get("x-nova-replay"), "1");
  assert.deepEqual(again.data, first.data);
  assert.equal(await count(server, "site_photos"), 1);

  // Avancement et message rejoués : rien en double.
  const progressId = crypto.randomUUID();
  for (let i = 0; i < 3; i += 1) {
    const sent = await hans.post(`${base}/lots/l1/avancement`, { percent: 25, photo: { dataUrl: PNG } }, withId(progressId));
    assert.ok(sent.status < 300, JSON.stringify(sent.data));
  }
  assert.equal(await count(server, "site_progress"), 1);
  const messageId = crypto.randomUUID();
  for (let i = 0; i < 2; i += 1) assert.ok((await hans.post(`${base}/messages`, { audience: "internal", body: "Compteur coupé" }, withId(messageId))).status < 300);
  assert.equal(await count(server, "site_messages"), 1);

  // Visite créée hors connexion puis observation rattachée : la réponse rejouée donne le même identifiant.
  const visitId = crypto.randomUUID();
  const visit = await hans.post(`${base}/visites`, {}, withId(visitId));
  const visitAgain = await hans.post(`${base}/visites`, {}, withId(visitId));
  assert.equal(visitAgain.data.id, visit.data.id);
  assert.equal(await count(server, "site_visits"), 1);

  // Saisie refusée (photo absente) : rien n'est créé, puis la même saisie corrigée passe avec le même identifiant.
  const refusedId = crypto.randomUUID();
  assert.equal((await hans.post(`${base}/lots/l1/avancement`, { percent: 50 }, withId(refusedId))).status, 400);
  const retried = await hans.post(`${base}/lots/l1/avancement`, { percent: 50, photo: { dataUrl: PNG } }, withId(refusedId));
  assert.ok(retried.status < 300, JSON.stringify(retried.data));
  assert.equal(await count(server, "site_progress"), 2);

  // L'identifiant d'un autre, ou réutilisé pour une autre action : refusé, rien de créé.
  assert.equal((await paul.post(`${base}/photos`, { photo: { dataUrl: PNG } }, withId(photoId))).status, 409);
  assert.equal((await hans.post(`${base}/messages`, { audience: "internal", body: "Autre" }, withId(photoId))).status, 409);
  assert.equal((await hans.post(`${base}/photos`, { photo: { dataUrl: PNG } }, withId("pas-un-uuid"))).status, 400);
  assert.equal(await count(server, "site_photos"), 3, "photo + 2 photos d'avancement");

  // Sans identifiant : comportement inchangé.
  assert.equal((await hans.post(`${base}/photos`, { photo: { dataUrl: PNG } })).status, 201);
  assert.equal(await count(server, "site_photos"), 4);

  // Journal : statuts et heure de saisie sur le téléphone gardés, aucune ligne effacée.
  const rows = await server.app.db.query("SELECT status, captured_at, attempts FROM site_offline_requests ORDER BY created_at");
  assert.equal(rows.length, 5);
  assert.ok(rows.every((row) => row.status === "done" && row.captured_at), JSON.stringify(rows));
  assert.equal(rows.find((row) => row.attempts === 2) !== undefined, true, "la saisie refusée a été reprise");

  assert.deepEqual(await server.app.stateStore.get(), before, "le suivi du bureau n'est jamais réécrit");
});
