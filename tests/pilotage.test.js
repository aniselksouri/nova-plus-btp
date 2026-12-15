"use strict";

// Accueil du bureau (cahier Nova Prod : « Tableau de bord, colonnes %, retard, prochaine facture »).
// Règle d'échéancier partagée avec Paiements (lib/billing-steps.js) et API de pilotage (retards du planning,
// PV de réception signé). Lecture seule : l'état du bureau n'est jamais réécrit.

const test = require("node:test");
const assert = require("node:assert/strict");
const { startTestServer, loggedInClient } = require("./helpers");
const { classify, nextStep, progressThreshold } = require("../lib/billing-steps");

const day = (n) => new Date(Date.now() + n * 86400000).toLocaleDateString("sv-SE", { timeZone: "Europe/Paris" });
const ok = (response, status = 200) => {
  assert.equal(response.status, status, JSON.stringify(response.data));
  return response.data;
};

const SCHEDULE = [
  { label: "Acompte", percent: 30, date: "2026-10-01", status: "done" },
  { label: "Situation 1", percent: 30, date: "2026-10-21", status: "pending" },
  { label: "Situation 2", percent: 30, date: "2026-11-10", status: "pending" },
  { label: "Solde réception", percent: 10, date: "2026-11-30", status: "pending" },
];
const TODAY = "2026-12-15";
const states = (list) => list.map((step) => [step.label, step.trigger, step.state]);

test("échéancier : acompte à date, situations au palier d'avancement, solde au PV signé", () => {
  // Même palier que Paiements : 30/30/30/10 → 50 % puis 100 %.
  assert.deepEqual([0, 1, 2, 3].map((index) => progressThreshold(SCHEDULE, index)), [null, 50, 100, null]);

  // Dates dépassées mais avancement à 16 % : aucune facture en retard (les dates ne sont qu'indicatives).
  let steps = classify(SCHEDULE, { progress: 16.6, today: TODAY, warningDays: 5 });
  assert.deepEqual(states(steps), [
    ["Acompte", "date", "sent"], ["Situation 1", "progress", "waiting"], ["Situation 2", "progress", "waiting"], ["Solde réception", "reception", "waiting"],
  ]);
  assert.equal(steps[1].overdueDays, 55, "la date indicative dépassée reste connue");
  assert.equal(nextStep(steps).label, "Situation 1");

  // Palier de 50 % atteint : la situation 1 est à envoyer, la 2 attend 100 %.
  steps = classify(SCHEDULE, { progress: 54.9, today: TODAY });
  assert.deepEqual(states(steps).map((row) => row[2]), ["sent", "to_send", "waiting", "waiting"]);

  // PV signé : le solde est à envoyer, quel que soit l'avancement saisi.
  steps = classify(SCHEDULE, { progress: 54.9, receivedOn: "2026-12-12", today: TODAY });
  assert.equal(steps[3].state, "to_send");

  // Acompte pas envoyé après sa date : vrai retard. Dans les 5 jours : à préparer.
  steps = classify([{ ...SCHEDULE[0], status: "pending", date: "2026-12-10" }, ...SCHEDULE.slice(1)], { today: TODAY });
  assert.deepEqual([steps[0].state, steps[0].daysLate], ["late", 5]);
  steps = classify([{ ...SCHEDULE[0], status: "pending", date: "2026-12-18" }, ...SCHEDULE.slice(1)], { today: TODAY, warningDays: 5 });
  assert.deepEqual([steps[0].state, steps[0].dueIn], ["soon", 3]);
  steps = classify([{ ...SCHEDULE[0], status: "pending", date: "2027-01-18" }, ...SCHEDULE.slice(1)], { today: TODAY, warningDays: 5 });
  assert.equal(steps[0].state, "waiting");

  // Palier propre à l'échéance.
  steps = classify(SCHEDULE.map((step, index) => (index === 1 ? { ...step, progressAt: 40 } : step)), { progress: 45, today: TODAY });
  assert.deepEqual([steps[1].threshold, steps[1].state], [40, "to_send"]);

  // Moins de 3 échéances : la date seule fait foi.
  steps = classify([{ label: "Acompte", percent: 50, date: "2026-12-01" }, { label: "Solde", percent: 50, date: "2027-02-01" }], { today: TODAY });
  assert.deepEqual(states(steps), [["Acompte", "date", "late"], ["Solde", "date", "waiting"]]);

  // Tout envoyé : plus de prochaine facture.
  assert.equal(nextStep(classify(SCHEDULE.map((step) => ({ ...step, status: "done" })), { today: TODAY })), null);
  assert.deepEqual(classify(null), []);
});

