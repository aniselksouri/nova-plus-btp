"use strict";

// Nova Prod — compte rendu de visite de chantier (socle Archireport, cahier p. 1).
// Une visite = des observations, chacune attribuée à un lot (donc à son ST), avec une photo de la
// galerie du chantier, annotée si besoin (flèches, cercles, texte). La photo d'origine n'est jamais
// retouchée : la version annotée est un fichier à part. Clôturer produit le PDF et fige la visite ;
// le PDF part ensuite par e-mail (Brevo) au client et aux ST concernés.
// Rien ne s'efface : une observation retirée d'un brouillon est seulement marquée « retirée », et une visite
// supprimée (retours HSM du 17/12) est seulement marquée « supprimée » : elle se restaure depuis la liste.

const permissions = require("./permissions");
const pdf = require("./pdf");
const { httpError } = require("./security");
const { isEmail } = require("./messaging");
const { latestProgress, lotPercent, lotsOf } = require("./terrain");
const { readPlacement, planPages } = require("./site-plans");

const LEVELS = ["info", "todo", "urgent"];
const VISIT_LEVEL_LABELS = { info: "Constat", todo: "À faire", urgent: "Urgent" };
const ANNOTATION_TYPES = new Set(["arrow", "circle", "text"]);
const MAX_RECIPIENTS = 12;
const text = (value, max) => String(value ?? "").trim().slice(0, max);
const parisToday = () => new Date().toLocaleDateString("sv-SE", { timeZone: "Europe/Paris" });
const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;
// Les envois sont journalisés avec un identifiant UUID : dérivé, stable, du numéro de la visite.
const sendEntityId = (visitId) => {
  const hex = require("crypto").createHash("sha256").update(`nova-site-visit-${visitId}`).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
};
const VISIT_COLUMNS = "id, project_id, to_char(visited_on, 'YYYY-MM-DD') AS visited_on, attendees, summary, status, pdf_key, closed_by, closed_at, created_by, created_at, updated_at, removed_at, removed_by";

// Annotations vectorielles (coordonnées 0 à 1, relatives à la photo) : gardées pour pouvoir relire
// ce qui a été dessiné ; la version qui fait foi est l'image aplatie envoyée avec.
function cleanAnnotations(value) {
  if (!Array.isArray(value)) return null;
  const unit = (n) => Math.max(0, Math.min(1, Number(n) || 0));
  const shapes = value.slice(0, 80).filter((shape) => shape && ANNOTATION_TYPES.has(shape.type)).map((shape) => ({
    type: shape.type, color: /^#[0-9a-f]{6}$/i.test(shape.color || "") ? shape.color : "#ff3b30",
    x1: unit(shape.x1), y1: unit(shape.y1), x2: unit(shape.x2), y2: unit(shape.y2),
    ...(shape.type === "text" ? { text: text(shape.text, 120) } : {}),
  }));
  return shapes.length ? shapes : null;
}

