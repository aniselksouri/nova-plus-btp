"use strict";

// Import des plans depuis Visuary : un faux serveur Visuary qui suit la doc publique (dev.visuary.com).
// Le jeton ne quitte jamais le serveur ; sans jeton, rien n'apparaît ; Visuary n'est jamais modifié
// (lecture seule, GET uniquement) ; le plan importé suit l'ajout habituel (origine « Visuary »).

const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const { startTestServer, loggedInClient } = require("./helpers");

const PNG = `data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==`;
const TOKEN = "jeton-visuary-de-test";
const PDF = Buffer.from("%PDF-1.4\n% plan Visuary\n%%EOF\n");
const STATE = {
  projects: [{ id: "ch-1", name: "Maison Test", status: "En cours", documents: [], invoices: [], lots: [{ id: "l1", name: "Plomberie", sale: 1000 }] }],
  subcontractors: [],
  suppliers: [],
};
const ok = (response, status = 200) => {
  assert.equal(response.status, status, JSON.stringify(response.data));
  return response.data;
};

async function fakeVisuary() {
  const calls = [];
  const server = http.createServer((request, response) => {
    calls.push({ method: request.method, url: request.url, auth: request.headers.authorization });
    const send = (status, body, type = "application/json") => {
      response.writeHead(status, { "Content-Type": type });
      response.end(type === "application/json" ? JSON.stringify(body) : body);
    };
    if (request.headers.authorization !== `Bearer ${TOKEN}`) return send(401, { error: "unauthorized" });
    const url = new URL(request.url, "http://visuary.test");
    const route = url.pathname.replace(/^\/public\/v1/, "");
    if (request.method !== "GET") return send(405, { error: "read only" });
    if (route === "/workspaces") return send(200, [{ id: 12, name: "HSM Rénovation" }, { id: 13, name: "Archives" }]);
    if (route === "/workspaces/12/plans") return send(200, [
      { id: 501, name: "Maison Lefebvre", workspace_id: 12, created_at: "2026-11-02T10:00:00Z", updated_at: "2026-12-10T09:00:00Z" },
      { id: 502, name: "Appartement Queneau", workspace_id: 12, created_at: "2026-10-01T10:00:00Z", updated_at: "2026-10-05T09:00:00Z" },
    ]);
    if (route === "/workspaces/13/plans") return send(200, []);
    if (route === "/plans/shared") return send(200, [
      { id: 501, name: "Maison Lefebvre", workspace_id: 12, updated_at: "2026-12-10T09:00:00Z" },
      { id: 777, name: "Plan partagé par l'architecte", workspace_id: 99, updated_at: "2026-12-12T09:00:00Z" },
    ]);
    if (route === "/plan/501/exec/pdf" || route === "/plan/501/pdf") return send(200, PDF, "application/pdf");
    if (route === "/plan/502/exec/pdf") return send(403, { error: "subscription required for this export" });
    if (route === "/plan/503/exec/pdf") return send(200, "<html>pas un pdf</html>", "text/html");
    return send(404, { error: "not found" });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { calls, url: `http://127.0.0.1:${server.address().port}/public/v1`, close: () => new Promise((resolve) => server.close(resolve)) };
}

test("Visuary : liste des plans, PDF du plan choisi, import avec l'origine Visuary, jeton jamais exposé", async (t) => {
  const visuary = await fakeVisuary();
  t.after(() => visuary.close());
  const server = await startTestServer({ stateJson: STATE, env: { VISUARY_TOKEN: TOKEN, VISUARY_API_URL: visuary.url } });
  t.after(() => server.close());
  const hans = (await loggedInClient(server, { email: "hans@test.fr", role: "conducteur_travaux", name: "Hans" })).client;
  const sarah = (await loggedInClient(server, { email: "secretariat@test.fr", role: "secretariat", name: "Sarah" })).client;
  const plans = "/api/terrain/chantiers/ch-1/plans";

  // Le bouton n'est proposé qu'à ceux qui ajoutent des plans.
  assert.equal(ok(await hans.get(plans)).visuary, true);
  assert.equal(ok(await sarah.get(plans)).visuary, false);
  assert.equal((await sarah.get(`${plans}/visuary`)).status, 403);
  assert.equal((await hans.get("/api/terrain/chantiers/inconnu/plans/visuary")).status, 404);

  // Liste : plans de chaque espace + partagés, sans doublon, le plus récent d'abord ; jamais le jeton.
  const listResponse = await hans.get(`${plans}/visuary`);
  const list = ok(listResponse).plans;
  assert.deepEqual(list.map((plan) => [plan.id, plan.name, plan.workspace]), [
    ["777", "Plan partagé par l'architecte", "Partagé avec vous"],
    ["501", "Maison Lefebvre", "HSM Rénovation"],
    ["502", "Appartement Queneau", "HSM Rénovation"],
  ]);
  assert.ok(!JSON.stringify(listResponse.data).includes(TOKEN), "le jeton ne part jamais vers le téléphone");
  assert.ok(visuary.calls.every((call) => call.auth === `Bearer ${TOKEN}`), "chaque appel porte le jeton");

  // PDF : plan coté par défaut, plan 2D au choix, niveau transmis ; erreurs traduites.
  const pdf = await hans.get(`${plans}/visuary/501/pdf?niveau=1`);
  assert.equal(pdf.status, 200);
  assert.equal(pdf.headers.get("content-type"), "application/pdf");
  assert.equal(pdf.headers.get("cache-control"), "no-store");
  assert.ok(pdf.data.startsWith("%PDF-"));
  assert.equal(visuary.calls.at(-1).url, "/public/v1/plan/501/exec/pdf?floor=1");
  ok(await hans.get(`${plans}/visuary/501/pdf?type=plan`));
  assert.equal(visuary.calls.at(-1).url, "/public/v1/plan/501/pdf");
  assert.equal((await hans.get(`${plans}/visuary/502/pdf`)).status, 403, "abonnement insuffisant");
  assert.match((await hans.get(`${plans}/visuary/502/pdf`)).data.error, /n.a pas l.abonnement qui autorise les exports/);
  assert.equal((await hans.get(`${plans}/visuary/503/pdf`)).status, 502, "réponse qui n'est pas un PDF");
  assert.equal((await hans.get(`${plans}/visuary/999/pdf`)).status, 404);
  assert.equal((await hans.get(`${plans}/visuary/${encodeURIComponent("../workspaces")}/pdf`)).status, 400, "identifiant contrôlé");
  assert.equal((await sarah.get(`${plans}/visuary/501/pdf`)).status, 403);
  assert.ok(visuary.calls.every((call) => call.method === "GET"), "Visuary n'est jamais modifié");

  // L'ajout reprend le chemin habituel : origine Visuary, PDF d'origine gardé tel quel.
  const added = ok(await hans.post(plans, {
    name: "Maison Lefebvre · Rez-de-chaussée", source: "visuary", sourceDetail: "« Maison Lefebvre » (n° 501) · plan coté · version du 10/12/2026",
    image: { dataUrl: PNG }, original: { name: "Maison Lefebvre.pdf", dataUrl: `data:application/pdf;base64,${PDF.toString("base64")}` }, page: 1,
  }), 201);
  assert.equal(added.sourceLabel, "Visuary");
  assert.match(added.origin, /^Visuary · « Maison Lefebvre » \(n° 501\) · plan coté · version du 10\/12\/2026 · ajouté par Hans le /);
  assert.equal((await hans.get(added.originalUrl)).status, 200);
});

test("Visuary : sans jeton, rien n'est proposé ; jeton refusé ou Visuary injoignable, message clair", async (t) => {
  const visuary = await fakeVisuary();
  t.after(() => visuary.close());
  const off = await startTestServer({ stateJson: STATE });
  t.after(() => off.close());
  const hans = (await loggedInClient(off, { email: "hans@test.fr", role: "conducteur_travaux", name: "Hans" })).client;
  assert.equal(ok(await hans.get("/api/terrain/chantiers/ch-1/plans")).visuary, false);
  assert.equal((await hans.get("/api/terrain/chantiers/ch-1/plans/visuary")).status, 404);
  assert.equal((await hans.get("/api/terrain/chantiers/ch-1/plans/visuary/501/pdf")).status, 404);

  const wrong = await startTestServer({ stateJson: STATE, env: { VISUARY_TOKEN: "mauvais-jeton", VISUARY_API_URL: visuary.url } });
  t.after(() => wrong.close());
  const hans2 = (await loggedInClient(wrong, { email: "hans@test.fr", role: "conducteur_travaux", name: "Hans" })).client;
  const refused = await hans2.get("/api/terrain/chantiers/ch-1/plans/visuary");
  assert.equal(refused.status, 502);
  assert.match(refused.data.error, /refuse le jeton/);
  assert.ok(!JSON.stringify(refused.data).includes("mauvais-jeton"));

  const down = await startTestServer({ stateJson: STATE, env: { VISUARY_TOKEN: TOKEN, VISUARY_API_URL: "http://127.0.0.1:9/public/v1" } });
  t.after(() => down.close());
  const hans3 = (await loggedInClient(down, { email: "hans@test.fr", role: "conducteur_travaux", name: "Hans" })).client;
  const unreachable = await hans3.get("/api/terrain/chantiers/ch-1/plans/visuary");
  assert.equal(unreachable.status, 502);
  assert.match(unreachable.data.error, /Visuary ne répond pas/);
});
