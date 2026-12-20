"use strict";

// Service worker de Nova+ : appli installable, et mode hors connexion du terrain (Nova Prod).
//
// Règle : le réseau d'abord, toujours. Une copie n'est servie que si le réseau ne répond pas, et l'écran
// le dit (« Hors connexion · données du … ») : jamais une version périmée présentée comme à jour.
// - Écran terrain (page, scripts, styles) : gardé pour s'ouvrir sans réseau.
// - Lectures du terrain (/api/terrain/chantiers…, /api/auth/me) : dernière réponse gardée, datée (X-Nova-Cached-At).
// - Photos (/uploads/…, images seulement) : gardées à mesure qu'elles s'affichent, 400 au plus.
// Rien d'autre : devis, montants, CRM et administration ne sont jamais gardés sur le téléphone.
// Les archives ZIP de photos (…/photos.zip) passent toujours par le réseau.
// Les saisies faites sans réseau sont gardées par l'écran terrain lui-même (file d'attente), pas ici.
// À la déconnexion, l'écran efface ces copies (message « nova-clear »).

const SHELL = "nova-appli-v2";
const DATA = "nova-donnees-v1";
const PHOTOS = "nova-photos-v1";
const KEEP = new Set([SHELL, DATA, PHOTOS]);
const OFFLINE_FILES = ["/offline.html", "/icons/icon-192.png"];
const SHELL_FILES = new Set(["/terrain.html", "/terrain.js", "/terrain.css", "/nav.js", "/nav.css", "/manifest.webmanifest"]);
const MAX_PHOTOS = 400;

self.addEventListener("install", (event) => {
  event.waitUntil(caches.open(SHELL).then((cache) => cache.addAll(OFFLINE_FILES)).then(() => self.skipWaiting()));
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((key) => !KEEP.has(key)).map((key) => caches.delete(key))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener("message", (event) => {
  if (event.data?.type === "nova-clear") event.waitUntil(Promise.all([caches.delete(DATA), caches.delete(PHOTOS)]));
});

// Réponse réseau gardée seulement si elle est complète et vient bien de l'adresse demandée
// (une page de connexion servie à la place, après redirection, n'est jamais gardée).
const keepable = (response) => response && response.ok && !response.redirected && response.type === "basic";

async function networkFirst(request, cacheName, { stamp = false } = {}) {
  const cache = await caches.open(cacheName);
  try {
    const response = await fetch(request);
    if (keepable(response)) {
      if (stamp) {
        const headers = new Headers(response.headers);
        headers.set("X-Nova-Cached-At", new Date().toISOString());
        const body = await response.clone().blob();
        await cache.put(request, new Response(body, { status: response.status, statusText: response.statusText, headers }));
      } else {
        await cache.put(request, response.clone());
      }
    }
    return response;
  } catch (error) {
    const cached = await cache.match(request, { ignoreVary: true });
    if (cached) return cached;
    throw error;
  }
}

async function photoFirst(request) {
  const cache = await caches.open(PHOTOS);
  const cached = await cache.match(request);
  if (cached) return cached;
  const response = await fetch(request);
  if (keepable(response) && /^image\//.test(response.headers.get("Content-Type") || "")) {
    await cache.put(request, response.clone());
    const keys = await cache.keys();
    if (keys.length > MAX_PHOTOS) await Promise.all(keys.slice(0, keys.length - MAX_PHOTOS).map((key) => cache.delete(key)));
  }
  return response;
}

self.addEventListener("fetch", (event) => {
  const request = event.request;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  if (request.mode === "navigate") {
    if (url.pathname === "/terrain.html") {
      event.respondWith(networkFirst(request, SHELL).catch(async () => (await caches.match("/terrain.html", { ignoreSearch: true })) || caches.match("/offline.html")));
      return;
    }
    event.respondWith(fetch(request).catch(() => caches.match("/offline.html")));
    return;
  }
  if (request.method !== "GET") return;

  if (SHELL_FILES.has(url.pathname)) {
    event.respondWith(networkFirst(request, SHELL));
    return;
  }
  // Archive ZIP des photos : toujours le réseau, jamais gardée sur le téléphone.
  if (url.pathname.endsWith("/photos.zip")) return;
  if (url.pathname.startsWith("/api/terrain/chantiers") || url.pathname === "/api/auth/me") {
    event.respondWith(networkFirst(request, DATA, { stamp: true }));
    return;
  }
  if (url.pathname.startsWith("/uploads/")) event.respondWith(photoFirst(request));
});
