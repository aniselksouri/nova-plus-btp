"use strict";

// Nova Prod — e-mail de notification des messages du chantier (demande d'Anis du 15/12/2026 : « pour tout le
// monde, en interne ou en externe, un petit e-mail »).
//   - le client (lien client) : messages « Client » ;
//   - chaque sous-traitant (lien ST) : messages « Équipe » ;
//   - l'équipe de l'entreprise (rôles qui suivent le fil) : tous les messages, client, équipe et interne.
// Règles, pour ne pas inonder :
//   - un e-mail groupé au plus toutes les 3 heures par destinataire (tous chantiers confondus pour l'équipe) ;
//   - seulement pour des messages pas encore lus, écrits par quelqu'un d'autre, depuis au moins 10 minutes
//     (le temps de les lire dans l'appli : un message déjà lu ne déclenche rien) ;
//   - rien la nuit ni le dimanche (21 h – 7 h, heure de Paris) : l'e-mail part au matin ;
//   - jamais le texte du message dans l'e-mail : seulement qui a écrit et un bouton vers le fil.
//   - exception : une personne mentionnée (@) est prévenue 5 minutes après la mention, même si elle a déjà reçu
//     un e-mail dans les 3 heures (toujours pas la nuit ni le dimanche, toujours si elle ne l'a pas lu).
// Le client et le sous-traitant reçoivent leur propre lien (chiffré en base, url_box) : un lien créé avant cette
// fonction n'en a pas, il faut en créer un nouveau. Arrêt d'urgence : NOVA_MESSAGE_EMAILS=off.

const crypto = require("crypto");
const { RULES } = require("./permissions");
const { isEmail } = require("./messaging");

const DELAY_MS = 10 * 60 * 1000;
const MENTION_DELAY_MS = 5 * 60 * 1000;
const REPEAT_MS = 3 * 3600 * 1000;
const MAX_AGE_MS = 7 * 86400 * 1000;
const TICK_MS = 5 * 60 * 1000;
const AUDIENCE_OF_LINK = { client: "client", st: "team" };
const plural = (n, one, many) => `${n} ${n > 1 ? many : one}`;
const entityUuid = (seed) => {
  const hex = crypto.createHash("sha256").update(String(seed)).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
};

// Adresse d'un lien invité qui ouvre directement l'onglet Messages (le jeton reste après « # »).
function withMessagesTab(url) {
  const [base, hash = ""] = String(url).split("#");
  return `${base}${base.includes("?") ? "&" : "?"}onglet=messages${hash ? `#${hash}` : ""}`;
}

