"use strict";

// Nova Prod : un seul fil de messages par chantier, une audience par message (client / équipe / interne),
// photo jointe ou de la galerie, réponses, tâches « à faire », non-lus. Rien ne s'efface.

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
    { id: "ch-1", name: "Maison Test", client: "M. Test", address: "Douai", status: "En cours", lots: [{ id: "l1", name: "Plomberie", sale: 1000, progress: 0 }], documents: [], invoices: [] },
    { id: "ch-2", name: "Appartement", status: "En cours", lots: [], documents: [], invoices: [] },
  ],
  subcontractors: [],
  suppliers: [],
};

test("fil de messages : audiences, photo, réponses, tâches, non-lus, rien d'effacé", async (t) => {
  const server = await startTestServer({ stateJson: STATE });
  t.after(() => server.close());
  const hans = (await loggedInClient(server, { email: "hans@test.fr", role: "conducteur_travaux", name: "Hans" })).client;
  const sarah = (await loggedInClient(server, { email: "secretariat@test.fr", role: "secretariat", name: "Sarah" })).client;
  const commerciale = (await loggedInClient(server, { email: "karim@test.fr", role: "commercial", name: "Karim" })).client;
  const before = await server.app.stateStore.get();
  const url = "/api/terrain/chantiers/ch-1/messages";

  assert.equal((await commerciale.get(url)).status, 403, "la commerciale n'a pas le terrain");
  assert.equal((await hans.post(url, { body: "Bonjour" })).status, 400, "audience obligatoire");
  assert.equal((await hans.post(url, { audience: "public", body: "x" })).status, 400);
  assert.equal((await hans.post(url, { audience: "team", body: "  " })).status, 400, "message vide");
  assert.equal((await hans.post("/api/terrain/chantiers/inconnu/messages", { audience: "team", body: "x" })).status, 404);

  // Hans écrit à l'équipe avec une photo prise sur place : elle rejoint la galerie, visible (pas interne).
  const team = ok(await hans.post(url, { audience: "team", body: "Placo livré demain 8 h.", photo: { dataUrl: PNG } }), 201);
  assert.deepEqual([team.audience, team.author, Boolean(team.photo), team.photo.internal], ["team", "Hans", true, false]);
  // Note interne avec une nouvelle photo : la photo est interne elle aussi.
  const internal = ok(await hans.post(url, { audience: "internal", body: "Client difficile sur les délais.", photo: { dataUrl: PNG }, isTask: true }), 201);
  assert.equal(internal.photo.internal, true);
  assert.deepEqual(internal.task, { done: false, doneAt: null, doneBy: "" });

  // Une photo interne ne part jamais au client ; une réponse ne s'adresse pas à plus de monde que l'original.
  assert.equal((await hans.post(url, { audience: "client", body: "Voici", photoId: internal.photo.id })).status, 409);
  assert.equal((await hans.post(url, { audience: "client", body: "x", replyTo: internal.id })).status, 409, "réponse à une note interne = interne");
  assert.equal((await hans.post(url, { audience: "client", body: "x", replyTo: team.id })).status, 409, "pas d'équipe → client");
  assert.equal((await hans.post(url, { audience: "team", body: "x", replyTo: 999999 })).status, 404);
  assert.equal((await hans.post("/api/terrain/chantiers/ch-2/messages", { audience: "team", body: "x", replyTo: team.id })).status, 404, "pas de réponse d'un chantier à l'autre");
  assert.equal((await hans.post("/api/terrain/chantiers/ch-2/messages", { audience: "team", body: "x", photoId: team.photo.id })).status, 404, "pas de photo d'un autre chantier");

  // Sarah (bureau) : 2 non lus, répond au client et en interne.
  const { chantiers } = ok(await sarah.get("/api/terrain/chantiers"));
  assert.equal(chantiers.find((c) => c.id === "ch-1").unread, 2);
  assert.equal(ok(await sarah.get("/api/terrain/chantiers/ch-1")).messagesUnread, 2);
  const read = ok(await sarah.get(url));
  assert.deepEqual(read.messages.map((m) => m.id), [team.id, internal.id], "du plus ancien au plus récent");
  assert.deepEqual([read.unread, read.openTasks, read.canPost], [2, 1, true]);
  assert.equal(ok(await sarah.get("/api/terrain/chantiers/ch-1")).messagesUnread, 0, "lu à l'ouverture du fil");

  const client = ok(await sarah.post(url, { audience: "client", body: "Bonjour M. Test, le placo arrive demain." }), 201);
  const reply = ok(await sarah.post(url, { audience: "internal", body: "Je m'en occupe.", replyTo: internal.id }), 201);
  assert.deepEqual([reply.replyTo.id, reply.replyTo.author, reply.replyTo.hasPhoto], [internal.id, "Hans", true]);
  const onPhoto = ok(await sarah.post(url, { audience: "team", body: "Belle pose.", photoId: team.photo.id, replyTo: team.id }), 201);
  assert.equal(onPhoto.photo.id, team.photo.id, "commentaire sur une photo de la galerie");
  assert.equal(ok(await hans.get("/api/terrain/chantiers/ch-1")).messagesUnread, 3, "Hans ne compte pas ses propres messages");

  // Tâche : cochée par Sarah, puis rouverte. Seuls les messages « à faire » se cochent.
  const done = ok(await sarah.post(`${url}/${internal.id}/tache`, { done: true }));
  assert.deepEqual([done.task.done, done.task.doneBy], [true, "Sarah"]);
  assert.equal(ok(await hans.get(url)).openTasks, 0);
  assert.equal(ok(await hans.post(`${url}/${internal.id}/tache`, { done: false })).task.done, false);
  assert.equal((await hans.post(`${url}/${client.id}/tache`, { done: true })).status, 404, "pas une tâche");
  assert.equal((await commerciale.post(`${url}/${internal.id}/tache`, { done: true })).status, 403);

  // Rien d'effacé, suivi du bureau jamais réécrit.
  const [{ n }] = await server.app.db.query("SELECT count(*)::int AS n FROM site_messages");
  assert.equal(n, 5);
  assert.equal((await server.app.stateStore.get()).version, before.version);
});
