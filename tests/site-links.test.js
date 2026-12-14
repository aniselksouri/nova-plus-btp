"use strict";

// Nova Prod : accès des sous-traitants et du client par lien personnel. L'invité voit la fiche filtrée
// (ST : ses lots, ses dates, le fil Équipe ; client : avancement, photos visibles, comptes rendus, fil Client),
// jamais un prix, un autre ST ni une note interne. L'avancement déclaré par un ST attend la validation
// du chargé de projet. Un lien se révoque (photos comprises), il ne s'efface pas.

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
    {
      id: "ch-1", name: "Maison Test", client: "M. Test", address: "12 rue de Paris, Douai", status: "En cours",
      lots: [
        { id: "l1", name: "Plomberie", sale: 3917, progress: 60, laborType: "subcontractor", subcontractorId: "st-a" },
        { id: "l2", name: "Peinture", sale: 1000, progress: 0 },
        { id: "l3", name: "Électricité", sale: 2000, progress: 0, laborType: "subcontractor", subcontractorId: "st-b" },
      ],
      documents: [],
      invoices: [],
    },
  ],
  subcontractors: [
    { id: "st-a", companyName: "Plomberie Dupont", email: "dupont@st.test", phone: "0600000000" },
    { id: "st-b", companyName: "Élec Martin", email: "martin@st.test", phone: "0611111111" },
  ],
  suppliers: [],
};

