"use strict";

// Nova Prod 2 — un seul parcours de réception (cahier Nova Prod : « Réserves et PV de réception »).
// Sur le chantier, le chargé de projet ouvre la réception, relève les réserves (une réserve = un lot,
// donc son ST, une photo annotable et un délai), puis le client signe le PV sur l'écran. Le PV signé
// est figé (PDF rangé dans les fichiers). Chaque ST reçoit l'extrait de ses réserves.
// Levée : le ST déclare par son lien, photo à l'appui ; le chargé de projet valide ou refuse. Il peut
// aussi lever lui-même, photo à l'appui. Paiements lit ces données : PV signé → solde client exigible ;
// réserves d'un ST toutes levées → solde du ST débloqué. Le suivi du bureau (app_state) n'est jamais écrit.
// Rien ne s'efface : un brouillon s'annule, une réserve retirée est marquée, l'historique reste.

const crypto = require("crypto");
const permissions = require("./permissions");
const pdf = require("./pdf");
const { httpError } = require("./security");
const { isEmail } = require("./messaging");
const { lotsOf } = require("./terrain");
const { cleanAnnotations } = require("./visits");

const DEFAULT_DELAY_DAYS = 30;
const MAX_RECIPIENTS = 12;
const text = (value, max) => String(value ?? "").trim().slice(0, max);
const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;
const isId = (value) => /^\d{1,15}$/.test(String(value ?? ""));
const parisToday = () => new Date().toLocaleDateString("sv-SE", { timeZone: "Europe/Paris" });
const addDays = (iso, days) => {
  const date = new Date(`${iso}T12:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
};
const frDay = (iso) => (iso ? `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}` : "");
const slug = (value) => String(value || "chantier").normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[^A-Za-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 50) || "chantier";
const RECEPTION_COLUMNS = "id, project_id, to_char(received_on, 'YYYY-MM-DD') AS received_on, attendees, status, signer_name, signature, pdf_key, signed_at, signed_by, cancelled_at, created_by, created_at, updated_at";
const RESERVE_COLUMNS = `r.id, r.reception_id, r.project_id, r.lot_id, r.lot_name, r.subcontractor_key, r.subcontractor_name, r.description, r.photo_id,
  r.annotated_key, to_char(r.due_on, 'YYYY-MM-DD') AS due_on, r.status, r.lifted_at, r.created_at, r.created_by, p.file_key`;
const STATUS_LABELS = { open: "À lever", declared: "Levée déclarée", lifted: "Levée" };
// Les envois sont journalisés avec un identifiant UUID : dérivé, stable, du numéro de la réception.
const sendEntityId = (id) => {
  const hex = crypto.createHash("sha256").update(`nova-site-reception-${id}`).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-b${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
};

// ---------- Lecture partagée (Paiements, fiche terrain) ----------

// Réception signée et réserves non levées par ST, pour une liste de chantiers.
async function receptionStatus(db, projectIds = null) {
  const ids = projectIds ? [...new Set(projectIds.filter(Boolean))] : null;
  if (ids && !ids.length) return new Map();
  const rows = await db.query(
    `SELECT project_id, to_char(received_on, 'YYYY-MM-DD') AS received_on, signed_at, id FROM site_receptions
      WHERE status = 'signed' ${ids ? "AND project_id = ANY($1::text[])" : ""}`,
    ids ? [ids] : [],
  );
  const map = new Map(rows.map((row) => [row.project_id, { receptionId: Number(row.id), receivedOn: row.received_on, signedAt: row.signed_at, open: new Map(), openTotal: 0, total: 0 }]));
  if (!map.size) return map;
  const reserves = await db.query(
    `SELECT reception_id, subcontractor_key, status, count(*)::int AS n FROM site_reserves
      WHERE removed_at IS NULL AND reception_id = ANY($1::bigint[]) GROUP BY 1, 2, 3`,
    [[...map.values()].map((entry) => entry.receptionId)],
  );
  const byReception = new Map([...map.values()].map((entry) => [entry.receptionId, entry]));
  for (const row of reserves) {
    const entry = byReception.get(Number(row.reception_id));
    if (!entry) continue;
    entry.total += row.n;
    if (row.status === "lifted") continue;
    entry.openTotal += row.n;
    const key = row.subcontractor_key || "";
    entry.open.set(key, (entry.open.get(key) || 0) + row.n);
  }
  return map;
}

function createReceptions({ db, auth, terrain, planning, fileStore, messaging, company, readJsonBody, sendJson }) {
  const writer = (user) => permissions.require(user, "terrain.write", "Seuls le chargé de projet et le patron font la réception.");

  async function activeRow(projectId) {
    const [row] = await db.query(`SELECT ${RECEPTION_COLUMNS} FROM site_receptions WHERE project_id = $1 AND status <> 'cancelled' ORDER BY id DESC LIMIT 1`, [projectId]);
    return row || null;
  }
  async function requireActive(projectId) {
    const row = await activeRow(projectId);
    if (!row) throw httpError(404, "Aucune réception ouverte sur ce chantier.");
    return row;
  }
  const requireDraft = (row) => {
    if (row.status !== "draft") throw httpError(409, "Le PV de réception est signé : il est figé.");
  };

  async function reserveRows(receptionId) {
    return db.query(
      `SELECT ${RESERVE_COLUMNS} FROM site_reserves r JOIN site_photos p ON p.id = r.photo_id
        WHERE r.reception_id = $1 AND r.removed_at IS NULL ORDER BY r.id`,
      [receptionId],
    );
  }
  async function eventRows(reserveIds) {
    if (!reserveIds.length) return [];
    return db.query(
      `SELECT e.*, p.file_key, g.name AS guest_name FROM site_reserve_events e
         LEFT JOIN site_photos p ON p.id = e.photo_id LEFT JOIN site_guest_links g ON g.id = e.guest_link_id
        WHERE e.reserve_id = ANY($1::bigint[]) ORDER BY e.id`,
      [reserveIds],
    );
  }

  // Ordre du chantier (lots), puis ordre de saisie : sert à numéroter les réserves partout pareil.
  function ordered(project, rows) {
    const order = new Map(lotsOf(project).map((lot, index) => [lot.id, index]));
    return [...rows].sort((a, b) => (order.get(a.lot_id) ?? 999) - (order.get(b.lot_id) ?? 999) || Number(a.id) - Number(b.id));
  }

  function publicReserve(row, number, events, names, { photoUrl = (key) => terrain.photoUrl(key) } = {}) {
    const own = events.filter((event) => String(event.reserve_id) === String(row.id));
    const last = own[own.length - 1] || null;
    const today = parisToday();
    return {
      id: Number(row.id), number, lotId: row.lot_id, lotName: row.lot_name, subcontractorKey: row.subcontractor_key || null, subcontractor: row.subcontractor_name || "",
      description: row.description, dueOn: row.due_on, status: row.status, statusLabel: STATUS_LABELS[row.status],
      late: row.status !== "lifted" && row.due_on < today, liftedAt: row.lifted_at,
      photoUrl: photoUrl(row.annotated_key || row.file_key), annotated: Boolean(row.annotated_key),
      events: own.map((event) => ({
        event: event.event, note: event.note || "", at: event.created_at, by: event.guest_name || names.get(event.created_by) || "",
        guest: Boolean(event.guest_link_id), photoUrl: event.file_key ? photoUrl(event.file_key) : null,
      })),
      last: last ? { event: last.event, note: last.note || "", at: last.created_at, by: last.guest_name || names.get(last.created_by) || "", photoUrl: last.file_key ? photoUrl(last.file_key) : null } : null,
    };
  }

  function publicReception(row, names) {
    if (!row) return null;
    return {
      id: Number(row.id), receivedOn: row.received_on, attendees: row.attendees || "", status: row.status,
      signerName: row.signer_name || "", signedAt: row.signed_at, signedBy: names.get(row.signed_by) || "",
      pdfUrl: row.pdf_key ? terrain.photoUrl(row.pdf_key) : null, by: names.get(row.created_by) || "", createdAt: row.created_at,
    };
  }

  // Sous-traitants du chantier (lots résolus) : chacun reçoit l'extrait de ses réserves, même vide.
  async function stGroups(data, project, reserves) {
    const resolve = await planning.stResolver(data);
    const groups = new Map();
    for (const lot of lotsOf(project)) {
      const st = resolve(lot);
      if (!st) continue;
      if (!groups.has(st.key)) groups.set(st.key, { key: st.key, name: st.name, email: st.email || "", lots: [], lotIds: [], total: 0, open: 0 });
      groups.get(st.key).lots.push(lot.name || "Lot");
      groups.get(st.key).lotIds.push(lot.id);
    }
    for (const reserve of reserves) {
      const group = groups.get(reserve.subcontractorKey);
      if (!group) continue;
      group.total += 1;
      if (reserve.status !== "lifted") group.open += 1;
    }
    return [...groups.values()];
  }

  async function clientContact(project) {
    const quoteIds = [...new Set(lotsOf(project).map((lot) => lot.novaQuoteId).filter((id) => /^[0-9a-f-]{36}$/i.test(String(id || ""))))];
    if (!quoteIds.length) return { name: project.client || "", email: "" };
    const [row] = await db.query("SELECT d.client_email, d.client_name FROM quotes q JOIN dossiers d ON d.id = q.dossier_id WHERE q.id = ANY($1::uuid[]) AND d.client_email IS NOT NULL LIMIT 1", [quoteIds]);
    return { name: row?.client_name || project.client || "", email: row?.client_email || "" };
  }

  // ---------- Lecture (bureau, chargé de projet) ----------
  async function get(user, projectId) {
    permissions.require(user, "terrain.read");
    const { data, project } = await terrain.findProject(projectId);
    const names = await terrain.userNames();
    const row = await activeRow(project.id);
    const canWrite = permissions.can(user, "terrain.write");
    if (!row) return { reception: null, reserves: [], subcontractors: [], canWrite, defaultSigner: project.client || "", today: parisToday() };
    const rows = ordered(project, await reserveRows(row.id));
    const events = await eventRows(rows.map((reserve) => reserve.id));
    const reserves = rows.map((reserve, index) => publicReserve(reserve, index + 1, events, names));
    const groups = await stGroups(data, project, reserves);
    const base = `/api/terrain/chantiers/${encodeURIComponent(project.id)}/reception/st/`;
    const client = canWrite && row.status === "signed" ? await clientContact(project) : null;
    return {
      reception: publicReception(row, names),
      reserves,
      subcontractors: groups.map(({ lotIds, email, ...group }) => ({ ...group, pdfUrl: row.status === "signed" ? `${base}${encodeURIComponent(group.key)}` : null })),
      recipients: client ? [
        ...(isEmail(client.email) ? [{ email: client.email.toLowerCase(), name: client.name, role: "Client · PV signé" }] : []),
        ...groups.filter((group) => isEmail(group.email)).map((group) => ({ email: group.email.toLowerCase(), name: group.name, role: `ST · ${group.total ? `${group.total} réserve${group.total > 1 ? "s" : ""}` : "sans réserve"}`, stKey: group.key })),
      ] : [],
      sends: canWrite && row.status === "signed" ? await messaging.list({ entityId: sendEntityId(row.id), limit: 50 }) : [],
      emailReady: messaging.mode !== "off",
      canWrite,
      defaultSigner: project.client || "",
      today: parisToday(),
    };
  }

  // ---------- Brouillon ----------
  async function create(user, projectId, body, ip) {
    writer(user);
    const { project } = await terrain.findProject(projectId);
    const existing = await activeRow(project.id);
    if (existing) throw httpError(409, existing.status === "signed" ? "La réception de ce chantier est déjà signée." : "Une réception est déjà en cours sur ce chantier.");
    const receivedOn = ISO_DAY.test(String(body?.receivedOn || "")) ? body.receivedOn : parisToday();
    if (receivedOn > parisToday()) throw httpError(400, "La réception ne peut pas être datée dans le futur.");
    let row;
    try {
      [row] = await db.query(
        `INSERT INTO site_receptions (project_id, received_on, attendees, created_by) VALUES ($1, $2, $3, $4) RETURNING ${RECEPTION_COLUMNS}`,
        [project.id, receivedOn, text(body?.attendees, 300) || null, user.id],
      );
    } catch (error) {
      if (/unique|duplicate/i.test(String(error.message))) throw httpError(409, "Une réception vient d'être ouverte sur ce chantier.");
      throw error;
    }
    await auth.audit({ user, action: "terrain.reception.create", entity: "project", entityId: project.id, details: { reception: Number(row.id), receivedOn }, ip });
    return publicReception(row, await terrain.userNames());
  }

  async function update(user, projectId, body, ip) {
    writer(user);
    const { project } = await terrain.findProject(projectId);
    const row = await requireActive(project.id);
    requireDraft(row);
    const receivedOn = body?.receivedOn !== undefined ? (ISO_DAY.test(String(body.receivedOn)) ? body.receivedOn : null) : row.received_on;
    if (!receivedOn) throw httpError(400, "Date de réception invalide.");
    if (receivedOn > parisToday()) throw httpError(400, "La réception ne peut pas être datée dans le futur.");
    const [fresh] = await db.query(
      `UPDATE site_receptions SET received_on = $1, attendees = $2, updated_at = now() WHERE id = $3 AND status = 'draft' RETURNING ${RECEPTION_COLUMNS}`,
      [receivedOn, body?.attendees !== undefined ? text(body.attendees, 300) || null : row.attendees, row.id],
    );
    if (!fresh) throw httpError(409, "Le PV vient d'être signé.");
    await auth.audit({ user, action: "terrain.reception.update", entity: "project", entityId: project.id, details: { reception: Number(row.id) }, ip });
    return publicReception(fresh, await terrain.userNames());
  }

  async function cancel(user, projectId, ip) {
    writer(user);
    const { project } = await terrain.findProject(projectId);
    const row = await requireActive(project.id);
    requireDraft(row);
    const [fresh] = await db.query("UPDATE site_receptions SET status = 'cancelled', cancelled_at = now(), cancelled_by = $1, updated_at = now() WHERE id = $2 AND status = 'draft' RETURNING id", [user.id, row.id]);
    if (!fresh) throw httpError(409, "Le PV vient d'être signé.");
    await auth.audit({ user, action: "terrain.reception.cancel", entity: "project", entityId: project.id, details: { reception: Number(row.id) }, ip });
    return { ok: true };
  }

  // Une réserve : un lot (obligatoire, il désigne le ST), une description, une photo (nouvelle ou de la
  // galerie, jamais interne : le PV part au client), annotable, et un délai de levée.
  async function addReserve(user, projectId, body, ip) {
    writer(user);
    const { data, project } = await terrain.findProject(projectId);
    const row = await requireActive(project.id);
    requireDraft(row);
    const description = text(body?.description, 1000);
    if (!description) throw httpError(400, "Décrivez la réserve.");
    const lot = lotsOf(project).find((item) => item.id === body?.lotId);
    if (!lot) throw httpError(400, "Choisissez le lot concerné : il désigne l'entreprise qui lève la réserve.");
    const dueOn = body?.dueOn ? (ISO_DAY.test(String(body.dueOn)) ? body.dueOn : null) : addDays(row.received_on, DEFAULT_DELAY_DAYS);
    if (!dueOn) throw httpError(400, "Délai de levée invalide.");
    if (dueOn < row.received_on) throw httpError(400, "Le délai de levée ne peut pas précéder la réception.");
    let photoId = null;
    if (body?.photoId !== undefined && body?.photoId !== null) {
      const [photo] = isId(body.photoId) ? await db.query("SELECT id, internal FROM site_photos WHERE id = $1 AND project_id = $2", [body.photoId, project.id]) : [];
      if (!photo) throw httpError(404, "Photo introuvable sur ce chantier.");
      if (photo.internal) throw httpError(409, "Photo interne : elle ne peut pas aller dans le PV remis au client.");
      photoId = Number(photo.id);
    }
    if (!photoId && !body?.photo) throw httpError(400, "Une photo est obligatoire pour chaque réserve.");
    const newKey = !photoId ? await terrain.saveImage(project, lot, body.photo, { user, ip }) : null;
    const annotatedKey = body?.annotated ? await terrain.saveImage(project, lot, body.annotated, { user, ip }) : null;
    const annotations = annotatedKey ? cleanAnnotations(body.annotations) : null;
    const st = (await planning.stResolver(data))(lot);
    const id = await db.tx(async (tx) => {
      const [still] = await tx.query("SELECT status FROM site_receptions WHERE id = $1 FOR UPDATE", [row.id]);
      if (still?.status !== "draft") throw httpError(409, "Le PV vient d'être signé.");
      if (newKey) photoId = Number((await terrain.insertPhoto(tx, project, newKey, { lot, caption: `Réserve : ${description}`.slice(0, 300), kind: "photo", user })).id);
      const [created] = await tx.query(
        `INSERT INTO site_reserves (reception_id, project_id, lot_id, lot_name, subcontractor_key, subcontractor_name, description, photo_id, annotated_key, annotations, due_on, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) RETURNING id`,
        [row.id, project.id, lot.id, lot.name || "Lot", st?.key || null, st?.name || null, description, photoId, annotatedKey, annotations ? JSON.stringify(annotations) : null, dueOn, user.id],
      );
      await tx.query("UPDATE site_receptions SET updated_at = now() WHERE id = $1", [row.id]);
      return Number(created.id);
    });
    await auth.audit({ user, action: "terrain.reception.reserve", entity: "project", entityId: project.id, details: { reception: Number(row.id), reserve: id, lot: lot.name, st: st?.name || null, dueOn }, ip });
    return { ok: true, id };
  }

  async function removeReserve(user, projectId, reserveId, ip) {
    writer(user);
    const { project } = await terrain.findProject(projectId);
    const row = await requireActive(project.id);
    requireDraft(row);
    const [removed] = isId(reserveId)
      ? await db.query("UPDATE site_reserves SET removed_at = now(), removed_by = $1, updated_at = now() WHERE id = $2 AND reception_id = $3 AND removed_at IS NULL RETURNING id", [user.id, reserveId, row.id])
      : [];
    if (!removed) throw httpError(404, "Réserve introuvable.");
    await auth.audit({ user, action: "terrain.reception.reserve_removed", entity: "project", entityId: project.id, details: { reception: Number(row.id), reserve: Number(removed.id) }, ip });
    return { ok: true };
  }

  // ---------- PDF ----------
  async function pdfInput(project, row, reserves) {
    const profile = await company.get();
    return {
      company: profile, logoPath: profile.logoKey ? fileStore.resolve(profile.logoKey) : null,
      project: { name: project.name || "Chantier", client: project.client || "", address: project.address || "" },
      reception: { id: Number(row.id), receivedOn: row.received_on, attendees: row.attendees || "" },
      reserves: reserves.map((reserve, index) => ({
        number: index + 1, lotName: reserve.lot_name, subcontractor: reserve.subcontractor_name || "", description: reserve.description,
        dueOn: reserve.due_on, status: reserve.status, liftedAt: reserve.lifted_at,
        imagePath: fileStore.resolve(reserve.annotated_key || reserve.file_key || ""),
      })),
    };
  }

  // Signature du client sur l'écran : le PV est produit, rangé et figé. Les ST de chaque réserve sont
  // relus à ce moment (une attribution validée depuis l'ajout de la réserve l'emporte).
  async function sign(user, projectId, body, { ip, userAgent }) {
    writer(user);
    const { data, project } = await terrain.findProject(projectId);
    const row = await requireActive(project.id);
    requireDraft(row);
    const signerName = text(body?.signerName, 120);
    if (!signerName) throw httpError(400, "Nom du signataire (maître d'ouvrage) manquant.");
    if (body?.accept !== true) throw httpError(400, "Le client doit accepter les travaux (avec ou sans réserve) pour signer.");
    const image = String(body?.signatureImage || "");
    if (!/^data:image\/png;base64,[A-Za-z0-9+/=]+$/.test(image) || image.length > 1024 * 1024) throw httpError(400, "Signature du client manquante.");
    const resolve = await planning.stResolver(data);
    const lots = new Map(lotsOf(project).map((lot) => [lot.id, lot]));
    const rows = ordered(project, await reserveRows(row.id)).map((reserve) => {
      const st = lots.has(reserve.lot_id) ? resolve(lots.get(reserve.lot_id)) : null;
      return st ? { ...reserve, subcontractor_key: st.key, subcontractor_name: st.name } : reserve;
    });
    const stored = await fileStore.store({ name: "signature-reception.png", type: "image/png", dataUrl: image }, { user, ip });
    const imageKey = stored.url.split("/").pop();
    const signedAt = new Date().toISOString();
    const evidence = { signerName, signedAt, ip: ip || null, userAgent: text(userAgent, 200), method: "onsite", collectedBy: user.displayName || user.display_name || "" };
    const input = await pdfInput(project, row, rows);
    const buffer = await pdf.siteReception({ ...input, signature: { ...evidence, imagePath: fileStore.resolve(imageKey) }, representative: evidence.collectedBy });
    const file = await fileStore.store({ name: `pv-reception-${slug(project.name)}-${row.received_on}.pdf`, type: "application/pdf", dataUrl: `data:application/pdf;base64,${buffer.toString("base64")}` }, { user, ip });
    const pdfKey = file.url.split("/").pop();
    const documentSha256 = crypto.createHash("sha256").update(buffer).digest("hex");
    await db.tx(async (tx) => {
      for (const reserve of rows) {
        await tx.query("UPDATE site_reserves SET subcontractor_key = $1, subcontractor_name = $2 WHERE id = $3", [reserve.subcontractor_key, reserve.subcontractor_name, reserve.id]);
      }
      const [done] = await tx.query(
        `UPDATE site_receptions SET status = 'signed', signer_name = $1, signature = $2::jsonb, pdf_key = $3, signed_at = $4, signed_by = $5, updated_at = now()
          WHERE id = $6 AND status = 'draft' RETURNING id`,
        [signerName, JSON.stringify({ ...evidence, imageKey, documentSha256 }), pdfKey, signedAt, user.id, row.id],
      );
      if (!done) throw httpError(409, "Le PV vient d'être signé par quelqu'un d'autre.");
    });
    await auth.audit({ user, action: "terrain.reception.signed", entity: "project", entityId: project.id, details: { reception: Number(row.id), reserves: rows.length, signerName, pdf: pdfKey, documentSha256 }, ip });
    return get(user, projectId);
  }

  // Extrait d'un ST : ses réserves, leur état du jour (produit à la demande, jamais rangé).
  async function stPdf(projectId, stKey, { data, project } = {}) {
    if (!project) ({ data, project } = await terrain.findProject(projectId));
    const row = await activeRow(project.id);
    if (!row || row.status !== "signed") throw httpError(409, "Le PV de réception n'est pas encore signé.");
    const all = ordered(project, await reserveRows(row.id));
    const groups = await stGroups(data, project, all.map((reserve) => ({ subcontractorKey: reserve.subcontractor_key, status: reserve.status })));
    const group = groups.find((item) => item.key === stKey);
    if (!group) throw httpError(404, "Ce sous-traitant n'intervient pas sur ce chantier.");
    const input = await pdfInput(project, row, all);
    const mine = input.reserves.filter((_, index) => all[index].subcontractor_key === stKey);
    const buffer = await pdf.siteReceptionSt({ ...input, reserves: mine, subcontractor: { name: group.name, lots: group.lots }, signerName: row.signer_name, signedAt: row.signed_at });
    return { buffer, fileName: `pv-reception-${slug(group.name)}-${row.received_on}.pdf` };
  }

  // ---------- Levée ----------
  async function signedReserve(projectId, reserveId) {
    const row = await requireActive(projectId);
    if (row.status !== "signed") throw httpError(409, "Les réserves se lèvent une fois le PV signé.");
    const [reserve] = isId(reserveId)
      ? await db.query(`SELECT ${RESERVE_COLUMNS} FROM site_reserves r JOIN site_photos p ON p.id = r.photo_id WHERE r.id = $1 AND r.reception_id = $2 AND r.removed_at IS NULL`, [reserveId, row.id])
      : [];
    if (!reserve) throw httpError(404, "Réserve introuvable.");
    return { row, reserve };
  }

  // Le chargé de projet lève lui-même une réserve, photo à l'appui.
  async function lift(user, projectId, reserveId, body, ip) {
    writer(user);
    const { project } = await terrain.findProject(projectId);
    const { reserve } = await signedReserve(project.id, reserveId);
    if (reserve.status === "lifted") throw httpError(409, "Cette réserve est déjà levée.");
    if (!body?.photo) throw httpError(400, "Une photo est obligatoire pour lever une réserve.");
    const lot = lotsOf(project).find((item) => item.id === reserve.lot_id) || { id: reserve.lot_id, name: reserve.lot_name };
    const key = await terrain.saveImage(project, lot, body.photo, { user, ip });
    await db.tx(async (tx) => {
      const photo = await terrain.insertPhoto(tx, project, key, { lot, caption: `Réserve levée : ${reserve.description}`.slice(0, 300), kind: "photo", user });
      const [done] = await tx.query("UPDATE site_reserves SET status = 'lifted', lifted_at = now(), updated_at = now() WHERE id = $1 AND status <> 'lifted' RETURNING id", [reserve.id]);
      if (!done) throw httpError(409, "Cette réserve vient d'être levée.");
      await tx.query("INSERT INTO site_reserve_events (reserve_id, event, photo_id, note, created_by) VALUES ($1, 'lifted', $2, $3, $4)", [reserve.id, photo.id, text(body?.note, 500) || null, user.id]);
    });
    await auth.audit({ user, action: "terrain.reserve.lifted", entity: "project", entityId: project.id, details: { reserve: Number(reserve.id), lot: reserve.lot_name, st: reserve.subcontractor_name }, ip });
    return { ok: true };
  }

  // Levée déclarée par le ST : validée (la réserve est levée, sa photo fait foi) ou refusée (elle redevient à lever).
  async function decide(user, projectId, reserveId, accept, body, ip) {
    writer(user);
    const { project } = await terrain.findProject(projectId);
    const { reserve } = await signedReserve(project.id, reserveId);
    if (reserve.status !== "declared") throw httpError(409, "Aucune levée déclarée en attente sur cette réserve.");
    const note = text(body?.note, 500) || null;
    if (!accept && !note) throw httpError(400, "Dites au ST ce qui manque : il le verra sur son lien.");
    await db.tx(async (tx) => {
      const [declared] = await tx.query("SELECT photo_id FROM site_reserve_events WHERE reserve_id = $1 AND event = 'declared' ORDER BY id DESC LIMIT 1", [reserve.id]);
      const [done] = await tx.query(
        `UPDATE site_reserves SET status = $1, lifted_at = ${accept ? "now()" : "NULL"}, updated_at = now() WHERE id = $2 AND status = 'declared' RETURNING id`,
        [accept ? "lifted" : "open", reserve.id],
      );
      if (!done) throw httpError(409, "Cette déclaration vient d'être traitée.");
      await tx.query("INSERT INTO site_reserve_events (reserve_id, event, photo_id, note, created_by) VALUES ($1, $2, $3, $4, $5)", [reserve.id, accept ? "lifted" : "rejected", accept ? declared?.photo_id || null : null, note, user.id]);
    });
    await auth.audit({ user, action: accept ? "terrain.reserve.accepted" : "terrain.reserve.rejected", entity: "project", entityId: project.id, details: { reserve: Number(reserve.id), lot: reserve.lot_name, st: reserve.subcontractor_name }, ip });
    return { ok: true, status: accept ? "lifted" : "open" };
  }

  // ---------- Envoi (Brevo) : le PV au client, à chaque ST l'extrait de ses réserves ----------
  async function send(user, projectId, body, ip) {
    writer(user);
    const { data, project } = await terrain.findProject(projectId);
    const row = await requireActive(project.id);
    if (row.status !== "signed" || !row.pdf_key) throw httpError(409, "Faites signer le PV avant de l'envoyer.");
    if (messaging.mode === "off") throw httpError(503, "L'envoi d'e-mails n'est pas encore activé (clé Brevo). Ouvrez le PDF pour le partager vous-même.");
    const all = ordered(project, await reserveRows(row.id));
    const groups = await stGroups(data, project, all.map((reserve) => ({ subcontractorKey: reserve.subcontractor_key, status: reserve.status })));
    const wanted = (Array.isArray(body?.recipients) ? body.recipients : [])
      .map((item) => ({ email: text(item?.email, 200).toLowerCase(), name: text(item?.name, 120), stKey: item?.stKey ? String(item.stKey) : null }))
      .filter((item, index, list) => isEmail(item.email) && list.findIndex((other) => other.email === item.email) === index);
    if (!wanted.length) throw httpError(400, "Choisissez au moins un destinataire avec une adresse e-mail valide.");
    if (wanted.length > MAX_RECIPIENTS) throw httpError(400, `${MAX_RECIPIENTS} destinataires au maximum par envoi.`);
    for (const item of wanted) if (item.stKey && !groups.some((group) => group.key === item.stKey)) throw httpError(400, "Sous-traitant inconnu sur ce chantier.");
    const filePath = fileStore.resolve(row.pdf_key);
    if (!filePath) throw httpError(500, "Le PV signé est introuvable sur le disque.");
    const clientPdf = require("fs").readFileSync(filePath).toString("base64");
    const profile = await company.get();
    const day = frDay(row.received_on);
    const results = [];
    for (const recipient of wanted) {
      const group = recipient.stKey ? groups.find((item) => item.key === recipient.stKey) : null;
      const extract = group ? await stPdf(project.id, group.key, { data, project }) : null;
      const reserves = group ? group.total : 0;
      const sent = await messaging.sendEmail({
        to: recipient.email, toName: recipient.name,
        subject: `${group ? "Réserves à lever" : "PV de réception"} · ${project.name || "chantier"} · ${day}`,
        title: group ? "Réception du chantier : vos réserves" : "Procès-verbal de réception",
        paragraphs: group ? [
          `Bonjour${recipient.name ? ` ${recipient.name}` : ""},`,
          `La réception du chantier ${project.name || ""}${project.address ? ` (${project.address})` : ""} a été signée le ${day}.`,
          reserves ? `Vous trouverez ci-joint les ${reserves} réserve${reserves > 1 ? "s" : ""} qui concernent vos lots (${group.lots.join(", ")}), avec les délais de levée. Une fois levée, déclarez-la depuis votre lien chantier avec une photo.` : `Aucune réserve ne concerne vos lots (${group.lots.join(", ")}).`,
        ] : [
          `Bonjour${recipient.name ? ` ${recipient.name}` : ""},`,
          `Vous trouverez ci-joint le procès-verbal de réception du chantier ${project.name || ""}, signé le ${day}.`,
          all.length ? `Les ${all.length} réserve${all.length > 1 ? "s" : ""} seront levées dans les délais indiqués ; vous suivez leur levée depuis votre lien chantier.` : "Les travaux ont été réceptionnés sans réserve.",
        ],
        note: profile.name || undefined,
        attachments: [group ? { name: extract.fileName, content: extract.buffer.toString("base64") } : { name: `pv-reception-${row.received_on}.pdf`, content: clientPdf }],
        category: "reception", entity: "site_reception", entityId: sendEntityId(row.id),
      }, { userId: user.id, throwOnError: false });
      results.push({ email: recipient.email, ok: !sent.failed, simulated: Boolean(sent.simulated) });
    }
    await auth.audit({ user, action: "terrain.reception.send", entity: "project", entityId: project.id, details: { reception: Number(row.id), sent: results.filter((r) => r.ok).length, failed: results.filter((r) => !r.ok).length }, ip });
    return { results };
  }

  // ---------- Espace invité (appelé par site-links, lien déjà vérifié) ----------
  // ST : les réserves de ses lots (PV signé). Client : le PV, l'état de chaque réserve, sans nom de ST.
  async function guestView(link, data, project, lotIds, urlFor) {
    const row = await activeRow(project.id);
    if (!row || row.status !== "signed") return null;
    const rows = ordered(project, await reserveRows(row.id));
    const events = await eventRows(rows.map((reserve) => reserve.id));
    const names = new Map();
    const numbered = rows.map((reserve, index) => ({ reserve, number: index + 1 }));
    const visible = link.kind === "client" ? numbered : numbered.filter(({ reserve }) => lotIds.has(reserve.lot_id));
    const reserves = visible.map(({ reserve, number }) => {
      const out = publicReserve(reserve, number, events, names, { photoUrl: () => null });
      const own = events.filter((event) => String(event.reserve_id) === String(reserve.id));
      return {
        id: out.id, number, lotName: out.lotName, description: out.description, dueOn: out.dueOn, status: out.status, statusLabel: out.statusLabel, late: out.late, liftedAt: out.liftedAt,
        photoUrl: urlFor("a", reserve.id),
        // Le ST voit pourquoi sa déclaration a été refusée ; le client voit seulement l'état.
        refusal: link.kind === "st" && out.last?.event === "rejected" ? out.last.note : "",
        liftPhotoUrl: (() => {
          const proof = [...own].reverse().find((event) => (event.event === "lifted" || event.event === "declared") && event.photo_id);
          return proof && (reserve.status !== "open") ? urlFor("p", proof.photo_id) : null;
        })(),
      };
    });
    return {
      receivedOn: row.received_on, signedAt: row.signed_at, signerName: link.kind === "client" ? row.signer_name : undefined,
      pdfUrl: link.kind === "client" ? urlFor("r", row.id) : urlFor("s", row.id),
      reserves,
      total: link.kind === "client" ? rows.length : reserves.length,
      open: reserves.filter((reserve) => reserve.status !== "lifted").length,
    };
  }

  // Le ST déclare une réserve levée : photo obligatoire ; elle attend la validation du chargé de projet.
  async function guestDeclare(link, project, lotIds, body, { ip, actor }) {
    if (link.kind !== "st") throw httpError(403, "Réservé aux sous-traitants.");
    const { reserve } = await signedReserve(project.id, body?.reserveId);
    if (!lotIds.has(reserve.lot_id)) throw httpError(404, "Cette réserve ne concerne pas vos lots.");
    if (reserve.status === "lifted") throw httpError(409, "Cette réserve est déjà levée.");
    if (reserve.status === "declared") throw httpError(409, "Levée déjà déclarée : le chargé de projet va la vérifier.");
    if (!body?.photo) throw httpError(400, "Ajoutez une photo de la réserve levée.");
    const lot = lotsOf(project).find((item) => item.id === reserve.lot_id) || { id: reserve.lot_id, name: reserve.lot_name };
    const key = await terrain.saveImage(project, lot, body.photo, { user: actor, ip });
    await db.tx(async (tx) => {
      const photo = await terrain.insertPhoto(tx, project, key, { lot, caption: `Réserve levée (déclarée par ${link.name}) : ${reserve.description}`.slice(0, 300), kind: "photo", user: null, guestLinkId: link.id });
      const [done] = await tx.query("UPDATE site_reserves SET status = 'declared', updated_at = now() WHERE id = $1 AND status = 'open' RETURNING id", [reserve.id]);
      if (!done) throw httpError(409, "Cette réserve vient de changer : rechargez la page.");
      await tx.query("INSERT INTO site_reserve_events (reserve_id, event, photo_id, note, guest_link_id) VALUES ($1, 'declared', $2, $3, $4)", [reserve.id, photo.id, text(body?.note, 500) || null, link.id]);
    });
    await auth.audit({ user: actor, action: "terrain.reserve.declared", entity: "project", entityId: project.id, details: { reserve: Number(reserve.id), lot: reserve.lot_name, link: Number(link.id) }, ip });
    return { ok: true };
  }

  // Fichiers servis à un invité : photo de la réserve (annotée si besoin), PV signé (client), extrait (ST).
  async function guestFile(link, type, id, lotIds) {
    if (type === "a") {
      const [row] = await db.query(
        `SELECT r.annotated_key, r.lot_id, p.file_key FROM site_reserves r JOIN site_receptions c ON c.id = r.reception_id JOIN site_photos p ON p.id = r.photo_id
          WHERE r.id = $1 AND r.project_id = $2 AND r.removed_at IS NULL AND c.status = 'signed'`,
        [id, link.project_id],
      );
      if (!row || (link.kind === "st" && !lotIds.has(row.lot_id))) return null;
      return { key: row.annotated_key || row.file_key };
    }
    if (type === "r" && link.kind === "client") {
      const [row] = await db.query("SELECT pdf_key FROM site_receptions WHERE id = $1 AND project_id = $2 AND status = 'signed'", [id, link.project_id]);
      return row?.pdf_key ? { key: row.pdf_key, pdf: "pv-reception.pdf" } : null;
    }
    return null;
  }

  // ---------- Aiguillage ----------
  async function handle({ request, response, pathname, method, user, ip }) {
    const match = pathname.match(/^\/api\/terrain\/chantiers\/([^/]+)\/reception(?:\/(reserves|signer|annuler|envoi|st)(?:\/([^/]+)(?:\/(retirer|lever|valider|refuser))?)?)?$/);
    if (!match) return false;
    const projectId = decodeURIComponent(match[1]);
    const [part, id, action] = [match[2], match[3] ? decodeURIComponent(match[3]) : null, match[4]];
    const body = (limit = 30 * 1024 * 1024) => readJsonBody(request, limit);
    if (!part && method === "GET") return sendJson(response, await get(user, projectId)), true;
    if (!part && method === "POST") return sendJson(response, await create(user, projectId, await body(16 * 1024), ip), 201), true;
    if (!part && method === "PATCH") return sendJson(response, await update(user, projectId, await body(16 * 1024), ip)), true;
    if (part === "reserves" && !id && method === "POST") return sendJson(response, await addReserve(user, projectId, await body(), ip), 201), true;
    if (part === "reserves" && id && method === "POST") {
      if (action === "retirer") return sendJson(response, await removeReserve(user, projectId, id, ip)), true;
      if (action === "lever") return sendJson(response, await lift(user, projectId, id, await body(), ip)), true;
      if (action === "valider" || action === "refuser") return sendJson(response, await decide(user, projectId, id, action === "valider", await body(16 * 1024), ip)), true;
      return false;
    }
    if (part === "signer" && !id && method === "POST") return sendJson(response, await sign(user, projectId, await body(2 * 1024 * 1024), { ip, userAgent: request.headers["user-agent"] })), true;
    if (part === "annuler" && !id && method === "POST") return sendJson(response, await cancel(user, projectId, ip)), true;
    if (part === "envoi" && !id && method === "POST") return sendJson(response, await send(user, projectId, await body(64 * 1024), ip)), true;
    if (part === "st" && id && !action && method === "GET") {
      permissions.require(user, "terrain.read");
      const { buffer, fileName } = await stPdf(projectId, id);
      response.writeHead(200, { "Content-Type": "application/pdf", "Content-Disposition": `inline; filename="${fileName}"`, "Cache-Control": "no-store" });
      response.end(buffer);
      return true;
    }
    return false;
  }

  return { handle, get, create, update, cancel, addReserve, removeReserve, sign, lift, decide, send, stPdf, guestView, guestDeclare, guestFile, activeRow };
}

module.exports = { createReceptions, receptionStatus, STATUS_LABELS };
