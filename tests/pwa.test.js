"use strict";

// Appli installable (lot 0 Nova Prod) : manifeste, icônes et service worker servis sans session,
// sans rien ouvrir d'autre au public.

const test = require("node:test");
const assert = require("node:assert/strict");
const { startTestServer } = require("./helpers");

test("PWA : manifeste, icônes, service worker et page hors réseau accessibles sans session", async () => {
  const server = await startTestServer();
  try {
    const client = server.client();
    const manifest = await client.get("/manifest.webmanifest");
    assert.equal(manifest.status, 200);
    assert.match(manifest.headers.get("content-type"), /application\/manifest\+json/);
    const data = typeof manifest.data === "string" ? JSON.parse(manifest.data) : manifest.data;
    assert.equal(data.display, "standalone");
    assert.equal(data.start_url, "/");
    assert.ok(data.icons.some((icon) => icon.purpose === "maskable"));

    for (const icon of [...data.icons.map((entry) => entry.src), "/icons/apple-touch-icon.png", "/icons/favicon-32.png"]) {
      const response = await fetch(server.base + icon);
      assert.equal(response.status, 200, icon);
      assert.equal(response.headers.get("content-type"), "image/png", icon);
      const bytes = Buffer.from(await response.arrayBuffer());
      assert.ok(bytes.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47])), `${icon} est un PNG`);
    }

    const worker = await client.get("/sw.js");
    assert.equal(worker.status, 200);
    assert.match(worker.headers.get("content-type"), /javascript/);
    // Aucune réponse d'API ni écran n'est mis en cache : seules les navigations ont un repli.
    assert.match(worker.data, /mode !== "navigate"/);

    const offline = await client.get("/offline.html");
    assert.equal(offline.status, 200);
    assert.match(offline.data, /Pas de réseau/);
  } finally {
    await server.close();
  }
});

test("PWA : le reste de l'appli reste fermé sans session", async () => {
  const server = await startTestServer();
  try {
    const client = server.client();
    for (const url of ["/", "/index.html", "/devis.html", "/nav.js", "/icons/autre.png"]) {
      const response = await client.get(url);
      assert.equal(response.status, 302, url);
      assert.equal(response.headers.get("location"), "/login.html", url);
    }
    const login = await client.get("/login.html");
    assert.match(login.data, /rel="manifest" href="\/manifest.webmanifest"/);
  } finally {
    await server.close();
  }
});
