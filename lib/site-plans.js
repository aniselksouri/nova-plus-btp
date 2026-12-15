"use strict";

// Nova Prod — plans du logement (socle Archireport, cahier p. 1 : « observations placées sur le plan »).
// Un plan = une image (photo, capture, export JPG/PNG, ou page d'un PDF rendue sur le téléphone), un par niveau.
// Son origine est toujours dite (plan d'architecte, du client, relevé de l'entreprise, Visuary) et le PDF
// d'origine est gardé tel quel à côté de l'image : on peut toujours revenir au document source.
// Les observations de visite, les réserves et les désordres y sont placés d'un doigt (coordonnées 0 à 1,
// relatives à l'image) et rattachés à une pièce ; ils figurent sur l'écran terrain, le compte rendu et le PV.
// Rien ne s'efface : un plan retiré est seulement marqué, ses points restent en base et dans les documents.

const permissions = require("./permissions");
const { httpError } = require("./security");

const text = (value, max) => String(value ?? "").trim().slice(0, max);
const MAX_PLANS = 30;
const MAX_ORIGINAL_BYTES = 25 * 1024 * 1024;
const SOURCES = {
  architecte: "Plan d'architecte",
  client: "Plan fourni par le client",
  releve: "Relevé de l'entreprise",
  visuary: "Visuary",
  autre: "Autre origine",
};
const LEVEL_LABELS = { info: "Constat", todo: "À faire", urgent: "Urgent" };
const RESERVE_STATES = { open: "À lever", declared: "Levée déclarée", lifted: "Levée", reported: "À qualifier", refused: "Hors garantie" };

const frDay = (value) => (value ? new Date(value).toLocaleDateString("fr-FR", { timeZone: "Europe/Paris", day: "numeric", month: "long", year: "numeric" }) : "");

// « Plan d'architecte · Cabinet Martin, indice B · ajouté par Hans le 15 décembre 2026 »
function provenance(row, by) {
  const added = by || row.created_at ? `ajouté${by ? ` par ${by}` : ""}${row.created_at ? ` le ${frDay(row.created_at)}` : ""}` : null;
  return [SOURCES[row.source] || SOURCES.autre, row.source_detail, added].filter(Boolean).join(" · ");
}

// Placement envoyé avec une observation, une réserve ou un désordre : { planId, planX, planY, room }.
// Sans plan : seule la pièce est gardée. Avec un plan : il doit appartenir au chantier et ne pas être retiré.
async function readPlacement(db, projectId, body) {
  const room = text(body?.room, 80) || null;
  if (body?.planId === undefined || body?.planId === null || body?.planId === "") return { planId: null, planX: null, planY: null, room };
  const [plan] = /^\d{1,15}$/.test(String(body.planId))
    ? await db.query("SELECT id FROM site_plans WHERE id = $1 AND project_id = $2 AND removed_at IS NULL", [body.planId, projectId])
    : [];
  if (!plan) throw httpError(404, "Plan introuvable sur ce chantier.");
  const x = Number(body.planX);
  const y = Number(body.planY);
  if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || x > 1 || y < 0 || y > 1) throw httpError(400, "Touchez le plan pour placer le point.");
  return { planId: Number(plan.id), planX: Math.round(x * 10000) / 10000, planY: Math.round(y * 10000) / 10000, room };
}

// Pages « plan » des PDF : un plan par page, points numérotés comme dans le document, légende sous le plan.
// `points` = [{ planId, x, y, number, color, room, text, detail, state }] ; les plans retirés depuis restent
// imprimés (le document dit vrai), avec leur origine.
async function planPages(db, fileStore, projectId, points) {
  const placed = points.filter((point) => point.planId);
  if (!placed.length) return [];
  const ids = [...new Set(placed.map((point) => String(point.planId)))];
  const rows = await db.query(
    `SELECT p.id, p.name, p.file_key, p.source, p.source_detail, p.created_at, u.display_name AS created_by_name
       FROM site_plans p LEFT JOIN users u ON u.id = p.created_by
      WHERE p.project_id = $1 AND p.id = ANY($2::bigint[]) ORDER BY p.id`,
    [projectId, ids],
  );
  return rows.map((row) => ({
    name: row.name,
    origin: provenance(row, row.created_by_name),
    imagePath: fileStore.resolve(row.file_key),
    pins: placed
      .filter((point) => String(point.planId) === String(row.id))
      .sort((a, b) => a.number - b.number)
      .map(({ x, y, number, color, room = "", text: label = "", detail = "", state = "" }) => ({ x, y, number, color, room, text: label, detail, state })),
  }));
}

