"use strict";

// Envoi des e-mails et SMS par Brevo (API transactionnelle), avec un journal de chaque envoi.
// Trois modes :
// - « live » : clé BREVO_API_KEY et expéditeur BREVO_SENDER_EMAIL définis → envoi réel ;
// - « test » : pas de clé, hors production → rien ne part, l'envoi est journalisé « simulé » (lisible par l'admin) ;
// - « off »  : pas de clé en production → les envois sont refusés avec un message clair.

const { httpError } = require("./security");

const BREVO_EMAIL_URL = "https://api.brevo.com/v3/smtp/email";
const BREVO_SMS_URL = "https://api.brevo.com/v3/transactionalSMS/send";

const text = (value, max = 500) => String(value ?? "").trim().slice(0, max);
const escapeHtml = (value) => String(value ?? "").replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]);
const isEmail = (value) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(value || ""));

// Numéro au format attendu par Brevo : indicatif pays sans « + » (06 12 34 56 78 → 33612345678).
function normalizePhone(value) {
  let digits = String(value || "").replace(/[\s.\-()]/g, "");
  if (!digits) return "";
  if (digits.startsWith("+")) digits = digits.slice(1);
  else if (digits.startsWith("00")) digits = digits.slice(2);
  else if (/^0[1-9]\d{8}$/.test(digits)) digits = `33${digits.slice(1)}`;
  return /^\d{8,15}$/.test(digits) ? digits : "";
}

// Mobile français ou étranger : en France, seuls les 06 et 07 reçoivent des SMS.
function isMobile(value) {
  const phone = normalizePhone(value);
  if (!phone) return false;
  if (phone.startsWith("33")) return /^33[67]\d{8}$/.test(phone);
  return true;
}

function maskPhone(value) {
  const phone = normalizePhone(value);
  if (!phone) return "";
  const local = phone.startsWith("33") ? `0${phone.slice(2)}` : `+${phone}`;
  return `${local.slice(0, 2)} •• •• •• ${local.slice(-2)}`;
}

function maskEmail(value) {
  const [name, domain] = String(value || "").split("@");
  if (!domain) return "";
  return `${name.slice(0, 2)}${"•".repeat(Math.max(2, Math.min(6, name.length - 2)))}@${domain}`;
}

// Gabarit d'e-mail sobre, lisible sur mobile, aux couleurs neutres de l'entreprise.
function emailLayout({ companyName, title, paragraphs = [], button = null, note = "", footer = "" }) {
  // Une ligne « • … » est une puce (resserrée) ; la ligne qui précède une liste à puces en est le titre (gras).
  const lines = paragraphs.filter(Boolean);
  const bullet = (line) => String(line).startsWith("• ");
  const p = lines.map((line, i) => (bullet(line)
    ? `<p style="margin:0 0 ${bullet(lines[i + 1] || "") ? 6 : 16}px;padding-left:4px;font-size:15px;line-height:1.45;color:#1f2430">${escapeHtml(line)}</p>`
    : bullet(lines[i + 1] || "")
      ? `<p style="margin:0 0 8px;font-size:15px;line-height:1.45;color:#14171f;font-weight:700">${escapeHtml(line)}</p>`
      : `<p style="margin:0 0 14px;font-size:15px;line-height:1.55;color:#1f2430">${escapeHtml(line)}</p>`)).join("");
  const cta = button
    ? `<p style="margin:22px 0 22px"><a href="${escapeHtml(button.url)}" style="display:inline-block;background:#3e36b0;color:#ffffff;text-decoration:none;font-weight:600;font-size:15px;padding:13px 22px;border-radius:10px">${escapeHtml(button.label)}</a></p>
       <p style="margin:0 0 14px;font-size:12px;line-height:1.5;color:#6b7280">Si le bouton ne fonctionne pas, copiez ce lien dans votre navigateur :<br><span style="word-break:break-all;color:#3e36b0">${escapeHtml(button.url)}</span></p>`
    : "";
  const notes = note ? `<p style="margin:18px 0 0;font-size:13px;line-height:1.5;color:#4b5563">${escapeHtml(note)}</p>` : "";
  return `<!DOCTYPE html><html lang="fr"><body style="margin:0;background:#f3f4f8;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Arial,sans-serif">
<div style="max-width:560px;margin:0 auto;padding:28px 16px">
<div style="background:#ffffff;border-radius:14px;padding:28px 26px;border:1px solid #e5e7eb">
<p style="margin:0 0 6px;font-size:12px;letter-spacing:.06em;text-transform:uppercase;color:#3e36b0;font-weight:700">${escapeHtml(companyName || "")}</p>
<h1 style="margin:0 0 18px;font-size:21px;line-height:1.25;color:#14171f">${escapeHtml(title)}</h1>
${p}${cta}${notes}
</div>
<p style="margin:16px 4px 0;font-size:11px;line-height:1.5;color:#8a90a0">${escapeHtml(footer)}</p>
</div></body></html>`;
}

