"use strict";

// Résumé quotidien des messages (cahier Nova Prod : « résumé quotidien par e-mail pour ceux qui n'ouvrent pas
// l'appli ») : le matin, seulement s'il reste quelque chose à la personne (tâche ouverte qui la mentionne, messages
// non lus), jamais le texte, une fois par jour, et il vaut avis (pas de doublon avec l'e-mail des 3 heures).

const test = require("node:test");
const assert = require("node:assert/strict");
const { startTestServer, loggedInClient } = require("./helpers");

const ok = (response, status = 200) => {
  assert.equal(response.status, status, JSON.stringify(response.data));
  return response.data;
};
const parisHour = (date) => Number(new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Paris", hour: "numeric", hour12: false }).format(date)) % 24;
const parisWeekday = (date) => new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Paris", weekday: "short" }).format(date);
// Matin ouvré à 10 h (heure de Paris), à partir de `from` + 1 jour.
function nextMorning(from = new Date()) {
  let day = new Date(from.getTime() + 86400000);
  while (parisWeekday(day) === "Sun") day = new Date(day.getTime() + 86400000);
  const ymd = day.toLocaleDateString("sv-SE", { timeZone: "Europe/Paris" });
  return [8, 9].map((h) => new Date(`${ymd}T0${h}:00:00Z`)).find((candidate) => parisHour(candidate) === 10);
}
const hours = (date, n) => new Date(date.getTime() + n * 3600000);

const STATE = {
  projects: [
    {
      id: "ch-1", name: "Maison Test", client: "M. Test", address: "Douai", status: "En cours",
      lots: [{ id: "l1", name: "Plomberie", sale: 3000, laborType: "subcontractor", subcontractorId: "st-a" }],
      documents: [], invoices: [],
    },
  ],
  subcontractors: [{ id: "st-a", companyName: "Plomberie Dupont", email: "dupont@st.test" }],
  suppliers: [],
};

test("résumé quotidien : contenu par personne, une fois par jour, le matin, sans doublon ni texte", async (t) => {
  const server = await startTestServer({ stateJson: STATE, env: { NOVA_PUBLIC_URL: "https://nova.test" } });
  t.after(() => server.close());
  const { db, messageNotices } = server.app;
  const hans = (await loggedInClient(server, { email: "hans@test.fr", role: "conducteur_travaux", name: "Hans Muller" })).client;
  const sarah = (await loggedInClient(server, { email: "sarah@test.fr", role: "secretariat", name: "Sarah" })).client;
  const lea = (await loggedInClient(server, { email: "lea@test.fr", role: "comptabilite", name: "Léa" })).client;
  await loggedInClient(server, { email: "karim@test.fr", role: "commercial", name: "Karim" });
  const base = "/api/terrain/chantiers/ch-1";
  const before = await server.app.stateStore.get();

  const candidates = ok(await sarah.get(`${base}/liens`));
  ok(await sarah.post(`${base}/liens`, { kind: "client", email: "client@test.fr" }), 201);
  ok(await sarah.post(`${base}/liens`, { kind: "st", subcontractorKey: candidates.subcontractors[0].key }), 201);
  const people = ok(await hans.get(`${base}/messages`)).people;
  const st = people.find((p) => p.kind === "st");
  const sarahKey = people.find((p) => p.name === "Sarah").key;

  ok(await lea.post(`${base}/messages`, { audience: "internal", body: "Facture reçue secret-4" }), 201);
  const stTask = ok(await hans.post(`${base}/messages`, { audience: "team", body: `@${st.name} reprendre le joint secret-1`, isTask: true, mentions: [st.key] }), 201);
  const sarahTask = ok(await hans.post(`${base}/messages`, { audience: "internal", body: "@Sarah relancer la banque secret-2", isTask: true, mentions: [sarahKey] }), 201);
  ok(await hans.post(`${base}/messages`, { audience: "client", body: "Bonjour secret-3" }), 201);
  const doneTask = ok(await hans.post(`${base}/messages`, { audience: "internal", body: "@Sarah déjà fait secret-5", isTask: true, mentions: [sarahKey] }), 201);
  ok(await sarah.post(`${base}/messages/${doneTask.id}/tache`, { done: true }));
  ok(await sarah.post(`${base}/messages`, { audience: "internal", body: "Bien noté secret-6" }), 201);
  ok(await sarah.get(`${base}/messages`)); // Sarah a tout lu : il ne lui reste que sa tâche ouverte.

  const at = nextMorning();
  await db.query("UPDATE site_messages SET created_at = $1", [hours(at, -20).toISOString()]);

  // Hors du matin, le dimanche : rien.
  assert.equal((await messageNotices.digest({ at: hours(at, -4) })).reason, "heure", "6 h : trop tôt");
  assert.equal((await messageNotices.digest({ at: hours(at, 2) })).reason, "heure", "midi : trop tard");
  let sunday = at;
  while (parisWeekday(sunday) !== "Sun") sunday = new Date(sunday.getTime() + 86400000);
  assert.equal((await messageNotices.digest({ at: sunday })).reason, "heure", "dimanche");

  const mails = async () => db.query("SELECT recipient, subject, body FROM outbound_messages WHERE category = 'terrain_digest' ORDER BY created_at, id");
  let result = await messageNotices.digest({ at });
  assert.deepEqual(result, { sent: 5, failed: 0 });
  let sent = await mails();
  assert.deepEqual(sent.map((m) => m.recipient).sort(), ["client@test.fr", "dupont@st.test", "hans@test.fr", "lea@test.fr", "sarah@test.fr"], "pas le commercial");
  const to = (who) => sent.find((m) => m.recipient === who);

  // Sarah : seulement sa tâche ouverte (la tâche cochée n'y est plus), lien direct vers « Pour moi ».
  assert.equal(to("sarah@test.fr").subject, "Nova+ · Votre résumé du jour : 1 tâche pour vous");
  assert.match(to("sarah@test.fr").body, /Bonjour Sarah,/);
  assert.match(to("sarah@test.fr").body, /À faire pour vous \(1\) :\n• Maison Test : tâche de Hans Muller, note interne, depuis hier\./);
  assert.ok(!/Messages non lus/.test(to("sarah@test.fr").body));
  assert.ok(to("sarah@test.fr").body.includes("https://nova.test/terrain.html#chantier/ch-1/messages/pour-moi"));
  // Léa : les messages de Hans et de Sarah qu'elle n'a pas lus.
  assert.equal(to("lea@test.fr").subject, "Nova+ · Votre résumé du jour : 5 messages non lus");
  assert.match(to("lea@test.fr").body, /• Maison Test : 5 messages \(équipe, interne, client\) de Hans Muller, Sarah\./);
  // Hans : le message de Sarah, et les tâches qu'il a confiées, encore ouvertes (pas celle qui est faite).
  // (Sans message non lu ni tâche pour lui, ses seules tâches confiées ne déclencheraient pas de résumé.)
  assert.equal(to("hans@test.fr").subject, "Nova+ · Votre résumé du jour : 1 message non lu");
  assert.match(to("hans@test.fr").body, /Tâches que vous avez confiées, pas encore faites \(2\) :/);
  assert.ok(to("hans@test.fr").body.includes(`• Maison Test : confiée à ${st.name}, depuis hier.`));
  assert.ok(to("hans@test.fr").body.includes("• Maison Test : confiée à Sarah, depuis hier."));
  // Sous-traitant : sa tâche et le message du fil Équipe ; client : le message du fil Client.
  assert.equal(to("dupont@st.test").subject, "Résumé du jour · chantier Maison Test : 1 tâche pour vous, 1 message non lu");
  assert.match(to("dupont@st.test").body, /• Demandée par Hans Muller, depuis hier\./);
  assert.match(to("dupont@st.test").body, /Votre accès sous-traitant est personnel/);
  assert.match(to("dupont@st.test").body, /onglet=messages/);
  assert.equal(to("client@test.fr").subject, "Résumé du jour · chantier Maison Test : 1 message non lu");
  assert.ok(!/tâche/i.test(to("client@test.fr").body.split("\n").slice(0, 4).join(" ")), "le client ne voit pas les tâches de l'équipe");
  for (const mail of sent) {
    for (const secret of ["secret-1", "secret-2", "secret-3", "secret-4", "secret-5", "secret-6", "joint", "banque"]) assert.ok(!mail.body.includes(secret), `jamais le texte (${mail.recipient})`);
  }

  // Une seule fois par jour ; et l'e-mail des 3 heures ne répète pas ce que le résumé vient d'annoncer.
  assert.deepEqual(await messageNotices.digest({ at: hours(at, 0.5) }), { sent: 0, failed: 0 });
  assert.equal((await messageNotices.run({ at: hours(at, 0.5) })).sent, 0, "pas de doublon avec l'avis des 3 heures");

  // Le lendemain : Sarah a coché sa tâche → plus rien pour elle ; le ST n'a toujours pas ouvert → relancé.
  ok(await sarah.post(`${base}/messages/${sarahTask.id}/tache`, { done: true }));
  const next = nextMorning(at);
  result = await messageNotices.digest({ at: next });
  sent = (await mails()).slice(5);
  assert.ok(!sent.some((m) => m.recipient === "sarah@test.fr"));
  const stAgain = sent.find((m) => m.recipient === "dupont@st.test");
  assert.ok(stAgain, "le ST est relancé tant que sa tâche est ouverte");
  assert.match(stAgain.body, /depuis 2 jours|depuis 3 jours/);
  assert.equal(result.failed, 0);

  // La tâche du ST cochée et ses messages vieux de plus de 3 jours : on cesse de le relancer (le client aussi).
  ok(await hans.post(`${base}/messages/${stTask.id}/tache`, { done: true }));
  let later = next;
  for (let i = 0; i < 3; i += 1) later = nextMorning(later);
  await messageNotices.digest({ at: later });
  const lastDay = (await mails()).slice(5 + sent.length);
  assert.ok(!lastDay.some((m) => m.recipient === "dupont@st.test" || m.recipient === "client@test.fr"), "invités : pas de relance au-delà de 3 jours");
  assert.ok(lastDay.some((m) => m.recipient === "lea@test.fr"), "équipe : rappel jusqu'à 7 jours");
  const [{ n: digestDays }] = await db.query("SELECT count(*)::int AS n FROM site_message_notices WHERE digest_on IS NOT NULL");
  assert.ok(digestDays >= 5);

  // Rien n'est effacé ni réécrit.
  const [{ n: messages }] = await db.query("SELECT count(*)::int AS n FROM site_messages");
  assert.equal(messages, 6);
  assert.equal((await server.app.stateStore.get()).version, before.version);
});

test("résumé quotidien : arrêt d'urgence propre au résumé", async (t) => {
  const server = await startTestServer({ stateJson: STATE, env: { NOVA_PUBLIC_URL: "https://nova.test", NOVA_MESSAGE_DIGEST: "off" } });
  t.after(() => server.close());
  assert.equal((await server.app.messageNotices.digest({ at: nextMorning() })).reason, "off");
});

test("lien d'un e-mail vers le terrain : on revient au même écran après la connexion", async (t) => {
  const server = await startTestServer({ stateJson: STATE });
  t.after(() => server.close());
  const visitor = server.client();
  const away = await visitor.get("/terrain.html");
  assert.equal(away.status, 302);
  assert.equal(away.headers.get("location"), "/login.html?suite=terrain", "le navigateur garde « #chantier/…/messages/pour-moi »");
  assert.equal((await visitor.get("/")).headers.get("location"), "/login.html", "le bureau ne change pas");
  const { client } = await loggedInClient(server, { email: "hans@test.fr", role: "conducteur_travaux", name: "Hans" });
  assert.equal((await client.get("/login.html?suite=terrain")).headers.get("location"), "/terrain.html");
  assert.equal((await client.get("/login.html?suite=https://ailleurs.example")).headers.get("location"), "/", "jamais vers un autre site");
  const login = await server.client().get("/login.js");
  assert.match(login.data, /get\("suite"\) === "terrain"/);
});