const STATE = {
  subcontractors: [{ id: "st-plomb", companyName: "Plomb'Nord", maxProjects: 1 }],
  projects: [
    {
      id: "ch-1", name: "Maison Test", client: "M. Test", status: "Devis importé", invoices: SCHEDULE,
      lots: [
        { id: "l1", name: "Démolition", sale: 1000, progress: 40 },
        { id: "l2", name: "Plomberie", sale: 3000, laborType: "subcontractor", subcontractorId: "st-plomb" },
        { id: "l3", name: "Peinture", sale: 2000 },
      ],
    },
    { id: "ch-2", name: "Pas planifié", status: "Devis importé", lots: [{ id: "m1", name: "Plomberie", sale: 500 }] },
    { id: "ch-3", name: "Sans lots", status: "Devis", lots: [] },
    { id: "ch-old", name: "Archivé", archived: true, lots: [{ id: "z1", name: "Plomberie", sale: 10 }] },
  ],
  suppliers: [],
};

test("API pilotage : lots en retard sur le planning, fin prévue, PV signé, droits", async (t) => {
  const server = await startTestServer({ stateJson: STATE });
  t.after(() => server.close());
  const hans = (await loggedInClient(server, { email: "hans@test.fr", role: "conducteur_travaux", name: "Hans" })).client;
  const secretaire = (await loggedInClient(server, { email: "secretariat@test.fr", role: "secretariat", name: "Sarah" })).client;
  const commerciale = (await loggedInClient(server, { email: "karim@test.fr", role: "commercial", name: "Karim" })).client;
  const before = await server.app.stateStore.get();
  ok(await hans.put("/api/terrain/chantiers/ch-1/lots/l1/planning", { startsOn: day(-20), endsOn: day(-12) }));
  ok(await hans.put("/api/terrain/chantiers/ch-1/lots/l2/planning", { startsOn: day(-10), endsOn: day(-3) }));
  ok(await hans.put("/api/terrain/chantiers/ch-1/lots/l3/planning", { startsOn: day(1), endsOn: day(30) }));

  const data = ok(await secretaire.get("/api/planning/pilotage"));
  assert.deepEqual(data.projects.map((row) => row.projectId).sort(), ["ch-1", "ch-2", "ch-3"], "les chantiers archivés n'apparaissent pas");
  const one = data.projects.find((row) => row.projectId === "ch-1");
  assert.deepEqual([one.lots, one.scheduled, one.plannedEnd, one.lateDays], [3, 3, day(30), 12]);
  assert.deepEqual(one.late.map((lot) => [lot.lotName, lot.days, lot.progress, lot.subcontractor]), [["Démolition", 12, 40, ""], ["Plomberie", 3, 0, "Plomb'Nord"]]);
  assert.equal(one.receivedOn, null);
  const two = data.projects.find((row) => row.projectId === "ch-2");
  assert.deepEqual([two.lots, two.scheduled, two.lateDays, two.late], [1, 0, 0, []]);
  assert.equal(data.projects.find((row) => row.projectId === "ch-3").lots, 0);

  assert.equal((await commerciale.get("/api/planning/pilotage")).status, 403, "sans droit sur le terrain");

  // Lecture seule : l'état du bureau n'a pas bougé.
  const after = await server.app.stateStore.get();
  assert.equal(after.version, before.version);
});

test("le module d'échéancier est servi à l'écran du bureau", async (t) => {
  const server = await startTestServer({ stateJson: STATE });
  t.after(() => server.close());
  const { client } = await loggedInClient(server, { email: "admin@test.fr", role: "admin", name: "Anis" });
  const response = await client.get("/billing-steps.js");
  assert.equal(response.status, 200);
  assert.match(String(response.data), /root\.NovaBilling = factory\(\)/);
});
