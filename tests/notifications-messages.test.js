"use strict";

// E-mails de notification des messages du chantier : client (fil Client), sous-traitant (fil Équipe) et équipe
// de l'entreprise (tous les fils). Un e-mail groupé au plus toutes les 3 heures, seulement pour des messages
// non lus d'au moins 10 minutes, jamais la nuit, jamais le texte du message.

const test = require("node:test");
const assert = require("node:assert/strict");
const { startTestServer, loggedInClient } = require("./helpers");
const { withMessagesTab } = require("../lib/message-notices");

const ok = (response, status = 200) => {
  assert.equal(response.status, status, JSON.stringify(response.data));
  return response.data;
};
const parisHour = (date) => Number(new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Paris", hour: "numeric", hour12: false }).format(date)) % 24;
const parisWeekday = (date) => new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Paris", weekday: "short" }).format(date);
// Prochain matin ouvré à 10 h (heure de Paris), à partir de demain.
function nextMorning() {
  let day = new Date(Date.now() + 86400000);
  while (parisWeekday(day) === "Sun") day = new Date(day.getTime() + 86400000);
  const ymd = day.toLocaleDateString("sv-SE", { timeZone: "Europe/Paris" });
  return [8, 9].map((h) => new Date(`${ymd}T0${h}:00:00Z`)).find((candidate) => parisHour(candidate) === 10);
}
const minutes = (date, n) => new Date(date.getTime() + n * 60000);

const STATE = {
  projects: [
    {
      id: "ch-1", name: "Maison Test", client: "M. Test", address: "Douai", status: "En cours",
      lots: [{ id: "l1", name: "Plomberie", sale: 3000, laborType: "subcontractor", subcontractorId: "st-a" }],
      documents: [], invoices: [],
    },
    { id: "ch-2", name: "Appartement Lille", client: "Mme Lille", status: "En cours", lots: [], documents: [], invoices: [] },
  ],
  subcontractors: [{ id: "st-a", companyName: "Plomberie Dupont", email: "dupont@st.test" }],
  suppliers: [],
};

test("e-mails de notification des messages : client, sous-traitant, équipe, regroupement et silence", async (t) => {
  const server = await startTestServer({ stateJson: STATE, env: { NOVA_PUBLIC_URL: "https://nova.test" } });
  t.after(() => server.close());
  const { db, messageNotices } = server.app;
  const hans = (await loggedInClient(server, { email: "hans@test.fr", role: "conducteur_travaux", name: "Hans" })).client;
  const sarah = (await loggedInClient(server, { email: "sarah@test.fr", role: "secretariat", name: "Sarah" })).client;
  await loggedInClient(server, { email: "lea@test.fr", role: "comptabilite", name: "Léa" });
  await loggedInClient(server, { email: "karim@test.fr", role: "commercial", name: "Karim" });
  const guest = server.client();
  const base = "/api/terrain/chantiers/ch-1";
  const before = await server.app.stateStore.get();

  // Liens : client avec e-mail, sous-traitant (e-mail de sa fiche).
  const candidates = ok(await sarah.get(`${base}/liens`));
  const clientLink = ok(await sarah.post(`${base}/liens`, { kind: "client", email: "client@test.fr" }), 201);
  const stLink = ok(await sarah.post(`${base}/liens`, { kind: "st", subcontractorKey: candidates.subcontractors[0].key }), 201);
  const [stored] = await db.query("SELECT url_box FROM site_guest_links WHERE id = $1", [clientLink.link.id]);
  assert.match(stored.url_box, /^v1:/, "l'adresse du lien est chiffrée en base");
  assert.ok(!stored.url_box.includes(clientLink.url.split("#")[1]));

  ok(await hans.post(`${base}/messages`, { audience: "client", body: "Bonjour, les réseaux sont posés." }), 201);
  ok(await hans.post(`${base}/messages`, { audience: "team", body: "Placo livré demain 8 h." }), 201);
  ok(await hans.post(`${base}/messages`, { audience: "internal", body: "Marge serrée sur ce chantier." }), 201);
  ok(await hans.post("/api/terrain/chantiers/ch-2/messages", { audience: "internal", body: "Penser au métré." }), 201);

  const at = nextMorning();
  const age = async (n) => db.query("UPDATE site_messages SET created_at = $1", [minutes(at, -n).toISOString()]);
  // Le journal est identifié par uuid : on suit les e-mails déjà vus pour ne regarder que les nouveaux.
  const seenIds = new Set();
  const sent = async () => db.query("SELECT id, recipient, subject, body FROM outbound_messages WHERE category = 'terrain_message'");
  const fresh = async () => (await sent()).filter((m) => !seenIds.has(m.id) && seenIds.add(m.id));

  // Moins de 10 minutes : on attend (le temps de lire dans l'appli).
  await age(5);
  assert.deepEqual(await messageNotices.run({ at }), { sent: 0, failed: 0, waiting: 4 });

  // La nuit : rien ne part.
  await age(30);
  const night = new Date(at.getTime() + 13 * 3600000);
  assert.equal((await messageNotices.run({ at: night })).reason, "nuit");

  // Matin : client (fil Client), ST (fil Équipe), Sarah et Léa (tous les fils). Pas Hans (auteur), pas Karim (commercial).
  let result = await messageNotices.run({ at });
  assert.deepEqual([result.sent, result.failed], [4, 0]);
  let mails = await fresh();
  assert.deepEqual(mails.map((m) => m.recipient).sort(), ["client@test.fr", "dupont@st.test", "lea@test.fr", "sarah@test.fr"]);
  const toClient = mails.find((m) => m.recipient === "client@test.fr");
  assert.match(toClient.subject, /^Nouveau message · chantier Maison Test$/);
  assert.match(toClient.body, /1 nouveau message au sujet du chantier Maison Test, de Hans\./);
  assert.ok(toClient.body.includes(withMessagesTab(clientLink.url)), "bouton vers son propre lien, onglet Messages");
  assert.match(toClient.body, /Votre accès client est personnel/);
  const toSt = mails.find((m) => m.recipient === "dupont@st.test");
  assert.ok(toSt.body.includes(withMessagesTab(stLink.url)));
  assert.match(toSt.body, /Votre accès sous-traitant est personnel/);
  // Audience respectée : le ST n'est prévenu que du message Équipe (ni Client ni Interne).
  assert.match(toSt.body, /1 nouveau message au sujet du chantier Maison Test, de Hans\./);
  const toSarah = mails.find((m) => m.recipient === "sarah@test.fr");
  assert.match(toSarah.subject, /4 nouveaux messages sur 2 chantiers/);
  assert.match(toSarah.body, /Maison Test : 3 messages \(client, équipe, interne\) de Hans\./);
  assert.match(toSarah.body, /Appartement Lille : 1 message \(interne\) de Hans\./);
  assert.match(toSarah.body, /https:\/\/nova\.test\/terrain\.html/);
  for (const mail of mails) {
    for (const secret of ["réseaux sont posés", "Placo", "Marge serrée", "métré"]) assert.ok(!mail.body.includes(secret), `jamais le texte du message (${mail.recipient})`);
  }
  assert.ok(!toClient.body.includes("Appartement Lille") && !toSt.body.includes("Maison Test : "), "un invité ne voit que son chantier");

  // Juste après : rien de plus (déjà prévenus).
  assert.equal((await messageNotices.run({ at: minutes(at, 20) })).sent, 0);

  // Le client répond. Sarah le lit dans l'appli avant l'e-mail. Une heure plus tard : Hans, qui n'a encore reçu
  // aucun e-mail (il écrivait les premiers messages), est prévenu ; Léa, prévenue il y a moins de 3 heures, attend ;
  // Sarah a déjà lu ; ni le client (c'est lui qui a écrit) ni le ST (fil Client) ne reçoivent rien.
  ok(await guest.post("/api/invite/message", { token: clientLink.url.split("#")[1], body: "Merci, à demain." }), 201);
  await db.query("UPDATE site_messages SET created_at = $1 WHERE id = (SELECT max(id) FROM site_messages)", [minutes(at, 30).toISOString()]);
  ok(await sarah.get(`${base}/messages`));
  result = await messageNotices.run({ at: minutes(at, 60) });
  mails = await fresh();
  assert.deepEqual(mails.map((m) => m.recipient), ["hans@test.fr"]);
  assert.match(mails[0].body, /Maison Test : 1 message \(client\) de M\. Test \(client\)\./);
  assert.match(mails[0].body, /#chantier\/ch-1\/messages/);

  // 3 heures après son premier e-mail, Léa est prévenue à son tour ; Hans et Sarah n'ont rien de nouveau.
  await messageNotices.run({ at: minutes(at, 181) });
  mails = await fresh();
  assert.deepEqual(mails.map((m) => m.recipient), ["lea@test.fr"]);

  // Lien révoqué : plus aucun e-mail pour lui.
  ok(await sarah.post(`${base}/liens/${clientLink.link.id}/revoquer`, {}));
  ok(await hans.post(`${base}/messages`, { audience: "client", body: "Dernier point." }), 201);
  await db.query("UPDATE site_messages SET created_at = $1 WHERE id = (SELECT max(id) FROM site_messages)", [minutes(at, 400).toISOString()]);
  await messageNotices.run({ at: minutes(at, 420) });
  assert.ok(!(await fresh()).some((m) => m.recipient === "client@test.fr"));

  // Rien n'est réécrit dans l'état du bureau.
  assert.equal((await server.app.stateStore.get()).version, before.version);
});

test("e-mails de notification : arrêt d'urgence et lien sans adresse", async (t) => {
  const server = await startTestServer({ stateJson: STATE, env: { NOVA_PUBLIC_URL: "https://nova.test", NOVA_MESSAGE_EMAILS: "off" } });
  t.after(() => server.close());
  assert.equal((await server.app.messageNotices.run({ at: nextMorning() })).reason, "off");
  assert.equal(withMessagesTab("https://x.test/invite.html#abc"), "https://x.test/invite.html?onglet=messages#abc");
});
