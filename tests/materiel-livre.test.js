"use strict";

// Cahier Nova Prod : « matériel livré ? » côté terrain. Le chargé de projet voit le matériel de chaque lot
// (suivi de commandes du bureau) et note « reçu sur le chantier ». Le suivi du bureau n'est jamais réécrit,
// la réception terrain se corrige par une annulation avec motif (rien n'est effacé), et le planning
// cesse d'alerter pour un matériel reçu sur le chantier.

const test = require("node:test");
const assert = require("node:assert/strict");
const { startTestServer, loggedInClient } = require("./helpers");

const PNG = `data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==`;
const day = (n) => new Date(Date.now() + n * 86400000).toLocaleDateString("sv-SE", { timeZone: "Europe/Paris" });
const ok = (response, status = 200) => {
  assert.equal(response.status, status, JSON.stringify(response.data));
  return response.data;
};

const STATE = {
  projects: [
    {
      id: "ch-1", name: "Maison Test", client: "M. Test", address: "12 rue de Paris, Douai", status: "En cours",
      lots: [
        { id: "l1", name: "Plomberie", sale: 3000, progress: 0 },
        { id: "l2", name: "Peinture", sale: 1000, progress: 0 },
      ],
      supplyOrders: [
        { id: "o1", category: "Plomberie", label: "Chauffe-eau 200 L", supplier: "Cedeo", quantity: "1", unit: "u", status: "in_progress", deliveryDate: day(10), purchasePrice: 640 },
        { id: "o2", category: "PLOMBERIE", label: "Raccords PER", supplier: "Cedeo", status: "delayed", deliveryDate: day(12) },
        { id: "o3", category: "Peinture", label: "Peinture blanche 15 L", supplier: "Tollens", status: "received", receivedDate: day(-3) },
        { id: "o4", category: "À classer", label: "Benne 8 m3", supplier: "Loc'Benne", status: "to_order" },
      ],
      documents: [],
      invoices: [],
    },
  ],
  subcontractors: [],
  suppliers: [],
};

