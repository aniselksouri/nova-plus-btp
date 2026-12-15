"use strict";

// Relance automatique des ST sur les chantiers (Nova Prod) : réserve ou désordre non levé à la date prévue
// (le lendemain, puis chaque semaine, 3 fois au plus), dates du planning proposées et pas encore confirmées
// (7 jours puis 2 jours avant le début). Coupée par défaut ; jamais deux fois la même relance ; une réserve
// levée ou une date confirmée n'est jamais relancée.

const test = require("node:test");
const assert = require("node:assert/strict");
const { startTestServer, loggedInClient } = require("./helpers");

const PNG = `data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==`;
const ok = (response, status = 200) => {
  assert.equal(response.status, status, JSON.stringify(response.data));
  return response.data;
};
const day = (n) => new Date(Date.now() + n * 86400000).toLocaleDateString("sv-SE", { timeZone: "Europe/Paris" });

const STATE = {
  projects: [
    {
      id: "ch-1", name: "Maison Test", client: "M. Test", address: "12 rue de Paris, Douai", status: "En cours",
      lots: [
        { id: "l1", name: "Plomberie", sale: 3000, progress: 100, laborType: "subcontractor", subcontractorId: "st-a" },
        { id: "l2", name: "Peinture", sale: 1000, progress: 100 },
        { id: "l3", name: "Électricité", sale: 2000, progress: 100, laborType: "subcontractor", subcontractorId: "st-b" },
        { id: "l4", name: "Carrelage", sale: 1500, progress: 0, laborType: "subcontractor", subcontractorId: "st-a" },
        { id: "l5", name: "Menuiserie", sale: 1500, progress: 0, laborType: "subcontractor", subcontractorId: "st-c" },
      ],
      documents: [],
      invoices: [],
    },
  ],
  subcontractors: [
    { id: "st-a", companyName: "Plomberie Dupont", email: "dupont@st.test" },
    { id: "st-b", companyName: "Élec Martin", email: "martin@st.test" },
    { id: "st-c", companyName: "Bois Sans Mail" },
  ],
  suppliers: [],
};

async function messagesTo(server, recipient) {
  return server.app.db.query("SELECT * FROM outbound_messages WHERE recipient = $1 AND category = 'relance-chantier-st' ORDER BY created_at", [recipient]);
}

