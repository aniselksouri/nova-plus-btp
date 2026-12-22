"use strict";

// Nova Prod — le chantier sur le terrain (plan v3, Prod 1).
// Le chargé de projet met à jour l'avancement des lots depuis son téléphone, au pourcentage près,
// avec une photo à chaque changement (cahier Nova Prod, « Avancement par lot »), et alimente la
// galerie du chantier. Les chantiers, lots et documents restent dans le suivi du bureau (app_state) :
// ce module les lit sans jamais les écrire. L'avancement et les photos vivent dans leurs propres
// tables, avec tout l'historique ; la dernière saisie terrain fait foi pour un lot.
// Retours HSM du 14/12 : avancement libre de 0 à 100 %, et saisie possible depuis la fiche chantier
// du bureau sans photo (source « bureau »), pour les chantiers déjà avancés.

const fs = require("node:fs");
const { materialFor, activeDeliveries } = require("./site-deliveries");
const permissions = require("./permissions");
const { httpError } = require("./security");
const { countUnread, countMentions } = require("./site-messages");
const { writeZip, safeName } = require("./zip");

// Dossiers photos (retours de Hans du 18/12) : un dossier par jour, à l'heure de Paris, avec un nom facultatif
// (« Démolition », « Réseaux posés »…). Téléchargement groupé : une archive ZIP, 300 photos au plus.
const MAX_ZIP_PHOTOS = 300;
const MAX_ZIP_BYTES = 2 * 1024 * 1024 * 1024;
const parisDay = (value) => new Date(value).toLocaleDateString("sv-SE", { timeZone: "Europe/Paris" });
const validDay = (value) => /^\d{4}-\d{2}-\d{2}$/.test(String(value || "")) && !Number.isNaN(Date.parse(`${value}T12:00:00Z`));
const folderName = (value) => String(value ?? "").replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 60);

// Raccourcis proposés à l'écran ; toute valeur entière de 0 à 100 % est acceptée.
const STEPS = [0, 25, 50, 75, 100];
const validPercent = (value) => Number.isInteger(value) && value >= 0 && value <= 100;
const MAX_PHOTO_BYTES = 12 * 1024 * 1024;
const IMAGE_TYPES = {
  "image/jpeg": { extension: ".jpg", ok: (head) => head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff },
  "image/png": { extension: ".png", ok: (head) => head.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47])) },
  "image/webp": { extension: ".webp", ok: (head) => head.subarray(0, 4).toString("latin1") === "RIFF" && head.subarray(8, 12).toString("latin1") === "WEBP" },
};
const text = (value, max) => String(value ?? "").trim().slice(0, max);
const clampPercent = (value) => Math.max(0, Math.min(100, Number(value) || 0));
const round1 = (value) => Math.round(value * 10) / 10;

// Dernière saisie terrain par lot : Map « projet\0lot » → { percent, at }.
async function latestProgress(db, projectId = null) {
  const rows = await db.query(
    `SELECT DISTINCT ON (project_id, lot_id) project_id, lot_id, percent, created_at
       FROM site_progress ${projectId ? "WHERE project_id = $1" : ""}
      ORDER BY project_id, lot_id, id DESC`,
    projectId ? [projectId] : [],
  );
  return new Map(rows.map((row) => [`${row.project_id}\u0000${row.lot_id}`, { percent: Number(row.percent), at: row.created_at }]));
}

const lotsOf = (project) => (Array.isArray(project?.lots) ? project.lots.filter((lot) => lot && lot.id) : []);

// Avancement d'un lot : la saisie terrain si elle existe, sinon la valeur historique du bureau.
function lotPercent(project, lot, overlay) {
  const entry = overlay.get(`${project.id}\u0000${lot.id}`);
  return entry ? entry.percent : clampPercent(lot.progress);
}

