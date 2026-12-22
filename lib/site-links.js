"use strict";

// Nova Prod — accès des sous-traitants et du client par lien personnel (cahier Nova Prod, « Accès ST et client »).
// Même mécanisme que la signature à distance : un jeton aléatoire de 256 bits, transmis après « # » (jamais
// envoyé au serveur dans l'adresse, donc absent des journaux), dont seule l'empreinte est gardée en base.
// L'invité voit la fiche du chantier, filtrée :
//   - le sous-traitant : ses lots, ses dates (bouton « je confirme »), son avancement (déclaré avec une
//     photo, validé par le chargé de projet), les photos de ses lots, le fil Équipe. Jamais un prix,
//     une marge, un autre lot ni une note interne ;
//   - le client : l'avancement, les photos visibles, les comptes rendus de visite, le fil Client.
// Les photos et PDF passent par des adresses signées qui expirent (HMAC de l'empreinte du lien) :
// un lien révoqué coupe aussi leurs photos. Un lien se révoque, il ne s'efface pas.

const crypto = require("crypto");
const permissions = require("./permissions");
const { httpError } = require("./security");
const { lotsOf, lotPercent, latestProgress, projectPercent, STEPS, validPercent } = require("./terrain");
const { phaseOf, parisToday, PHASES } = require("./planning");

const VALID_DAYS = 180;
const FILE_TTL_SECONDS = 12 * 3600;
const TOKEN = /^[A-Za-z0-9_-]{40,60}$/;
const sha256 = (value) => crypto.createHash("sha256").update(String(value)).digest("hex");
const text = (value, max) => String(value ?? "").trim().slice(0, max);
const isEmail = (value) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(value || ""));
const isoDate = (value) => (value ? String(value instanceof Date ? value.toISOString() : value).slice(0, 10) : null);
const isId = (value) => /^\d{1,15}$/.test(String(value ?? ""));
const dateFr = (value) => new Date(value).toLocaleDateString("fr-FR", { day: "numeric", month: "long", year: "numeric", timeZone: "Europe/Paris" });
// Les envois Brevo sont rangés par entité (uuid) : un uuid stable dérivé du numéro du lien.
const entityUuid = (id) => {
  const hex = sha256(`nova-site-link-${id}`);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
};

