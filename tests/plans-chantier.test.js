"use strict";

// Plans du logement (socle Archireport) : un plan par niveau ; observations de visite, réserves et désordres
// placés sur le plan et rattachés à une pièce ; points repris dans le compte rendu et le PV (pages « plan »).
// Rien ne s'efface : un plan retiré est seulement marqué ; le suivi du bureau n'est jamais réécrit.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const { startTestServer, loggedInClient } = require("./helpers");

const PNG = `data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==`;
const ok = (response, status = 200) => {
  assert.equal(response.status, status, JSON.stringify(response.data));
  return response.data;
};
const STATE = {
  projects: [
    { id: "ch-1", name: "Maison Test", client: "M. Test", address: "Douai", status: "En cours", documents: [], invoices: [],
      lots: [{ id: "l1", name: "Plomberie", sale: 3000, progress: 100, laborType: "subcontractor", subcontractorId: "st-a" }, { id: "l2", name: "Peinture", sale: 1000, progress: 100 }] },
    { id: "ch-2", name: "Autre chantier", status: "En cours", documents: [], invoices: [], lots: [{ id: "x1", name: "Gros oeuvre", sale: 100 }] },
  ],
  subcontractors: [{ id: "st-a", companyName: "Plomberie Dupont", email: "dupont@st.test" }],
  suppliers: [],
};
const pages = (server, key) => (fs.readFileSync(server.app.fileStore.resolve(key)).toString("latin1").match(/\/Type\s*\/Page[^s]/g) || []).length;