function plainText({ title, paragraphs = [], button = null, note = "", footer = "" }) {
  return [title, "", ...paragraphs.filter(Boolean), button ? `${button.label} : ${button.url}` : "", note, "", footer].filter((line) => line !== undefined).join("\n").trim();
}

function createMessaging(db, { env = process.env, production = false, fetchImpl = globalThis.fetch, logger = console, company = null } = {}) {
  const apiKey = env.BREVO_API_KEY || "";
  const senderEmail = env.BREVO_SENDER_EMAIL || "";
  const mode = apiKey && senderEmail ? "live" : production ? "off" : "test";

  async function sender() {
    const profile = company ? await company.get() : {};
    const name = text(env.BREVO_SENDER_NAME || profile.name || "Nova+", 70);
    const smsSender = text(env.BREVO_SMS_SENDER || String(profile.name || "Nova").normalize("NFD").replace(/[^A-Za-z0-9]/g, ""), 11) || "Nova";
    return { name, email: senderEmail, replyTo: isEmail(profile.email) ? profile.email : null, smsSender };
  }

  function status() {
    return { mode, live: mode === "live", senderEmail: senderEmail || null, label: { live: "Brevo connecté", test: "Mode test : aucun envoi réel", off: "Envois non configurés (clé Brevo absente)" }[mode] };
  }

  function requireAvailable() {
    if (mode === "off") throw httpError(503, "Envoi d'e-mails et de SMS non configuré : ajoutez la clé Brevo (BREVO_API_KEY et BREVO_SENDER_EMAIL).", { code: "messaging_off" });
  }

  async function record(entry) {
    const [row] = await db.query(
      `INSERT INTO outbound_messages (channel, recipient, recipient_name, subject, body, category, entity, entity_id, status, provider_id, error, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) RETURNING id, status, created_at`,
      [entry.channel, entry.recipient, text(entry.recipientName, 160), text(entry.subject, 300), text(entry.body, 20000), text(entry.category, 60), entry.entity || null, entry.entityId || null, entry.status, entry.providerId ? String(entry.providerId) : null, entry.error ? text(entry.error, 500) : null, entry.userId || null],
    );
    return row;
  }

  async function callBrevo(url, payload) {
    let response;
    try {
      response = await fetchImpl(url, {
        method: "POST",
        headers: { "api-key": apiKey, "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(15000),
      });
    } catch (error) {
      return { ok: false, error: `Brevo injoignable (${error.message})` };
    }
    let data = {};
    try {
      data = await response.json();
    } catch {
      /* réponse vide */
    }
    if (response.status >= 200 && response.status < 300) return { ok: true, providerId: data.messageId ?? (data.messageIds || [])[0] ?? null };
    return { ok: false, error: `Brevo ${response.status} : ${data.message || data.code || "refus"}` };
  }

  // E-mail : { to, toName, subject, title, paragraphs, button, note, attachments: [{ name, content (base64) }] }.
  async function sendEmail(message, { userId = null, throwOnError = true } = {}) {
    requireAvailable();
    const to = text(message.to, 200);
    if (!isEmail(to)) throw httpError(400, "Adresse e-mail du destinataire manquante ou invalide.");
    const from = await sender();
    const footer = message.footer || `${from.name} · message envoyé depuis Nova+`;
    const html = emailLayout({ companyName: from.name, title: message.title || message.subject, paragraphs: message.paragraphs, button: message.button, note: message.note, footer });
    const body = plainText({ title: message.title || message.subject, paragraphs: message.paragraphs, button: message.button, note: message.note, footer });
    const base = { channel: "email", recipient: to, recipientName: message.toName, subject: message.subject, body, category: message.category, entity: message.entity, entityId: message.entityId, userId };
    if (mode === "test") return { ...(await record({ ...base, status: "simulated" })), simulated: true };
    const payload = {
      sender: { name: from.name, email: from.email },
      to: [{ email: to, ...(message.toName ? { name: text(message.toName, 70) } : {}) }],
      subject: text(message.subject, 250),
      htmlContent: html,
      textContent: body,
      tags: message.category ? [message.category] : undefined,
    };
    if (from.replyTo) payload.replyTo = { email: from.replyTo, name: from.name };
    if (message.attachments?.length) payload.attachment = message.attachments.map((file) => ({ name: file.name, content: file.content }));
    const result = await callBrevo(BREVO_EMAIL_URL, payload);
    // Version journalisée sans donnée sensible (code de signature) quand l'envoi est réel.
    const logged = message.logParagraphs ? plainText({ title: message.title || message.subject, paragraphs: message.logParagraphs, button: message.button, note: message.note, footer }) : body;
    const row = await record({ ...base, body: logged, status: result.ok ? "sent" : "failed", providerId: result.providerId, error: result.error });
    if (!result.ok) {
      logger.error(`[brevo] e-mail non envoyé à ${to} : ${result.error}`);
      if (throwOnError) throw httpError(502, `L'e-mail n'a pas pu partir (${result.error}).`, { code: "messaging_failed" });
    }
    return { ...row, failed: !result.ok };
  }

  // SMS : { to, content, logContent (version journalisée, ex. code masqué) }.
  async function sendSms(message, { userId = null, throwOnError = true } = {}) {
    requireAvailable();
    const to = normalizePhone(message.to);
    if (!to) throw httpError(400, "Numéro de mobile manquant ou invalide.");
    const from = await sender();
    const content = text(message.content, 600);
    const base = { channel: "sms", recipient: to, recipientName: message.toName, subject: "", category: message.category, entity: message.entity, entityId: message.entityId, userId };
    if (mode === "test") return { ...(await record({ ...base, body: content, status: "simulated" })), simulated: true };
    const result = await callBrevo(BREVO_SMS_URL, { sender: from.smsSender, recipient: to, content, type: "transactional", tag: message.category || undefined, unicodeEnabled: /[^\x00-\x7F€éèêàçùâîôûëïü]/.test(content) });
    const row = await record({ ...base, body: message.logContent ?? content, status: result.ok ? "sent" : "failed", providerId: result.providerId, error: result.error });
    if (!result.ok) {
      logger.error(`[brevo] SMS non envoyé : ${result.error}`);
      if (throwOnError) throw httpError(502, `Le SMS n'a pas pu partir (${result.error}).`, { code: "messaging_failed" });
    }
    return { ...row, failed: !result.ok };
  }

  async function list({ limit = 100, entityId = null } = {}) {
    const rows = entityId
      ? await db.query("SELECT m.*, u.display_name AS created_by_name FROM outbound_messages m LEFT JOIN users u ON u.id = m.created_by WHERE m.entity_id = $1 ORDER BY m.created_at DESC LIMIT $2", [entityId, limit])
      : await db.query("SELECT m.*, u.display_name AS created_by_name FROM outbound_messages m LEFT JOIN users u ON u.id = m.created_by ORDER BY m.created_at DESC LIMIT $1", [limit]);
    return rows.map((row) => ({
      id: row.id, channel: row.channel, recipient: row.channel === "sms" ? maskPhone(row.recipient) || row.recipient : row.recipient, recipientName: row.recipient_name,
      subject: row.subject, body: row.body, category: row.category, status: row.status, error: row.error, createdAt: row.created_at, createdByName: row.created_by_name || "Nova+ (automatique)",
    }));
  }

  return { mode, status, requireAvailable, sendEmail, sendSms, list };
}

module.exports = { createMessaging, normalizePhone, isMobile, maskPhone, maskEmail, isEmail, emailLayout, escapeHtml };