test("liens ST et client : fiche filtrée, confirmation, avancement à valider, révocation", async (t) => {
  const server = await startTestServer({ stateJson: STATE });
  t.after(() => server.close());
  const hans = (await loggedInClient(server, { email: "hans@test.fr", role: "conducteur_travaux", name: "Hans" })).client;
  const sarah = (await loggedInClient(server, { email: "secretariat@test.fr", role: "secretariat", name: "Sarah" })).client;
  const compta = (await loggedInClient(server, { email: "compta@test.fr", role: "comptabilite", name: "Léa" })).client;
  const guest = server.client();
  const before = await server.app.stateStore.get();
  const base = "/api/terrain/chantiers/ch-1";
  const view = async (token) => guest.post("/api/invite/view", { token });

  // Droits : patron, chargé de projet et secrétariat donnent les liens ; pas la comptabilité.
  assert.equal((await compta.get(`${base}/liens`)).status, 403);
  const candidates = ok(await sarah.get(`${base}/liens`));
  assert.deepEqual(candidates.subcontractors.map((st) => [st.name, st.lots]), [["Plomberie Dupont", ["Plomberie"]], ["Élec Martin", ["Électricité"]]]);
  assert.equal(candidates.client.name, "M. Test");
  const dupont = candidates.subcontractors[0];
  assert.equal((await sarah.post(`${base}/liens`, { kind: "st", subcontractorKey: "inconnu" })).status, 404);
  assert.equal((await sarah.post(`${base}/liens`, { kind: "autre" })).status, 400);

  // Données du chantier : planning proposé pour la plomberie, photos visible / interne / autre lot, messages.
  ok(await hans.put(`${base}/lots/l1/planning`, { startsOn: "2027-01-04", endsOn: "2027-01-15" }));
  ok(await hans.put(`${base}/lots/l3/planning`, { startsOn: "2027-01-18", endsOn: "2027-01-22" }));
  const plombPhoto = ok(await hans.post(`${base}/photos`, { photo: { dataUrl: PNG }, lotId: "l1", caption: "Réseaux posés" }), 201);
  const internalPhoto = ok(await hans.post(`${base}/photos`, { photo: { dataUrl: PNG }, lotId: "l1", internal: true, caption: "Note interne" }), 201);
  const peinturePhoto = ok(await hans.post(`${base}/photos`, { photo: { dataUrl: PNG }, lotId: "l2" }), 201);
  const team = ok(await hans.post(`${base}/messages`, { audience: "team", body: "Placo livré demain 8 h." }), 201);
  const internalMsg = ok(await hans.post(`${base}/messages`, { audience: "internal", body: "Client difficile, marge serrée." }), 201);
  ok(await hans.post(`${base}/messages`, { audience: "client", body: "Bonjour M. Test, les réseaux sont posés." }), 201);

  // Lien ST, envoyé par e-mail (simulé en test) ; le lien complet n'est donné qu'une fois.
  const stLink = ok(await sarah.post(`${base}/liens`, { kind: "st", subcontractorKey: dupont.key, send: true }), 201);
  assert.match(stLink.url, /\/invite\.html#[A-Za-z0-9_-]{43}$/);
  assert.deepEqual([stLink.sent.ok, stLink.sent.to, stLink.link.status], [true, "dupont@st.test", "active"]);
  const stToken = stLink.url.split("#")[1];
  const clientLink = ok(await hans.post(`${base}/liens`, { kind: "client" }), 201);
  const clientToken = clientLink.url.split("#")[1];
  const listed = ok(await sarah.get(`${base}/liens`)).links;
  assert.equal(listed.length, 2);
  assert.ok(!JSON.stringify(listed).includes(stToken), "le jeton n'est jamais relu");

  assert.equal((await view("x".repeat(43))).status, 404);
  assert.equal((await view("")).status, 404);

  // Vue ST : ses lots seulement, ses dates, aucune somme, aucun autre ST, aucune note interne.
  const st = ok(await view(stToken));
  const stJson = JSON.stringify(st);
  assert.deepEqual(st.lots.map((lot) => [lot.name, lot.startsOn, lot.endsOn, lot.phase, lot.canConfirm]), [["Plomberie", "2027-01-04", "2027-01-15", "in_progress", true]]);
  for (const secret of ["3917", "Peinture", "Électricité", "Élec Martin", "marge", "Note interne", "sale"]) assert.ok(!stJson.includes(secret), `la vue ST ne contient pas « ${secret} »`);
  assert.equal(st.progress, null);
  assert.deepEqual(st.photos.map((photo) => photo.caption), ["Réseaux posés"]);
  assert.deepEqual(st.messages.map((m) => m.body), ["Placo livré demain 8 h."]);
  assert.deepEqual([st.messages[0].author, st.messages[0].fromCompany, st.unread], ["Hans", true, 1]);
  assert.deepEqual(st.visits, []);

  // Vue client : tous les lots (sans prix ni ST), avancement global, photos visibles, fil Client.
  const client = ok(await view(clientToken));
  const clientJson = JSON.stringify(client);
  assert.deepEqual(client.lots.map((lot) => lot.name), ["Plomberie", "Peinture", "Électricité"]);
  assert.equal(typeof client.progress, "number");
  for (const secret of ["3917", "Dupont", "Martin", "marge", "Note interne", "Placo"]) assert.ok(!clientJson.includes(secret), `la vue client ne contient pas « ${secret} »`);
  assert.deepEqual(client.photos.map((photo) => photo.id).sort(), [plombPhoto.id, peinturePhoto.id].sort());
  assert.deepEqual(client.messages.map((m) => m.body), ["Bonjour M. Test, les réseaux sont posés."]);

  // Photos par adresse signée : la bonne passe, une signature modifiée non, une photo interne jamais.
  const photoUrl = st.photos[0].url;
  const image = await guest.get(photoUrl);
  assert.equal(image.status, 200);
  assert.equal(image.headers.get("content-type"), "image/png");
  assert.equal((await guest.get(photoUrl.replace(/.{4}$/, "AAAA"))).status, 404);
  assert.equal((await guest.get(photoUrl.replace(`/p/${plombPhoto.id}/`, `/p/${internalPhoto.id}/`))).status, 404);

  // Messages de l'invité : dans son fil seulement ; il apparaît chez le bureau avec son nom.
  ok(await guest.post("/api/invite/message", { token: stToken, body: "Bien reçu, je serai là à 8 h.", replyTo: team.id }), 201);
  assert.equal((await guest.post("/api/invite/message", { token: stToken, body: "x", replyTo: internalMsg.id })).status, 404, "pas de réponse à une note interne");
  assert.equal((await guest.post("/api/invite/message", { token: stToken, body: " " })).status, 400);
  ok(await guest.post("/api/invite/message", { token: clientToken, body: "Merci, photo de la fissure.", photo: { dataUrl: PNG } }), 201);
  const thread = ok(await hans.get(`${base}/messages`)).messages;
  const fromSt = thread.find((m) => m.body.startsWith("Bien reçu"));
  assert.deepEqual([fromSt.author, fromSt.guest, fromSt.audience, fromSt.replyTo.id], ["Plomberie Dupont", "st", "team", team.id]);
  const fromClient = thread.find((m) => m.body.startsWith("Merci"));
  assert.deepEqual([fromClient.author, fromClient.guest, fromClient.audience, Boolean(fromClient.photo), fromClient.photo.internal], ["M. Test", "client", "client", true, false]);
  assert.equal(ok(await view(stToken)).messages.find((m) => m.body.startsWith("Bien reçu")).mine, true);
  // Non-lus de l'invité : marqués lus seulement quand il ouvre le fil.
  ok(await hans.post(`${base}/messages`, { audience: "team", body: "Merci, à demain." }), 201);
  assert.equal(ok(await view(stToken)).unread, 1);
  assert.equal(ok(await view(stToken)).unread, 1, "ouvrir la page ne marque pas le fil lu");
  ok(await guest.post("/api/invite/view", { token: stToken, seen: true }));
  assert.equal(ok(await view(stToken)).unread, 0);

  // « Je confirme » : les dates passent en confirmé, sans changer ; pas pour un autre lot ni pour le client.
  assert.equal((await guest.post("/api/invite/confirm", { token: stToken, lotId: "l3" })).status, 404);
  assert.equal((await guest.post("/api/invite/confirm", { token: clientToken, lotId: "l1" })).status, 403);
  ok(await guest.post("/api/invite/confirm", { token: stToken, lotId: "l1" }));
  assert.equal((await guest.post("/api/invite/confirm", { token: stToken, lotId: "l1" })).status, 409);
  const planning = ok(await hans.get(`${base}/planning`));
  const plomberie = JSON.stringify(planning);
  assert.ok(plomberie.includes("confirmed"));
  const [history] = await server.app.db.query("SELECT reason, guest_link_id FROM site_schedule_history WHERE lot_id = 'l1' ORDER BY id DESC LIMIT 1");
  assert.equal(history.reason, "Confirmé par Plomberie Dupont (lien sous-traitant)");

  // Avancement déclaré : photo obligatoire, en attente, ne compte pas avant validation.
  const claim = (body) => guest.post("/api/invite/avancement", { token: stToken, lotId: "l1", ...body });
  assert.equal((await claim({ percent: 50 })).status, 400);
  assert.equal((await claim({ percent: 33.5, photo: { dataUrl: PNG } })).status, 400, "pourcentage entier");
  assert.equal((await claim({ percent: 120, photo: { dataUrl: PNG } })).status, 400, "100 % au plus");
  assert.equal((await guest.post("/api/invite/avancement", { token: stToken, lotId: "l3", percent: 50, photo: { dataUrl: PNG } })).status, 404);
  ok(await claim({ percent: 50, photo: { dataUrl: PNG } }), 201);
  ok(await claim({ percent: 75, photo: { dataUrl: PNG }, note: "Reste les finitions" }), 201);
  let detail = ok(await hans.get(base));
  assert.deepEqual(detail.claims.map((c) => [c.lotName, c.percent, c.by, c.note]), [["Plomberie", 75, "Plomberie Dupont", "Reste les finitions"]], "la 2e déclaration remplace la 1re");
  assert.equal(detail.lots.find((lot) => lot.id === "l1").progress, 60, "pas encore compté");
  assert.deepEqual(ok(await hans.get("/api/terrain/a-traiter")).items.map((item) => [item.claims, item.total]), [[1, 1]], "une seule déclaration à valider (la 2e remplace la 1re)");
  assert.equal((await sarah.post(`${base}/declarations/${detail.claims[0].id}/valider`, {})).status, 403);
  const accepted = ok(await hans.post(`${base}/declarations/${detail.claims[0].id}/valider`, {}));
  assert.equal(accepted.lotProgress, 75);
  assert.equal((await hans.post(`${base}/declarations/${detail.claims[0].id}/valider`, {})).status, 409);
  detail = ok(await hans.get(base));
  assert.equal(detail.lots.find((lot) => lot.id === "l1").progress, 75);
  assert.equal(detail.claims.length, 0);
  assert.equal(ok(await view(stToken)).lots[0].claim.status, "accepted");
  assert.equal(ok(await hans.get("/api/terrain/a-traiter")).total, 0);

  ok(await claim({ percent: 100, photo: { dataUrl: PNG } }), 201);
  const pending = ok(await hans.get(base)).claims[0];
  ok(await hans.post(`${base}/declarations/${pending.id}/refuser`, { note: "Joints à reprendre" }));
  const refused = ok(await view(stToken)).lots[0];
  assert.deepEqual([refused.progress, refused.claim.status, refused.claim.note], [75, "rejected", "Joints à reprendre"]);

  // Compte rendu de visite clôturé : visible par le client en PDF, pas par le ST.
  const visit = ok(await hans.post(`${base}/visites`, { visitedOn: "2026-12-10" }), 201);
  ok(await hans.post(`${base}/visites/${visit.id}/observations`, { observation: "Réseaux conformes", lotId: "l1", photoId: plombPhoto.id }), 201);
  ok(await hans.post(`${base}/visites/${visit.id}/cloture`, {}));
  const withVisit = ok(await view(clientToken));
  assert.deepEqual(withVisit.visits.map((v) => v.visitedOn), ["2026-12-10"]);
  const pdf = await guest.get(withVisit.visits[0].url);
  assert.equal(pdf.status, 200);
  assert.equal(pdf.headers.get("content-type"), "application/pdf");
  assert.deepEqual(ok(await view(stToken)).visits, []);

  // Nouveau lien pour le même ST : l'ancien est remplacé. Révocation : vue et photos coupées.
  const again = ok(await hans.post(`${base}/liens`, { kind: "st", subcontractorKey: dupont.key }), 201);
  assert.equal((await view(stToken)).status, 410);
  assert.equal((await guest.get(photoUrl)).status, 404, "les photos d'un lien remplacé sont coupées");
  const newToken = again.url.split("#")[1];
  ok(await view(newToken));
  ok(await sarah.post(`${base}/liens/${again.link.id}/revoquer`, {}));
  assert.equal((await view(newToken)).status, 410);
  assert.equal((await sarah.post(`${base}/liens/${again.link.id}/revoquer`, {})).status, 404);

  // Rien d'effacé, suivi du bureau jamais réécrit.
  const [{ n }] = await server.app.db.query("SELECT count(*)::int AS n FROM site_guest_links");
  assert.equal(n, 3);
  const states = (await server.app.db.query("SELECT status FROM site_progress_claims ORDER BY id")).map((row) => row.status);
  assert.deepEqual(states, ["replaced", "accepted", "rejected"]);
  assert.equal((await server.app.stateStore.get()).version, before.version);
});
