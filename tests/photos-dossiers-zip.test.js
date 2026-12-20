"use strict";

// Retours de Hans du 18/12 : dossiers photos datés (un par jour, nom facultatif) et téléchargement de
// plusieurs photos d'un coup (archive ZIP d'un dossier entier ou des photos cochées). Rien n'est effacé ni déplacé.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { startTestServer, loggedInClient } = require("./helpers");
const { crc32, safeName } = require("../lib/zip");

const PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const jpeg = () => `data:image/jpeg;base64,${Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), crypto.randomBytes(3000)]).toString("base64")}`;
const bytesOf = (dataUrl) => Buffer.from(dataUrl.split(",")[1], "base64");
const ok = (response, status = 200) => {
  assert.equal(response.status, status, JSON.stringify(response.data));
  return response.data;
};
const today = () => new Date().toLocaleDateString("sv-SE", { timeZone: "Europe/Paris" });

// Lecture d'une archive ZIP par son répertoire central (sans dépendance) : noms, CRC, contenus.
function readZip(buffer) {
  const end = buffer.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  assert.ok(end >= 0, "fin de répertoire central présente");
  const count = buffer.readUInt16LE(end + 10);
  let at = buffer.readUInt32LE(end + 16);
  const files = [];
  for (let i = 0; i < count; i += 1) {
    assert.equal(buffer.readUInt32LE(at), 0x02014b50);
    const flags = buffer.readUInt16LE(at + 8);
    const crc = buffer.readUInt32LE(at + 16);
    const size = buffer.readUInt32LE(at + 24);
    const nameLength = buffer.readUInt16LE(at + 28);
    const offset = buffer.readUInt32LE(at + 42);
    const name = buffer.subarray(at + 46, at + 46 + nameLength).toString("utf8");
    assert.equal(buffer.readUInt32LE(offset), 0x04034b50, `en-tête local de ${name}`);
    const localName = buffer.readUInt16LE(offset + 26);
    const start = offset + 30 + localName + buffer.readUInt16LE(offset + 28);
    const content = buffer.subarray(start, start + size);
    assert.equal(crc32(content), crc, `CRC de ${name}`);
    assert.equal(buffer.readUInt32LE(start + size), 0x08074b50, `descripteur après ${name}`);
    files.push({ name, flags, content });
    at += 46 + nameLength + buffer.readUInt16LE(at + 30) + buffer.readUInt16LE(at + 32);
  }
  return files;
}

const STATE = {
  projects: [
    {
      id: "ch-1", name: "Maison Test / Douai", client: "M. Test", address: "Douai", status: "En cours",
      lots: [{ id: "l1", name: "Plomberie", sale: 3000, progress: 0 }],
      documents: [], invoices: [],
    },
    { id: "ch-2", name: "Autre chantier", client: "Mme Autre", address: "Lille", status: "En cours", lots: [], documents: [], invoices: [] },
  ],
  subcontractors: [],
  suppliers: [],
};

