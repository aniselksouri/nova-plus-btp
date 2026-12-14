"use strict";

// Garantie de parfait achèvement : pendant un an après le PV signé, le client signale un désordre par son
// lien (photo obligatoire) ; le chargé de projet le qualifie (lot donc ST, délai) ou le classe hors garantie
// avec un motif que le client voit ; le ST le reprend et le déclare, le chargé de projet valide.
// Les désordres sont hors PV : ni dans les réserves numérotées du PV, ni dans Paiements. Rien ne s'efface.

const test = require("node:test");
const assert = require("node:assert/strict");
const { startTestServer, loggedInClient } = require("./helpers");
const { receptionStatus, warrantyWindow } = require("../lib/receptions");

const PNG = `data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAAABJRU5ErkJggg==`;
const ok = (response, status = 200) => {
  assert.equal(response.status, status, JSON.stringify(response.data));
  return response.data;
};
const today = () => new Date().toLocaleDateString("sv-SE", { timeZone: "Europe/Paris" });

const STATE = {
  projects: [{
    id: "ch-1", name: "Maison Test", client: "M. Test", address: "12 rue de Paris, Douai", status: "En cours",
    lots: [
      { id: "l1", name: "Plomberie", sale: 3000, progress: 100, laborType: "subcontractor", subcontractorId: "st-a" },
      { id: "l2", name: "Peinture", sale: 1000, progress: 100 },
    ],
    documents: [], invoices: [],
  }],
  subcontractors: [{ id: "st-a", companyName: "Plomberie Dupont", email: "dupont@st.test" }],
  suppliers: [],
};

test("fenêtre de la garantie : un an à compter de la réception", () => {
  assert.deepEqual(warrantyWindow("2026-12-12", "2026-12-12"), { startsOn: "2026-12-12", endsOn: "2027-12-12", active: true });
  assert.equal(warrantyWindow("2026-12-12", "2027-12-12").active, true);
  assert.equal(warrantyWindow("2026-12-12", "2027-12-13").active, false);
  assert.equal(warrantyWindow("2028-02-29", "2029-02-28").endsOn, "2029-03-01");
});