function createVisits({ db, auth, terrain, planning, stateStore, fileStore, messaging, company, readJsonBody, sendJson }) {
  const visitRow = async (projectId, visitId) => {
    const [row] = /^\d{1,15}$/.test(String(visitId))
      ? await db.query(`SELECT ${VISIT_COLUMNS} FROM site_visits WHERE id = $1 AND project_id = $2`, [visitId, projectId])
      : [];
    if (!row) throw httpError(404, "Visite introuvable sur ce chantier.");
    return row;
  };
  const requireLive = (row) => {
    if (row.removed_at) throw httpError(409, "Cette visite est supprimée : restaurez-la d'abord depuis la liste des visites.");
  };
  const requireDraft = (row) => {
    requireLive(row);
    if (row.status !== "draft") throw httpError(409, "Cette visite est clôturée : son compte rendu est figé.");
  };

  function publicVisit(row, names, counts = null) {
    return {
      id: Number(row.id), visitedOn: row.visited_on, attendees: row.attendees || "", summary: row.summary || "", status: row.status,
      pdfUrl: row.pdf_key ? terrain.photoUrl(row.pdf_key) : null, closedAt: row.closed_at, closedBy: names.get(row.closed_by) || "",
      by: names.get(row.created_by) || "", createdAt: row.created_at, observations: counts ? counts.get(String(row.id)) || 0 : undefined,
      removedAt: row.removed_at || null, removedBy: row.removed_by ? names.get(row.removed_by) || "" : "",
    };
  }

  async function items(visitId) {
    return db.query(
      `SELECT i.*, p.file_key, p.internal FROM site_visit_items i LEFT JOIN site_photos p ON p.id = i.photo_id
        WHERE i.visit_id = $1 AND i.removed_at IS NULL ORDER BY i.id`,
      [visitId],
    );
  }

  const publicItem = (row) => ({
    id: Number(row.id), lotId: row.lot_id, lotName: row.lot_name || "", observation: row.observation, level: row.level,
    photoId: row.photo_id === null ? null : Number(row.photo_id),
    photoUrl: row.annotated_key ? terrain.photoUrl(row.annotated_key) : row.file_key ? terrain.photoUrl(row.file_key) : null,
    originalUrl: row.file_key ? terrain.photoUrl(row.file_key) : null, annotated: Boolean(row.annotated_key), at: row.created_at,
    room: row.room || "", planId: row.plan_id === null || row.plan_id === undefined ? null : Number(row.plan_id), planX: row.plan_x ?? null, planY: row.plan_y ?? null,
  });

  // Destinataires proposés : le client (adresse du dossier du devis signé) et les ST des lots observés.
  async function recipients(data, project, rows) {
    const list = [];
    const seen = new Set();
    const push = (email, name, role) => {
      const key = String(email || "").trim().toLowerCase();
      if (!isEmail(key) || seen.has(key)) return;
      seen.add(key);
      list.push({ email: key, name: name || "", role });
    };
    const quoteIds = [...new Set(lotsOf(project).map((lot) => lot.novaQuoteId).filter((id) => /^[0-9a-f-]{36}$/i.test(String(id || ""))))];
    if (quoteIds.length) {
      const clients = await db.query(
        `SELECT DISTINCT d.client_email, d.client_name FROM quotes q JOIN dossiers d ON d.id = q.dossier_id WHERE q.id = ANY($1::uuid[])`,
        [quoteIds],
      );
      for (const row of clients) push(row.client_email, row.client_name, "Client");
    }
    const resolve = await planning.stResolver(data);
    const observed = new Set(rows.map((row) => row.lot_id).filter(Boolean));
    for (const lot of lotsOf(project).filter((item) => observed.has(item.id))) {
      const st = resolve(lot);
      if (st) push(st.email, st.name, `ST · ${lot.name || "lot"}`);
    }
    return list;
  }

  // ---------- Lecture ----------
  async function list(user, projectId) {
    permissions.require(user, "terrain.read");
    const { project } = await terrain.findProject(projectId);
    const names = await terrain.userNames();
    const rows = await db.query(`SELECT ${VISIT_COLUMNS} FROM site_visits WHERE project_id = $1 ORDER BY visited_on DESC, id DESC`, [project.id]);
    const counts = new Map((await db.query(
      `SELECT visit_id::text AS id, count(*)::int AS n FROM site_visit_items WHERE removed_at IS NULL AND visit_id IN (SELECT id FROM site_visits WHERE project_id = $1) GROUP BY visit_id`,
      [project.id],
    )).map((row) => [row.id, row.n]));
    const canWrite = permissions.can(user, "terrain.write");
    return {
      visits: rows.filter((row) => !row.removed_at).map((row) => publicVisit(row, names, counts)),
      // Visites supprimées : montrées à part, restaurables par ceux qui peuvent les supprimer.
      removed: canWrite ? rows.filter((row) => row.removed_at).sort((a, b) => new Date(b.removed_at) - new Date(a.removed_at)).map((row) => publicVisit(row, names, counts)) : [],
      canWrite,
    };
  }

  async function detail(user, projectId, visitId) {
    permissions.require(user, "terrain.read");
    const { data, project } = await terrain.findProject(projectId);
    const row = await visitRow(project.id, visitId);
    const names = await terrain.userNames();
    const rows = await items(row.id);
    const canWrite = permissions.can(user, "terrain.write");
    return {
      visit: publicVisit(row, names),
      items: rows.map(publicItem),
      recipients: canWrite ? await recipients(data, project, rows) : [],
      sends: canWrite ? await messaging.list({ entityId: sendEntityId(row.id), limit: 50 }) : [],
      emailReady: messaging.mode !== "off",
      canWrite,
    };
  }

  // ---------- Saisies ----------
  async function create(user, projectId, body, ip) {
    permissions.require(user, "terrain.write", "Seuls le chargé de projet et le patron font les visites.");
    const { project } = await terrain.findProject(projectId);
    const visitedOn = ISO_DAY.test(String(body?.visitedOn || "")) ? body.visitedOn : parisToday();
    const [row] = await db.query(
      `INSERT INTO site_visits (project_id, visited_on, attendees, created_by) VALUES ($1, $2, $3, $4) RETURNING ${VISIT_COLUMNS}`,
      [project.id, visitedOn, text(body?.attendees, 300) || null, user.id],
    );
    await auth.audit({ user, action: "terrain.visit.create", entity: "project", entityId: project.id, details: { visit: Number(row.id) }, ip });
    return publicVisit(row, await terrain.userNames());
  }

  async function update(user, projectId, visitId, body, ip) {
    permissions.require(user, "terrain.write", "Seuls le chargé de projet et le patron font les visites.");
    const { project } = await terrain.findProject(projectId);
    const row = await visitRow(project.id, visitId);
    requireDraft(row);
    const visitedOn = body?.visitedOn !== undefined ? (ISO_DAY.test(String(body.visitedOn)) ? body.visitedOn : null) : row.visited_on;
    if (!visitedOn) throw httpError(400, "Date de visite invalide.");
    const [fresh] = await db.query(
      `UPDATE site_visits SET visited_on = $1, attendees = $2, summary = $3, updated_at = now() WHERE id = $4 AND status = 'draft' RETURNING ${VISIT_COLUMNS}`,
      [visitedOn, body?.attendees !== undefined ? text(body.attendees, 300) || null : row.attendees, body?.summary !== undefined ? text(body.summary, 4000) || null : row.summary, row.id],
    );
    if (!fresh) throw httpError(409, "Cette visite vient d'être clôturée.");
    await auth.audit({ user, action: "terrain.visit.update", entity: "project", entityId: project.id, details: { visit: Number(row.id) }, ip });
    return publicVisit(fresh, await terrain.userNames());
  }

  async function addItem(user, projectId, visitId, body, ip) {
    permissions.require(user, "terrain.write", "Seuls le chargé de projet et le patron font les visites.");
    const { project } = await terrain.findProject(projectId);
    const row = await visitRow(project.id, visitId);
    requireDraft(row);
    const observation = text(body?.observation, 2000);
    if (!observation) throw httpError(400, "Décrivez l'observation.");
    const level = LEVELS.includes(body?.level) ? body.level : "info";
    const lot = body?.lotId ? lotsOf(project).find((item) => item.id === body.lotId) : null;
    if (body?.lotId && !lot) throw httpError(404, "Lot introuvable sur ce chantier.");

    // Photo : une photo de la galerie (jamais une photo interne, le compte rendu part au client) ou une nouvelle.
    let photoId = null;
    if (body?.photoId !== undefined && body?.photoId !== null) {
      const [photo] = /^\d{1,15}$/.test(String(body.photoId)) ? await db.query("SELECT id, internal FROM site_photos WHERE id = $1 AND project_id = $2", [body.photoId, project.id]) : [];
      if (!photo) throw httpError(404, "Photo introuvable sur ce chantier.");
      if (photo.internal) throw httpError(409, "Photo interne : elle ne peut pas aller dans un compte rendu envoyé au client.");
      photoId = Number(photo.id);
    }
    if (body?.annotated && !photoId && !body?.photo) throw httpError(400, "Ajoutez la photo à annoter.");
    const newKey = !photoId && body?.photo ? await terrain.saveImage(project, lot, body.photo, { user, ip }) : null;
    const annotatedKey = body?.annotated ? await terrain.saveImage(project, lot, body.annotated, { user, ip }) : null;
    const annotations = annotatedKey ? cleanAnnotations(body.annotations) : null;
    const place = await readPlacement(db, project.id, body);

    const created = await db.tx(async (tx) => {
      if (newKey) photoId = Number((await terrain.insertPhoto(tx, project, newKey, { lot, caption: observation.slice(0, 300), user })).id);
      const [item] = await tx.query(
        `INSERT INTO site_visit_items (visit_id, lot_id, lot_name, observation, level, photo_id, annotated_key, annotations, created_by, plan_id, plan_x, plan_y, room)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13) RETURNING id`,
        [row.id, lot?.id || null, lot?.name || null, observation, level, photoId, annotatedKey, annotations ? JSON.stringify(annotations) : null, user.id, place.planId, place.planX, place.planY, place.room],
      );
      await tx.query("UPDATE site_visits SET updated_at = now() WHERE id = $1", [row.id]);
      return item;
    });
    await auth.audit({ user, action: "terrain.visit.observation", entity: "project", entityId: project.id, details: { visit: Number(row.id), lot: lot?.name || null, level, annotated: Boolean(annotatedKey), plan: place.planId, room: place.room }, ip });
    const [fresh] = (await items(row.id)).filter((item) => String(item.id) === String(created.id));
    return publicItem(fresh);
  }

  async function removeItem(user, projectId, visitId, itemId, ip) {
    permissions.require(user, "terrain.write", "Seuls le chargé de projet et le patron font les visites.");
    const { project } = await terrain.findProject(projectId);
    const row = await visitRow(project.id, visitId);
    requireDraft(row);
    const [item] = /^\d{1,15}$/.test(String(itemId))
      ? await db.query("UPDATE site_visit_items SET removed_at = now(), removed_by = $1 WHERE id = $2 AND visit_id = $3 AND removed_at IS NULL RETURNING id, observation", [user.id, itemId, row.id])
      : [];
    if (!item) throw httpError(404, "Observation introuvable.");
    await auth.audit({ user, action: "terrain.visit.observation_removed", entity: "project", entityId: project.id, details: { visit: Number(row.id), item: Number(item.id) }, ip });
    return { ok: true };
  }

  // Suppression d'une visite (brouillon ou clôturée) : marquée « supprimée », jamais effacée. Ses observations,
  // ses photos et son PDF restent en place ; elle disparaît de la liste, des plans et de l'espace client.
  async function remove(user, projectId, visitId, ip) {
    permissions.require(user, "terrain.write", "Seuls le chargé de projet et le patron suppriment une visite.");
    const { project } = await terrain.findProject(projectId);
    const row = await visitRow(project.id, visitId);
    const [fresh] = await db.query(
      `UPDATE site_visits SET removed_at = now(), removed_by = $1, updated_at = now() WHERE id = $2 AND removed_at IS NULL RETURNING ${VISIT_COLUMNS}`,
      [user.id, row.id],
    );
    if (!fresh) throw httpError(409, "Cette visite est déjà supprimée.");
    await auth.audit({ user, action: "terrain.visit.remove", entity: "project", entityId: project.id, details: { visit: Number(row.id), status: row.status, visitedOn: row.visited_on }, ip });
    return publicVisit(fresh, await terrain.userNames());
  }

  async function restore(user, projectId, visitId, ip) {
    permissions.require(user, "terrain.write", "Seuls le chargé de projet et le patron restaurent une visite.");
    const { project } = await terrain.findProject(projectId);
    const row = await visitRow(project.id, visitId);
    const [fresh] = await db.query(
      `UPDATE site_visits SET removed_at = NULL, removed_by = NULL, updated_at = now() WHERE id = $1 AND removed_at IS NOT NULL RETURNING ${VISIT_COLUMNS}`,
      [row.id],
    );
    if (!fresh) throw httpError(409, "Cette visite n'est pas supprimée.");
    await auth.audit({ user, action: "terrain.visit.restore", entity: "project", entityId: project.id, details: { visit: Number(row.id), removedAt: row.removed_at, removedBy: row.removed_by }, ip });
    return publicVisit(fresh, await terrain.userNames());
  }

  // Clôture : PDF produit, rangé dans les fichiers, visite figée. Le PDF ne contient ni prix ni marge.
  async function close(user, projectId, visitId, ip) {
    permissions.require(user, "terrain.write", "Seuls le chargé de projet et le patron font les visites.");
    const { data, project } = await terrain.findProject(projectId);
    const row = await visitRow(project.id, visitId);
    requireDraft(row);
    const rows = await items(row.id);
    const overlay = await latestProgress(db, project.id);
    const resolve = await planning.stResolver(data);
    const lots = lotsOf(project).map((lot) => ({ id: lot.id, name: lot.name || "Lot", progress: lotPercent(project, lot, overlay), subcontractor: resolve(lot)?.name || "" }));
    const order = new Map(lots.map((lot, index) => [lot.id, index]));
    const groupsByKey = new Map();
    for (const item of rows) {
      const key = item.lot_id && order.has(item.lot_id) ? item.lot_id : item.lot_id ? `x:${item.lot_name}` : "";
      if (!groupsByKey.has(key)) {
        const lot = lots.find((entry) => entry.id === item.lot_id);
        groupsByKey.set(key, {
          key, title: lot?.name || item.lot_name || "Général", subtitle: lot ? (lot.subcontractor ? `Intervenant : ${lot.subcontractor}` : "") : item.lot_id ? "" : "Tout le chantier", items: [],
        });
      }
      groupsByKey.get(key).items.push({
        observation: item.observation, level: item.level, room: item.room || "", lotTitle: groupsByKey.get(key).title, imagePath: fileStore.resolve(item.annotated_key || item.file_key || ""),
        planId: item.plan_id, x: item.plan_x, y: item.plan_y,
      });
    }
    const groups = [...groupsByKey.values()].sort((a, b) => (order.has(a.key) ? order.get(a.key) : a.key ? 9998 : 9999) - (order.has(b.key) ? order.get(b.key) : b.key ? 9998 : 9999));
    // Numéros du compte rendu (dans l'ordre d'impression), repris sur les pages « plan ».
    let number = 0;
    for (const group of groups) for (const item of group.items) item.number = ++number;
    const plans = await planPages(db, fileStore, project.id, groups.flatMap((group) => group.items).map((item) => ({ planId: item.planId, x: item.x, y: item.y, number: item.number, color: pdf.levelColor(item.level),
      room: item.room, text: item.observation, detail: item.lotTitle, state: VISIT_LEVEL_LABELS[item.level] || "",
    })));
    const profile = await company.get();
    const buffer = await pdf.siteVisit({
      visit: { id: Number(row.id), visitedOn: row.visited_on, attendees: row.attendees, summary: row.summary },
      project: { name: project.name || "Chantier", client: project.client || "", address: project.address || "" },
      lots, groups, plans, company: profile, logoPath: profile.logoKey ? fileStore.resolve(profile.logoKey) : null, author: user.displayName || user.display_name || "",
    });
    const label = String(project.name || "chantier").normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[^A-Za-z0-9]+/g, "-").slice(0, 50);
    const stored = await fileStore.store({ name: `compte-rendu-visite-${label}-${row.visited_on}.pdf`, type: "application/pdf", dataUrl: `data:application/pdf;base64,${buffer.toString("base64")}` }, { user, ip });
    const key = stored.url.split("/").pop();
    const [fresh] = await db.query(
      `UPDATE site_visits SET status = 'closed', pdf_key = $1, closed_by = $2, closed_at = now(), updated_at = now() WHERE id = $3 AND status = 'draft' RETURNING ${VISIT_COLUMNS}`,
      [key, user.id, row.id],
    );
    if (!fresh) throw httpError(409, "Cette visite vient d'être clôturée par quelqu'un d'autre.");
    await auth.audit({ user, action: "terrain.visit.close", entity: "project", entityId: project.id, details: { visit: Number(row.id), observations: rows.length, pdf: key }, ip });
    return publicVisit(fresh, await terrain.userNames());
  }

  async function send(user, projectId, visitId, body, ip) {
    permissions.require(user, "terrain.write", "Seuls le chargé de projet et le patron envoient le compte rendu.");
    const { project } = await terrain.findProject(projectId);
    const row = await visitRow(project.id, visitId);
    requireLive(row);
    if (row.status !== "closed" || !row.pdf_key) throw httpError(409, "Clôturez la visite pour produire le PDF avant de l'envoyer.");
    if (messaging.mode === "off") throw httpError(503, "L'envoi d'e-mails n'est pas encore activé (clé Brevo). Téléchargez le PDF pour l'envoyer vous-même.");
    const wanted = (Array.isArray(body?.recipients) ? body.recipients : [])
      .map((item) => ({ email: text(item?.email, 200).toLowerCase(), name: text(item?.name, 120) }))
      .filter((item, index, all) => isEmail(item.email) && all.findIndex((other) => other.email === item.email) === index);
    if (!wanted.length) throw httpError(400, "Choisissez au moins un destinataire avec une adresse e-mail valide.");
    if (wanted.length > MAX_RECIPIENTS) throw httpError(400, `${MAX_RECIPIENTS} destinataires au maximum par envoi.`);
    const filePath = fileStore.resolve(row.pdf_key);
    if (!filePath) throw httpError(500, "Le PDF de cette visite est introuvable sur le disque.");
    const content = require("fs").readFileSync(filePath).toString("base64");
    const profile = await company.get();
    const day = `${row.visited_on.slice(8, 10)}/${row.visited_on.slice(5, 7)}/${row.visited_on.slice(0, 4)}`;
    const results = [];
    for (const recipient of wanted) {
      const sent = await messaging.sendEmail({
        to: recipient.email, toName: recipient.name,
        subject: `Compte rendu de visite du ${day} · ${project.name || "chantier"}`,
        title: "Compte rendu de visite de chantier",
        paragraphs: [
          `Bonjour${recipient.name ? ` ${recipient.name}` : ""},`,
          `Vous trouverez ci-joint le compte rendu de la visite du ${day} sur le chantier ${project.name || ""}${project.address ? ` (${project.address})` : ""}.`,
          "Merci de nous signaler toute remarque dans les 8 jours.",
        ],
        note: profile.name ? `${profile.name}` : undefined,
        attachments: [{ name: `compte-rendu-visite-${row.visited_on}.pdf`, content }],
        category: "visit_report", entity: "site_visit", entityId: sendEntityId(row.id),
      }, { userId: user.id, throwOnError: false });
      results.push({ email: recipient.email, ok: !sent.failed, simulated: Boolean(sent.simulated) });
    }
    await auth.audit({ user, action: "terrain.visit.send", entity: "project", entityId: project.id, details: { visit: Number(row.id), sent: results.filter((r) => r.ok).length, failed: results.filter((r) => !r.ok).length }, ip });
    return { results };
  }

  async function handle({ request, response, pathname, method, user, ip }) {
    const match = pathname.match(/^\/api\/terrain\/chantiers\/([^/]+)\/visites(?:\/([^/]+)(?:\/(observations|cloture|envoi|supprimer|restaurer)(?:\/([^/]+)\/retirer)?)?)?$/);
    if (!match) return false;
    const projectId = decodeURIComponent(match[1]);
    const [visitId, action, itemId] = [match[2], match[3], match[4]];
    const body = () => readJsonBody(request, 30 * 1024 * 1024);
    if (!visitId && method === "GET") return sendJson(response, await list(user, projectId)), true;
    if (!visitId && method === "POST") return sendJson(response, await create(user, projectId, await body(), ip), 201), true;
    if (visitId && !action && method === "GET") return sendJson(response, await detail(user, projectId, visitId)), true;
    if (visitId && !action && method === "PATCH") return sendJson(response, await update(user, projectId, visitId, await body(), ip)), true;
    if (action === "observations" && !itemId && method === "POST") return sendJson(response, await addItem(user, projectId, visitId, await body(), ip), 201), true;
    if (action === "observations" && itemId && method === "POST") return sendJson(response, await removeItem(user, projectId, visitId, decodeURIComponent(itemId), ip)), true;
    if (action === "cloture" && !itemId && method === "POST") return sendJson(response, await close(user, projectId, visitId, ip)), true;
    if (action === "envoi" && !itemId && method === "POST") return sendJson(response, await send(user, projectId, visitId, await body(), ip)), true;
    if (action === "supprimer" && !itemId && method === "POST") return sendJson(response, await remove(user, projectId, visitId, ip)), true;
    if (action === "restaurer" && !itemId && method === "POST") return sendJson(response, await restore(user, projectId, visitId, ip)), true;
    return false;
  }

  return { handle, list, detail, create, update, addItem, removeItem, close, send, remove, restore };
}

module.exports = { createVisits, cleanAnnotations };
