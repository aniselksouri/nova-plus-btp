"use strict";

// Nova Prod — un seul fil de messages par chantier (cahier Nova Prod, « Messagerie par chantier »).
// Au lieu de trois messageries, chaque message a une audience choisie à l'envoi :
//   client   : le client et l'entreprise (le client le verra par son lien),
//   team     : l'entreprise et les sous-traitants (fil Équipe, vu par les ST),
//   internal : l'entreprise seule.
// Un message peut porter une photo (nouvelle ou de la galerie), répondre à un autre message du fil,
// ou devenir une tâche « à faire » que l'on coche. Aucun message ne s'efface.

const permissions = require("./permissions");
const { httpError } = require("./security");

const AUDIENCES = ["client", "team", "internal"];
const MAX_BODY = 4000;
const PAGE = 300;
const text = (value, max) => String(value ?? "").trim().slice(0, max);
const isId = (value) => /^\d{1,15}$/.test(String(value ?? ""));

// Messages non lus par chantier, pour une personne (ses propres messages ne comptent pas).
async function countUnread(db, user, projectId = null) {
  const rows = await db.query(
    `SELECT m.project_id, count(*)::int AS n FROM site_messages m
       LEFT JOIN site_message_reads r ON r.project_id = m.project_id AND r.user_id = $1
      WHERE m.id > coalesce(r.last_seen_id, 0) AND m.author_id IS DISTINCT FROM $1 ${projectId ? "AND m.project_id = $2" : ""}
      GROUP BY m.project_id`,
    projectId ? [user.id, projectId] : [user.id],
  );
  return new Map(rows.map((row) => [row.project_id, row.n]));
}

