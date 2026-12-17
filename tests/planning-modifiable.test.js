"use strict";

// Retours HSM du 17/12 (Otar) : le planning se modifie depuis la page Planning. La page sait si la personne
// peut modifier (chargé de projet, patron) ; l'enregistrement passe par la même route que le terrain.

const test = require("node:test");
const assert = require("node:assert/strict");
const { startTestServer, loggedInClient } = require("./helpers");

const ok = (response, status = 200) => {
  assert.equal(response.status, status, JSON.stringify(response.data));
  return response.data;
};

const STATE = {
  projects: [{
    id: "ch-1", name: "Maison Test", client: "M. Test", address: "Douai", status: "En cours",
    lots: [
      { id: "l1", name: "Plomberie", sale: 3000, progress: 0, laborType: "subcontractor", subcontractorId: "st-a" },
      { id: "l2", name: "Peinture", sale: 1000, progress: 0 },
    ],
    documents: [], invoices: [],
  }],
  subcontractors: [{ id: "st-a", companyName: "Plomberie Dupont", email: "dupont@st.test", phone: "0600000000" }],
  suppliers: [],
};

test("page Planning : droit de modifier, lots à planifier, dates posées puis déplacées avec les lots suivants", async (t) => {
  const server = await startTestServer({ stateJson: STATE });
  t.after(() => server.close());
  const hans = (await loggedInClient(server, { email: "hans@test.fr", role: "conducteur_travaux", name: "Hans" })).client;
  const sarah = (await loggedInClient(server, { email: "secretariat@test.fr", role: "secretariat", name: "Sarah" })).client;
  const range = "/api/planning?from=2027-01-04&to=2027-02-07";

  let view = ok(await hans.get(range));
  assert.equal(view.canWrite, true);
  assert.equal(ok(await sarah.get(range)).canWrite, false, "le secrétariat lit seulement");
  assert.deepEqual(view.unscheduled.map((item) => item.lotId).sort(), ["l1", "l2"]);

  const put = (client, lotId, body) => client.put(`/api/terrain/chantiers/ch-1/lots/${lotId}/planning`, body);
  assert.equal((await put(sarah, "l1", { startsOn: "2027-01-11", endsOn: "2027-01-15" })).status, 403);
  ok(await put(hans, "l1", { startsOn: "2027-01-11", endsOn: "2027-01-15", status: "confirmed" }));
  ok(await put(hans, "l2", { startsOn: "2027-01-18", endsOn: "2027-01-22" }));

  view = ok(await hans.get(range));
  assert.deepEqual(view.unscheduled, []);
  const bars = view.subcontractors.flatMap((group) => group.items.map((item) => [item.lotId, item.startsOn, item.status]));
  assert.deepEqual(bars.sort(), [["l1", "2027-01-11", "confirmed"], ["l2", "2027-01-18", "proposed"]]);

  // Déplacer la plomberie d'une semaine en décalant la suite : nouvelles dates à reconfirmer, ST à prévenir.
  const moved = ok(await put(hans, "l1", { startsOn: "2027-01-18", endsOn: "2027-01-22", shiftFollowing: true, reason: "Retard livraison" }));
  assert.deepEqual(moved.shifted, ["Peinture"]);
  assert.equal(moved.notify[0].subcontractor, "Plomberie Dupont");
  const lots = Object.fromEntries(moved.planning.lots.map((lot) => [lot.lotId, [lot.startsOn, lot.endsOn, lot.status]]));
  assert.deepEqual(lots, { l1: ["2027-01-18", "2027-01-22", "proposed"], l2: ["2027-01-25", "2027-01-29", "proposed"] });

  // Confirmation seule (dates inchangées), puis « rien n'a changé ».
  ok(await put(hans, "l1", { startsOn: "2027-01-18", endsOn: "2027-01-22", status: "confirmed" }));
  assert.equal((await put(hans, "l1", { startsOn: "2027-01-18", endsOn: "2027-01-22", status: "confirmed" })).status, 409);
  const history = await server.app.db.query("SELECT count(*)::int AS n FROM site_schedule_history WHERE project_id = 'ch-1'");
  assert.equal(history[0].n, 5, "chaque changement est gardé dans l'historique");
});
