"use strict";

// Nova Prod — « Matériel livré ? » côté terrain (cahier Nova Prod, livraisons matériel).
// Commander reste au bureau (Suivi commande, dans le suivi des chantiers). Sur le chantier, le chargé de projet
// voit le matériel de chaque lot et note « Reçu sur le chantier » (date, mot, photo du bon de livraison facultative).
// Le suivi du bureau n'est jamais réécrit : la réception terrain est une ligne à part (site_deliveries), que le
// bureau voit dans Suivi commande et reprend d'un clic. Une réception se corrige par une annulation avec motif ;
// rien n'est effacé. Le planning ne signale plus le matériel reçu sur le chantier.

const permissions = require("./permissions");
const { httpError } = require("./security");

const text = (value, max) => String(value ?? "").trim().slice(0, max);
const isoDate = (value) => (value ? String(value).slice(0, 10) : null);
const parisToday = () => new Date().toLocaleDateString("sv-SE", { timeZone: "Europe/Paris" });
const addDays = (iso, days) => new Date(Date.parse(`${iso}T12:00:00Z`) + days * 86400000).toISOString().slice(0, 10);
const frDate = (iso) => (iso ? `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}` : "");
const bareLotName = (name) => String(name || "").replace(/^Avenant \d+ · /, "").trim();
const normalize = (value) => bareLotName(value).normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
const lotsOf = (project) => (Array.isArray(project?.lots) ? project.lots.filter((lot) => lot && lot.id) : []);
const ordersOf = (project) => (Array.isArray(project?.supplyOrders) ? project.supplyOrders.filter((order) => order && order.id) : []);
const deliveryKey = (projectId, orderId) => `${projectId}\u0000${orderId}`;

// Le matériel d'un lot : lignes du suivi de commandes dont la catégorie correspond au nom du lot
// (même règle que l'alerte matériel du planning).
function ordersForLot(project, lot) {
  const name = normalize(lot.name);
  if (!name) return [];
  return ordersOf(project).filter((order) => {
    const category = normalize(order?.category);
    return category && category !== "a classer" && (category === name || category.includes(name) || name.includes(category));
  });
}

// Réceptions terrain en cours (non annulées) : Map « chantier + commande » → ligne.
async function activeDeliveries(db, projectId = null) {
  const rows = await db.query(
    `SELECT d.*, p.file_key FROM site_deliveries d LEFT JOIN site_photos p ON p.id = d.photo_id
      WHERE d.cancelled_at IS NULL ${projectId ? "AND d.project_id = $1" : ""} ORDER BY d.id`,
    projectId ? [projectId] : [],
  );
  return new Map(rows.map((row) => [deliveryKey(row.project_id, row.order_id), row]));
}

// Une ligne de commande telle que le terrain la voit : état du bureau, puis réception terrain éventuelle.
function publicOrder(project, order, delivery, names, photoUrl) {
  const office = order.status || "to_order";
  const expected = isoDate(order.deliveryDate);
  const terrain = delivery ? {
    id: Number(delivery.id), receivedOn: isoDate(delivery.received_on), note: delivery.note || "", by: names.get(delivery.created_by) || "",
    at: delivery.created_at, photoUrl: delivery.file_key ? photoUrl(delivery.file_key) : null,
  } : null;
  let state;
  let stateLabel;
  if (office === "received") {
    state = "received";
    stateLabel = order.receivedDate ? `Reçu le ${frDate(isoDate(order.receivedDate))}` : "Reçu";
  } else if (terrain) {
    state = "site";
    stateLabel = `Reçu sur le chantier le ${frDate(terrain.receivedOn)}`;
  } else if (office === "delayed") {
    state = "late";
    stateLabel = expected ? `En retard · prévu le ${frDate(expected)}` : "En retard";
  } else if (office === "in_progress") {
    state = "ordered";
    stateLabel = expected ? `Commandé · livraison prévue le ${frDate(expected)}` : "Commandé";
  } else {
    state = "to_order";
    stateLabel = "À commander";
  }
  return {
    id: String(order.id), label: text(order.label, 300) || "Commande", supplier: text(order.supplier, 160), reference: text(order.reference, 120),
    quantity: text(order.quantity, 40), unit: text(order.unit, 20), category: text(order.category, 160),
    officeStatus: office, expectedOn: expected, state, stateLabel, terrain,
  };
}

// Matériel du chantier, lot par lot, pour la fiche terrain (lecture seule, sans montants).
function materialFor(project, deliveries, names, photoUrl) {
  const attached = new Set();
  const byLot = {};
  for (const lot of lotsOf(project)) {
    const orders = ordersForLot(project, lot).map((order) => {
      attached.add(order.id);
      return publicOrder(project, order, deliveries.get(deliveryKey(project.id, order.id)), names, photoUrl);
    });
    if (orders.length) byLot[lot.id] = orders;
  }
  const other = ordersOf(project).filter((order) => !attached.has(order.id))
    .map((order) => publicOrder(project, order, deliveries.get(deliveryKey(project.id, order.id)), names, photoUrl));
  return { byLot, other };
}

const summary = (orders) => ({
  total: orders.length,
  received: orders.filter((order) => order.state === "received" || order.state === "site").length,
  late: orders.filter((order) => order.state === "late").length,
  toOrder: orders.filter((order) => order.state === "to_order").length,
});