function createSiteMessages({ db, auth, terrain, readJsonBody, sendJson }) {
  // Un message écrit par un invité (lien ST ou client) n'a pas de compte : son nom vient du lien.
  // `photoUrl` : adresse de la photo (session pour l'équipe, adresse signée pour un invité).
  function publicMessage(row, names, quotes, { photoUrl = (photo) => terrain.photoUrl(photo.file_key) } = {}) {
    const quoted = row.reply_to ? quotes.get(String(row.reply_to)) : null;
    return {
      id: Number(row.id), audience: row.audience, body: row.body, at: row.created_at,
      author: names.get(row.author_id) || row.guest_name || "", authorId: row.author_id, guest: row.guest_kind || null, guestLinkId: row.guest_link_id ? Number(row.guest_link_id) : null,
      photo: row.photo_id && !(row.internal && row.audience !== "internal") ? { id: Number(row.photo_id), url: photoUrl({ id: row.photo_id, file_key: row.file_key }), lotName: row.lot_name || "", internal: row.internal } : null,
      replyTo: quoted ? { id: Number(quoted.id), body: quoted.body.slice(0, 160), author: names.get(quoted.author_id) || quoted.guest_name || "", hasPhoto: Boolean(quoted.photo_id) } : null,
      task: row.is_task ? { done: Boolean(row.task_done_at), doneAt: row.task_done_at, doneBy: names.get(row.task_done_by) || "" } : null,
    };
  }

  async function rowsFor(projectId, where = "", params = []) {
    return db.query(
      `SELECT m.*, p.file_key, p.lot_name, p.internal, g.name AS guest_name, g.kind AS guest_kind
         FROM site_messages m LEFT JOIN site_photos p ON p.id = m.photo_id LEFT JOIN site_guest_links g ON g.id = m.guest_link_id
        WHERE m.project_id = $1 ${where} ORDER BY m.id DESC LIMIT ${PAGE}`,
      [projectId, ...params],
    );
  }

  async function quotesFor(rows) {
    const ids = [...new Set(rows.map((row) => row.reply_to).filter(Boolean).map(String))];
    if (!ids.length) return new Map();
    const quoted = await db.query(
      "SELECT m.id, m.body, m.author_id, m.photo_id, m.audience, g.name AS guest_name FROM site_messages m LEFT JOIN site_guest_links g ON g.id = m.guest_link_id WHERE m.id = ANY($1::bigint[])",
      [ids],
    );
    return new Map(quoted.map((row) => [String(row.id), row]));
  }

  const unreadCounts = (user, projectId = null) => countUnread(db, user, projectId);

  async function markSeen(user, projectId, lastId) {
    if (!lastId) return;
    await db.query(
      `INSERT INTO site_message_reads (project_id, user_id, last_seen_id) VALUES ($1, $2, $3)
       ON CONFLICT (project_id, user_id) DO UPDATE SET last_seen_id = GREATEST(site_message_reads.last_seen_id, EXCLUDED.last_seen_id), updated_at = now()`,
      [projectId, user.id, lastId],
    );
  }

  // ---------- Lecture ----------
  async function list(user, projectId) {
    permissions.require(user, "terrain.messages");
    const { project } = await terrain.findProject(projectId);
    const rows = (await rowsFor(project.id)).reverse(); // du plus ancien au plus récent, comme une conversation
    const names = await terrain.userNames();
    const quotes = await quotesFor(rows);
    const unread = (await unreadCounts(user, project.id)).get(project.id) || 0;
    const [{ n: total }] = await db.query("SELECT count(*)::int AS n FROM site_messages WHERE project_id = $1", [project.id]);
    const [{ n: openTasks }] = await db.query("SELECT count(*)::int AS n FROM site_messages WHERE project_id = $1 AND is_task AND task_done_at IS NULL", [project.id]);
    await markSeen(user, project.id, rows.length ? Number(rows[rows.length - 1].id) : 0);
    return {
      messages: rows.map((row) => publicMessage(row, names, quotes)),
      total, truncated: total > rows.length, unread, openTasks, me: user.id,
      canPost: permissions.can(user, "terrain.messages"),
    };
  }

  // ---------- Saisies ----------
  async function post(user, projectId, body, ip) {
    permissions.require(user, "terrain.messages");
    const { project } = await terrain.findProject(projectId);
    const audience = AUDIENCES.includes(body?.audience) ? body.audience : null;
    if (!audience) throw httpError(400, "Choisissez qui voit ce message : client, équipe ou interne.");
    const content = text(body?.body, MAX_BODY);
    if (!content && !body?.photo && body?.photoId == null) throw httpError(400, "Écrivez un message ou ajoutez une photo.");

    let replyTo = null;
    if (body?.replyTo != null) {
      const [parent] = isId(body.replyTo) ? await db.query("SELECT id, audience FROM site_messages WHERE id = $1 AND project_id = $2", [body.replyTo, project.id]) : [];
      if (!parent) throw httpError(404, "Message d'origine introuvable sur ce chantier.");
      // Une réponse ne s'adresse jamais à plus de monde que le message d'origine (sinon une note interne fuiterait).
      if (parent.audience === "internal" && audience !== "internal") throw httpError(409, "Réponse à un message interne : elle reste interne.");
      if (parent.audience !== audience && audience !== "internal") throw httpError(409, "Une réponse garde l'audience du message d'origine (ou passe en interne).");
      replyTo = Number(parent.id);
    }

    let photoId = null;
    if (body?.photoId != null) {
      const [photo] = isId(body.photoId) ? await db.query("SELECT id, internal FROM site_photos WHERE id = $1 AND project_id = $2", [body.photoId, project.id]) : [];
      if (!photo) throw httpError(404, "Photo introuvable sur ce chantier.");
      if (photo.internal && audience !== "internal") throw httpError(409, "Photo interne : elle ne peut aller que dans un message interne.");
      photoId = Number(photo.id);
    }
    if (!photoId && body?.photo) {
      // Une nouvelle photo rejoint la galerie ; interne si le message l'est.
      const key = await terrain.saveImage(project, null, body.photo, { user, ip });
      photoId = Number((await terrain.insertPhoto(db, project, key, { caption: content.slice(0, 300), internal: audience === "internal", user })).id);
    }

    const [row] = await db.query(
      `INSERT INTO site_messages (project_id, audience, body, photo_id, reply_to, is_task, author_id) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
      [project.id, audience, content, photoId, replyTo, Boolean(body?.isTask), user.id],
    );
    await markSeen(user, project.id, Number(row.id));
    await auth.audit({ user, action: "terrain.message", entity: "project", entityId: project.id, details: { message: Number(row.id), audience, task: Boolean(body?.isTask), photo: Boolean(photoId) }, ip });
    const [fresh] = await rowsFor(project.id, "AND m.id = $2", [row.id]);
    return publicMessage(fresh, await terrain.userNames(), await quotesFor([fresh]));
  }

  // Cocher / décocher une tâche. L'historique garde qui l'a faite et quand (audit).
  async function setTask(user, projectId, messageId, body, ip) {
    permissions.require(user, "terrain.messages");
    const { project } = await terrain.findProject(projectId);
    const done = Boolean(body?.done);
    const [row] = isId(messageId)
      ? await db.query(
        `UPDATE site_messages SET task_done_at = CASE WHEN $1 THEN coalesce(task_done_at, now()) ELSE NULL END, task_done_by = CASE WHEN $1 THEN coalesce(task_done_by, $2) ELSE NULL END
          WHERE id = $3 AND project_id = $4 AND is_task RETURNING id`,
        [done, user.id, messageId, project.id],
      )
      : [];
    if (!row) throw httpError(404, "Tâche introuvable sur ce chantier.");
    await auth.audit({ user, action: done ? "terrain.task.done" : "terrain.task.reopen", entity: "project", entityId: project.id, details: { message: Number(row.id) }, ip });
    const [fresh] = await rowsFor(project.id, "AND m.id = $2", [row.id]);
    return publicMessage(fresh, await terrain.userNames(), await quotesFor([fresh]));
  }

  // ---------- Invités (liens ST et client) ----------
  // Un ST ne voit que le fil Équipe, le client que le fil Client ; jamais une note interne.
  const audienceOf = (link) => (link.kind === "st" ? "team" : "client");
  const guestActor = (link) => ({ id: null, display_name: `${link.name} (lien ${link.kind === "st" ? "sous-traitant" : "client"})`, email: `lien-${link.id}` });

  // Le fil n'est marqué lu que lorsque l'invité l'ouvre (`markSeen`), pas à chaque ouverture de la page.
  async function guestList(link, project, photoUrl, { markSeen = false } = {}) {
    const audience = audienceOf(link);
    const rows = (await rowsFor(project.id, "AND m.audience = $2", [audience])).reverse();
    const names = await terrain.userNames();
    const quotes = await quotesFor(rows);
    for (const [key, quoted] of quotes) if (quoted.audience !== audience) quotes.delete(key);
    const [{ n: unread }] = await db.query(
      "SELECT count(*)::int AS n FROM site_messages WHERE project_id = $1 AND audience = $2 AND id > $3 AND guest_link_id IS DISTINCT FROM $4",
      [project.id, audience, link.last_message_id || 0, link.id],
    );
    const last = rows.length ? Number(rows[rows.length - 1].id) : 0;
    if (markSeen && last > Number(link.last_message_id || 0)) await db.query("UPDATE site_guest_links SET last_message_id = $2 WHERE id = $1", [link.id, last]);
    return {
      audience, unread,
      messages: rows.map((row) => {
        const out = publicMessage(row, names, quotes, { photoUrl });
        // Ce que l'invité n'a pas à connaître : l'identifiant des comptes, l'état des tâches internes.
        return { id: out.id, body: out.body, at: out.at, author: out.author, mine: Number(row.guest_link_id) === Number(link.id), fromCompany: !row.guest_link_id, photo: out.photo && { url: out.photo.url, lotName: out.photo.lotName }, replyTo: out.replyTo };
      }),
    };
  }

  async function guestPost(link, project, body, ip) {
    const audience = audienceOf(link);
    const content = text(body?.body, MAX_BODY);
    if (!content && !body?.photo) throw httpError(400, "Écrivez un message ou ajoutez une photo.");
    let replyTo = null;
    if (body?.replyTo != null) {
      const [parent] = isId(body.replyTo) ? await db.query("SELECT id FROM site_messages WHERE id = $1 AND project_id = $2 AND audience = $3", [body.replyTo, project.id, audience]) : [];
      if (!parent) throw httpError(404, "Message d'origine introuvable.");
      replyTo = Number(parent.id);
    }
    const actor = guestActor(link);
    let photoId = null;
    if (body?.photo) {
      const key = await terrain.saveImage(project, null, body.photo, { user: actor, ip });
      photoId = Number((await terrain.insertPhoto(db, project, key, { caption: content.slice(0, 300), internal: false, user: null, guestLinkId: link.id })).id);
    }
    const [row] = await db.query(
      `INSERT INTO site_messages (project_id, audience, body, photo_id, reply_to, is_task, author_id, guest_link_id) VALUES ($1, $2, $3, $4, $5, false, NULL, $6) RETURNING id`,
      [project.id, audience, content, photoId, replyTo, link.id],
    );
    await db.query("UPDATE site_guest_links SET last_message_id = GREATEST(last_message_id, $2) WHERE id = $1", [link.id, row.id]);
    await auth.audit({ user: actor, action: "terrain.message.guest", entity: "project", entityId: project.id, details: { message: Number(row.id), audience, link: Number(link.id), photo: Boolean(photoId) }, ip });
    return { id: Number(row.id) };
  }

  async function handle({ request, response, pathname, method, user, ip }) {
    const match = pathname.match(/^\/api\/terrain\/chantiers\/([^/]+)\/messages(?:\/([^/]+)\/tache)?$/);
    if (!match) return false;
    const projectId = decodeURIComponent(match[1]);
    if (!match[2] && method === "GET") return sendJson(response, await list(user, projectId)), true;
    if (!match[2] && method === "POST") return sendJson(response, await post(user, projectId, await readJsonBody(request, 20 * 1024 * 1024), ip), 201), true;
    if (match[2] && method === "POST") return sendJson(response, await setTask(user, projectId, decodeURIComponent(match[2]), await readJsonBody(request), ip)), true;
    return false;
  }

  return { handle, list, post, setTask, unreadCounts, guestList, guestPost };
}

module.exports = { createSiteMessages, countUnread, AUDIENCES };
