"use strict";

// Nova Prod 2 — « Faire signer » depuis le terrain (cahier Nova Prod : signatures à distance, blocage de la
// commande menuiserie sans plan signé). Aucun module de signature en plus : le document part par le moteur
// Nova+ (lien personnel par e-mail, code à usage unique par SMS ou e-mail, signature à main levée, certificat).
// Deux façons de faire signer : à distance (le client reçoit le lien) ou tout de suite, sur le téléphone du
// chargé de projet (le client lit, reçoit son code sur son propre téléphone et signe sur l'écran).
// Le fichier d'origine n'est jamais modifié. Rien ne s'efface : une demande annulée garde son historique.
// Règle menuiserie : tant qu'aucun « plan menuiserie » n'est signé, les lignes Menuiserie des commandes
// ne passent pas en commande (lue par Commandes au bureau).

const crypto = require("crypto");
const fs = require("fs");
const permissions = require("./permissions");
const pdf = require("./pdf");
const { httpError } = require("./security");
const { isEmail, isMobile } = require("./messaging");
const { lotsOf } = require("./terrain");

const CATEGORIES = {
  plan_menuiserie: "Plan menuiserie",
  plan: "Plan / métré",
  choix: "Choix de matériaux",
  modification: "Bon de modification",
  autre: "Document",
};
const STATUS_LABELS = { sent: "En attente de signature", signed: "Signé", cancelled: "Annulé" };
const TYPE = "site_document";
const MAX_FILE = 25 * 1024 * 1024;
const text = (value, max) => String(value ?? "").trim().slice(0, max);
const isUuid = (value) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(value || ""));
const slug = (value) => String(value || "document").normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[^A-Za-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 50) || "document";
const keyOf = (url) => String(url || "").replace(/^\/uploads\//, "").split(/[?#]/)[0];
const kindOf = (name, type) => (/pdf/i.test(type) || /\.pdf$/i.test(name) ? "pdf" : /image\/(jpe?g|png)/i.test(type) || /\.(jpe?g|png)$/i.test(name) ? "image" : null);

function createSiteSignatures({ db, auth, terrain, esign, fileStore, messaging, company, env = process.env, readJsonBody, sendJson }) {
  const writer = (user) => permissions.require(user, "terrain.write", "Seuls le chargé de projet et le patron font signer depuis le terrain.");

  function publicOrigin(request) {
    if (env.NOVA_PUBLIC_URL) return String(env.NOVA_PUBLIC_URL).replace(/\/+$/, "");
    const proto = String(request.headers["x-forwarded-proto"] || "").split(",")[0].trim() || (request.socket?.encrypted ? "https" : "http");
    const host = String(request.headers["x-forwarded-host"] || request.headers.host || "localhost").split(",")[0].trim();
    return `${proto}://${host}`;
  }

  function readKey(key) {
    const filePath = key ? fileStore.resolve(key) : null;
    if (!filePath || !fs.existsSync(filePath)) throw httpError(404, "Fichier introuvable.");
    return fs.readFileSync(filePath);
  }

  async function profile() {
    const value = await company.get();
    return { company: value, logoPath: value.logoKey ? fileStore.resolve(value.logoKey) : null };
  }

  // Coordonnées du client : dossier du devis du chantier (e-mail, mobile pour le code par SMS).
  async function clientContact(project) {
    const quoteIds = [...new Set(lotsOf(project).map((lot) => lot.novaQuoteId).filter(isUuid))];
    if (!quoteIds.length) return { name: project.client || "", email: "", phone: "" };
    const [row] = await db.query(
      "SELECT d.client_name, d.client_email, d.client_phone FROM quotes q JOIN dossiers d ON d.id = q.dossier_id WHERE q.id = ANY($1::uuid[]) ORDER BY (d.client_email <> '') DESC LIMIT 1",
      [quoteIds],
    );
    return { name: row?.client_name || project.client || "", email: row?.client_email || "", phone: row?.client_phone || "" };
  }

  async function requestsFor(ids) {
    if (!ids.length) return new Map();
    const rows = await db.query("SELECT * FROM signature_requests WHERE document_type = $1 AND document_id = ANY($2::uuid[]) ORDER BY created_at", [TYPE, ids]);
    const map = new Map();
    for (const row of rows) map.set(row.document_id, row);
    return map;
  }

  function publicDocument(row, request, names) {
    return {
      id: row.id, title: row.title, category: row.category, categoryLabel: CATEGORIES[row.category] || CATEGORIES.autre,
      status: row.status, statusLabel: STATUS_LABELS[row.status], signerName: row.signer_name, signerEmail: row.signer_email,
      sentAt: row.created_at, signedAt: row.signed_at, cancelledAt: row.cancelled_at, by: names?.get(row.created_by) || "",
      documentUrl: `/uploads/${row.document_key}`, signedUrl: row.signed_file_key ? `/uploads/${row.signed_file_key}` : null,
      sourceName: row.source_name,
      link: request ? { status: request.status, label: esign.STATUS_LABELS[request.status], viewedAt: request.viewed_at, expiresAt: request.expires_at, channel: request.otp_channel } : null,
    };
  }

  async function rows(projectId) {
    return db.query("SELECT * FROM site_sign_documents WHERE project_id = $1 ORDER BY created_at DESC, id", [projectId]);
  }

  // ---------- Lecture ----------
  async function list(user, projectId) {
    permissions.require(user, "terrain.read");
    const { project } = await terrain.findProject(projectId);
    const all = await rows(project.id);
    const requests = await requestsFor(all.map((row) => row.id));
    const names = await terrain.userNames();
    const canWrite = permissions.can(user, "terrain.write");
    return {
      documents: all.map((row) => publicDocument(row, requests.get(row.id), names)),
      contact: canWrite ? await clientContact(project) : null,
      categories: Object.entries(CATEGORIES).map(([value, label]) => ({ value, label })),
      joinery: await joineryStatus(project.id),
      emailReady: messaging.mode !== "off",
      canWrite,
    };
  }

  // Règle menuiserie (Commandes, au bureau) : un plan menuiserie signé débloque la commande.
  async function joineryStatus(projectId) {
    const [row] = await db.query(
      "SELECT title, signed_at FROM site_sign_documents WHERE project_id = $1 AND category = 'plan_menuiserie' AND status = 'signed' ORDER BY signed_at DESC LIMIT 1",
      [projectId],
    );
    const [pending] = await db.query("SELECT count(*)::int AS n FROM site_sign_documents WHERE project_id = $1 AND category = 'plan_menuiserie' AND status = 'sent'", [projectId]);
    return { signed: Boolean(row), signedAt: row?.signed_at || null, title: row?.title || "", pending: pending.n };
  }

  // ---------- Faire signer ----------
  async function sourceFile(user, project, body, ip) {
    if (body.bureauFile) {
      // Document déjà rangé par le bureau sur ce chantier : on le présente tel quel (jamais modifié).
      const wanted = keyOf(body.bureauFile);
      const file = (Array.isArray(project.documents) ? project.documents : [])
        .flatMap((doc) => (Array.isArray(doc.files) ? doc.files : doc.file ? [doc.file] : doc.url ? [{ name: doc.name, url: doc.url, type: doc.type }] : []))
        .find((entry) => entry && keyOf(entry.url) === wanted);
      if (!file || !wanted) throw httpError(404, "Ce document n'est pas rangé sur ce chantier.");
      return { key: wanted, name: text(file.name, 200) || wanted, type: text(file.type, 120) };
    }
    const upload = body.file;
    if (!upload?.dataUrl || !upload?.name) throw httpError(400, "Choisissez le document à faire signer (PDF ou photo).");
    if (String(upload.dataUrl).length > MAX_FILE * 1.4) throw httpError(413, "Document trop lourd (25 Mo au plus).");
    const stored = await fileStore.store({ name: text(upload.name, 200), type: text(upload.type, 120), dataUrl: upload.dataUrl }, { user, ip });
    return { key: keyOf(stored.url), name: text(upload.name, 200), type: text(upload.type, 120) };
  }

  async function request(user, projectId, body, { ip, origin }) {
    writer(user);
    if (messaging.mode === "off") throw httpError(503, "L'envoi d'e-mails n'est pas configuré : la signature à distance est indisponible.");
    const { project } = await terrain.findProject(projectId);
    const category = Object.hasOwn(CATEGORIES, body?.category) ? body.category : "autre";
    const title = text(body?.title, 140) || CATEGORIES[category];
    const contacts = esign.contactsOf({ email: body?.email, phone: body?.phone });
    const signerName = text(body?.signerName, 160);
    if (!signerName) throw httpError(400, "Nom du signataire manquant.");
    const source = await sourceFile(user, project, body || {}, ip);
    const kind = kindOf(source.name, source.type);
    if (!kind) throw httpError(415, "Format non pris en charge : un PDF ou une photo (JPEG, PNG).");
    const { company: profileData, logoPath } = await profile();
    const original = readKey(source.key);
    const buffer = kind === "pdf"
      ? original
      : await pdf.siteSignSheet({ project, company: profileData, logoPath, title, categoryLabel: CATEGORIES[category], imagePath: fileStore.resolve(source.key) });
    const id = crypto.randomUUID();
    const created = await esign.createRequest({
      type: TYPE, documentId: id, role: "client", signerName, contacts, buffer, fileName: `${slug(title)}-a-signer.pdf`, validDays: 30, user, ip,
    });
    await db.query(
      `INSERT INTO site_sign_documents (id, project_id, title, category, source_key, source_name, source_type, document_key, document_sha256, signer_name, signer_email, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
      [id, project.id, title, category, source.key, source.name, kind === "pdf" ? "application/pdf" : source.type || "image/jpeg", created.row.document_file_key, created.row.document_sha256, signerName, contacts.email, user.id],
    );
    try {
      await esign.sendLink(created, {
        origin, user,
        subject: `${title} à signer · ${profileData.name || "Nova+"}`,
        title: "Un document de votre chantier est à signer",
        paragraphs: [`Bonjour ${signerName},`, `${profileData.name || "Notre entreprise"} vous adresse « ${title} » (${CATEGORIES[category].toLowerCase()}) pour votre chantier ${project.name || ""}.`, "Vous pouvez le lire et le signer en ligne, depuis votre téléphone ou votre ordinateur, en deux minutes."],
        buttonLabel: "Lire et signer le document",
      });
    } catch (error) {
      await db.query("UPDATE site_sign_documents SET status = 'cancelled', cancelled_at = now(), updated_at = now() WHERE id = $1", [id]);
      throw error;
    }
    await auth.audit({ user, action: "terrain.signature.requested", entity: "site_sign_document", entityId: id, details: { projectId: project.id, category, to: contacts.email, channel: contacts.channel, documentSha256: created.row.document_sha256 }, ip });
    const [row] = await db.query("SELECT * FROM site_sign_documents WHERE id = $1", [id]);
    const out = { document: publicDocument(row, created.row) };
    // Signature sur place : le lien s'ouvre sur le téléphone du chargé de projet (jamais stocké en clair).
    if (body.onSite === true) out.signUrl = created.link(origin);
    return out;
  }

  async function findRow(projectId, id) {
    if (!isUuid(id)) throw httpError(404, "Document introuvable.");
    const [row] = await db.query("SELECT * FROM site_sign_documents WHERE id = $1 AND project_id = $2", [id, projectId]);
    if (!row) throw httpError(404, "Document introuvable.");
    return row;
  }

  // Nouveau lien (relance ou nouvelle adresse) : l'ancien est désactivé, le document reste le même.
  async function resend(user, projectId, id, body, { ip, origin }) {
    writer(user);
    if (messaging.mode === "off") throw httpError(503, "L'envoi d'e-mails n'est pas configuré.");
    const { project } = await terrain.findProject(projectId);
    const row = await findRow(project.id, id);
    if (row.status !== "sent") throw httpError(409, row.status === "signed" ? "Ce document est déjà signé." : "Cette demande est annulée : faites signer à nouveau.");
    const contacts = esign.contactsOf({ email: body?.email || row.signer_email, phone: body?.phone ?? "" });
    const { company: profileData } = await profile();
    const created = await esign.createRequest({ type: TYPE, documentId: row.id, role: "client", signerName: row.signer_name, contacts, buffer: readKey(row.document_key), fileName: `${slug(row.title)}-a-signer.pdf`, validDays: 30, user, ip });
    if (created.row.document_sha256 !== row.document_sha256) throw httpError(409, "Le document a changé : faites signer à nouveau.");
    await esign.sendLink(created, {
      origin, user, subject: `Rappel : ${row.title} à signer · ${profileData.name || "Nova+"}`, title: "Un document de votre chantier attend votre signature",
      paragraphs: [`Bonjour ${row.signer_name},`, `« ${row.title} » attend votre signature. Ce nouveau lien remplace le précédent.`], buttonLabel: "Lire et signer le document",
    });
    await db.query("UPDATE site_sign_documents SET signer_email = $2, updated_at = now() WHERE id = $1", [row.id, contacts.email]);
    await auth.audit({ user, action: "terrain.signature.resent", entity: "site_sign_document", entityId: row.id, details: { to: contacts.email }, ip });
    const out = { ok: true };
    if (body?.onSite === true) out.signUrl = created.link(origin);
    return out;
  }

  async function cancel(user, projectId, id, ip) {
    writer(user);
    const { project } = await terrain.findProject(projectId);
    const row = await findRow(project.id, id);
    if (row.status !== "sent") throw httpError(409, "Seule une demande en attente peut être annulée.");
    await db.query("UPDATE signature_requests SET status = 'cancelled', cancelled_at = now(), cancelled_by = $2, cancel_reason = 'Annulé par l''entreprise' WHERE document_type = $3 AND document_id = $1 AND status = 'pending'", [row.id, user.id, TYPE]);
    await db.query("UPDATE site_sign_documents SET status = 'cancelled', cancelled_at = now(), cancelled_by = $2, updated_at = now() WHERE id = $1", [row.id, user.id]);
    await auth.audit({ user, action: "terrain.signature.cancelled", entity: "site_sign_document", entityId: row.id, ip });
    return { ok: true };
  }

  // ---------- Type enregistré dans le moteur de signature ----------
  esign.registerType(TYPE, {
    permission: "terrain.write",
    async stillSignable(request) {
      const [row] = await db.query("SELECT status FROM site_sign_documents WHERE id = $1", [request.document_id]);
      if (!row || row.status === "cancelled") return "Cette demande de signature a été annulée par l'entreprise.";
      if (row.status === "signed") return "Ce document a déjà été signé.";
      return null;
    },
    async info(request) {
      const [row] = await db.query("SELECT * FROM site_sign_documents WHERE id = $1", [request.document_id]);
      const { project } = await terrain.findProject(row.project_id).catch(() => ({ project: { name: "" } }));
      const label = CATEGORIES[row.category] || CATEGORIES.autre;
      return {
        kind: label, title: row.title, subtitle: project.name ? `Chantier ${project.name}` : "", amount: "",
        consentLabel: `Bon pour accord : j'approuve le document « ${row.title} » tel qu'il m'est présenté${row.category === "plan_menuiserie" ? ", y compris les dimensions et le sens d'ouverture des menuiseries" : ""}.`,
        buttonLabel: "Signer le document",
      };
    },
    async complete(request, { imageKey, imagePath, evidence, signedAt, ip, userAgent, info }) {
      const [row] = await db.query("SELECT * FROM site_sign_documents WHERE id = $1", [request.document_id]);
      const { project } = await terrain.findProject(row.project_id);
      const { company: profileData, logoPath } = await profile();
      const isImage = row.source_type !== "application/pdf";
      const buffer = await pdf.siteSignCertificate({
        project, company: profileData, logoPath, title: row.title, categoryLabel: CATEGORIES[row.category] || CATEGORIES.autre,
        source: { name: row.source_name }, imagePath: isImage ? fileStore.resolve(row.source_key) : null,
        signature: { signerName: request.signer_name, signedAt, ip, userAgent, imagePath, documentSha256: request.document_sha256, remote: evidence, consentLabel: info.consentLabel },
      });
      const stored = await fileStore.store({ name: `${slug(row.title)}-signe.pdf`, type: "application/pdf", dataUrl: `data:application/pdf;base64,${buffer.toString("base64")}` }, { user: null, ip });
      const signedKey = keyOf(stored.url);
      await db.query("UPDATE site_sign_documents SET status = 'signed', signed_at = $2, signed_file_key = $3, signature_image_key = $4, updated_at = now() WHERE id = $1", [row.id, signedAt, signedKey, imageKey]);
      await auth.audit({ user: null, action: "terrain.signature.signed", entity: "site_sign_document", entityId: row.id, details: { projectId: row.project_id, documentSha256: request.document_sha256, signedSha256: stored.sha256 }, ip });
      const attachments = [{ name: `${slug(row.title)}-signe.pdf`, buffer }];
      if (!isImage) attachments.push({ name: row.source_name || `${slug(row.title)}.pdf`, buffer: readKey(row.document_key) });
      return { signedFileKey: signedKey, attachments };
    },
  });

  // ---------- Espace client (lien invité) ----------
  async function guestView(projectId, fileUrl) {
    const all = (await rows(projectId)).filter((row) => row.status !== "cancelled");
    return all.map((row) => ({
      id: row.id, title: row.title, categoryLabel: CATEGORIES[row.category] || CATEGORIES.autre, status: row.status, statusLabel: STATUS_LABELS[row.status],
      sentAt: row.created_at, signedAt: row.signed_at, documentUrl: fileUrl("d", row.id), signedUrl: row.signed_file_key ? fileUrl("c", row.id) : null,
    }));
  }

  async function guestFile(projectId, type, id) {
    const row = await findRow(projectId, id);
    if (row.status === "cancelled") throw httpError(404, "Document introuvable.");
    const key = type === "c" ? row.signed_file_key : row.document_key;
    if (!key) throw httpError(404, "Document introuvable.");
    return { key, name: type === "c" ? `${slug(row.title)}-signe.pdf` : `${slug(row.title)}.pdf` };
  }

  async function handle({ request: req, response, pathname, method, user, ip }) {
    const joinery = pathname.match(/^\/api\/terrain\/chantiers\/([^/]+)\/menuiserie$/);
    if (joinery && method === "GET") {
      permissions.require(user, "terrain.read");
      const { project } = await terrain.findProject(decodeURIComponent(joinery[1]));
      return sendJson(response, await joineryStatus(project.id)), true;
    }
    const match = pathname.match(/^\/api\/terrain\/chantiers\/([^/]+)\/signatures(?:\/([^/]+)\/(relancer|annuler))?$/);
    if (!match) return false;
    const projectId = decodeURIComponent(match[1]);
    const [id, action] = [match[2] ? decodeURIComponent(match[2]) : null, match[3]];
    if (!id && method === "GET") return sendJson(response, await list(user, projectId)), true;
    if (!id && method === "POST") return sendJson(response, await request(user, projectId, await readJsonBody(req, 40 * 1024 * 1024), { ip, origin: publicOrigin(req) }), 201), true;
    if (id && action === "relancer" && method === "POST") return sendJson(response, await resend(user, projectId, id, await readJsonBody(req, 16 * 1024), { ip, origin: publicOrigin(req) })), true;
    if (id && action === "annuler" && method === "POST") return sendJson(response, await cancel(user, projectId, id, ip)), true;
    return false;
  }

  return { handle, list, request, resend, cancel, joineryStatus, guestView, guestFile, CATEGORIES };
}

module.exports = { createSiteSignatures, CATEGORIES };
