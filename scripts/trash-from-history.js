"use strict";

// Remet dans la corbeille un chantier supprimé AVANT l'existence de la corbeille, à partir de
// l'historique des versions. N'écrit que dans la corbeille (project_trash) : les données de Nova+
// ne sont pas modifiées. L'administrateur décide ensuite de le remettre ou non (Administration →
// Sécurité des données → Corbeille des chantiers).
//   npm run trash:from-history                       → liste les chantiers absents des données actuelles
//   npm run trash:from-history -- --project <id>     → copie sa dernière version connue dans la corbeille

const { run } = require("./cli-context");

run(async ({ db, auth }, args) => {
  const [current] = await db.query("SELECT version, data FROM app_state WHERE id = 1");
  const presentIds = new Set((current?.data?.projects || []).map((project) => String(project?.id ?? "")));
  const history = await db.query("SELECT version, saved_at, data FROM app_state_history ORDER BY version DESC");
  const lastSeen = new Map();
  for (const row of history) {
    for (const project of row.data?.projects || []) {
      const id = String(project?.id ?? "");
      if (!id || presentIds.has(id) || lastSeen.has(id)) continue;
      lastSeen.set(id, { version: row.version, savedAt: row.saved_at, project });
    }
  }
  const trashed = new Set((await db.query("SELECT project_id FROM project_trash WHERE restored_at IS NULL")).map((row) => row.project_id));

  if (!args.project) {
    if (!lastSeen.size) return console.log("Aucun chantier supprimé retrouvé dans l'historique.");
    for (const [id, seen] of lastSeen) {
      const p = seen.project;
      console.log(`${id}\t${p.name}\tclient ${p.client || "—"}\tdernière version v${seen.version} (${new Date(seen.savedAt).toISOString()})\t${(p.lots || []).length} lots, ${(p.invoices || []).length} factures${trashed.has(id) ? "\tdéjà en corbeille" : ""}`);
    }
    return;
  }

  const seen = lastSeen.get(String(args.project));
  if (!seen) throw new Error("Chantier introuvable dans l'historique, ou toujours présent dans les données.");
  if (trashed.has(String(args.project))) throw new Error("Ce chantier est déjà dans la corbeille.");
  const [row] = await db.query(
    "INSERT INTO project_trash (project_id, name, data, removed_version) VALUES ($1, $2, $3::jsonb, $4) RETURNING id",
    [String(args.project), String(seen.project.name || ""), JSON.stringify(seen.project), seen.version + 1],
  );
  await auth.audit({ action: "state.trash_from_history", entity: "project", entityId: String(args.project), details: { trashId: row.id, fromVersion: seen.version } });
  console.log(`« ${seen.project.name} » (version v${seen.version}) copié dans la corbeille (n° ${row.id}). Les données de Nova+ n'ont pas été modifiées.`);
});