test("matériel livré : vu lot par lot sur le terrain, noté reçu sans toucher au suivi du bureau, annulable avec motif", async (t) => {
  const server = await startTestServer({ stateJson: STATE });
  t.after(() => server.close());
  const hans = (await loggedInClient(server, { email: "hans@test.fr", role: "conducteur_travaux", name: "Hans" })).client;
  const secretaire = (await loggedInClient(server, { email: "secretariat@test.fr", role: "secretariat", name: "Sarah" })).client;
  const commerciale = (await loggedInClient(server, { email: "karim@test.fr", role: "commercial", name: "Karim" })).client;
  const before = await server.app.stateStore.get();
  const url = (orderId, action = "recu") => `/api/terrain/chantiers/ch-1/materiel/${orderId}/${action}`;

  // Fiche terrain : matériel rangé par lot (catégorie = nom du lot, sans tenir compte de la casse), sans prix.
  let detail = ok(await hans.get("/api/terrain/chantiers/ch-1"));
  const plomberie = detail.lots.find((lot) => lot.id === "l1");
  assert.deepEqual(plomberie.material.map((order) => [order.id, order.state]), [["o1", "ordered"], ["o2", "late"]]);
  assert.match(plomberie.material[0].stateLabel, /^Commandé · livraison prévue le /);
  assert.equal(plomberie.material[0].quantity, "1");
  assert.equal(plomberie.material[0].purchasePrice, undefined, "aucun prix sur le terrain");
  assert.deepEqual(detail.lots.find((lot) => lot.id === "l2").material.map((order) => [order.id, order.state]), [["o3", "received"]]);
  assert.deepEqual(detail.otherMaterial.map((order) => [order.id, order.state]), [["o4", "to_order"]]);

  // Planning : le chauffe-eau, attendu après le début de la plomberie, alerte.
  ok(await hans.put("/api/terrain/chantiers/ch-1/lots/l1/planning", { startsOn: day(5), endsOn: day(8) }));
  let alerts = ok(await hans.get("/api/terrain/chantiers/ch-1/planning")).alerts.filter((alert) => alert.type === "delivery");
  assert.equal(alerts.length, 2, JSON.stringify(alerts));

  // Contrôles : droits, date, commande inconnue ou déjà reçue au bureau.
  assert.equal((await secretaire.post(url("o1"), {})).status, 403);
  assert.equal((await commerciale.post(url("o1"), {})).status, 403);
  assert.equal((await hans.post(url("o1"), { receivedOn: day(2) })).status, 400, "pas de date future");
  assert.equal((await hans.post(url("o1"), { receivedOn: "2026-02-31" })).status, 400);
  assert.equal((await hans.post(url("inconnue"), {})).status, 404);
  assert.equal((await hans.post(url("o3"), {})).status, 409, "déjà reçu au bureau");

  // Reçu sur le chantier, avec la photo du bon de livraison.
  const received = ok(await hans.post(url("o1"), { receivedOn: day(0), note: "Livré complet", photo: { dataUrl: PNG } }), 201);
  assert.equal(received.order.state, "site");
  assert.equal(received.order.terrain.by, "Hans");
  assert.ok(received.order.terrain.photoUrl);
  assert.equal((await hans.post(url("o1"), {})).status, 409, "pas deux fois");
  ok(await hans.post(url("o4"), { receivedOn: day(-1) }), 201);

  // Le suivi du bureau n'a pas bougé (même version, mêmes lignes).
  const after = await server.app.stateStore.get();
  assert.equal(after.version, before.version);
  assert.deepEqual(after.data.projects[0].supplyOrders, before.data.projects[0].supplyOrders);

  // La photo du bon de livraison est interne : jamais montrée au client.
  const [photo] = await server.app.db.query("SELECT internal, lot_name, caption FROM site_photos WHERE project_id = 'ch-1'");
  assert.deepEqual([photo.internal, photo.lot_name, photo.caption], [true, "Plomberie", "Livraison : Chauffe-eau 200 L"]);

  // Le bureau voit les réceptions terrain (Suivi commande) ; le planning n'alerte plus pour le chauffe-eau.
  const office = ok(await secretaire.get("/api/terrain/livraisons")).deliveries;
  assert.deepEqual(office.map((item) => [item.orderId, item.receivedOn, item.by]).sort(), [["o1", day(0), "Hans"], ["o4", day(-1), "Hans"]]);
  assert.equal((await commerciale.get("/api/terrain/livraisons")).status, 403);
  alerts = ok(await hans.get("/api/terrain/chantiers/ch-1/planning")).alerts.filter((alert) => alert.type === "delivery");
  assert.deepEqual(alerts.map((alert) => alert.message.includes("Raccords PER")), [true], JSON.stringify(alerts));

  // Annulation : motif obligatoire ; la ligne repasse « à recevoir », la saisie reste en base.
  assert.equal((await hans.post(url("o1", "annuler"), {})).status, 400);
  assert.equal((await secretaire.post(url("o1", "annuler"), { reason: "erreur" })).status, 403);
  const cancelled = ok(await hans.post(url("o1", "annuler"), { reason: "Touché par erreur" }));
  assert.equal(cancelled.order.state, "ordered");
  assert.equal((await hans.post(url("o1", "annuler"), { reason: "encore" })).status, 409);
  const rows = await server.app.db.query("SELECT order_id, cancelled_at IS NOT NULL AS cancelled, cancel_reason FROM site_deliveries ORDER BY id");
  assert.deepEqual(rows.map((row) => [row.order_id, row.cancelled, row.cancel_reason]), [["o1", true, "Touché par erreur"], ["o4", false, null]]);
  // Une nouvelle réception est possible après l'annulation.
  ok(await hans.post(url("o1"), {}), 201);
  detail = ok(await hans.get("/api/terrain/chantiers/ch-1"));
  assert.equal(detail.lots.find((lot) => lot.id === "l1").material[0].state, "site");

  // Une fois la ligne passée en « Reçu » au bureau, c'est l'état du bureau qui s'affiche.
  const state = await server.app.stateStore.get();
  const data = structuredClone(state.data);
  Object.assign(data.projects[0].supplyOrders[0], { status: "received", receivedDate: day(0) });
  await server.app.stateStore.save({ data, baseVersion: state.version, user: null, ip: "test", source: "test" });
  detail = ok(await hans.get("/api/terrain/chantiers/ch-1"));
  assert.equal(detail.lots.find((lot) => lot.id === "l1").material[0].state, "received");

  const audit = (await server.app.db.query("SELECT action FROM audit_log WHERE action LIKE 'terrain.delivery.%' ORDER BY id")).map((row) => row.action);
  assert.deepEqual(audit, ["terrain.delivery.received", "terrain.delivery.received", "terrain.delivery.cancelled", "terrain.delivery.received"]);
});

test("matériel livré : un renvoi hors connexion (même identifiant) n'enregistre pas deux réceptions", async (t) => {
  const server = await startTestServer({ stateJson: STATE });
  t.after(() => server.close());
  const hans = (await loggedInClient(server, { email: "hans@test.fr", role: "conducteur_travaux", name: "Hans" })).client;
  const headers = { "X-Nova-Request-Id": "4f9c2b1e-8a3d-4c6e-9b2a-1d5e7f8a9b0c", "X-Nova-Captured-At": new Date().toISOString() };
  const first = await hans.post("/api/terrain/chantiers/ch-1/materiel/o2/recu", { receivedOn: day(0) }, { headers });
  assert.equal(first.status, 201, JSON.stringify(first.data));
  const replay = await hans.post("/api/terrain/chantiers/ch-1/materiel/o2/recu", { receivedOn: day(0) }, { headers });
  assert.equal(replay.status, 201);
  assert.equal(replay.headers.get("x-nova-replay"), "1");
  const [{ n }] = await server.app.db.query("SELECT count(*)::int AS n FROM site_deliveries");
  assert.equal(n, 1);
});