test("parfait achèvement : signalement client, qualification, hors garantie, reprise par le ST, rien dans le PV ni Paiements", async (t) => {
  const server = await startTestServer({ stateJson: STATE });
  t.after(() => server.close());
  const hans = (await loggedInClient(server, { email: "hans@test.fr", role: "conducteur_travaux", name: "Hans" })).client;
  const sarah = (await loggedInClient(server, { email: "secretariat@test.fr", role: "secretariat", name: "Sarah" })).client;
  const guest = server.client();
  const before = await server.app.stateStore.get();
  const base = "/api/terrain/chantiers/ch-1/reception";

  const links = ok(await sarah.get("/api/terrain/chantiers/ch-1/liens"));
  const dupont = links.subcontractors.find((st) => st.name === "Plomberie Dupont");
  const stToken = ok(await sarah.post("/api/terrain/chantiers/ch-1/liens", { kind: "st", subcontractorKey: dupont.key }), 201).url.split("#")[1];
  const clientToken = ok(await sarah.post("/api/terrain/chantiers/ch-1/liens", { kind: "client" }), 201).url.split("#")[1];

  // Avant la signature du PV : pas de garantie.
  ok(await hans.post(base, {}), 201);
  assert.equal((await hans.post(`${base}/desordres`, { description: "Fissure", photo: { dataUrl: PNG } })).status, 409);
  ok(await hans.post(`${base}/reserves`, { description: "Joint sous évier", lotId: "l1", photo: { dataUrl: PNG } }), 201);
  ok(await hans.post(`${base}/signer`, { signerName: "M. Test", accept: true, signatureImage: PNG }));
  let data = ok(await hans.get(base));
  assert.deepEqual([data.warranty.startsOn, data.warranty.active, data.warranty.items.length], [today(), true, 0]);

  // Le client signale : photo et description obligatoires ; le ST ne peut pas signaler.
  assert.equal((await guest.post("/api/invite/desordre", { token: clientToken, description: "Fissure au plafond" })).status, 400);
  assert.equal((await guest.post("/api/invite/desordre", { token: clientToken, photo: { dataUrl: PNG } })).status, 400);
  assert.equal((await guest.post("/api/invite/desordre", { token: stToken, description: "x", photo: { dataUrl: PNG } })).status, 403);
  const leak = ok(await guest.post("/api/invite/desordre", { token: clientToken, description: "Fuite sous la douche", photo: { dataUrl: PNG } }), 201);
  const scratch = ok(await guest.post("/api/invite/desordre", { token: clientToken, description: "Rayure sur le parquet du séjour", photo: { dataUrl: PNG } }), 201);

  let client = ok(await guest.post("/api/invite/view", { token: clientToken })).reception;
  assert.deepEqual(client.warranty.items.map((item) => [item.number, item.status]), [["D1", "reported"], ["D2", "reported"]]);
  assert.equal(client.warranty.canReport, true);
  assert.equal(client.reserves.length, 1, "les désordres ne s'ajoutent pas aux réserves du PV");
  assert.equal((await fetch(server.base + client.warranty.items[0].photoUrl)).status, 200);
  let st = ok(await guest.post("/api/invite/view", { token: stToken })).reception;
  assert.equal(st.warranty.items.length, 0, "le ST ne voit rien avant qualification");
  assert.equal(ok(await hans.get("/api/terrain/chantiers/ch-1")).reception.toQualify, 2);
  // Accueil et menu : compteur « à traiter » du terrain (désordres à qualifier), réservé à qui voit le terrain.
  let todo = ok(await hans.get("/api/terrain/a-traiter"));
  assert.deepEqual([todo.total, todo.items.map((item) => [item.id, item.toQualify, item.claims, item.declared]), todo.sites], [2, [["ch-1", 2, 0, 0]], 1]);
  assert.equal(ok(await hans.get("/api/terrain/chantiers")).chantiers[0].todo, 2);
  const sales = (await loggedInClient(server, { email: "commerciale@test.fr", role: "commercial", name: "Léa" })).client;
  assert.equal((await sales.get("/api/terrain/a-traiter")).status, 403);

  // Qualification : droits, lot obligatoire ; hors garantie : motif obligatoire, visible du client.
  assert.equal((await sarah.post(`${base}/desordres/${leak.id}/qualifier`, { lotId: "l1" })).status, 403);
  assert.equal((await hans.post(`${base}/desordres/${leak.id}/qualifier`, {})).status, 400);
  assert.equal((await guest.post("/api/invite/reserve", { token: stToken, reserveId: leak.id, photo: { dataUrl: PNG } })).status, 404, "pas de reprise avant qualification");
  assert.equal((await hans.post(`${base}/reserves/${leak.id}/lever`, { photo: { dataUrl: PNG } })).status, 409, "pas de levée avant qualification");
  ok(await hans.post(`${base}/desordres/${leak.id}/qualifier`, { lotId: "l1", dueOn: "2099-01-15" }));
  assert.equal((await hans.post(`${base}/desordres/${leak.id}/qualifier`, { lotId: "l1" })).status, 409);
  assert.equal((await hans.post(`${base}/desordres/${scratch.id}/hors-garantie`, {})).status, 400);
  ok(await hans.post(`${base}/desordres/${scratch.id}/hors-garantie`, { note: "Usure liée à l'usage (meubles sans patins)." }));

  client = ok(await guest.post("/api/invite/view", { token: clientToken })).reception;
  assert.deepEqual(client.warranty.items.map((item) => [item.number, item.status, item.refusal]), [["D1", "open", ""], ["D2", "refused", "Usure liée à l'usage (meubles sans patins)."]]);
  st = ok(await guest.post("/api/invite/view", { token: stToken })).reception;
  assert.deepEqual(st.warranty.items.map((item) => [item.number, item.lotName, item.dueOn]), [["D1", "Plomberie", "2099-01-15"]]);

  // Saisie directe par le chargé de projet avec le lot : à reprendre tout de suite ; date hors garantie refusée.
  assert.equal((await hans.post(`${base}/desordres`, { description: "Peinture écaillée", lotId: "l2", photo: { dataUrl: PNG }, reportedOn: "2000-01-01" })).status, 409);
  const paint = ok(await hans.post(`${base}/desordres`, { description: "Peinture écaillée", lotId: "l2", photo: { dataUrl: PNG } }), 201);
  data = ok(await hans.get(base));
  assert.deepEqual(data.warranty.items.map((item) => [item.code, item.status, item.byClient]), [["D1", "open", true], ["D2", "refused", true], ["D3", "open", false]]);
  assert.equal(data.warranty.toQualify, 0);

  // Reprise : le ST déclare, le chargé de projet valide ; il lève lui-même le désordre peinture.
  ok(await guest.post("/api/invite/reserve", { token: stToken, reserveId: leak.id, photo: { dataUrl: PNG }, note: "Joint refait" }), 201);
  todo = ok(await hans.get("/api/terrain/a-traiter"));
  assert.deepEqual([todo.total, todo.items[0].declared], [1, 1], "reprise déclarée par le ST : à vérifier");
  ok(await hans.post(`${base}/reserves/${leak.id}/valider`, {}));
  ok(await hans.post(`${base}/reserves/${paint.id}/lever`, { photo: { dataUrl: PNG } }));
  data = ok(await hans.get(base));
  assert.deepEqual(data.warranty.items.map((item) => item.status), ["lifted", "refused", "lifted"]);
  assert.equal(data.reserves.length, 1, "PV : toujours une seule réserve");
  todo = ok(await hans.get("/api/terrain/a-traiter"));
  assert.deepEqual([todo.total, todo.items.length], [0, 0]);

  // Paiements ne lit que les réserves du PV.
  const status = (await receptionStatus(server.app.db, ["ch-1"])).get("ch-1");
  assert.deepEqual([status.total, status.openTotal], [1, 1]);

  // Historique gardé, rien d'effacé ; le suivi du bureau n'est pas réécrit.
  const events = await server.app.db.query("SELECT event FROM site_reserve_events e JOIN site_reserves r ON r.id = e.reserve_id WHERE r.phase = 'gpa' ORDER BY e.id");
  assert.deepEqual(events.map((row) => row.event), ["reported", "reported", "qualified", "refused", "reported", "qualified", "declared", "lifted", "lifted"]);
  assert.deepEqual(await server.app.stateStore.get(), before);
});