test("relances chantier : réserves en retard et dates à confirmer, une seule fois, jamais une réserve levée", async (t) => {
  const server = await startTestServer({ stateJson: STATE });
  t.after(() => server.close());
  const admin = (await loggedInClient(server, { email: "patron@test.fr" })).client;
  const hans = (await loggedInClient(server, { email: "hans@test.fr", role: "conducteur_travaux", name: "Hans" })).client;
  const base = "/api/terrain/chantiers/ch-1/reception";
  const before = await server.app.stateStore.get();

  // Réception il y a 20 jours : une réserve Dupont en retard, une Martin en retard (levée ensuite), une Martin dans les temps.
  ok(await hans.post(base, { receivedOn: day(-20) }), 201);
  const late = ok(await hans.post(`${base}/reserves`, { description: "Fuite au raccord sous évier", lotId: "l1", photo: { dataUrl: PNG }, dueOn: day(-3) }), 201);
  const lifted = ok(await hans.post(`${base}/reserves`, { description: "Cache de prise manquant", lotId: "l3", photo: { dataUrl: PNG }, dueOn: day(-2) }), 201);
  ok(await hans.post(`${base}/reserves`, { description: "Spot à régler", lotId: "l3", photo: { dataUrl: PNG }, dueOn: day(5) }), 201);

  // Avant la signature du PV : rien à relancer.
  assert.equal((await server.app.devis.reminders.siteCandidates()).length, 0);
  ok(await hans.post(`${base}/signer`, { signerName: "M. Test", accept: true, signatureImage: PNG }));
  ok(await hans.post(`${base}/reserves/${lifted.id}/lever`, { photo: { dataUrl: PNG }, note: "Cache posé" }));

  // Planning : Carrelage proposé dans 5 jours (à confirmer), Électricité confirmée, Menuiserie proposée à un ST sans e-mail.
  const put = (lotId, body) => hans.put(`/api/terrain/chantiers/ch-1/lots/${lotId}/planning`, body);
  ok(await put("l4", { startsOn: day(5), endsOn: day(8) }));
  ok(await put("l3", { startsOn: day(3), endsOn: day(4), status: "confirmed" }));
  ok(await put("l5", { startsOn: day(6), endsOn: day(7) }));

  // Coupée par défaut ; les relances prévues sont visibles.
  let overview = ok(await admin.get("/api/reminders"));
  assert.equal(overview.settings.stSite, false);
  const pending = overview.pending.filter((item) => item.kind === "st_site");
  assert.deepEqual(pending.map((item) => [item.to, item.stage, Boolean(item.blocked)]).sort(), [
    ["Bois Sans Mail", "1 date à confirmer", true],
    ["Plomberie Dupont", "1 réserve en retard, 1 date à confirmer", false],
  ]);
  assert.equal(ok(await admin.post("/api/reminders/run")).sent, 0);
  assert.equal((await messagesTo(server, "dupont@st.test")).length, 0);

  // Activée : un seul e-mail par ST, qui regroupe réserve en retard et date à confirmer.
  ok(await admin.put("/api/admin/company", { reminders: { clientPayments: false, stDocuments: false, stSite: true } }));
  const run = ok(await admin.post("/api/reminders/run"));
  assert.equal(run.sent, 1);
  let [mail] = await messagesTo(server, "dupont@st.test");
  assert.match(mail.subject, /réserves en retard et dates à confirmer/);
  assert.match(mail.body, /Maison Test · Plomberie : réserve « Fuite au raccord sous évier »/);
  assert.match(mail.body, /3 jours de retard/);
  assert.match(mail.body, /Maison Test · Carrelage : du .* \(début dans 5 jours\)/);
  assert.match(mail.body, /Je confirme/);
  assert.equal((await messagesTo(server, "martin@st.test")).length, 0, "réserve levée et date confirmée : rien");
  assert.equal(ok(await admin.post("/api/reminders/run")).sent, 0, "jamais deux fois la même relance");

  // Une semaine plus tard : la réserve toujours ouverte est relancée (2e fois), la date déjà rappelée ne l'est pas.
  await server.app.db.query("UPDATE reminders SET sent_at = sent_at - interval '8 days' WHERE kind = 'st_site'");
  assert.equal(ok(await admin.post("/api/reminders/run")).sent, 1);
  mail = (await messagesTo(server, "dupont@st.test")).at(-1);
  assert.match(mail.subject, /Réserve en retard à lever/);
  assert.doesNotMatch(mail.body, /Carrelage/);
  // Trois relances au plus.
  await server.app.db.query("UPDATE reminders SET sent_at = sent_at - interval '8 days' WHERE kind = 'st_site'");
  assert.equal(ok(await admin.post("/api/reminders/run")).sent, 1);
  await server.app.db.query("UPDATE reminders SET sent_at = sent_at - interval '8 days' WHERE kind = 'st_site'");
  assert.equal(ok(await admin.post("/api/reminders/run")).sent, 0);
  const stages = (await server.app.db.query("SELECT ref, stage FROM reminders WHERE kind = 'st_site'")).map((row) => `${row.ref.split(":")[0]}:${row.stage}`).sort();
  assert.deepEqual(stages, ["reserve:late-1", "reserve:late-2", "reserve:late-3", "schedule:confirm-1"]);

  // Nouveau délai fixé par le chargé de projet : nouvelle série de relances (le délai fait partie de la référence).
  await server.app.db.query("UPDATE site_reserves SET due_on = $2::date WHERE id = $1", [late.id, day(-1)]);
  assert.equal(ok(await admin.post("/api/reminders/run")).sent, 1);
  assert.match((await messagesTo(server, "dupont@st.test")).at(-1).body, /1 jour de retard/);

  // Le suivi du bureau n'est jamais réécrit.
  const after = await server.app.stateStore.get();
  assert.equal(after.version, before.version);
});