test("plans : ajout, placement des observations et réserves, pièces, pages plan dans les PDF", async (t) => {
  const server = await startTestServer({ stateJson: STATE });
  t.after(() => server.close());
  const hans = (await loggedInClient(server, { email: "hans@test.fr", role: "conducteur_travaux", name: "Hans" })).client;
  const sarah = (await loggedInClient(server, { email: "secretariat@test.fr", role: "secretariat", name: "Sarah" })).client;
  const before = await server.app.stateStore.get();
  const plans = "/api/terrain/chantiers/ch-1/plans";

  // Droits et contrôles : le secrétariat lit sans ajouter ; nom et image obligatoires.
  assert.deepEqual(ok(await sarah.get(plans)).plans, []);
  assert.equal((await sarah.post(plans, { name: "RDC", source: "architecte", image: { dataUrl: PNG } })).status, 403);
  assert.equal((await hans.post(plans, { source: "architecte", image: { dataUrl: PNG } })).status, 400, "nom obligatoire");
  assert.equal((await hans.post(plans, { name: "RDC", source: "architecte" })).status, 400, "image obligatoire");
  assert.equal((await hans.post(plans, { name: "RDC", image: { dataUrl: PNG } })).status, 400, "origine obligatoire");
  assert.equal((await hans.post(plans, { name: "RDC", source: "inconnue", image: { dataUrl: PNG } })).status, 400);
  assert.equal((await hans.post(plans, { name: "RDC", source: "architecte", image: { dataUrl: PNG }, original: { name: "plan.pdf", dataUrl: PNG } })).status, 415, "le plan d'origine doit être un PDF");
  const pdfBytes = Buffer.from("%PDF-1.4\n% plan de l'architecte\n%%EOF\n");
  const rdc = ok(await hans.post(plans, {
    name: "Rez-de-chaussée", source: "architecte", sourceDetail: "Cabinet Martin, indice B", page: 2,
    image: { dataUrl: PNG }, original: { name: "Plans APD.pdf", dataUrl: `data:application/pdf;base64,${pdfBytes.toString("base64")}` },
  }), 201);
  assert.equal(rdc.sourceLabel, "Plan d'architecte");
  assert.match(rdc.origin, /^Plan d'architecte · Cabinet Martin, indice B · ajouté par Hans le /);
  assert.equal(rdc.originalPage, 2);
  const original = await hans.get(rdc.originalUrl);
  assert.equal(original.status, 200, "PDF d'origine gardé tel quel");
  const other = ok(await hans.post("/api/terrain/chantiers/ch-2/plans", { name: "Plan ailleurs", source: "releve", image: { dataUrl: PNG } }), 201);

  // Visite : observation placée (pièce + point), une autre avec la pièce seule ; contrôles du point.
  const visit = ok(await hans.post("/api/terrain/chantiers/ch-1/visites", {}), 201);
  const obs = `/api/terrain/chantiers/ch-1/visites/${visit.id}/observations`;
  assert.equal((await hans.post(obs, { observation: "Fuite", planId: other.id, planX: 0.5, planY: 0.5 })).status, 404, "plan d'un autre chantier");
  assert.equal((await hans.post(obs, { observation: "Fuite", planId: rdc.id, planX: 1.5, planY: 0.5 })).status, 400, "point hors du plan");
  assert.equal((await hans.post(obs, { observation: "Fuite", planId: rdc.id })).status, 400, "point manquant");
  const placed = ok(await hans.post(obs, { observation: "Fuite sous l'évier", level: "urgent", lotId: "l1", room: "Cuisine", planId: rdc.id, planX: 0.25, planY: 0.75 }), 201);
  assert.deepEqual([placed.room, placed.planId, placed.planX, placed.planY], ["Cuisine", rdc.id, 0.25, 0.75]);
  ok(await hans.post(obs, { observation: "Reprise d'enduit", room: "Séjour" }), 201);

  // Réception : réserve placée sur le même plan.
  const rec = "/api/terrain/chantiers/ch-1/reception";
  ok(await hans.post(rec, {}), 201);
  ok(await hans.post(`${rec}/reserves`, { description: "Joint silicone à reprendre", lotId: "l1", photo: { dataUrl: PNG }, room: "Salle de bain", planId: rdc.id, planX: 0.6, planY: 0.2 }), 201);
  const reserve = ok(await hans.get(rec)).reserves[0];
  assert.deepEqual([reserve.room, reserve.planId, reserve.planX, reserve.planY], ["Salle de bain", rdc.id, 0.6, 0.2]);

  // Le plan montre ses points (observation + réserve), pièces comprises ; rien de l'autre chantier.
  let list = ok(await sarah.get(plans));
  assert.deepEqual(list.plans.map((plan) => plan.name), ["Rez-de-chaussée"]);
  assert.deepEqual(list.plans[0].pins.map((pin) => [pin.number, pin.kind, pin.room, pin.x, pin.y, pin.state, pin.open]), [
    [1, "reserve", "Salle de bain", 0.6, 0.2, "À lever", true],
    [2, "observation", "Cuisine", 0.25, 0.75, "Urgent", true],
  ]);
  assert.equal(list.plans[0].origin, rdc.origin);

  // PDF : le compte rendu et le PV gagnent une page « plan » quand un point est placé.
  ok(await hans.post(`/api/terrain/chantiers/ch-1/visites/${visit.id}/cloture`, {}));
  const [closed] = await server.app.db.query("SELECT pdf_key FROM site_visits WHERE id = $1", [visit.id]);
  const visit2 = ok(await hans.post("/api/terrain/chantiers/ch-1/visites", {}), 201);
  ok(await hans.post(`/api/terrain/chantiers/ch-1/visites/${visit2.id}/observations`, { observation: "Sans plan", room: "Séjour" }), 201);
  ok(await hans.post(`/api/terrain/chantiers/ch-1/visites/${visit2.id}/cloture`, {}));
  const [plain] = await server.app.db.query("SELECT pdf_key FROM site_visits WHERE id = $1", [visit2.id]);
  assert.equal(pages(server, closed.pdf_key), pages(server, plain.pdf_key) + 1, "une page de plan en plus");
  ok(await hans.post(`${rec}/signer`, { signerName: "M. Test", accept: true, signatureImage: PNG }));
  const [pv] = await server.app.db.query("SELECT pdf_key FROM site_receptions WHERE project_id = 'ch-1' AND status = 'signed'");
  assert.ok(pages(server, pv.pdf_key) >= 2, "PV avec sa page de plan");

  // Désordre de garantie placé sur le plan.
  ok(await hans.post(`${rec}/desordres`, { description: "Fissure au plafond", photo: { dataUrl: PNG }, room: "Chambre 1", planId: rdc.id, planX: 0.1, planY: 0.1 }), 201);
  list = ok(await hans.get(plans));
  assert.deepEqual(list.plans[0].pins.map((pin) => pin.kind).sort(), ["defect", "observation", "reserve"]);

  // Photo de la galerie étiquetée par pièce.
  const photo = ok(await hans.post("/api/terrain/chantiers/ch-1/photos", { photo: { dataUrl: PNG }, room: "Cuisine" }), 201);
  assert.equal(photo.room, "Cuisine");

  // Retirer un plan : il disparaît de la liste, ses points restent en base ; plus de placement dessus.
  assert.equal((await sarah.post(`${plans}/${rdc.id}/retirer`, {})).status, 403);
  ok(await hans.post(`${plans}/${rdc.id}/retirer`, {}));
  assert.deepEqual(ok(await hans.get(plans)).plans, []);
  const [{ n }] = await server.app.db.query("SELECT count(*)::int AS n FROM site_plans WHERE id = $1 AND removed_at IS NOT NULL", [rdc.id]);
  assert.equal(n, 1, "plan retiré gardé en base");
  const [{ kept }] = await server.app.db.query("SELECT count(*)::int AS kept FROM site_visit_items WHERE plan_id = $1", [rdc.id]);
  assert.equal(kept, 1);
  const visit3 = ok(await hans.post("/api/terrain/chantiers/ch-1/visites", {}), 201);
  assert.equal((await hans.post(`/api/terrain/chantiers/ch-1/visites/${visit3.id}/observations`, { observation: "x", planId: rdc.id, planX: 0.5, planY: 0.5 })).status, 404);

  const after = await server.app.stateStore.get();
  assert.equal(after.version, before.version, "le suivi du bureau n'est jamais réécrit");
});