test("dossiers photos : un par jour, nom facultatif saisi avec les photos ou après, jamais effacé par erreur", async (t) => {
  const server = await startTestServer({ stateJson: STATE });
  t.after(() => server.close());
  const hans = (await loggedInClient(server, { email: "hans@test.fr", role: "conducteur_travaux", name: "Hans" })).client;
  const karim = (await loggedInClient(server, { email: "karim@test.fr", role: "commercial", name: "Karim" })).client;
  const base = "/api/terrain/chantiers/ch-1";
  const before = await server.app.stateStore.get();
  const day = today();

  ok(await hans.post(`${base}/photos`, { photo: { dataUrl: jpeg() }, lotId: "l1", caption: "Mur nord", folder: "  Démolition  " }), 201);
  ok(await hans.post(`${base}/photos`, { photo: { dataUrl: PNG } }), 201); // sans nom : le dossier garde « Démolition »
  let detail = ok(await hans.get(base));
  assert.deepEqual(detail.folders, { [day]: "Démolition" });
  assert.ok(detail.photos.every((photo) => photo.day === day));

  // Renommer, puis retirer le nom : le dossier revient à sa date, aucune photo ne bouge.
  assert.deepEqual(ok(await hans.put(`${base}/photos/dossiers/${day}`, { name: "Réseaux posés" })), { day, name: "Réseaux posés" });
  assert.equal(ok(await hans.get(base)).folders[day], "Réseaux posés");
  ok(await hans.put(`${base}/photos/dossiers/${day}`, { name: "" }));
  detail = ok(await hans.get(base));
  assert.deepEqual(detail.folders, {});
  assert.equal(detail.photos.length, 2);

  // Garde-fous : date invalide, jour sans photo, autre chantier, droits, sans connexion.
  assert.equal((await hans.put(`${base}/photos/dossiers/2026-13-45`, { name: "X" })).status, 400);
  assert.equal((await hans.put(`${base}/photos/dossiers/2020-01-01`, { name: "X" })).status, 404);
  assert.equal((await hans.put(`/api/terrain/chantiers/ch-2/photos/dossiers/${day}`, { name: "X" })).status, 404);
  assert.equal((await karim.put(`${base}/photos/dossiers/${day}`, { name: "X" })).status, 403);
  assert.equal((await server.client().put(`${base}/photos/dossiers/${day}`, { name: "X" })).status, 401);

  // Le nom est nettoyé (60 caractères, pas de retour à la ligne).
  ok(await hans.put(`${base}/photos/dossiers/${day}`, { name: `Avant\ntravaux ${"x".repeat(80)}` }));
  assert.equal(ok(await hans.get(base)).folders[day], `Avant travaux ${"x".repeat(46)}`);

  // Le suivi du bureau n'est jamais réécrit.
  assert.deepEqual(await server.app.stateStore.get(), before);
});

