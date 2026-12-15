"use strict";

// Nova Prod — import des plans depuis Visuary (API publique, https://dev.visuary.com).
// Le jeton personnel du compte Visuary de l'entreprise (Visuary › Settings › API Access › Personal tokens)
// est lu dans la variable VISUARY_TOKEN : il ne quitte jamais le serveur, le téléphone ne voit que la liste
// des plans et le PDF exporté. Sans jeton, le bouton « Importer depuis Visuary » n'apparaît pas.
// Visuary ne prévient pas quand un plan change (pas de webhook) : on importe à la demande, et l'écran signale
// un plan modifié dans Visuary depuis son import. Rien n'est écrit chez Visuary : lecture seule.
//
// Points de l'API utilisés (base https://api.visuary.com/public/v1) :
//   GET /workspaces                       espaces de travail { id, name }
//   GET /workspaces/{id}/plans            plans non archivés { id, name, workspace_id, created_at, updated_at }
//   GET /plans/shared                     plans partagés avec le compte
//   GET /plan/{id}/pdf                    plan 2D en PDF (abonnement Essentiel ou Intégral)
//   GET /plan/{id}/exec/pdf               plan d'exécution coté (abonnement Essentiel ou Intégral)
//   paramètre facultatif floor (niveau, à partir de 0)

const { httpError } = require("./security");

const DEFAULT_BASE = "https://api.visuary.com/public/v1";
const MAX_PDF_BYTES = 25 * 1024 * 1024; // même limite que le PDF d'origine d'un plan
const TIMEOUT_MS = 25000;
const KINDS = { exec: { path: "exec/pdf", label: "plan coté" }, plan: { path: "pdf", label: "plan 2D" } };

const text = (value, max) => String(value ?? "").trim().slice(0, max);
const validId = (value) => /^[A-Za-z0-9_-]{1,64}$/.test(String(value ?? ""));

function createVisuary({ env = {}, fetchImpl = globalThis.fetch, logger } = {}) {
  const token = text(env.VISUARY_TOKEN, 4096);
  const base = text(env.VISUARY_API_URL, 300).replace(/\/+$/, "") || DEFAULT_BASE;
  const configured = Boolean(token);

  async function call(path, { binary = false } = {}) {
    if (!configured) throw httpError(404, "Visuary n'est pas relié à Nova+.");
    let response;
    try {
      response = await fetchImpl(`${base}${path}`, {
        headers: { Authorization: `Bearer ${token}`, Accept: binary ? "application/pdf" : "application/json" },
        signal: AbortSignal.timeout(TIMEOUT_MS),
        redirect: "follow",
      });
    } catch (failure) {
      logger?.warn?.("visuary.unreachable", { path: path.replace(/\/plan\/[^/]+/, "/plan/:id"), message: failure.message });
      throw httpError(502, "Visuary ne répond pas. Réessayez dans un instant.");
    }
    if (response.status === 401) throw httpError(502, "Visuary refuse le jeton de connexion : il faut en recréer un dans Visuary (Settings › API Access).");
    if (response.status === 403) {
      // Visuary dit pourquoi : « subscription required for this export » = le compte relié n'a pas l'abonnement
      // payant qui ouvre les exports (constaté le 15/12/2026 sur le compte HSM : liste des plans lisible, exports refusés).
      const reason = await response.text().catch(() => "");
      if (/subscription/i.test(reason)) throw httpError(403, "Le compte Visuary relié n'a pas l'abonnement qui autorise les exports de plans (Essentiel ou Intégral) : Visuary refuse d'envoyer le PDF.");
      throw httpError(403, "Ce plan n'est pas accessible avec le compte Visuary relié.");
    }
    if (response.status === 404) throw httpError(404, "Plan introuvable dans Visuary (supprimé ou archivé ?).");
    if (!response.ok) throw httpError(502, `Visuary a répondu par une erreur (${response.status}). Réessayez plus tard.`);
    if (!binary) {
      try {
        return await response.json();
      } catch {
        throw httpError(502, "Réponse de Visuary illisible.");
      }
    }
    const declared = Number(response.headers.get("content-length") || 0);
    if (declared > MAX_PDF_BYTES) throw httpError(413, "PDF Visuary trop lourd (25 Mo maximum) : choisissez un seul niveau.");
    const buffer = Buffer.from(await response.arrayBuffer());
    if (buffer.length > MAX_PDF_BYTES) throw httpError(413, "PDF Visuary trop lourd (25 Mo maximum) : choisissez un seul niveau.");
    if (buffer.subarray(0, 5).toString("latin1") !== "%PDF-") throw httpError(502, "Visuary n'a pas renvoyé un PDF.");
    return buffer;
  }

  const asArray = (value) => (Array.isArray(value) ? value : Array.isArray(value?.data) ? value.data : []);

  // Tous les plans visibles par le compte relié : ceux de chaque espace de travail, puis les plans partagés.
  // Le plus récemment modifié d'abord.
  async function listPlans() {
    const workspaces = asArray(await call("/workspaces")).filter((space) => validId(space?.id));
    const names = new Map(workspaces.map((space) => [String(space.id), text(space.name, 120)]));
    const lists = await Promise.all(workspaces.map((space) => call(`/workspaces/${encodeURIComponent(space.id)}/plans`)));
    let shared = [];
    try {
      shared = asArray(await call("/plans/shared"));
    } catch (failure) {
      if (failure.status !== 404 && failure.status !== 403) throw failure;
    }
    const seen = new Map();
    for (const [index, plan] of [...lists.flatMap(asArray), ...shared].entries()) {
      if (!validId(plan?.id) || seen.has(String(plan.id))) continue;
      const workspaceId = plan.workspace_id ?? plan.workspaceId;
      seen.set(String(plan.id), {
        id: String(plan.id),
        name: text(plan.name, 120) || `Plan ${plan.id}`,
        workspace: names.get(String(workspaceId)) || (index >= lists.flatMap(asArray).length ? "Partagé avec vous" : ""),
        createdAt: plan.created_at || plan.createdAt || null,
        updatedAt: plan.updated_at || plan.updatedAt || null,
      });
    }
    const time = (plan) => Date.parse(plan.updatedAt || plan.createdAt || "") || 0;
    return [...seen.values()].sort((a, b) => time(b) - time(a));
  }

  // PDF d'un plan : plan coté (exécution) ou plan 2D, tous niveaux ou un seul (floor à partir de 0).
  async function exportPdf(planId, { kind = "exec", floor } = {}) {
    if (!validId(planId)) throw httpError(400, "Plan Visuary invalide.");
    const chosen = KINDS[kind] ? kind : "exec";
    const query = Number.isInteger(floor) && floor >= 0 && floor < 50 ? `?floor=${floor}` : "";
    const buffer = await call(`/plan/${encodeURIComponent(planId)}/${KINDS[chosen].path}${query}`, { binary: true });
    return { buffer, kind: chosen, label: KINDS[chosen].label };
  }

  return { configured, listPlans, exportPdf };
}

module.exports = { createVisuary, VISUARY_KINDS: KINDS };
