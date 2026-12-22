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
const DIGEST_FROM_HOUR = 7;
const DIGEST_UNTIL_HOUR = 11; // serveur redémarré tard : pas de résumé l'après-midi
const TASK_MAX_AGE_MS = 30 * 86400 * 1000;
const GUEST_UNREAD_MAX_AGE_MS = 3 * 86400 * 1000; // client et ST : un message non lu est rappelé 3 matins au plus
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

  // ---------- Résumé quotidien (cahier Nova Prod : « pour ceux qui n'ouvrent pas l'appli ») ----------
  // L'e-mail des 3 heures prévient une fois ; s'il est ignoré, rien ne relance et une tâche s'oublie. Le résumé part
  // chaque matin (lundi au samedi, à partir de 7 h, heure de Paris), seulement s'il reste quelque chose à la personne :
  // des tâches qui la mentionnent et ne sont pas cochées (30 jours), ou des messages qu'elle n'a pas lus (7 jours pour
  // l'équipe, 3 pour le client et le sous-traitant : on relance, on n'insiste pas).
  // Pour l'équipe, il rappelle aussi les tâches qu'elle a confiées et qui sont encore ouvertes. Jamais le texte.
  // Un résumé qui annonce des messages non lus vaut avis : l'e-mail des 3 heures ne les répète pas.
  // Arrêts : NOVA_MESSAGE_EMAILS=off (tous les e-mails de messages) ou NOVA_MESSAGE_DIGEST=off (le résumé seul).
  const digestEnabled = () => enabled() && String(env.NOVA_MESSAGE_DIGEST || "").toLowerCase() !== "off";
  const parisDay = (date) => date.toLocaleDateString("sv-SE", { timeZone: "Europe/Paris" });
  function digestWindow(date) {
    const parts = Object.fromEntries(new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Paris", weekday: "short", hour: "numeric", hour12: false }).formatToParts(date).map((part) => [part.type, part.value]));
    const hour = Number(parts.hour) % 24;
    return parts.weekday !== "Sun" && hour >= DIGEST_FROM_HOUR && hour < DIGEST_UNTIL_HOUR;
  }
  function since(created, at) {
    const days = Math.round((Date.parse(`${parisDay(at)}T12:00:00Z`) - Date.parse(`${parisDay(new Date(created))}T12:00:00Z`)) / 86400000);
    return days <= 0 ? "depuis aujourd'hui" : days === 1 ? "depuis hier" : `depuis ${days} jours`;
  }
  const audienceWord = { client: "fil client", team: "fil équipe", internal: "note interne" };
  const bullets = (lines, max = 8) => (lines.length > max ? [...lines.slice(0, max), `… et ${lines.length - max} autre${lines.length - max > 1 ? "s" : ""}.`] : lines);

  // Tâches ouvertes (30 derniers jours) avec qui est mentionné.
  async function openTasks(sinceDate) {
    return db.query(
      `SELECT m.id, m.project_id, m.audience, m.author_id, m.guest_link_id, m.created_at, u.display_name AS author_name, g.name AS guest_name, g.kind AS guest_kind,
              coalesce((SELECT array_agg(CASE WHEN x.user_id IS NOT NULL THEN 'u:' || x.user_id::text ELSE 'g:' || x.guest_link_id::text END) FROM site_message_mentions x WHERE x.message_id = m.id), '{}') AS mention_keys,
              coalesce((SELECT array_agg(coalesce(xu.display_name, xg.name, '')) FROM site_message_mentions x LEFT JOIN users xu ON xu.id = x.user_id LEFT JOIN site_guest_links xg ON xg.id = x.guest_link_id WHERE x.message_id = m.id), '{}') AS mention_names
         FROM site_messages m LEFT JOIN users u ON u.id = m.author_id LEFT JOIN site_guest_links g ON g.id = m.guest_link_id
        WHERE m.is_task AND m.task_done_at IS NULL AND m.created_at > $1 ORDER BY m.id`,
      [sinceDate.toISOString()],
    );
  }

  // Réservation atomique du résumé du jour ; s'il annonce des messages non lus, il vaut aussi avis (3 heures).
  async function claimDigest(key, day, lastId, at) {
    const [row] = await db.query(
      `INSERT INTO site_message_notices (recipient, last_message_id, notified_at, updated_at, digest_on)
       VALUES ($1, $2::bigint, CASE WHEN $2::bigint > 0 THEN $3::timestamptz END, $3::timestamptz, $4::date)
       ON CONFLICT (recipient) DO UPDATE SET digest_on = EXCLUDED.digest_on, updated_at = EXCLUDED.updated_at,
         last_message_id = GREATEST(site_message_notices.last_message_id, EXCLUDED.last_message_id),
         notified_at = CASE WHEN $2::bigint > 0 THEN EXCLUDED.updated_at ELSE site_message_notices.notified_at END
        WHERE site_message_notices.digest_on IS NULL OR site_message_notices.digest_on < EXCLUDED.digest_on
       RETURNING recipient`,
      [key, lastId, at.toISOString(), day],
    );
    return Boolean(row);
  }
  async function releaseDigest(key, previous) {
    await db.query("UPDATE site_message_notices SET last_message_id = $2, notified_at = $3, digest_on = $4 WHERE recipient = $1", [key, previous?.last || 0, previous?.at ? previous.at.toISOString() : null, previous?.digestOn || null]);
  }
  async function digestState(keys) {
    if (!keys.length) return new Map();
    const rows = await db.query("SELECT recipient, last_message_id, notified_at, digest_on::text AS digest_on FROM site_message_notices WHERE recipient = ANY($1::text[])", [keys]);
    return new Map(rows.map((row) => [row.recipient, { last: Number(row.last_message_id), at: row.notified_at ? new Date(row.notified_at) : null, digestOn: row.digest_on || null }]));
  }

  async function digest({ at = now() } = {}) {
    const result = { sent: 0, failed: 0 };
    if (!digestEnabled()) return { ...result, reason: "off" };
    if (!digestWindow(at)) return { ...result, reason: "heure" };
    const day = parisDay(at);
    const projects = await projectsById();
    const isLive = (m) => projects.has(m.project_id) && !projects.get(m.project_id).archived;
    const ripe = (m) => at.getTime() - new Date(m.created_at).getTime() >= DELAY_MS;
    const messages = (await recentMessages(new Date(at.getTime() - MAX_AGE_MS))).filter((m) => isLive(m) && ripe(m));
    const tasks = (await openTasks(new Date(at.getTime() - TASK_MAX_AGE_MS))).filter((m) => isLive(m) && ripe(m));
    if (!messages.length && !tasks.length) return result;
    const profile = await company.get();
    const companyName = profile.name || "L'entreprise";
    const siteName = (id) => projects.get(id).name || "Chantier";

    // ---------- Client et sous-traitants ----------
    const links = await db.query(
      `SELECT * FROM site_guest_links WHERE revoked_at IS NULL AND expires_at > $1 AND email IS NOT NULL AND url_box IS NOT NULL ORDER BY id`,
      [at.toISOString()],
    );
    const linkState = await digestState(links.map((link) => `link:${link.id}`));
    for (const link of links) {
      const key = `link:${link.id}`;
      const previous = linkState.get(key);
      if (previous?.digestOn && previous.digestOn >= day) continue;
      const audience = AUDIENCE_OF_LINK[link.kind];
      const mine = (m) => m.project_id === link.project_id && m.audience === audience && String(m.guest_link_id || "") !== String(link.id);
      const unread = messages.filter((m) => mine(m) && Number(m.id) > Number(link.last_message_id || 0) && at.getTime() - new Date(m.created_at).getTime() <= GUEST_UNREAD_MAX_AGE_MS);
      const todo = tasks.filter((m) => mine(m) && (m.mention_keys || []).includes(`g:${link.id}`));
      if (!unread.length && !todo.length) continue;
      if (!isEmail(link.email)) continue;
      let url;
      try { url = secretBox.open(link.url_box); } catch { continue; }
      if (!url) continue;
      if (!(await claimDigest(key, day, unread.length ? Number(unread[unread.length - 1].id) : 0, at))) continue;
      const st = link.kind === "st";
      const site = siteName(link.project_id);
      const parts = [todo.length ? plural(todo.length, "tâche pour vous", "tâches pour vous") : null, unread.length ? plural(unread.length, "message non lu", "messages non lus") : null].filter(Boolean);
      const message = await messaging.sendEmail({
        to: link.email, toName: link.name,
        subject: `Résumé du jour · chantier ${site} : ${parts.join(", ")}`,
        title: `Ce qui vous attend sur le chantier ${site}`,
        paragraphs: [
          "Bonjour,",
          ...(todo.length ? [`À faire pour vous : ${plural(todo.length, "tâche", "tâches")}.`, ...bullets(todo.map((m) => `• Demandée par ${authorOf(m)}, ${since(m.created_at, at)}.`))] : []),
          ...(unread.length ? [`Vous avez ${plural(unread.length, "message non lu", "messages non lus")}, de ${whoWrote(unread)}.`] : []),
          ...(todo.length ? ["Une fois la tâche faite, prévenez dans le fil : elle disparaîtra de ce résumé quand l'entreprise la cochera."] : []),
        ],
        button: { label: "Ouvrir le chantier", url: withMessagesTab(url) },
        note: `${st ? "Votre accès sous-traitant" : "Votre accès client"} est personnel : ne transférez pas ce lien. Ce résumé part le matin, du lundi au samedi, seulement s'il reste quelque chose pour vous.`,
        category: "terrain_digest", entity: "site_link", entityId: entityUuid(`nova-site-link-${link.id}`),
      }, { throwOnError: false }).catch((error) => ({ failed: true, error }));
      if (message.failed) { result.failed += 1; await releaseDigest(key, previous); continue; }
      result.sent += 1;
    }

    // ---------- Équipe de l'entreprise ----------
    if (!knownOrigin) return result;
    const roles = RULES["terrain.messages"] || [];
    const users = await db.query("SELECT id, email, display_name FROM users WHERE active = true AND role = ANY($1::text[]) ORDER BY id", [roles]);
    const reads = await db.query("SELECT project_id, user_id, last_seen_id FROM site_message_reads");
    const seen = new Map(reads.map((row) => [`${row.user_id}\u0000${row.project_id}`, Number(row.last_seen_id)]));
    const userState = await digestState(users.map((user) => `user:${user.id}`));
    for (const user of users) {
      if (!isEmail(user.email)) continue;
      const key = `user:${user.id}`;
      const previous = userState.get(key);
      if (previous?.digestOn && previous.digestOn >= day) continue;
      const me = `u:${user.id}`;
      const unread = messages.filter((m) => m.author_id !== user.id && Number(m.id) > (seen.get(`${user.id}\u0000${m.project_id}`) || 0));
      const todo = tasks.filter((m) => m.author_id !== user.id && (m.mention_keys || []).includes(me));
      const waiting = tasks.filter((m) => m.author_id === user.id && (m.mention_keys || []).some((k) => k !== me));
      if (!unread.length && !todo.length) continue;
      if (!(await claimDigest(key, day, unread.length ? Math.max(...unread.map((m) => Number(m.id))) : 0, at))) continue;
      const byProject = new Map();
      for (const m of unread) byProject.set(m.project_id, [...(byProject.get(m.project_id) || []), m]);
      const audienceLabel = { client: "client", team: "équipe", internal: "interne" };
      const sites = new Set([...todo.map((m) => m.project_id), ...byProject.keys()]);
      const focus = sites.size === 1 ? [...sites][0] : null;
      const url = focus ? `${knownOrigin}/terrain.html#chantier/${encodeURIComponent(focus)}/messages${todo.length ? "/pour-moi" : ""}` : `${knownOrigin}/terrain.html`;
      const parts = [todo.length ? plural(todo.length, "tâche pour vous", "tâches pour vous") : null, unread.length ? plural(unread.length, "message non lu", "messages non lus") : null].filter(Boolean);
      const first = String(user.display_name || "").trim().split(/\s+/)[0];
      const message = await messaging.sendEmail({
        to: user.email, toName: user.display_name,
        subject: `Nova+ · Votre résumé du jour : ${parts.join(", ")}`,
        title: "Ce qui vous attend aujourd'hui",
        paragraphs: [
          first ? `Bonjour ${first},` : "Bonjour,",
          ...(todo.length ? [`À faire pour vous (${todo.length}) :`, ...bullets(todo.map((m) => `• ${siteName(m.project_id)} : tâche de ${authorOf(m)}, ${audienceWord[m.audience]}, ${since(m.created_at, at)}.`))] : []),
          ...(unread.length ? [`Messages non lus (${unread.length}) :`, ...bullets([...byProject].map(([id, list]) => `• ${siteName(id)} : ${plural(list.length, "message", "messages")} (${[...new Set(list.map((m) => audienceLabel[m.audience]))].join(", ")}) de ${whoWrote(list)}.`))] : []),
          ...(waiting.length ? [`Tâches que vous avez confiées, pas encore faites (${waiting.length}) :`, ...bullets(waiting.map((m) => `• ${siteName(m.project_id)} : confiée à ${[...new Set((m.mention_names || []).filter(Boolean))].join(", ") || "un intervenant"}, ${since(m.created_at, at)}.`))] : []),
        ],
        button: { label: focus ? (todo.length ? "Voir ce qui est pour moi" : "Ouvrir le fil du chantier") : "Ouvrir mes chantiers", url },
        note: "Ce résumé part le matin, du lundi au samedi, seulement s'il reste quelque chose pour vous. Une tâche cochée « Fait » n'y apparaît plus. Le texte des messages n'est jamais copié dans l'e-mail.",
        category: "terrain_digest", entity: "user", entityId: user.id,
      }, { throwOnError: false }).catch((error) => ({ failed: true, error }));
      if (message.failed) { result.failed += 1; await releaseDigest(key, previous); continue; }
      result.sent += 1;
    }
    return result;
  }

  function schedule() {
    // Le résumé du matin passe d'abord : il vaut avis pour les messages qu'il annonce (pas de doublon à 7 h).
    const tick = () => digest()
      .then((d) => { if (d.sent || d.failed) logger.log(`[messages] ${d.sent} résumé(s) du jour, ${d.failed} échec(s).`); })
      .catch((error) => logger.error("[messages] résumé : échec :", error.message))
      .then(() => run())
      .then((r) => { if (r.sent || r.failed) logger.log(`[messages] ${r.sent} e-mail(s) de notification, ${r.failed} échec(s).`); })
      .catch((error) => logger.error("[messages] échec :", error.message));
    const first = setTimeout(tick, 90 * 1000);
    const timer = setInterval(tick, TICK_MS);
    first.unref?.();
    timer.unref?.();
    return () => { clearTimeout(first); clearInterval(timer); };
  }

  return { run, digest, schedule, noteOrigin, withMessagesTab };
}

module.exports = { createMessageNotices, withMessagesTab };