test("téléchargement groupé : ZIP d'un dossier ou des photos cochées, contenus identiques, rien de modifié", async (t) => {
  const server = await startTestServer({ stateJson: STATE });
  t.after(() => server.close());
  const { client: hans } = await loggedInClient(server, { email: "hans@test.fr", role: "conducteur_travaux", name: "Hans" });
  const sarah = (await loggedInClient(server, { email: "sarah@test.fr", role: "secretariat", name: "Sarah" })).client;
  const base = "/api/terrain/chantiers/ch-1";
  const day = today();
  const sent = [jpeg(), jpeg(), PNG];
  const photos = [];
  photos.push(ok(await hans.post(`${base}/photos`, { photo: { dataUrl: sent[0] }, lotId: "l1", caption: "Mur nord: avant/après", folder: "Démolition" }), 201));
  photos.push(ok(await hans.post(`${base}/photos`, { photo: { dataUrl: sent[1] }, room: "Cuisine", internal: true }), 201));
  photos.push(ok(await hans.post(`${base}/photos`, { photo: { dataUrl: sent[2] } }), 201));
  const other = ok(await hans.post("/api/terrain/chantiers/ch-2/photos", { photo: { dataUrl: PNG } }), 201);
  const rowsBefore = await server.app.db.query("SELECT * FROM site_photos ORDER BY id");
  const fetchZip = async (query, cookie = hans.cookie) => {
    const response = await fetch(`${server.base}${base}/photos.zip?${query}`, { headers: cookie ? { Cookie: cookie } : {} });
    return { status: response.status, headers: response.headers, body: Buffer.from(await response.arrayBuffer()) };
  };

  // Dossier entier (le bouton « ZIP » d'un jour) : les 3 photos, dans l'ordre de prise, octet pour octet.
  const folder = await fetchZip(`jour=${day}`);
  assert.equal(folder.status, 200, folder.body.toString());
  assert.equal(folder.headers.get("content-type"), "application/zip");
  assert.equal(folder.headers.get("cache-control"), "no-store");
  assert.match(folder.headers.get("content-disposition"), /^attachment; filename="Photos Maison Test Douai .+\.zip"; filename\*=UTF-8''Photos%20Maison%20Test%20Douai%20/);
  assert.ok(decodeURIComponent(folder.headers.get("content-disposition").split("''")[1]).endsWith(`${day} Démolition.zip`));
  const files = readZip(folder.body);
  assert.equal(files.length, 3);
  assert.ok(files.every((file) => file.name.startsWith(`${day} Démolition/`) && file.flags === 0x0808), files.map((file) => file.name).join(", "));
  assert.match(files[0].name, /\/001 \d\dh\d\d Plomberie - Mur nord avant après\.jpg$/);
  assert.match(files[1].name, /\/002 \d\dh\d\d Cuisine\.jpg$/);
  assert.match(files[2].name, /\/003 \d\dh\d\d\.png$/);
  files.forEach((file, index) => assert.ok(file.content.equals(bytesOf(sent[index])), `contenu de ${file.name}`));

  // Photos cochées (deux sur trois), dans le désordre : rangées dans l'ordre de prise.
  const picked = readZip((await fetchZip(`ids=${photos[2].id},${photos[0].id}`)).body);
  assert.equal(picked.length, 2);
  assert.ok(picked[0].content.equals(bytesOf(sent[0])) && picked[1].content.equals(bytesOf(sent[2])));

  // La secrétaire (lecture du terrain) télécharge aussi ; garde-fous.
  assert.equal((await fetchZip(`ids=${photos[0].id}`, sarah.cookie)).status, 200);
  assert.equal((await fetchZip(`ids=${photos[0].id}`, null)).status, 401);
  assert.equal((await fetchZip("ids=")).status, 400);
  assert.equal((await fetchZip("ids=1;DROP")).status, 400);
  assert.equal((await fetchZip(`ids=${other.id}`)).status, 404, "une photo d'un autre chantier n'est jamais servie");
  assert.equal((await fetchZip(`ids=${Array.from({ length: 301 }, (_, i) => i + 1).join(",")}`)).status, 413);
  assert.equal((await fetchZip("jour=2020-01-01")).status, 404);
  assert.equal((await fetchZip("jour=demain")).status, 400);

  // Fichier perdu sur le disque : l'archive le signale au lieu d'échouer.
  const [lost] = await server.app.db.query("SELECT file_key FROM site_photos WHERE id = $1", [photos[2].id]);
  const lostPath = path.join(server.dataDir, "uploads", lost.file_key);
  const saved = fs.readFileSync(lostPath);
  fs.renameSync(lostPath, `${lostPath}.mis-de-cote`);
  const partial = readZip((await fetchZip(`jour=${day}`)).body);
  fs.writeFileSync(lostPath, saved);
  fs.rmSync(`${lostPath}.mis-de-cote`);
  assert.deepEqual(partial.map((file) => file.name.split("/").pop().slice(0, 3)), ["001", "002", "Pho"]);
  assert.match(partial[2].content.toString("utf8"), /introuvable[\s\S]*003 \d\dh\d\d\.png/);

  // Lecture seule : aucune photo modifiée ; chaque téléchargement est tracé.
  assert.deepEqual(await server.app.db.query("SELECT * FROM site_photos ORDER BY id"), rowsBefore);
  const [{ n }] = await server.app.db.query("SELECT count(*)::int AS n FROM audit_log WHERE action = 'terrain.photo_zip'");
  assert.ok(n >= 4);
});

test("ZIP : noms de fichiers sûrs, et l'archive n'est jamais gardée par le service worker", async () => {
  assert.equal(safeName('a/b\\c:d*e?f"g<h>i|j\nk'), "a b c d e f g h i j k");
  assert.equal(safeName("...caché"), "caché");
  assert.equal(crc32(Buffer.from("123456789")), 0xcbf43926);
  const worker = fs.readFileSync(path.join(__dirname, "..", "sw.js"), "utf8");
  assert.ok(worker.indexOf('endsWith("/photos.zip")) return;') < worker.indexOf('startsWith("/api/terrain/chantiers")'));
});