function createSiteDeliveries({ db, auth, terrain, readJsonBody, sendJson }) {
  async function findOrder(projectId, orderId) {
    const { project } = await terrain.findProject(projectId);
    const order = ordersOf(project).find((item) => String(item.id) === orderId);
    if (!order) throw httpError(404, "Commande introuvable sur ce chantier.");
    const lot = lotsOf(project).find((item) => ordersForLot(project, item).some((entry) => entry.id === order.id)) || null;
    return { project, order, lot };
  }

  async function current(project, order) {
    const deliveries = await activeDeliveries(db, project.id);
    return publicOrder(project, order, deliveries.get(deliveryKey(project.id, order.id)), await terrain.userNames(), terrain.photoUrl);
  }

  async function receive(user, projectId, orderId, body, ip) {
    permissions.require(user, "terrain.write", "Seuls le chargé de projet et le patron notent le matériel reçu.");
    const { project, order, lot } = await findOrder(projectId, orderId);
    if ((order.status || "to_order") === "received") throw httpError(409, "Cette commande est déjà notée « Reçu » au bureau.");
    const today = parisToday();
    const receivedOn = body?.receivedOn ? String(body.receivedOn) : today;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(receivedOn) || Number.isNaN(Date.parse(`${receivedOn}T12:00:00Z`))) throw httpError(400, "Date de réception invalide.");
    if (receivedOn > today) throw httpError(400, "La date de réception ne peut pas être dans le futur.");
    if (receivedOn < addDays(today, -60)) throw httpError(400, "Date de réception trop ancienne (60 jours au plus).");
    const [already] = await db.query("SELECT id FROM site_deliveries WHERE project_id = $1 AND order_id = $2 AND cancelled_at IS NULL", [project.id, order.id]);
    if (already) throw httpError(409, "Ce matériel est déjà noté reçu sur le chantier.");
    const label = text(order.label, 300) || "Commande";
    const key = body?.photo ? await terrain.saveImage(project, lot, body.photo, { user, ip }) : null;
    try {
      await db.tx(async (tx) => {
        const photo = key ? await terrain.insertPhoto(tx, project, key, { lot, caption: `Livraison : ${label}`.slice(0, 300), internal: true, user }) : null;
        await tx.query(
          `INSERT INTO site_deliveries (project_id, order_id, order_label, lot_name, received_on, note, photo_id, created_by)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
          [project.id, order.id, label, lot?.name || null, receivedOn, text(body?.note, 500) || null, photo ? photo.id : null, user.id],
        );
      });
    } catch (error) {
      if (error?.code === "23505") throw httpError(409, "Ce matériel est déjà noté reçu sur le chantier.");
      throw error;
    }
    await auth.audit({ user, action: "terrain.delivery.received", entity: "project", entityId: project.id, details: { order: order.id, label, lot: lot?.name || null, receivedOn, photo: Boolean(key) }, ip });
    return { ok: true, order: await current(project, order) };
  }

  async function cancel(user, projectId, orderId, body, ip) {
    permissions.require(user, "terrain.write", "Seuls le chargé de projet et le patron corrigent le matériel reçu.");
    const { project, order } = await findOrder(projectId, orderId);
    const reason = text(body?.reason, 300);
    if (!reason) throw httpError(400, "Indiquez pourquoi la réception est annulée.");
    const [row] = await db.query(
      "UPDATE site_deliveries SET cancelled_at = now(), cancelled_by = $3, cancel_reason = $4 WHERE project_id = $1 AND order_id = $2 AND cancelled_at IS NULL RETURNING id",
      [project.id, order.id, user.id, reason],
    );
    if (!row) throw httpError(409, "Aucune réception terrain à annuler pour ce matériel.");
    await auth.audit({ user, action: "terrain.delivery.cancelled", entity: "project", entityId: project.id, details: { order: order.id, delivery: Number(row.id), reason }, ip });
    return { ok: true, order: await current(project, order) };
  }

  // Bureau (Suivi commande) : réceptions terrain en cours, pour les afficher à côté des lignes.
  async function forOffice(user) {
    permissions.require(user, "terrain.read");
    const names = await terrain.userNames();
    return [...(await activeDeliveries(db)).values()].map((row) => ({
      projectId: row.project_id, orderId: row.order_id, receivedOn: isoDate(row.received_on), note: row.note || "",
      by: names.get(row.created_by) || "", photoUrl: row.file_key ? terrain.photoUrl(row.file_key) : null,
    }));
  }

  async function handle({ request, response, pathname, method, user, ip }) {
    if (pathname === "/api/terrain/livraisons" && method === "GET") return sendJson(response, { deliveries: await forOffice(user) }), true;
    const match = pathname.match(/^\/api\/terrain\/chantiers\/([^/]+)\/materiel\/([^/]+)\/(recu|annuler)$/);
    if (!match || method !== "POST") return false;
    const [projectId, orderId] = [decodeURIComponent(match[1]), decodeURIComponent(match[2])];
    if (match[3] === "recu") return sendJson(response, await receive(user, projectId, orderId, await readJsonBody(request, 20 * 1024 * 1024), ip), 201), true;
    return sendJson(response, await cancel(user, projectId, orderId, await readJsonBody(request, 16 * 1024), ip)), true;
  }

  return { handle, receive, cancel, forOffice };
}

module.exports = { createSiteDeliveries, ordersForLot, activeDeliveries, materialFor, summary, deliveryKey };