function createMessageNotices({ db, messaging, company, stateStore, secretBox, env = {}, now = () => new Date(), logger = console }) {
  let knownOrigin = env.NOVA_PUBLIC_URL ? String(env.NOVA_PUBLIC_URL).replace(/\/+$/, "") : null;
  // Sans NOVA_PUBLIC_URL (staging), l'adresse vient des requêtes de l'équipe connectée.
  function noteOrigin(origin) {
    if (!env.NOVA_PUBLIC_URL && /^https?:\/\/[^\s/]+$/.test(String(origin || ""))) knownOrigin = origin;
  }

  const enabled = () => messaging.mode !== "off" && String(env.NOVA_MESSAGE_EMAILS || "").toLowerCase() !== "off";

  function quietHours(date) {
    const parts = Object.fromEntries(new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Paris", weekday: "short", hour: "numeric", hour12: false }).formatToParts(date).map((part) => [part.type, part.value]));
    const hour = Number(parts.hour) % 24;
    return parts.weekday === "Sun" || hour < 7 || hour >= 21;
  }

  async function projectsById() {
    const { data } = await stateStore.get();
    return new Map((Array.isArray(data?.projects) ? data.projects : []).filter((p) => p && p.id).map((p) => [p.id, p]));
  }

  async function noticesFor(keys) {
    if (!keys.length) return new Map();
    const rows = await db.query("SELECT recipient, last_message_id, notified_at FROM site_message_notices WHERE recipient = ANY($1::text[])", [keys]);
    return new Map(rows.map((row) => [row.recipient, { last: Number(row.last_message_id), at: row.notified_at ? new Date(row.notified_at) : null }]));
  }

  // Messages récents (7 jours), avec le nom de qui les a écrits.
  async function recentMessages(since) {
    return db.query(
      `SELECT m.id, m.project_id, m.audience, m.author_id, m.guest_link_id, m.created_at, u.display_name AS author_name, g.name AS guest_name, g.kind AS guest_kind,
              coalesce((SELECT array_agg(CASE WHEN x.user_id IS NOT NULL THEN 'u:' || x.user_id::text ELSE 'g:' || x.guest_link_id::text END) FROM site_message_mentions x WHERE x.message_id = m.id), '{}') AS mention_keys
         FROM site_messages m LEFT JOIN users u ON u.id = m.author_id LEFT JOIN site_guest_links g ON g.id = m.guest_link_id
        WHERE m.created_at > $1 ORDER BY m.id`,
      [since.toISOString()],
    );
  }

  // Un destinataire est prévenu si ses messages en attente ont au moins 10 minutes et s'il n'a rien reçu
  // depuis 3 heures. La réservation est atomique : deux serveurs n'envoient jamais le même e-mail.
  // `mentionId` : premier message qui mentionne ce destinataire ; il passe outre la limite des 3 heures, une seule
  // fois (la réservation relève `last_message_id` au-delà, un second serveur échoue).
  async function claim(key, lastId, at, mentionId = null) {
    const [row] = await db.query(
      `INSERT INTO site_message_notices (recipient, last_message_id, notified_at, updated_at) VALUES ($1, $2, $3, $3)
       ON CONFLICT (recipient) DO UPDATE SET last_message_id = GREATEST(site_message_notices.last_message_id, EXCLUDED.last_message_id), notified_at = EXCLUDED.notified_at, updated_at = EXCLUDED.updated_at
        WHERE site_message_notices.notified_at IS NULL OR site_message_notices.notified_at <= $4 OR ($5::bigint IS NOT NULL AND site_message_notices.last_message_id < $5::bigint)
       RETURNING recipient`,
      [key, lastId, at.toISOString(), new Date(at.getTime() - REPEAT_MS).toISOString(), mentionId],
    );
    return Boolean(row);
  }

  async function release(key, previous) {
    await db.query("UPDATE site_message_notices SET last_message_id = $2, notified_at = $3 WHERE recipient = $1", [key, previous?.last || 0, previous?.at ? previous.at.toISOString() : null]);
  }

  const due = (pending, previous, at) => pending.length
    && at.getTime() - new Date(pending[0].created_at).getTime() >= DELAY_MS
    && (!previous?.at || at.getTime() - previous.at.getTime() >= REPEAT_MS);
  const mentionOf = (pending, key) => pending.find((m) => (m.mention_keys || []).includes(key)) || null;
  const mentionDue = (mention, at) => mention && at.getTime() - new Date(mention.created_at).getTime() >= MENTION_DELAY_MS;
  const authorOf = (m) => (m.guest_link_id ? m.guest_name || "Un invité" : m.author_name || "L'équipe");

  function whoWrote(list) {
    const names = [...new Set(list.map((m) => (m.guest_link_id ? `${m.guest_name || "Invité"} (${m.guest_kind === "st" ? "sous-traitant" : "client"})` : m.author_name || "L'équipe")))];
    return names.length > 3 ? `${names.slice(0, 3).join(", ")}…` : names.join(", ");
  }

  async function run({ at = now() } = {}) {
    const result = { sent: 0, failed: 0, waiting: 0 };
    if (!enabled()) return { ...result, reason: "off" };
    if (quietHours(at)) return { ...result, reason: "nuit" };
    const messages = await recentMessages(new Date(at.getTime() - MAX_AGE_MS));
    if (!messages.length) return result;
    const projects = await projectsById();
    const live = messages.filter((m) => projects.has(m.project_id) && !projects.get(m.project_id).archived);
    const profile = await company.get();
    const companyName = profile.name || "L'entreprise";

    // ---------- Client et sous-traitants (liens personnels) ----------
    const links = await db.query(
      `SELECT * FROM site_guest_links WHERE revoked_at IS NULL AND expires_at > $1 AND email IS NOT NULL AND url_box IS NOT NULL ORDER BY id`,
      [at.toISOString()],
    );
    const linkNotices = await noticesFor(links.map((link) => `link:${link.id}`));
    for (const link of links) {
      const key = `link:${link.id}`;
      const previous = linkNotices.get(key);
      const floor = Math.max(Number(link.last_message_id || 0), previous?.last || 0);
      const pending = live.filter((m) => m.project_id === link.project_id && m.audience === AUDIENCE_OF_LINK[link.kind] && Number(m.id) > floor && String(m.guest_link_id || "") !== String(link.id));
      if (!pending.length) continue;
      const mention = mentionOf(pending, `g:${link.id}`);
      const urgent = mentionDue(mention, at);
      if (!urgent && !due(pending, previous, at)) { result.waiting += 1; continue; }
      if (!isEmail(link.email)) continue;
      let url;
      try { url = secretBox.open(link.url_box); } catch { continue; }
      if (!url) continue;
      const lastId = Number(pending[pending.length - 1].id);
      if (!(await claim(key, lastId, at, urgent ? Number(mention.id) : null))) continue;
      const project = projects.get(link.project_id);
      const st = link.kind === "st";
      const message = await messaging.sendEmail({
        to: link.email, toName: link.name,
        subject: mention
          ? `${authorOf(mention)} vous a mentionné · chantier ${project.name || ""}`.trim()
          : `${pending.length > 1 ? `${pending.length} nouveaux messages` : "Nouveau message"} · chantier ${project.name || ""}`.trim(),
        title: mention ? `${authorOf(mention)} vous a mentionné` : st ? `Message de l'équipe du chantier` : `${companyName} vous a écrit`,
        paragraphs: [
          "Bonjour,",
          ...(mention ? [`${authorOf(mention)} vous a mentionné dans un message au sujet du chantier ${project.name || ""}.`] : []),
          `Vous avez ${plural(pending.length, "nouveau message", "nouveaux messages")} au sujet du chantier ${project.name || ""}, de ${whoWrote(pending)}.`,
        ],
        button: { label: "Lire les messages", url: withMessagesTab(url) },
        note: `${st ? "Votre accès sous-traitant" : "Votre accès client"} est personnel : ne transférez pas ce lien. Vous recevez au plus un e-mail toutes les 3 heures.`,
        category: "terrain_message", entity: "site_link", entityId: entityUuid(`nova-site-link-${link.id}`),
      }, { throwOnError: false }).catch((error) => ({ failed: true, error }));
      if (message.failed) { result.failed += 1; await release(key, previous); continue; }
      result.sent += 1;
    }

    // ---------- Équipe de l'entreprise ----------
    const roles = RULES["terrain.messages"] || [];
    const users = await db.query("SELECT id, email, display_name FROM users WHERE active = true AND role = ANY($1::text[]) ORDER BY id", [roles]);
    const reads = await db.query("SELECT project_id, user_id, last_seen_id FROM site_message_reads");
    const seen = new Map(reads.map((row) => [`${row.user_id}\u0000${row.project_id}`, Number(row.last_seen_id)]));
    const userNotices = await noticesFor(users.map((user) => `user:${user.id}`));
    for (const user of users) {
      if (!isEmail(user.email)) continue;
      const key = `user:${user.id}`;
      const previous = userNotices.get(key);
      const pending = live.filter((m) => m.author_id !== user.id && Number(m.id) > Math.max(previous?.last || 0, seen.get(`${user.id}\u0000${m.project_id}`) || 0));
      if (!pending.length) continue;
      const mention = mentionOf(pending, `u:${user.id}`);
      const urgent = mentionDue(mention, at);
      if (!urgent && !due(pending, previous, at)) { result.waiting += 1; continue; }
      if (!knownOrigin) { result.waiting += 1; continue; }
      const lastId = Number(pending[pending.length - 1].id);
      if (!(await claim(key, lastId, at, urgent ? Number(mention.id) : null))) continue;
      const byProject = new Map();
      for (const m of pending) {
        if (!byProject.has(m.project_id)) byProject.set(m.project_id, []);
        byProject.get(m.project_id).push(m);
      }
      const ids = [...byProject.keys()];
      const audienceLabel = { client: "client", team: "équipe", internal: "interne" };
      const lines = ids.map((id) => {
        const list = byProject.get(id);
        const kinds = [...new Set(list.map((m) => audienceLabel[m.audience]))].join(", ");
        return `${projects.get(id).name || "Chantier"} : ${plural(list.length, "message", "messages")} (${kinds}) de ${whoWrote(list)}.`;
      });
      const focus = mention ? mention.project_id : ids.length === 1 ? ids[0] : null;
      const url = focus ? `${knownOrigin}/terrain.html#chantier/${encodeURIComponent(focus)}/messages` : `${knownOrigin}/terrain.html`;
      const mentionSite = mention ? projects.get(mention.project_id).name || "un chantier" : "";
      const message = await messaging.sendEmail({
        to: user.email, toName: user.display_name,
        subject: mention
          ? `Nova+ · ${authorOf(mention)} vous a mentionné sur ${mentionSite}`
          : ids.length === 1
            ? `Nova+ · ${plural(pending.length, "nouveau message", "nouveaux messages")} sur ${projects.get(ids[0]).name || "un chantier"}`
            : `Nova+ · ${plural(pending.length, "nouveau message", "nouveaux messages")} sur ${ids.length} chantiers`,
        title: mention ? `${authorOf(mention)} vous a mentionné` : "Nouveaux messages sur vos chantiers",
        paragraphs: ["Bonjour,", ...(mention ? [`${authorOf(mention)} vous a mentionné dans un message ${audienceLabel[mention.audience]} sur ${mentionSite}.`] : []), ...lines],
        button: { label: focus ? "Ouvrir le fil du chantier" : "Ouvrir mes chantiers", url },
        note: "Vous recevez au plus un e-mail toutes les 3 heures, seulement pour des messages que vous n'avez pas encore lus.",
        category: "terrain_message", entity: "user", entityId: user.id,
      }, { throwOnError: false }).catch((error) => ({ failed: true, error }));
      if (message.failed) { result.failed += 1; await release(key, previous); continue; }
      result.sent += 1;
    }
    return result;
  }

  function schedule() {
    const tick = () => run().then((r) => { if (r.sent || r.failed) logger.log(`[messages] ${r.sent} e-mail(s) de notification, ${r.failed} échec(s).`); }).catch((error) => logger.error("[messages] échec :", error.message));
    const first = setTimeout(tick, 90 * 1000);
    const timer = setInterval(tick, TICK_MS);
    first.unref?.();
    timer.unref?.();
    return () => { clearTimeout(first); clearInterval(timer); };
  }

  return { run, schedule, noteOrigin, withMessagesTab };
}

module.exports = { createMessageNotices, withMessagesTab };