function createSiteLinks({ db, auth, terrain, planning, siteMessages, receptions = null, siteSignatures = null, stateStore, fileStore, messaging, company, secretBox = null, env = {}, readJsonBody, sendJson }) {
  function publicOrigin(request) {
    if (env.NOVA_PUBLIC_URL) return String(env.NOVA_PUBLIC_URL).replace(/\/+$/, "");
    const proto = String(request.headers["x-forwarded-proto"] || "").split(",")[0].trim() || (request.socket?.encrypted ? "https" : "http");
    const host = String(request.headers["x-forwarded-host"] || request.headers.host || "localhost").split(",")[0].trim();
    return `${proto}://${host}`;
  }

  const actorOf = (link) => ({ id: null, display_name: `${link.name} (lien ${link.kind === "st" ? "sous-traitant" : "client"})`, email: `lien-${link.id}` });
  const statusOf = (row, now = new Date()) => (row.revoked_at ? "revoked" : new Date(row.expires_at) < now ? "expired" : "active");

  // ---------- Qui peut recevoir un lien ----------
  async function candidates(data, project) {
    const resolve = await planning.stResolver(data);
    const subcontractors = new Map();
    for (const lot of lotsOf(project)) {
      const st = resolve(lot);
      if (!st) continue;
      if (!subcontractors.has(st.key)) subcontractors.set(st.key, { key: st.key, name: st.name, email: st.email || "", lots: [] });
      subcontractors.get(st.key).lots.push(lot.name || "Lot");
    }
    let client = { name: project.client || "Client", email: "" };
    const quoteIds = [...new Set(lotsOf(project).map((lot) => lot.novaQuoteId).filter((id) => /^[0-9a-f-]{36}$/i.test(String(id || ""))))];
    if (quoteIds.length) {
      const [row] = await db.query("SELECT d.client_email, d.client_name FROM quotes q JOIN dossiers d ON d.id = q.dossier_id WHERE q.id = ANY($1::uuid[]) AND d.client_email IS NOT NULL LIMIT 1", [quoteIds]);
      if (row) client = { name: row.client_name || client.name, email: row.client_email || "" };
    }
    return { client, subcontractors: [...subcontractors.values()], resolve };
  }

  function publicLink(row, names) {
    return {
      id: Number(row.id), kind: row.kind, subcontractorKey: row.subcontractor_key, name: row.name, email: row.email || "",
      status: statusOf(row), createdAt: row.created_at, createdBy: names.get(row.created_by) || "", expiresAt: row.expires_at,
      revokedAt: row.revoked_at, revokedBy: names.get(row.revoked_by) || "", lastSeenAt: row.last_seen_at,
    };
  }

  // ---------- Bureau : liste, création, révocation ----------
  async function list(user, projectId) {
    permissions.require(user, "terrain.invite", "Réservé au patron, au chargé de projet et au secrétariat.");
    const { data, project } = await terrain.findProject(projectId);
    const { client, subcontractors } = await candidates(data, project);
    const names = await terrain.userNames();
    const rows = await db.query("SELECT * FROM site_guest_links WHERE project_id = $1 ORDER BY id DESC", [project.id]);
    return { links: rows.map((row) => publicLink(row, names)), client, subcontractors, emailReady: messaging.mode !== "off", validDays: VALID_DAYS };
  }

  async function create(user, projectId, body, { ip, origin }) {
    permissions.require(user, "terrain.invite", "Réservé au patron, au chargé de projet et au secrétariat.");
    const { data, project } = await terrain.findProject(projectId);
    if (project.archived) throw httpError(409, "Chantier archivé : pas de nouveau lien.");
    const kind = body?.kind === "st" ? "st" : body?.kind === "client" ? "client" : null;
    if (!kind) throw httpError(400, "Lien pour un sous-traitant ou pour le client ?");
    const { client, subcontractors } = await candidates(data, project);
    let target;
    if (kind === "st") {
      target = subcontractors.find((st) => st.key === body?.subcontractorKey);
      if (!target) throw httpError(404, "Ce sous-traitant n'a aucun lot sur ce chantier.");
    } else {
      target = { key: null, name: text(body?.name, 120) || client.name, email: client.email };
    }
    const email = text(body?.email ?? target.email, 200).toLowerCase();
    if (body?.send && !isEmail(email)) throw httpError(400, "Adresse e-mail invalide.");

    const token = crypto.randomBytes(32).toString("base64url");
    const expires = new Date(Date.now() + VALID_DAYS * 86400000);
    const url = `${origin}/invite.html#${token}`;
    // Adresse chiffrée (NOVA_SECRET_KEY) : elle sert seulement à remettre ce lien dans les e-mails de
    // notification des messages. Sans clé de chiffrement, rien n'est gardé.
    const urlBox = secretBox?.enabled ? secretBox.seal(url) : null;
    const row = await db.tx(async (tx) => {
      // Un seul lien actif par personne : le nouveau remplace l'ancien (perdu, transféré…), qui reste dans l'historique.
      await tx.query(
        `UPDATE site_guest_links SET revoked_at = now(), revoked_by = $3, revoke_reason = 'Remplacé par un nouveau lien'
          WHERE project_id = $1 AND kind = $2 AND revoked_at IS NULL AND subcontractor_key IS NOT DISTINCT FROM $4`,
        [project.id, kind, user.id, target.key],
      );
      const [inserted] = await tx.query(
        `INSERT INTO site_guest_links (token_hash, project_id, kind, subcontractor_key, name, email, expires_at, created_by, url_box)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING *`,
        [sha256(token), project.id, kind, target.key, text(target.name, 120) || (kind === "st" ? "Sous-traitant" : "Client"), isEmail(email) ? email : null, expires.toISOString(), user.id, urlBox],
      );
      return inserted;
    });
    await auth.audit({ user, action: "terrain.link.create", entity: "project", entityId: project.id, details: { link: Number(row.id), kind, name: row.name }, ip });

    let sent = null;
    if (body?.send) {
      try {
        const profile = await company.get();
        await messaging.sendEmail({
          to: email, toName: row.name,
          subject: `${kind === "st" ? "Accès sous-traitant" : "Accès client"} · chantier ${project.name || ""}`.trim(),
          title: kind === "st" ? "Votre accès sous-traitant au chantier" : "Votre accès client : suivez votre chantier",
          paragraphs: kind === "st"
            ? [`Bonjour,`, `${profile.name || "L'entreprise"} vous donne un accès sous-traitant au chantier ${project.name || ""} : vos lots, vos dates à confirmer, l'avancement et le fil de l'équipe.`, `Vous recevrez un e-mail quand l'équipe vous écrit.`]
            : [`Bonjour,`, `Suivez l'avancement de votre chantier ${project.name || ""}, ses photos et les comptes rendus de visite, et échangez avec ${profile.name || "l'entreprise"}.`, `Vous recevrez un e-mail quand ${profile.name || "l'entreprise"} vous écrit.`],
          button: { label: kind === "st" ? "Ouvrir mon accès sous-traitant" : "Ouvrir mon chantier", url },
          note: `Ce lien est personnel et valable jusqu'au ${dateFr(expires)} : ne le transférez pas.`,
          category: "terrain_lien", entity: "site_link", entityId: entityUuid(row.id),
        }, { userId: user.id });
        sent = { ok: true, to: email, simulated: messaging.mode === "test" };
      } catch (error) {
        sent = { ok: false, to: email, error: error.message };
      }
    }
    // Le lien complet n'est donné qu'une fois : seule son empreinte est gardée.
    return { link: publicLink(row, await terrain.userNames()), url, sent };
  }

  async function revoke(user, projectId, linkId, ip) {
    permissions.require(user, "terrain.invite", "Réservé au patron, au chargé de projet et au secrétariat.");
    const { project } = await terrain.findProject(projectId);
    const [row] = isId(linkId)
      ? await db.query("UPDATE site_guest_links SET revoked_at = now(), revoked_by = $3, revoke_reason = 'Révoqué' WHERE id = $1 AND project_id = $2 AND revoked_at IS NULL RETURNING *", [linkId, project.id, user.id])
      : [];
    if (!row) throw httpError(404, "Lien introuvable ou déjà révoqué.");
    await auth.audit({ user, action: "terrain.link.revoke", entity: "project", entityId: project.id, details: { link: Number(row.id), name: row.name }, ip });
    return publicLink(row, await terrain.userNames());
  }

  // ---------- Bureau : déclarations d'avancement des ST ----------
  async function pendingClaims(projectId) {
    const rows = await db.query(
      `SELECT c.*, g.name AS guest_name, p.file_key FROM site_progress_claims c
         JOIN site_guest_links g ON g.id = c.guest_link_id JOIN site_photos p ON p.id = c.photo_id
        WHERE c.project_id = $1 AND c.status = 'pending' ORDER BY c.id`,
      [projectId],
    );
    return rows.map((row) => ({ id: Number(row.id), lotId: row.lot_id, lotName: row.lot_name, percent: Number(row.percent), note: row.note || "", at: row.created_at, by: row.guest_name, photoUrl: terrain.photoUrl(row.file_key) }));
  }

  async function decideClaim(user, projectId, claimId, accept, body, ip) {
    permissions.require(user, "terrain.write", "Seuls le chargé de projet et le patron valident l'avancement.");
    const { project } = await terrain.findProject(projectId);
    const [claim] = isId(claimId)
      ? await db.query("SELECT c.*, g.name AS guest_name FROM site_progress_claims c JOIN site_guest_links g ON g.id = c.guest_link_id WHERE c.id = $1 AND c.project_id = $2", [claimId, project.id])
      : [];
    if (!claim) throw httpError(404, "Déclaration introuvable.");
    if (claim.status !== "pending") throw httpError(409, "Cette déclaration a déjà été traitée.");
    const lot = lotsOf(project).find((item) => item.id === claim.lot_id);
    const note = text(body?.note, 300) || null;
    let progressId = null;
    let from = null;
    if (accept) {
      if (!lot) throw httpError(409, "Ce lot n'existe plus sur le chantier.");
      from = lotPercent(project, lot, await latestProgress(db, project.id));
      const percent = Number(claim.percent);
      await db.tx(async (tx) => {
        // Même règle qu'une saisie du chargé de projet : une ligne d'historique, avec la photo du ST.
        if (from !== percent) {
          const [row] = await tx.query(
            `INSERT INTO site_progress (project_id, lot_id, lot_name, percent, previous_percent, photo_id, note, created_by)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
            [project.id, lot.id, lot.name || claim.lot_name, percent, from, claim.photo_id, text(`Déclaré par ${claim.guest_name}${claim.note ? ` : ${claim.note}` : ""}`, 500), user.id],
          );
          progressId = Number(row.id);
        }
        await tx.query("UPDATE site_progress_claims SET status = 'accepted', decided_by = $2, decided_at = now(), decision_note = $3, progress_id = $4 WHERE id = $1", [claim.id, user.id, note, progressId]);
      });
    } else {
      await db.query("UPDATE site_progress_claims SET status = 'rejected', decided_by = $2, decided_at = now(), decision_note = $3 WHERE id = $1", [claim.id, user.id, note]);
    }
    await auth.audit({
      user, action: accept ? "terrain.progress.claim_accept" : "terrain.progress.claim_reject", entity: "project", entityId: project.id,
      details: { claim: Number(claim.id), lot: claim.lot_name, from, to: Number(claim.percent), by: claim.guest_name }, ip,
    });
    const fresh = await latestProgress(db, project.id);
    return { ok: true, status: accept ? "accepted" : "rejected", progress: projectPercent(project, fresh), lotProgress: lot ? lotPercent(project, lot, fresh) : null };
  }

  // ---------- Invité ----------
  async function resolveToken(token) {
    const clean = String(token || "").trim();
    if (!TOKEN.test(clean)) throw httpError(404, "Lien invalide.");
    const [link] = await db.query("SELECT * FROM site_guest_links WHERE token_hash = $1", [sha256(clean)]);
    if (!link) throw httpError(404, "Lien invalide.");
    if (link.revoked_at) throw httpError(410, "Ce lien a été remplacé ou désactivé. Demandez-en un nouveau à l'entreprise.", { code: "link_revoked" });
    if (new Date(link.expires_at) < new Date()) throw httpError(410, "Ce lien a expiré. Demandez-en un nouveau à l'entreprise.", { code: "link_expired" });
    const { data, project } = await terrain.findProject(link.project_id).catch(() => ({}));
    if (!project || project.archived) throw httpError(410, "Ce chantier n'est plus suivi en ligne.", { code: "project_closed" });
    return { link, data, project };
  }

  // Adresse signée d'une photo ou d'un PDF, valable 12 h (arrondie à l'heure pour profiter du cache).
  function signedUrl(link, type, id) {
    const exp = Math.ceil(Date.now() / 3600000) * 3600 + FILE_TTL_SECONDS;
    const sig = crypto.createHmac("sha256", link.token_hash).update(`${type}.${id}.${exp}`).digest("base64url");
    return `/api/invite/f/${link.id}/${type}/${id}/${exp}/${sig}`;
  }

  // Les lots d'un ST : ceux dont le sous-traitant résolu (attribution validée ou suivi) est le sien.
  async function guestLots(link, data, project) {
    const overlay = await latestProgress(db, project.id);
    const lots = lotsOf(project);
    if (link.kind === "client") return lots.map((lot) => ({ id: lot.id, name: lot.name || "Lot", progress: lotPercent(project, lot, overlay) }));
    const resolve = await planning.stResolver(data);
    const mine = lots.filter((lot) => resolve(lot)?.key === link.subcontractor_key);
    const schedule = new Map((await db.query("SELECT * FROM site_schedule WHERE project_id = $1", [project.id])).map((row) => [row.lot_id, row]));
    const claims = new Map((await db.query(
      "SELECT DISTINCT ON (lot_id) lot_id, percent, status, decision_note, created_at, decided_at FROM site_progress_claims WHERE project_id = $1 AND guest_link_id = $2 AND status <> 'replaced' ORDER BY lot_id, id DESC",
      [project.id, link.id],
    )).map((row) => [row.lot_id, row]));
    const today = parisToday();
    return mine.map((lot) => {
      const row = schedule.get(lot.id);
      const entry = row ? { startsOn: isoDate(row.starts_on), endsOn: isoDate(row.ends_on), status: row.status } : null;
      const progress = lotPercent(project, lot, overlay);
      const phase = phaseOf(entry, progress, today);
      const claim = claims.get(lot.id);
      return {
        id: lot.id, name: lot.name || "Lot", progress, startsOn: entry?.startsOn || null, endsOn: entry?.endsOn || null,
        phase, phaseLabel: PHASES[phase], confirmed: entry?.status === "confirmed", canConfirm: entry?.status === "proposed" && progress < 100,
        claim: claim ? { percent: Number(claim.percent), status: claim.status, note: claim.decision_note || "", at: claim.created_at, decidedAt: claim.decided_at } : null,
      };
    });
  }

  async function view(token, { ip, seen = false }) {
    const { link, data, project } = await resolveToken(token);
    await db.query("UPDATE site_guest_links SET last_seen_at = now() WHERE id = $1", [link.id]);
    const profile = await company.get();
    const lots = await guestLots(link, data, project);
    const lotIds = new Set(lots.map((lot) => lot.id));
    // Photos : jamais une photo interne ; pour un ST, celles de ses lots et les siennes.
    const photoRows = await db.query("SELECT id, lot_id, lot_name, caption, created_at, guest_link_id FROM site_photos WHERE project_id = $1 AND NOT internal ORDER BY id DESC LIMIT 400", [project.id]);
    const photos = photoRows
      .filter((row) => link.kind === "client" || lotIds.has(row.lot_id) || Number(row.guest_link_id) === Number(link.id))
      .slice(0, 150)
      .map((row) => ({ id: Number(row.id), url: signedUrl(link, "p", row.id), lotName: row.lot_name || "", caption: row.caption || "", at: row.created_at }));
    const visits = link.kind === "client"
      ? (await db.query("SELECT id, to_char(visited_on, 'YYYY-MM-DD') AS visited_on, closed_at FROM site_visits WHERE project_id = $1 AND status = 'closed' AND pdf_key IS NOT NULL AND removed_at IS NULL ORDER BY visited_on DESC, id DESC", [project.id]))
        .map((row) => ({ id: Number(row.id), visitedOn: row.visited_on, url: signedUrl(link, "v", row.id) }))
      : [];
    const thread = await siteMessages.guestList(link, project, (photo) => signedUrl(link, "p", photo.id), { markSeen: seen === true, audioUrl: (id) => signedUrl(link, "m", id) });
    // Réception (Prod 2) : le ST voit les réserves de ses lots, le client le PV et l'état des réserves.
    const reception = receptions ? await receptions.guestView(link, data, project, lotIds, (type, id) => signedUrl(link, type, id)) : null;
    // Documents à signer (Prod 2) : le client voit ce qu'on lui a demandé de signer et l'exemplaire signé.
    const signatures = link.kind === "client" && siteSignatures ? await siteSignatures.guestView(project.id, (type, id) => signedUrl(link, type, id)) : [];
    const overlay = await latestProgress(db, project.id);
    return {
      company: { name: profile.name || "", hasLogo: Boolean(profile.logoKey) },
      guest: { kind: link.kind, name: link.name, expiresAt: link.expires_at },
      project: { name: project.name || "Chantier", address: project.address || "", startDate: project.startDate || "", endDate: project.endDate || "" },
      progress: link.kind === "client" ? projectPercent(project, overlay) : null,
      lots, photos, visits, steps: STEPS, reception, signatures,
      messages: thread.messages, unread: thread.unread,
    };
  }

  async function message(token, body, { ip }) {
    const { link, project } = await resolveToken(token);
    return siteMessages.guestPost(link, project, body, ip);
  }

  async function stLot(token, lotId) {
    const resolved = await resolveToken(token);
    if (resolved.link.kind !== "st") throw httpError(403, "Réservé aux sous-traitants.");
    const lot = (await guestLots(resolved.link, resolved.data, resolved.project)).find((item) => item.id === String(lotId || ""));
    if (!lot) throw httpError(404, "Ce lot ne vous est pas attribué.");
    return { ...resolved, lot, source: lotsOf(resolved.project).find((item) => item.id === lot.id) };
  }

  // « Je confirme » : les dates proposées deviennent confirmées, sans les modifier.
  async function confirm(token, body, { ip }) {
    const { link, project, lot } = await stLot(token, body?.lotId);
    if (!lot.canConfirm) throw httpError(409, lot.confirmed ? "Dates déjà confirmées." : "Pas de dates à confirmer pour ce lot.");
    await db.tx(async (tx) => {
      const [row] = await tx.query(
        `UPDATE site_schedule SET status = 'confirmed', confirmed_by = NULL, confirmed_at = now(), confirmed_link_id = $3, updated_at = now()
          WHERE project_id = $1 AND lot_id = $2 AND status = 'proposed' RETURNING *`,
        [project.id, lot.id, link.id],
      );
      if (!row) throw httpError(409, "Les dates viennent de changer : rechargez la page.");
      await tx.query(
        `INSERT INTO site_schedule_history (project_id, lot_id, lot_name, starts_on, ends_on, previous_starts_on, previous_ends_on, status, reason, created_by, guest_link_id)
         VALUES ($1, $2, $3, $4, $5, $4, $5, 'confirmed', $6, NULL, $7)`,
        [project.id, lot.id, row.lot_name, row.starts_on, row.ends_on, text(`Confirmé par ${link.name} (lien sous-traitant)`, 300), link.id],
      );
    });
    await auth.audit({ user: actorOf(link), action: "planning.confirm_guest", entity: "project", entityId: project.id, details: { lot: lot.name, link: Number(link.id), startsOn: lot.startsOn, endsOn: lot.endsOn }, ip });
    return { ok: true };
  }

  // Avancement déclaré par le ST : une photo obligatoire, puis validation par le chargé de projet.
  async function claim(token, body, { ip }) {
    const { link, project, lot, source } = await stLot(token, body?.lotId);
    const percent = Number(body?.percent);
    if (!validPercent(percent)) throw httpError(400, "Avancement : un nombre entier entre 0 et 100 %.");
    if (percent === lot.progress) throw httpError(409, `Le lot ${lot.name} est déjà à ${percent} %.`);
    if (!body?.photo) throw httpError(400, "Ajoutez une photo de l'avancement.");
    const actor = actorOf(link);
    const key = await terrain.saveImage(project, source, body.photo, { user: actor, ip });
    const id = await db.tx(async (tx) => {
      const photo = await terrain.insertPhoto(tx, project, key, { lot: source, caption: `${lot.name} : ${percent} % déclaré par ${link.name}`, kind: "progress", internal: false, user: null, guestLinkId: link.id });
      await tx.query("UPDATE site_progress_claims SET status = 'replaced' WHERE project_id = $1 AND lot_id = $2 AND guest_link_id = $3 AND status = 'pending'", [project.id, lot.id, link.id]);
      const [row] = await tx.query(
        `INSERT INTO site_progress_claims (project_id, lot_id, lot_name, percent, photo_id, note, guest_link_id) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
        [project.id, lot.id, lot.name, percent, photo.id, text(body?.note, 500) || null, link.id],
      );
      return Number(row.id);
    });
    await auth.audit({ user: actor, action: "terrain.progress.claim", entity: "project", entityId: project.id, details: { claim: id, lot: lot.name, from: lot.progress, to: percent, link: Number(link.id) }, ip });
    return { ok: true, id };
  }

  // Réserve levée, déclarée par le ST (photo obligatoire) : le chargé de projet la valide ensuite.
  async function reserve(token, body, { ip }) {
    const { link, data, project } = await resolveToken(token);
    if (link.kind !== "st" || !receptions) throw httpError(403, "Réservé aux sous-traitants.");
    const lotIds = new Set((await guestLots(link, data, project)).map((lot) => lot.id));
    return receptions.guestDeclare(link, project, lotIds, body, { ip, actor: actorOf(link) });
  }

  // Désordre signalé par le client pendant la garantie de parfait achèvement (photo obligatoire).
  async function defect(token, body, { ip }) {
    const { link, project } = await resolveToken(token);
    if (link.kind !== "client" || !receptions) throw httpError(403, "Réservé au client.");
    return receptions.guestReport(link, project, body, { ip, actor: actorOf(link) });
  }

  // Vocal servi avec son vrai type, sans téléchargement forcé (le lecteur le lit en entier, sans plage).
  function sendAudio(filePath, response) {
    const { guessMime } = require("./files");
    const size = require("fs").statSync(filePath).size;
    response.writeHead(200, { "Content-Type": guessMime(filePath), "Content-Length": size, "Cache-Control": "private, max-age=3600", "X-Content-Type-Options": "nosniff" });
    require("fs").createReadStream(filePath).pipe(response);
    return true;
  }

  async function file(linkId, type, id, exp, sig, response) {
    const fail = () => { throw httpError(404, "Fichier introuvable ou lien expiré."); };
    if (!isId(linkId) || !(["d", "c"].includes(type) ? /^[0-9a-f-]{36}$/i.test(id) : isId(id)) || !/^\d{9,11}$/.test(exp) || Number(exp) * 1000 < Date.now()) fail();
    const [link] = await db.query("SELECT * FROM site_guest_links WHERE id = $1", [linkId]);
    if (!link || statusOf(link) !== "active") fail();
    const expected = crypto.createHmac("sha256", link.token_hash).update(`${type}.${id}.${exp}`).digest();
    const given = Buffer.from(String(sig), "base64url");
    if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) fail();
    let key = null;
    if (type === "p") {
      const [row] = await db.query("SELECT file_key FROM site_photos WHERE id = $1 AND project_id = $2 AND NOT internal", [id, link.project_id]);
      key = row?.file_key;
    } else if (type === "m") {
      // Message vocal : seulement dans le fil que voit ce lien (Équipe pour un ST, Client pour le client).
      const audioKey = await siteMessages.guestAudioKey(link, id);
      const filePath = audioKey ? fileStore.resolve(audioKey) : null;
      if (!filePath || !require("fs").existsSync(filePath)) fail();
      return sendAudio(filePath, response);
    } else if (type === "v" && link.kind === "client") {
      const [row] = await db.query("SELECT pdf_key FROM site_visits WHERE id = $1 AND project_id = $2 AND status = 'closed' AND removed_at IS NULL", [id, link.project_id]);
      key = row?.pdf_key;
    } else if (["d", "c"].includes(type) && link.kind === "client" && siteSignatures) {
      // Document à signer (d) ou exemplaire signé avec son certificat (c) : PDF, jamais une demande annulée.
      const found = await siteSignatures.guestFile(link.project_id, type, id).catch(() => fail());
      const filePath = found?.key ? fileStore.resolve(found.key) : null;
      if (!filePath || !require("fs").existsSync(filePath)) fail();
      response.writeHead(200, { "Content-Type": "application/pdf", "Content-Disposition": `inline; filename="${found.name}"`, "Cache-Control": "private, no-store" });
      require("fs").createReadStream(filePath).pipe(response);
      return true;
    } else if (["a", "r", "s"].includes(type) && receptions) {
      const resolved = await terrain.findProject(link.project_id).catch(() => null);
      if (!resolved || resolved.project.archived) fail();
      const lotIds = link.kind === "st" ? new Set((await guestLots(link, resolved.data, resolved.project)).map((lot) => lot.id)) : new Set();
      if (type === "s") {
        // Extrait du ST : produit à la demande pour SES réserves, jamais celles d'un autre.
        const active = await receptions.activeRow(link.project_id);
        if (link.kind !== "st" || !active || String(active.id) !== String(id)) fail();
        const { buffer, fileName } = await receptions.stPdf(link.project_id, link.subcontractor_key, resolved).catch(() => fail());
        response.writeHead(200, { "Content-Type": "application/pdf", "Content-Disposition": `inline; filename="${fileName}"`, "Cache-Control": "private, no-store" });
        response.end(buffer);
        return true;
      }
      const found = await receptions.guestFile(link, type, id, lotIds);
      key = found?.key;
      if (found?.pdf) {
        const filePath = key ? fileStore.resolve(key) : null;
        if (!filePath) fail();
        response.writeHead(200, { "Content-Type": "application/pdf", "Content-Disposition": `inline; filename="${found.pdf}"`, "Cache-Control": "private, max-age=3600" });
        require("fs").createReadStream(filePath).pipe(response);
        return true;
      }
    }
    const filePath = key ? fileStore.resolve(key) : null;
    if (!filePath) fail();
    const isPdf = type === "v";
    response.writeHead(200, {
      "Content-Type": isPdf ? "application/pdf" : fileStore.mimeOf?.(filePath) || guessImage(filePath),
      "Content-Disposition": isPdf ? `inline; filename="compte-rendu-visite-${id}.pdf"` : "inline",
      "Cache-Control": "private, max-age=3600",
      ...(isPdf ? {} : { "Content-Security-Policy": "default-src 'none'; sandbox" }),
    });
    require("fs").createReadStream(filePath).pipe(response);
    return true;
  }

  // ---------- Aiguillage ----------
  async function handleStaff({ request, response, pathname, method, user, ip }) {
    const links = pathname.match(/^\/api\/terrain\/chantiers\/([^/]+)\/liens(?:\/([^/]+)\/revoquer)?$/);
    if (links) {
      const projectId = decodeURIComponent(links[1]);
      if (!links[2] && method === "GET") return sendJson(response, await list(user, projectId)), true;
      if (!links[2] && method === "POST") return sendJson(response, await create(user, projectId, await readJsonBody(request, 16 * 1024), { ip, origin: publicOrigin(request) }), 201), true;
      if (links[2] && method === "POST") return sendJson(response, await revoke(user, projectId, decodeURIComponent(links[2]), ip)), true;
      return false;
    }
    const claims = pathname.match(/^\/api\/terrain\/chantiers\/([^/]+)\/declarations\/([^/]+)\/(valider|refuser)$/);
    if (claims && method === "POST") {
      return sendJson(response, await decideClaim(user, decodeURIComponent(claims[1]), decodeURIComponent(claims[2]), claims[3] === "valider", await readJsonBody(request, 8 * 1024), ip)), true;
    }
    return false;
  }

  async function handlePublic({ request, response, pathname, method, ip }) {
    const fileMatch = pathname.match(/^\/api\/invite\/f\/(\d+)\/(p|v|a|r|s|d|c|m)\/([0-9a-f-]{1,36})\/(\d+)\/([A-Za-z0-9_-]{43})$/);
    if (fileMatch && method === "GET") return file(fileMatch[1], fileMatch[2], fileMatch[3], fileMatch[4], fileMatch[5], response);
    if (method !== "POST") return false;
    const routes = { "/api/invite/view": [view, 8 * 1024], "/api/invite/message": [message, 20 * 1024 * 1024], "/api/invite/confirm": [confirm, 8 * 1024], "/api/invite/avancement": [claim, 20 * 1024 * 1024], "/api/invite/reserve": [reserve, 20 * 1024 * 1024], "/api/invite/desordre": [defect, 20 * 1024 * 1024] };
    const route = routes[pathname];
    if (!route) return false;
    const body = await readJsonBody(request, route[1]);
    const result = route[0] === view ? await view(body.token, { ip, seen: body.seen === true }) : await route[0](body.token, body, { ip });
    response.setHeader("Cache-Control", "no-store");
    return sendJson(response, result, route[0] === view || route[0] === confirm ? 200 : 201), true;
  }

  return { handleStaff, handlePublic, list, create, revoke, pendingClaims, decideClaim, view, publicOrigin };
}

function guessImage(filePath) {
  const extension = require("path").extname(filePath).toLowerCase();
  return { ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png", ".webp": "image/webp" }[extension] || "application/octet-stream";
}

module.exports = { createSiteLinks, VALID_DAYS };
