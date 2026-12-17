import { defineRailway, github, project, service, volume } from "railway/iac";

// Configuration Railway de Nova+ (remplace railway.json, abandonné par Railway).
// Railway ne lit pas ce fichier pendant les déploiements : il ne s'applique
// qu'avec `railway config plan` puis `railway config apply`, par environnement.
//
// RÈGLE : toujours lancer `railway config plan` et lire le plan avant un apply.
// Le plan doit afficher « 0 to destroy ». Ne jamais utiliser --confirm-destructive.
//
// « partial » : ce fichier ne gère que le service web et son volume. La base
// Postgres et les autres volumes (dont l'ancien volume non rattaché
// nova-plus-btp-nova-data) ne lui appartiennent pas et sont laissés tels quels.
export const partial = "nova-plus-btp";

// Volume de données actuel (documents, sauvegardes) : déclaré par son nom exact
// pour qu'un apply ne le détache jamais. Taille et région = valeurs actuelles
// exactes (une valeur absente ou plus petite serait lue comme une réduction).
const DATA_VOLUME = "nova-plus-btp-nova-d-2026-09-29 16:06 UTC";

export default defineRailway((ctx) => {
  const prod = ctx.environment === "production";
  const data = volume(DATA_VOLUME, { region: "sfo", sizeMB: prod ? 100000 : 50000 });

  const novaPlusBtp = service("nova-plus-btp", {
    // Production : déployée automatiquement depuis main. Staging : `railway up`.
    source: github("aniselksouri/nova-plus-btp", {
      branch: prod ? "main" : "feature/socle-v2",
      checkSuites: false,
    }),
    // Le Dockerfile du dépôt est le vrai mode de construction.
    build: { builder: "DOCKERFILE", dockerfilePath: "/Dockerfile", buildCommand: "npm install", buildEnvironment: "V3" },
    start: "node server.js",
    healthcheck: "/api/health",
    healthcheckTimeout: 100,
    // Redémarrage : défaut Railway (ON_FAILURE, 10 essais), vérifié sur le déploiement.
    replicas: { sfo: 1 },
    volumeMounts: { "/data": data },
  });

  return project("radiant-analysis", {
    // Les variables (secrets, DATABASE_URL, DATA_DIR…) restent gérées dans Railway.
    variables: { managed: false },
    resources: [novaPlusBtp, data],
  });
});