function createSitePlans({ db, auth, fileStore, terrain, visuary, readJsonBody, sendJson }) {
  const writer = (user) => permissions.require(user, "terrain.write", "Seuls le chargé de projet et le patron ajoutent les plans.");

  async function pins(projectId) {
    const observations = await db.query(
      `SELECT i.id, i.visit_id, i.observation, i.level, i.lot_name, i.room, i.plan_id, i.plan_x, i.plan_y, v.status AS visit_status, to_char(v.visited_on, 'YYYY-MM-DD') AS visited_on
         FROM site_visit_items i JOIN site_visits v ON v.id = i.visit_id
        WHERE v.project_id = $1 AND i.removed_at IS NULL AND i.plan_id IS NOT NULL ORDER BY v.visited_on, i.id`,
      [projectId],
    );
    const reserves = await db.query(
      `SELECT r.id, r.phase, r.status, r.description, r.lot_name, r.room, r.plan_id, r.plan_x, r.plan_y, to_char(r.due_on, 'YYYY-MM-DD') AS due_on
         FROM site_reserves r JOIN site_receptions rc ON rc.id = r.reception_id
        WHERE r.project_id = $1 AND r.removed_at IS NULL AND rc.status <> 'cancelled' AND r.plan_id IS NOT NULL ORDER BY r.id`,
      [projectId],
    );
    const all = [
      ...reserves.map((row) => ({
        kind: row.phase === "gpa" ? "defect" : "reserve", id: Number(row.id), planId: Number(row.plan_id), x: row.plan_x, y: row.plan_y, room: row.room || "",
        label: row.description, lotName: row.lot_name || "", status: row.status, state: RESERVE_STATES[row.status] || row.status, dueOn: row.due_on,
        open: !["lifted", "refused"].includes(row.status),
      })),
      ...observations.map((row) => ({
        kind: "observation", id: Number(row.id), planId: Number(row.plan_id), x: row.plan_x, y: row.plan_y, room: row.room || "",
        label: row.observation, lotName: row.lot_name || "", level: row.level, state: LEVEL_LABELS[row.level] || "", visitId: Number(row.visit_id),
        visitedOn: row.visited_on, visitStatus: row.visit_status, open: row.level !== "info",
      })),
    ];
    // Numéro stable par plan : réserves et désordres d'abord, puis observations (dans l'ordre de saisie).
    const counters = new Map();
    for (const point of all) {
      const next = (counters.get(point.planId) || 0) + 1;
      counters.set(point.planId, next);
      point.number = next;
    }
    return all;
  }

  function publicPlan(row, names, points) {
    const by = names.get(row.created_by) || "";
    return {
      id: Number(row.id), name: row.name, url: terrain.photoUrl(row.file_key),
      source: row.source, sourceLabel: SOURCES[row.source] || SOURCES.autre, sourceDetail: row.source_detail || "",
      origin: provenance(row, by), originalUrl: row.original_key ? terrain.photoUrl(row.original_key) : null, originalPage: row.original_page || null,
      by, createdAt: row.created_at,
      pins: points.filter((point) => point.planId === Number(row.id)).map(({ planId, ...point }) => point),
    };
  }

  async function list(user, projectId) {
    permissions.require(user, "terrain.read");
    const { project } = await terrain.findProject(projectId);
    const [rows, names, points] = await Promise.all([
      db.query("SELECT * FROM site_plans WHERE project_id = $1 AND removed_at IS NULL ORDER BY id", [project.id]),
      terrain.userNames(),
      pins(project.id),
    ]);
    const canWrite = permissions.can(user, "terrain.write");
    return { canWrite, visuary: Boolean(canWrite && visuary?.configured), sources: SOURCES, plans: rows.map((row) => publicPlan(row, names, points)) };
  }

  // PDF d'origine (facultatif) : gardé tel quel, à côté de l'image rendue sur le téléphone.
  async function saveOriginal(project, payload, { user, ip }) {
    if (!payload) return null;
    const match = typeof payload.dataUrl === "string" && payload.dataUrl.match(/^data:application\/pdf;base64,/);
    if (!match) throw httpError(415, "Le plan d'origine doit être un PDF.");
    const base64 = payload.dataUrl.slice(match[0].length);
    if (Math.floor((base64.length * 3) / 4) > MAX_ORIGINAL_BYTES) throw httpError(413, "PDF du plan trop lourd (25 Mo maximum).");
    if (Buffer.from(base64.slice(0, 8), "base64").toString("latin1").slice(0, 5) !== "%PDF-") throw httpError(415, "Ce fichier n'est pas un PDF valide.");
    const slug = (value) => String(value || "").normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[^A-Za-z0-9]+/g, "-").slice(0, 50);
    const base = slug(text(payload.name, 120).replace(/\.pdf$/i, ""));
    const stored = await fileStore.store({ name: `plan-${slug(project.name) || "chantier"}-${base || "origine"}.pdf`, type: "application/pdf", dataUrl: payload.dataUrl }, { user, ip });
    return stored.url.split("/").pop();
  }

  async function create(user, projectId, body, ip) {
    writer(user);
    const { project } = await terrain.findProject(projectId);
    const name = text(body?.name, 80);
    if (!name) throw httpError(400, "Nommez le plan (par exemple « Rez-de-chaussée »).");
    if (!Object.hasOwn(SOURCES, String(body?.source || ""))) throw httpError(400, "Indiquez d'où vient le plan (architecte, client, relevé…).");
    if (!body?.image) throw httpError(400, "Ajoutez l'image du plan (PDF, photo, capture ou export JPG/PNG).");
    const [{ n }] = await db.query("SELECT count(*)::int AS n FROM site_plans WHERE project_id = $1 AND removed_at IS NULL", [project.id]);
    if (n >= MAX_PLANS) throw httpError(409, `${MAX_PLANS} plans au plus par chantier : retirez un ancien plan.`);
    const page = Number.isInteger(Number(body.page)) && Number(body.page) > 0 && Number(body.page) < 10000 ? Number(body.page) : null;
    const key = await terrain.saveImage(project, null, body.image, { user, ip });
    const originalKey = await saveOriginal(project, body.original, { user, ip });
    const [row] = await db.query(
      `INSERT INTO site_plans (project_id, name, file_key, source, source_detail, original_key, original_page, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING *`,
      [project.id, name, key, body.source, text(body.sourceDetail, 120) || null, originalKey, originalKey ? page : null, user.id],
    );
    await auth.audit({ user, action: "terrain.plan.add", entity: "project", entityId: project.id, details: { plan: Number(row.id), name, source: body.source, original: Boolean(originalKey) }, ip });
    return publicPlan(row, new Map([[user.id, user.displayName || user.display_name || ""]]), []);
  }

  async function remove(user, projectId, planId, ip) {
    writer(user);
    const { project } = await terrain.findProject(projectId);
    const [row] = /^\d{1,15}$/.test(String(planId))
      ? await db.query("UPDATE site_plans SET removed_at = now(), removed_by = $1 WHERE id = $2 AND project_id = $3 AND removed_at IS NULL RETURNING id, name", [user.id, planId, project.id])
      : [];
    if (!row) throw httpError(404, "Plan introuvable.");
    await auth.audit({ user, action: "terrain.plan.remove", entity: "project", entityId: project.id, details: { plan: Number(row.id), name: row.name }, ip });
    return { ok: true };
  }

  // Import depuis Visuary : liste des plans du compte relié, puis PDF du plan choisi, renvoyé au téléphone qui
  // le lit comme un PDF d'architecte (choix de la page, rotation) avant l'ajout habituel (origine « Visuary »).
  async function visuaryPlans(user, projectId) {
    writer(user);
    await terrain.findProject(projectId);
    if (!visuary?.configured) throw httpError(404, "Visuary n'est pas relié à Nova+.");
    return { plans: await visuary.listPlans() };
  }

  async function visuaryPdf(user, projectId, planId, url, response) {
    writer(user);
    await terrain.findProject(projectId);
    if (!visuary?.configured) throw httpError(404, "Visuary n'est pas relié à Nova+.");
    const floorParam = url?.searchParams.get("niveau");
    const floor = floorParam !== null && /^\d{1,2}$/.test(floorParam) ? Number(floorParam) : undefined;
    const { buffer, label } = await visuary.exportPdf(planId, { kind: url?.searchParams.get("type") || "exec", floor });
    response.writeHead(200, {
      "Content-Type": "application/pdf",
      "Content-Length": buffer.length,
      "Content-Disposition": `inline; filename="visuary-${String(planId).replace(/[^A-Za-z0-9_-]/g, "")}.pdf"`,
      "Cache-Control": "no-store",
      "X-Visuary-Export": encodeURIComponent(label),
    });
    response.end(buffer);
  }

  async function handle({ request, response, pathname, method, url, user, ip }) {
    const imported = pathname.match(/^\/api\/terrain\/chantiers\/([^/]+)\/plans\/visuary(?:\/([^/]+)\/pdf)?$/);
    if (imported && method === "GET") {
      const projectId = decodeURIComponent(imported[1]);
      if (!imported[2]) return sendJson(response, await visuaryPlans(user, projectId)), true;
      return await visuaryPdf(user, projectId, decodeURIComponent(imported[2]), url, response), true;
    }
    const match = pathname.match(/^\/api\/terrain\/chantiers\/([^/]+)\/plans(?:\/([^/]+)\/retirer)?$/);
    if (!match) return false;
    const projectId = decodeURIComponent(match[1]);
    if (!match[2] && method === "GET") return sendJson(response, await list(user, projectId)), true;
    if (!match[2] && method === "POST") return sendJson(response, await create(user, projectId, await readJsonBody(request, 64 * 1024 * 1024), ip), 201), true;
    if (match[2] && method === "POST") return sendJson(response, await remove(user, projectId, decodeURIComponent(match[2]), ip)), true;
    return false;
  }

  return { handle, list, create, remove, pins };
}

module.exports = { createSitePlans, readPlacement, planPages, SOURCES };