// Avancement global = moyenne des lots pondérée par leur montant de vente (cahier Nova Prod) ;
// moyenne simple si aucun lot n'a de montant.
function projectPercent(project, overlay) {
  const lots = lotsOf(project);
  if (!lots.length) return 0;
  const weights = lots.map((lot) => Math.max(0, Number(lot.sale) || 0));
  const total = weights.reduce((sum, weight) => sum + weight, 0);
  const value = total > 0
    ? lots.reduce((sum, lot, index) => sum + lotPercent(project, lot, overlay) * weights[index], 0) / total
    : lots.reduce((sum, lot) => sum + lotPercent(project, lot, overlay), 0) / lots.length;
  return round1(value);
}

// Le bureau lit l'avancement terrain : appliqué à la copie envoyée à l'écran, jamais enregistré ici.
function applyProgress(data, overlay) {
  if (!overlay.size || !Array.isArray(data?.projects)) return data;
  for (const project of data.projects) {
    for (const lot of lotsOf(project)) {
      const entry = overlay.get(`${project.id}\u0000${lot.id}`);
      if (entry) lot.progress = entry.percent;
    }
  }
  return data;
}

function createTerrain({ db, auth, stateStore, fileStore, readJsonBody, sendJson }) {
  async function projects() {
    const { data } = await stateStore.get();
    return { data, list: Array.isArray(data?.projects) ? data.projects : [] };
  }

  async function findProject(projectId) {
    const { data, list } = await projects();
    const project = list.find((item) => item.id === projectId);
    if (!project) throw httpError(404, "Chantier introuvable.");
    return { data, project };
  }

  function photoUrl(key) {
    return `/uploads/${encodeURIComponent(key)}`;
  }

  // Le fichier est écrit hors transaction (le magasin de fichiers a sa propre écriture en base) ;
  // la ligne de la galerie est ensuite insérée avec `tx`.
  async function saveImage(project, lot, payload, { user, ip }) {
    if (!payload || typeof payload.dataUrl !== "string") throw httpError(400, "Ajoutez une photo.");
    const match = payload.dataUrl.match(/^data:(image\/[a-z]+);base64,/);
    const type = match && IMAGE_TYPES[match[1]];
    if (!type) throw httpError(415, "Photo au format JPEG, PNG ou WebP.");
    const base64 = payload.dataUrl.slice(match[0].length);
    if (Math.floor((base64.length * 3) / 4) > MAX_PHOTO_BYTES) throw httpError(413, "Photo trop lourde (12 Mo maximum).");
    if (!type.ok(Buffer.from(base64.slice(0, 24), "base64"))) throw httpError(415, "Ce fichier n'est pas une image valide.");
    const day = new Date().toISOString().slice(0, 10);
    const label = [project.name, lot?.name].filter(Boolean).join(" ").normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^A-Za-z0-9]+/g, "-").slice(0, 60);
    const stored = await fileStore.store({ name: `chantier-${label || "photo"}-${day}${type.extension}`, type: match[1], dataUrl: payload.dataUrl }, { user, ip });
    return stored.url.split("/").pop();
  }

  async function insertPhoto(tx, project, key, { lot = null, caption = "", internal = false, kind = "photo", user, guestLinkId = null, room = null }) {
    const [row] = await tx.query(
      `INSERT INTO site_photos (project_id, lot_id, lot_name, file_key, caption, kind, internal, created_by, guest_link_id, room)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING *`,
      [project.id, lot?.id || null, lot?.name || null, key, text(caption, 300) || null, kind, Boolean(internal), user?.id || null, guestLinkId, text(room, 80) || null],
    );
    return row;
  }

  function publicPhoto(row, names) {
    return {
      id: Number(row.id), url: photoUrl(row.file_key), lotId: row.lot_id, lotName: row.lot_name, caption: row.caption || "",
      kind: row.kind, internal: row.internal, at: row.created_at, day: parisDay(row.created_at), room: row.room || "", by: names.get(row.created_by) || row.guest_name || "",
    };
  }

  // Noms des dossiers du chantier : Map « AAAA-MM-JJ » → nom (un nom vide = dossier non nommé).
  async function folders(projectId) {
    const rows = await db.query("SELECT to_char(day, 'YYYY-MM-DD') AS day, name FROM site_photo_folders WHERE project_id = $1 AND name <> ''", [projectId]);
    return new Map(rows.map((row) => [row.day, row.name]));
  }

  async function nameFolder(runner, projectId, day, name, user) {
    await runner.query(
      `INSERT INTO site_photo_folders (project_id, day, name, updated_by) VALUES ($1, $2::date, $3, $4)
         ON CONFLICT (project_id, day) DO UPDATE SET name = EXCLUDED.name, updated_by = EXCLUDED.updated_by, updated_at = now()`,
      [projectId, day, name, user.id],
    );
  }

  // Photo de couverture (la façade) : le dernier choix fait foi ; une ligne sans photo = couverture retirée.
  async function covers(projectId = null) {
    const rows = await db.query(
      `SELECT DISTINCT ON (c.project_id) c.project_id, c.photo_id, p.file_key FROM site_project_covers c
         LEFT JOIN site_photos p ON p.id = c.photo_id AND p.project_id = c.project_id
        ${projectId ? "WHERE c.project_id = $1" : ""} ORDER BY c.project_id, c.id DESC`,
      projectId ? [projectId] : [],
    );
    return new Map(rows.filter((row) => row.file_key).map((row) => [row.project_id, { photoId: Number(row.photo_id), url: photoUrl(row.file_key) }]));
  }

  async function userNames() {
    const rows = await db.query("SELECT id, display_name FROM users");
    return new Map(rows.map((row) => [row.id, row.display_name]));
  }

  // Ce qui attend le chargé de projet sur le terrain : avancements déclarés par un ST (lien), réserves déclarées
  // levées, désordres signalés par le client à qualifier. Rien ne compte deux fois ; chantiers archivés exclus.
  async function todoCounts() {
    const rows = await db.query(
      `SELECT project_id, 'claims' AS kind, count(*)::int AS n FROM site_progress_claims WHERE status = 'pending' GROUP BY project_id
       UNION ALL
       SELECT project_id, CASE WHEN status = 'declared' THEN 'declared' ELSE 'toQualify' END, count(*)::int FROM site_reserves
        WHERE removed_at IS NULL AND (status = 'declared' OR (phase = 'gpa' AND status = 'reported')) GROUP BY 1, 2`,
    );
    const map = new Map();
    for (const row of rows) {
      const entry = map.get(row.project_id) || { claims: 0, declared: 0, toQualify: 0, total: 0 };
      entry[row.kind] += row.n;
      entry.total += row.n;
      map.set(row.project_id, entry);
    }
    return map;
  }

  async function todo(user) {
    permissions.require(user, "terrain.read");
    const { list: all } = await projects();
    const live = all.filter((project) => project && project.id && !project.archived);
    const counts = await todoCounts();
    const items = live.filter((project) => counts.has(project.id))
      .map((project) => ({ id: project.id, name: project.name || "Chantier", ...counts.get(project.id) }))
      .sort((a, b) => b.total - a.total || a.name.localeCompare(b.name, "fr"));
    const ids = live.map((project) => project.id);
    const [week] = await db.query(
      `SELECT (SELECT count(*)::int FROM site_photos WHERE project_id = ANY($1::text[]) AND created_at > now() - interval '7 days') AS photos,
              (SELECT count(*)::int FROM site_progress WHERE project_id = ANY($1::text[]) AND created_at > now() - interval '7 days') AS progress`,
      [ids],
    );
    return { items, total: items.reduce((sum, item) => sum + item.total, 0), week: { photos: week.photos, progress: week.progress }, sites: live.length };
  }

  // ---------- Lecture ----------
  async function list(user) {
    permissions.require(user, "terrain.read");
    const { list: all } = await projects();
    const overlay = await latestProgress(db);
    const counts = new Map((await db.query("SELECT project_id, count(*)::int AS n, max(created_at) AS last FROM site_photos GROUP BY project_id")).map((row) => [row.project_id, row]));
    const order = (status) => (status === "En cours" ? 0 : status === "Devis" ? 2 : 1);
    const unread = permissions.can(user, "terrain.messages") ? await countUnread(db, user) : new Map();
    const mentioned = permissions.can(user, "terrain.messages") ? await countMentions(db, user) : new Map();
    const todos = await todoCounts();
    const coverMap = await covers();
    return all
      .filter((project) => project && project.id && !project.archived)
      .map((project) => ({
        id: project.id, name: project.name || "Chantier", client: project.client || "", address: project.address || "", status: project.status || "",
        startDate: project.startDate || "", endDate: project.endDate || "", progress: projectPercent(project, overlay), lots: lotsOf(project).length,
        photos: counts.get(project.id)?.n || 0, lastPhotoAt: counts.get(project.id)?.last || null, unread: unread.get(project.id) || 0, mentions: mentioned.get(project.id) || 0,
        todo: todos.get(project.id)?.total || 0, coverUrl: coverMap.get(project.id)?.url || null,
      }))
      .sort((a, b) => order(a.status) - order(b.status) || String(b.startDate).localeCompare(String(a.startDate)));
  }

  async function detail(user, projectId) {
    permissions.require(user, "terrain.read");
    const { data, project } = await findProject(projectId);
    const overlay = await latestProgress(db, project.id);
    const names = await userNames();
    const cover = (await covers(project.id)).get(project.id) || null;
    const history = await db.query(
      `SELECT p.*, f.file_key FROM site_progress p LEFT JOIN site_photos f ON f.id = p.photo_id
        WHERE p.project_id = $1 ORDER BY p.id DESC LIMIT 400`,
      [project.id],
    );
    const subcontractors = new Map((Array.isArray(data.subcontractors) ? data.subcontractors : []).map((st) => [st.id, st.companyName || st.name || ""]));
    // Matériel (suivi de commandes du bureau + réceptions notées sur le chantier), lot par lot.
    const material = materialFor(project, await activeDeliveries(db, project.id), names, photoUrl);
    const lots = lotsOf(project).map((lot) => {
      const entries = history.filter((row) => row.lot_id === lot.id);
      return {
        material: material.byLot[lot.id] || [],
        id: lot.id, name: lot.name || "Lot", detail: lot.source || "", progress: lotPercent(project, lot, overlay), fromTerrain: entries.length > 0,
        subcontractor: lot.laborType === "subcontractor" ? subcontractors.get(lot.subcontractorId) || "" : "",
        history: entries.slice(0, 6).map((row) => ({ percent: Number(row.percent), previous: row.previous_percent === null ? null : Number(row.previous_percent), note: row.note || "", at: row.created_at, by: names.get(row.created_by) || "", source: row.source || "terrain", photoUrl: row.file_key ? photoUrl(row.file_key) : null })),
      };
    });
    const photos = (await db.query(
      "SELECT p.*, g.name AS guest_name FROM site_photos p LEFT JOIN site_guest_links g ON g.id = p.guest_link_id WHERE p.project_id = $1 ORDER BY p.id DESC LIMIT 300",
      [project.id],
    )).map((row) => publicPhoto(row, names));
    const documents = (Array.isArray(project.documents) ? project.documents : [])
      .map((doc) => ({
        id: doc.id, label: doc.label || doc.name || "", category: doc.category || "Autre", uploadedAt: doc.uploadedAt || doc.addedAt || doc.createdAt || null,
        // Trois formes dans le suivi : files[] (bureau), file (ancien), ou url à plat (devis signé, PV de réception).
        files: (Array.isArray(doc.files) ? doc.files : doc.file ? [doc.file] : doc.url ? [{ name: doc.name, url: doc.url, type: doc.type }] : [])
          .filter((file) => file && /^\/uploads\//.test(String(file.url || ""))).map((file) => ({ name: file.name || "Fichier", url: file.url, type: file.type || "" })),
      }))
      .filter((doc) => doc.files.length);
    return {
      project: {
        id: project.id, name: project.name || "Chantier", client: project.client || "", address: project.address || "", status: project.status || "", startDate: project.startDate || "", endDate: project.endDate || "",
        coverUrl: cover?.url || null, coverPhotoId: cover?.photoId || null,
      },
      progress: projectPercent(project, overlay),
      lots,
      otherMaterial: material.other,
      photos,
      folders: Object.fromEntries(await folders(project.id)),
      documents,
      steps: STEPS,
      visits: (await db.query("SELECT count(*)::int AS n FROM site_visits WHERE project_id = $1 AND removed_at IS NULL", [project.id]))[0].n,
      messagesUnread: permissions.can(user, "terrain.messages") ? (await countUnread(db, user, project.id)).get(project.id) || 0 : 0,
      // Avancement déclaré par un ST (lien) : en attente de validation, il ne compte pas encore.
      claims: (await db.query(
        `SELECT c.id, c.lot_id, c.lot_name, c.percent, c.note, c.created_at, g.name AS guest_name, p.file_key FROM site_progress_claims c
           JOIN site_guest_links g ON g.id = c.guest_link_id JOIN site_photos p ON p.id = c.photo_id
          WHERE c.project_id = $1 AND c.status = 'pending' ORDER BY c.id`,
        [project.id],
      )).map((row) => ({ id: Number(row.id), lotId: row.lot_id, lotName: row.lot_name, percent: Number(row.percent), note: row.note || "", at: row.created_at, by: row.guest_name, photoUrl: photoUrl(row.file_key) })),
      // Réception (Prod 2) : état du PV et réserves (à lever, levées déclarées par un ST à vérifier).
      reception: await (async () => {
        const [row] = await db.query("SELECT id, status FROM site_receptions WHERE project_id = $1 AND status <> 'cancelled' ORDER BY id DESC LIMIT 1", [project.id]);
        if (!row) return null;
        const [counts] = await db.query(
          `SELECT count(*) FILTER (WHERE phase = 'reception' AND status <> 'lifted')::int AS open, count(*) FILTER (WHERE status = 'declared')::int AS declared,
                  count(*) FILTER (WHERE phase = 'reception')::int AS total, count(*) FILTER (WHERE phase = 'gpa' AND status = 'reported')::int AS to_qualify
             FROM site_reserves WHERE reception_id = $1 AND removed_at IS NULL`,
          [row.id],
        );
        // Déclarées (réserves et désordres) et désordres signalés à qualifier : à traiter par le chargé de projet.
        return { status: row.status, open: counts.open, declared: counts.declared, total: counts.total, toQualify: counts.to_qualify };
      })(),
      // Documents à faire signer (Prod 2) : en attente et total hors demandes annulées.
      signatures: (await db.query("SELECT count(*) FILTER (WHERE status = 'sent')::int AS pending, count(*) FILTER (WHERE status <> 'cancelled')::int AS total FROM site_sign_documents WHERE project_id = $1", [project.id]))[0],
      canInvite: permissions.can(user, "terrain.invite"),
      canWrite: permissions.can(user, "terrain.write"),
    };
  }

  // ---------- Saisies ----------
  async function updateProgress(user, projectId, lotId, body, ip) {
    permissions.require(user, "terrain.write", "Seuls le chargé de projet et le patron mettent à jour l'avancement.");
    const { project } = await findProject(projectId);
    const lot = lotsOf(project).find((item) => item.id === lotId);
    if (!lot) throw httpError(404, "Lot introuvable sur ce chantier.");
    const percent = Number(body?.percent);
    if (!validPercent(percent)) throw httpError(400, "Avancement : un nombre entier entre 0 et 100 %.");
    // Depuis la fiche chantier du bureau, la photo est facultative ; sur le terrain, elle reste obligatoire.
    const source = body?.source === "bureau" ? "bureau" : "terrain";
    const overlay = await latestProgress(db, project.id);
    const previous = lotPercent(project, lot, overlay);
    if (previous === percent) throw httpError(409, `Le lot ${lot.name} est déjà à ${percent} %.`);
    if (!body?.photo && source === "terrain") throw httpError(400, "Une photo est obligatoire à chaque changement d'avancement.");
    const key = body?.photo ? await saveImage(project, lot, body.photo, { user, ip }) : null;
    const result = await db.tx(async (tx) => {
      const photo = key ? await insertPhoto(tx, project, key, { lot, caption: `${lot.name} : ${previous} % → ${percent} %`, kind: "progress", internal: Boolean(body.internal), user }) : null;
      const [row] = await tx.query(
        `INSERT INTO site_progress (project_id, lot_id, lot_name, percent, previous_percent, photo_id, note, created_by, source)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id`,
        [project.id, lot.id, lot.name || "Lot", percent, previous, photo ? photo.id : null, text(body.note, 500) || null, user.id, source],
      );
      return { id: Number(row.id), photoId: photo ? Number(photo.id) : null };
    });
    await auth.audit({ user, action: "terrain.progress", entity: "project", entityId: project.id, details: { lot: lot.name, from: previous, to: percent, source }, ip });
    const fresh = await latestProgress(db, project.id);
    return { ok: true, ...result, lotProgress: percent, progress: projectPercent(project, fresh) };
  }

  async function addPhoto(user, projectId, body, ip) {
    permissions.require(user, "terrain.write", "Seuls le chargé de projet et le patron ajoutent des photos.");
    const { project } = await findProject(projectId);
    const lot = body?.lotId ? lotsOf(project).find((item) => item.id === body.lotId) : null;
    if (body?.lotId && !lot) throw httpError(404, "Lot introuvable sur ce chantier.");
    const key = await saveImage(project, lot, body?.photo, { user, ip });
    // « cover » : la photo devient aussi la couverture du chantier (prise directement depuis l'en-tête).
    const row = await db.tx(async (tx) => {
      const photo = await insertPhoto(tx, project, key, { lot, caption: body?.caption, internal: body?.internal, user, room: body?.room });
      if (body?.cover === true) await tx.query("INSERT INTO site_project_covers (project_id, photo_id, created_by) VALUES ($1, $2, $3)", [project.id, photo.id, user.id]);
      // Nom du dossier du jour, saisi avec la photo : jamais effacé par un envoi sans nom.
      const folder = folderName(body?.folder);
      if (folder) await nameFolder(tx, project.id, parisDay(photo.created_at), folder, user);
      return photo;
    });
    await auth.audit({ user, action: "terrain.photo", entity: "project", entityId: project.id, details: { lot: lot?.name || null, cover: body?.cover === true }, ip });
    return publicPhoto(row, await userNames());
  }

  // Nommer (ou renommer) le dossier d'un jour ; un nom vide le remet à sa seule date. Aucune photo ne bouge.
  async function renameFolder(user, projectId, day, body, ip) {
    permissions.require(user, "terrain.write", "Seuls le chargé de projet et le patron nomment les dossiers photos.");
    const { project } = await findProject(projectId);
    if (!validDay(day)) throw httpError(400, "Date de dossier invalide.");
    const [photo] = await db.query(
      "SELECT 1 FROM site_photos WHERE project_id = $1 AND (created_at AT TIME ZONE 'Europe/Paris')::date = $2::date LIMIT 1",
      [project.id, day],
    );
    if (!photo) throw httpError(404, "Aucune photo ce jour-là sur ce chantier.");
    const name = folderName(body?.name);
    await nameFolder(db, project.id, day, name, user);
    await auth.audit({ user, action: "terrain.photo_folder", entity: "project", entityId: project.id, details: { day, name }, ip });
    return { day, name };
  }

  // Archive ZIP de photos choisies (ids) ou d'un dossier entier (jour). Lecture seule : rien n'est modifié.
  // Rangement : un dossier par jour (« 2026-12-18 Démolition »), photos numérotées dans l'ordre de prise.
  async function zipPhotos(user, projectId, query) {
    permissions.require(user, "terrain.read");
    const { project } = await findProject(projectId);
    let rows;
    if (query.get("jour")) {
      const day = query.get("jour");
      if (!validDay(day)) throw httpError(400, "Date de dossier invalide.");
      rows = await db.query(
        "SELECT * FROM site_photos WHERE project_id = $1 AND (created_at AT TIME ZONE 'Europe/Paris')::date = $2::date ORDER BY created_at, id",
        [project.id, day],
      );
    } else {
      const ids = [...new Set(String(query.get("ids") || "").split(",").map((value) => value.trim()).filter(Boolean))];
      if (!ids.length) throw httpError(400, "Choisissez au moins une photo.");
      if (ids.length > MAX_ZIP_PHOTOS) throw httpError(413, `${MAX_ZIP_PHOTOS} photos au maximum par téléchargement.`);
      if (ids.some((id) => !/^\d{1,15}$/.test(id))) throw httpError(400, "Photo invalide.");
      rows = await db.query("SELECT * FROM site_photos WHERE project_id = $1 AND id = ANY($2::bigint[]) ORDER BY created_at, id", [project.id, ids]);
      if (rows.length !== ids.length) throw httpError(404, "Photo introuvable sur ce chantier.");
    }
    if (!rows.length) throw httpError(404, "Aucune photo à télécharger.");
    if (rows.length > MAX_ZIP_PHOTOS) throw httpError(413, `${MAX_ZIP_PHOTOS} photos au maximum par téléchargement.`);

    const names = await folders(project.id);
    const used = new Set();
    const counters = new Map();
    const entries = [];
    const missing = [];
    let total = 0;
    for (const row of rows) {
      const day = parisDay(row.created_at);
      const folder = safeName(`${day}${names.get(day) ? ` ${names.get(day)}` : ""}`, 90) || day;
      const index = (counters.get(folder) || 0) + 1;
      counters.set(folder, index);
      const time = new Date(row.created_at).toLocaleTimeString("fr-FR", { timeZone: "Europe/Paris", hour: "2-digit", minute: "2-digit" }).replace(":", "h");
      const label = safeName([row.lot_name, row.room, row.caption].filter(Boolean).join(" - "), 70);
      const extension = (String(row.file_key).match(/\.(jpe?g|png|webp)$/i)?.[0] || ".jpg").toLowerCase();
      let name = `${folder}/${String(index).padStart(3, "0")} ${time}${label ? ` ${label}` : ""}`;
      while (used.has(`${name}${extension}`.toLowerCase())) name += "-bis";
      used.add(`${name}${extension}`.toLowerCase());
      const filePath = fileStore.resolve(row.file_key);
      if (!filePath) {
        missing.push(`${name}${extension}`);
        continue;
      }
      total += fs.statSync(filePath).size;
      if (total > MAX_ZIP_BYTES) throw httpError(413, "Sélection trop lourde (2 Go maximum) : téléchargez-la en plusieurs fois.");
      entries.push({ name: `${name}${extension}`, path: filePath, date: row.created_at });
    }
    if (missing.length) {
      entries.push({
        name: "Photos introuvables.txt",
        buffer: Buffer.from(`Ces photos sont enregistrées dans Nova+ mais leur fichier est introuvable sur le serveur :\r\n${missing.join("\r\n")}\r\n`, "utf8"),
      });
    }
    const days = [...new Set(rows.map((row) => parisDay(row.created_at)))];
    const label = safeName(project.name || "Chantier", 60) || "Chantier";
    const span = days.length === 1 ? (names.get(days[0]) ? `${days[0]} ${safeName(names.get(days[0]), 40)}` : days[0]) : `${rows.length} photos`;
    return { entries, fileName: `Photos ${label} ${span}.zip`, count: rows.length, missing: missing.length, projectId: project.id };
  }

  // Choisir une photo de la galerie comme couverture, ou la retirer (photoId vide). Rien n'est effacé :
  // chaque choix est gardé, le dernier fait foi.
  async function setCover(user, projectId, body, ip) {
    permissions.require(user, "terrain.write", "Seuls le chargé de projet et le patron choisissent la photo de couverture.");
    const { project } = await findProject(projectId);
    let photoId = null;
    if (body?.photoId !== null && body?.photoId !== undefined) {
      const [photo] = /^\d{1,15}$/.test(String(body.photoId)) ? await db.query("SELECT id FROM site_photos WHERE id = $1 AND project_id = $2", [body.photoId, project.id]) : [];
      if (!photo) throw httpError(404, "Photo introuvable sur ce chantier.");
      photoId = Number(photo.id);
    }
    await db.query("INSERT INTO site_project_covers (project_id, photo_id, created_by) VALUES ($1, $2, $3)", [project.id, photoId, user.id]);
    await auth.audit({ user, action: "terrain.cover", entity: "project", entityId: project.id, details: { photo: photoId }, ip });
    const cover = (await covers(project.id)).get(project.id) || null;
    return { coverUrl: cover?.url || null, coverPhotoId: cover?.photoId || null };
  }

  // Couvertures de tous les chantiers, pour les cartes du bureau.
  async function coverList(user) {
    permissions.require(user, "terrain.read");
    return Object.fromEntries([...(await covers())].map(([projectId, cover]) => [projectId, cover.url]));
  }

  async function handle({ request, response, pathname, method, user, ip }) {
    if (!pathname.startsWith("/api/terrain/")) return false;
    if (pathname === "/api/terrain/chantiers" && method === "GET") return sendJson(response, { chantiers: await list(user) }), true;
    if (pathname === "/api/terrain/a-traiter" && method === "GET") return sendJson(response, await todo(user)), true;
    if (pathname === "/api/terrain/couvertures" && method === "GET") return sendJson(response, { covers: await coverList(user) }), true;
    const photoRoute = pathname.match(/^\/api\/terrain\/chantiers\/([^/]+)\/photos(?:\.zip|\/dossiers\/([^/]+))$/);
    if (photoRoute) {
      const projectId = decodeURIComponent(photoRoute[1]);
      if (photoRoute[2] && method === "PUT") return sendJson(response, await renameFolder(user, projectId, decodeURIComponent(photoRoute[2]), await readJsonBody(request, 16 * 1024), ip)), true;
      if (!photoRoute[2] && method === "GET") {
        const zip = await zipPhotos(user, projectId, new URL(request.url, "http://nova.local").searchParams);
        const ascii = zip.fileName.normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^\x20-\x7e]|["\\]/g, "_");
        response.writeHead(200, {
          "Content-Type": "application/zip",
          "Content-Disposition": `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(zip.fileName)}`,
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
        });
        await auth.audit({ user, action: "terrain.photo_zip", entity: "project", entityId: zip.projectId, details: { photos: zip.count, missing: zip.missing }, ip });
        try {
          await writeZip(response, zip.entries);
          response.end();
        } catch (error) {
          response.destroy(error);
        }
        return true;
      }
      return false;
    }
    const match = pathname.match(/^\/api\/terrain\/chantiers\/([^/]+)(?:\/(photos|couverture|lots\/([^/]+)\/avancement))?$/);
    if (!match) return false;
    const projectId = decodeURIComponent(match[1]);
    if (!match[2] && method === "GET") return sendJson(response, await detail(user, projectId)), true;
    if (match[2] === "photos" && method === "POST") return sendJson(response, await addPhoto(user, projectId, await readJsonBody(request, 20 * 1024 * 1024), ip), 201), true;
    if (match[2] === "couverture" && method === "POST") return sendJson(response, await setCover(user, projectId, await readJsonBody(request, 64 * 1024), ip)), true;
    if (match[3] && method === "POST") return sendJson(response, await updateProgress(user, projectId, decodeURIComponent(match[3]), await readJsonBody(request, 20 * 1024 * 1024), ip), 201), true;
    return false;
  }

  return { handle, list, todo, detail, updateProgress, addPhoto, setCover, coverList, covers, findProject, saveImage, insertPhoto, userNames, photoUrl };
}

module.exports = { createTerrain, latestProgress, projectPercent, lotPercent, lotsOf, applyProgress, STEPS, validPercent };
