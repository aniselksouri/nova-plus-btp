"use strict";

// Service worker de Nova+ : rend l'appli installable sur téléphone et tablette.
// Volontairement minimal : AUCUNE donnée ni aucun écran n'est mis en cache, pour ne jamais
// afficher une version périmée d'un chantier ou d'un montant. Seule la page « pas de réseau »
// est gardée, pour remplacer l'écran d'erreur du navigateur quand le chantier n'a pas de réseau.
// Le mode hors connexion (photos et avancement en attente d'envoi) viendra avec Nova Prod 2.

const CACHE = "nova-hors-ligne-v1";
const OFFLINE_FILES = ["/offline.html", "/icons/icon-192.png"];

self.addEventListener("install", (event) => {
  event.waitUntil(caches.open(CACHE).then((cache) => cache.addAll(OFFLINE_FILES)).then(() => self.skipWaiting()));
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((key) => key !== CACHE).map((key) => caches.delete(key))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener("fetch", (event) => {
  // Seules les ouvertures de page sont concernées ; API, fichiers et documents passent tels quels.
  if (event.request.mode !== "navigate") return;
  event.respondWith(fetch(event.request).catch(() => caches.match("/offline.html")));
});
