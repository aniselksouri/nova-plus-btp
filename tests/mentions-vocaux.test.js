"use strict";

// Messagerie du chantier : @mentions (seulement des personnes qui voient le message, e-mail sans attendre la
// fenêtre de 3 heures) et messages vocaux (formats vérifiés, rangés comme les photos, lus par les invités du fil).

const test = require("node:test");
const assert = require("node:assert/strict");
const { startTestServer, loggedInClient } = require("./helpers");

const ok = (response, status = 200) => {
  assert.equal(response.status, status, JSON.stringify(response.data));
  return response.data;
};
const fail = (response, status) => {
  assert.equal(response.status, status, JSON.stringify(response.data));
  return response.data;
};
const parisHour = (date) => Number(new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Paris", hour: "numeric", hour12: false }).format(date)) % 24;
const parisWeekday = (date) => new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Paris", weekday: "short" }).format(date);
function nextMorning() {
  let day = new Date(Date.now() + 86400000);
  while (parisWeekday(day) === "Sun") day = new Date(day.getTime() + 86400000);
  const ymd = day.toLocaleDateString("sv-SE", { timeZone: "Europe/Paris" });
  return [8, 9].map((h) => new Date(`${ymd}T0${h}:00:00Z`)).find((candidate) => parisHour(candidate) === 10);
}
const minutes = (date, n) => new Date(date.getTime() + n * 60000);

// Faux enregistrements : en-têtes réels (MP4 « ftyp », WebM EBML), contenu de remplissage.
const mp4 = () => {
  const head = Buffer.from([0, 0, 0, 0x20, ...Buffer.from("ftypM4A "), 0, 0, 0, 0]);
  return `data:audio/mp4;base64,${Buffer.concat([head, Buffer.alloc(600, 7)]).toString("base64")}`;
};
const webm = () => `data:audio/webm;codecs=opus;base64,${Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.alloc(600, 3)]).toString("base64")}`;
const fakeAudio = `data:audio/mp4;base64,${Buffer.concat([Buffer.from("<html><script>"), Buffer.alloc(600, 1)]).toString("base64")}`;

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

test("mentions et vocaux : qui peut être mentionné, vocal vérifié, invités, e-mail prioritaire, rien d'effacé", async (t) => {
  const server = await startTestServer({ stateJson: STATE, env: { NOVA_PUBLIC_URL: "https://nova.test" } });
  t.after(() => server.close());
  const { db, messageNotices } = server.app;
  const hans = (await loggedInClient(server, { email: "hans@test.fr", role: "conducteur_travaux", name: "Hans" })).client;
  const sarah = (await loggedInClient(server, { email: "sarah@test.fr", role: "secretariat", name: "Sarah" })).client;
  await loggedInClient(server, { email: "karim@test.fr", role: "commercial", name: "Karim" });
  const guest = server.client();
  const base = "/api/terrain/chantiers/ch-1";
  const before = await server.app.stateStore.get();

  const candidates = ok(await sarah.get(`${base}/liens`));
  const clientLink = ok(await sarah.post(`${base}/liens`, { kind: "client", email: "client@test.fr" }), 201);
  const stLink = ok(await sarah.post(`${base}/liens`, { kind: "st", subcontractorKey: candidates.subcontractors[0].key }), 201);
  const stToken = stLink.url.split("#")[1];
  const clientToken = clientLink.url.split("#")[1];

  // Personnes mentionnables : l'équipe (pas le commercial, qui ne suit pas le fil), le ST (Équipe), le client (Client).
  let thread = ok(await hans.get(`${base}/messages`));
  const person = (name) => thread.people.find((p) => p.name === name);
  assert.deepEqual(thread.people.filter((p) => p.kind === "user").map((p) => p.name).sort(), ["Hans", "Sarah"]);
  const st = thread.people.find((p) => p.kind === "st");
  const client = thread.people.find((p) => p.kind === "client");
  assert.deepEqual([st.audiences, client.audiences], [["team"], ["client"]]);

  // Une mention doit voir le message : le ST jamais dans une note interne ni dans le fil Client.
  fail(await hans.post(`${base}/messages`, { audience: "internal", body: "@ST attention", mentions: [st.key] }), 409);
  fail(await hans.post(`${base}/messages`, { audience: "client", body: "@ST", mentions: [st.key] }), 409);
  fail(await hans.post(`${base}/messages`, { audience: "team", body: "x", mentions: ["u:00000000-0000-0000-0000-000000000000"] }), 400);
  fail(await hans.post(`${base}/messages`, { audience: "team", body: "x", mentions: "u:1" }), 400);
  const [{ n: none }] = await db.query("SELECT count(*)::int AS n FROM site_messages");
  assert.equal(none, 0, "un refus n'écrit rien");

  // Message Équipe qui mentionne le ST et Sarah, en tâche.
  const sent = ok(await hans.post(`${base}/messages`, { audience: "team", body: `@${st.name} @Sarah reprendre le joint`, isTask: true, mentions: [st.key, person("Sarah").key, st.key] }), 201);
  assert.deepEqual(sent.mentions.map((p) => p.name).sort(), [st.name, "Sarah"].sort());
  assert.equal(sent.mentions.length, 2, "doublon ignoré");

  // Sarah : repère « @ Pour vous » sur la liste des chantiers, puis le message « pour elle » (compteur), puis lu.
  const listed = async (client) => ok(await client.get("/api/terrain/chantiers")).chantiers.find((p) => p.id === "ch-1");
  assert.equal((await listed(sarah)).mentions, 1);
  assert.equal((await listed(hans)).mentions, 0, "l'auteur n'est pas « mentionné »");
  thread = ok(await sarah.get(`${base}/messages`));
  assert.equal(thread.forMe, 1);
  assert.equal(thread.messages[0].forMe, true);
  assert.equal(thread.messages[0].newForMe, true);
  thread = ok(await sarah.get(`${base}/messages`));
  assert.equal(thread.forMe, 1, "reste « pour moi » tant que la tâche est ouverte");
  assert.equal((await listed(sarah)).mentions, 1, "lu mais tâche ouverte : toujours signalé");
  ok(await sarah.post(`${base}/messages/${sent.id}/tache`, { done: true }));
  assert.equal(ok(await sarah.get(`${base}/messages`)).forMe, 0);
  assert.equal((await listed(sarah)).mentions, 0);
  assert.equal(ok(await hans.get(`${base}/messages`)).messages[0].forMe, false);

  // Vocaux : formats vérifiés, durée bornée, rien d'écrit en cas de refus.
  fail(await hans.post(`${base}/messages`, { audience: "internal", audio: { dataUrl: fakeAudio, seconds: 4 } }), 415);
  fail(await hans.post(`${base}/messages`, { audience: "internal", audio: { dataUrl: "data:text/html;base64,PGh0bWw+", seconds: 4 } }), 415);
  fail(await hans.post(`${base}/messages`, { audience: "internal", audio: { dataUrl: mp4(), seconds: 0 } }), 400);
  fail(await hans.post(`${base}/messages`, { audience: "internal", audio: { dataUrl: mp4(), seconds: 400 } }), 400);
  fail(await hans.post(`${base}/messages`, { audience: "internal", audio: { dataUrl: "data:audio/mp4;base64,AAAA", seconds: 2 } }), 400);
  const [{ n: files0 }] = await db.query("SELECT count(*)::int AS n FROM files");

  const voice = ok(await hans.post(`${base}/messages`, { audience: "team", audio: { dataUrl: webm(), seconds: 12.4 } }), 201);
  assert.equal(voice.body, "");
  assert.equal(voice.audio.seconds, 12);
  assert.match(voice.audio.url, /^\/uploads\/.+vocal-Maison-Test-.+\.webm$/);
  const internalVoice = ok(await hans.post(`${base}/messages`, { audience: "internal", body: "pour info", audio: { dataUrl: mp4(), seconds: 3 } }), 201);
  assert.match(internalVoice.audio.url, /\.m4a$/);
  const [{ n: files1 }] = await db.query("SELECT count(*)::int AS n FROM files");
  assert.equal(files1 - files0, 2, "un fichier par vocal, aucun pour les refus");

  // Le bureau l'écoute (type audio, affiché et non téléchargé).
  const audioResponse = await fetch(`${server.base}${voice.audio.url}`, { headers: { cookie: hans.cookie } });
  assert.equal(audioResponse.status, 200);
  assert.equal(audioResponse.headers.get("content-type"), "audio/webm");
  assert.match(audioResponse.headers.get("content-disposition"), /^inline/);

  // Le ST (fil Équipe) voit la mention et le vocal, jamais la note interne ni son vocal.
  let view = ok(await guest.post("/api/invite/view", { token: stToken }));
  const mention = view.messages.find((m) => m.id === sent.id);
  assert.equal(mention.forMe, true);
  assert.deepEqual(mention.mentions.length, 2);
  const stVoice = view.messages.find((m) => m.id === voice.id);
  assert.match(stVoice.audio.url, /^\/api\/invite\/f\/\d+\/m\/\d+\//);
  assert.ok(!view.messages.some((m) => m.id === internalVoice.id));
  const heard = await fetch(`${server.base}${stVoice.audio.url}`);
  assert.equal(heard.status, 200);
  assert.equal(heard.headers.get("content-type"), "audio/webm");
  assert.equal(Buffer.from(await heard.arrayBuffer()).subarray(0, 4).toString("hex"), "1a45dfa3");
  // Une adresse signée trafiquée vers le vocal interne : refusée.
  const forged = stVoice.audio.url.replace(`/m/${voice.id}/`, `/m/${internalVoice.id}/`);
  assert.equal((await fetch(`${server.base}${forged}`)).status, 404);
  // Le client (fil Client) ne voit pas le vocal Équipe, et son lien ne l'ouvre pas même signé pour lui.
  view = ok(await guest.post("/api/invite/view", { token: clientToken }));
  assert.ok(!view.messages.some((m) => m.id === voice.id));

  // Le ST répond par un vocal (iPhone : MP4).
  const stReply = ok(await guest.post("/api/invite/message", { token: stToken, audio: { dataUrl: mp4(), seconds: 7 }, replyTo: sent.id }), 201);
  thread = ok(await hans.get(`${base}/messages`));
  const fromSt = thread.messages.find((m) => m.id === stReply.id);
  assert.deepEqual([fromSt.audio.seconds, fromSt.guest, fromSt.replyTo.id], [7, "st", sent.id]);
  fail(await guest.post("/api/invite/message", { token: stToken, audio: { dataUrl: fakeAudio, seconds: 3 } }), 415);
  // Une réponse à un vocal le cite comme tel.
  const reply = ok(await sarah.post(`${base}/messages`, { audience: "team", body: "Bien reçu", replyTo: voice.id }), 201);
  assert.equal(reply.replyTo.hasAudio, true);

  // E-mails : le client mentionné est prévenu 5 minutes après, même s'il a reçu un e-mail il y a moins de 3 heures.
  const at = nextMorning();
  await db.query("UPDATE site_messages SET created_at = $1", [minutes(at, -30).toISOString()]);
  ok(await hans.post(`${base}/messages`, { audience: "client", body: "Bonjour, le planning est prêt." }), 201);
  await db.query("UPDATE site_messages SET created_at = $1 WHERE id = (SELECT max(id) FROM site_messages)", [minutes(at, -30).toISOString()]);
  await messageNotices.run({ at });
  const mails = async () => db.query("SELECT recipient, subject, body FROM outbound_messages WHERE category = 'terrain_message' ORDER BY created_at, id");
  assert.ok((await mails()).some((m) => m.recipient === "client@test.fr"));
  const mentionClient = ok(await hans.post(`${base}/messages`, { audience: "client", body: `@${client.name} pouvez-vous valider ?`, mentions: [client.key] }), 201);
  await db.query("UPDATE site_messages SET created_at = $1 WHERE id = $2", [minutes(at, 30).toISOString(), mentionClient.id]);
  let result = await messageNotices.run({ at: minutes(at, 33) });
  assert.equal(result.sent, 0, "moins de 5 minutes après la mention : on attend");
  result = await messageNotices.run({ at: minutes(at, 36) });
  const urgent = (await mails()).filter((m) => m.recipient === "client@test.fr");
  assert.equal(urgent.length, 2, "prévenu tout de suite malgré l'e-mail de 10 h");
  assert.match(urgent[1].subject, /^Hans vous a mentionné · chantier Maison Test$/);
  assert.ok(!urgent[1].body.includes("pouvez-vous valider"), "jamais le texte du message");
  // Une seule fois : la synchro suivante ne renvoie rien.
  await messageNotices.run({ at: minutes(at, 40) });
  assert.equal((await mails()).filter((m) => m.recipient === "client@test.fr").length, 2);

  // Sarah mentionnée dans une note interne : e-mail prioritaire avec le bon lien ; Hans (auteur) rien.
  const toSarah = ok(await hans.post(`${base}/messages`, { audience: "internal", body: "@Sarah facture à relancer", mentions: [person("Sarah").key] }), 201);
  await db.query("UPDATE site_messages SET created_at = $1 WHERE id = $2", [minutes(at, 50).toISOString(), toSarah.id]);
  await messageNotices.run({ at: minutes(at, 56) });
  const sarahMail = (await mails()).filter((m) => m.recipient === "sarah@test.fr").at(-1);
  assert.match(sarahMail.subject, /^Nova\+ · Hans vous a mentionné sur Maison Test$/);
  assert.match(sarahMail.body, /Hans vous a mentionné dans un message interne sur Maison Test\./);
  assert.match(sarahMail.body, /#chantier\/ch-1\/messages/);
  assert.ok(!sarahMail.body.includes("relancer"));

  // Rien n'est effacé ni réécrit.
  const [{ n: mentions }] = await db.query("SELECT count(*)::int AS n FROM site_message_mentions");
  assert.equal(mentions, 4);
  assert.equal((await server.app.stateStore.get()).version, before.version);
});
