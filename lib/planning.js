"use strict";

// Nova Prod — planning des lots et des sous-traitants (cahier Nova Prod, « Planning chantier et sous-traitants »).
// Chaque lot d'un chantier reçoit une date de début et de fin. Le sous-traitant d'un lot vient de Nova+
// (attribution validée du devis, sinon le ST choisi dans le suivi) : rien n'est ressaisi.
// Les dates vivent dans site_schedule (une ligne par lot, historique complet dans site_schedule_history) ;
// le suivi du bureau (app_state) n'est jamais écrit. Statuts : proposé / confirmé, puis « en cours »,
// « terminé » et « en retard » se déduisent des dates et de l'avancement terrain.
// Alertes : un ST au-delà de sa capacité de chantiers simultanés (réglage existant de Nova+), un début
// pendant le délai de rétractation, du matériel pas livré à l'approche du lot, un lot en retard,
// un contrat ST signé dont les dates ne suivent plus le planning. Les contrats ST encore en brouillon
// reprennent automatiquement les dates du planning (fiche D).

const permissions = require("./permissions");
const { httpError } = require("./security");
const { latestProgress } = require("./terrain");
const { receptionStatus } = require("./receptions");

const DAY = 86400000;
const ISO = /^\d{4}-\d{2}-\d{2}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SOON_DAYS = 14;
const PHASES = {
  unscheduled: "À planifier",
  proposed: "Proposé",
  confirmed: "Confirmé",
  in_progress: "En cours",
  late: "En retard",
  done: "Terminé",
};

const isoDate = (value) => (value ? String(value).slice(0, 10) : null);
const parisToday = () => new Date().toLocaleDateString("sv-SE", { timeZone: "Europe/Paris" });
const toTime = (iso) => Date.parse(`${iso}T00:00:00Z`);
const addDays = (iso, days) => new Date(toTime(iso) + days * DAY).toISOString().slice(0, 10);
const daysBetween = (from, to) => Math.round((toTime(to) - toTime(from)) / DAY);
const frDate = (iso) => (iso ? `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}` : "");
const bareLotName = (name) => String(name || "").replace(/^Avenant \d+ · /, "").trim();
const normalize = (value) => bareLotName(value).normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
const lotsOf = (project) => (Array.isArray(project?.lots) ? project.lots.filter((lot) => lot && lot.id) : []);
const capacityOf = (legacy) => Math.max(1, Number(legacy?.maxProjects || 1));
const text = (value, max) => String(value ?? "").trim().slice(0, max);

function checkDate(value, label) {
  const iso = isoDate(value);
  if (!iso || !ISO.test(iso) || Number.isNaN(toTime(iso))) throw httpError(400, `${label} invalide.`);
  return iso;
}

function phaseOf(entry, progress, today) {
  if (progress >= 100) return "done";
  if (!entry) return "unscheduled";
  if (today > entry.endsOn) return "late";
  if (progress > 0 || today >= entry.startsOn) return "in_progress";
  return entry.status;
}

// Le matériel d'un lot : lignes du suivi de commandes dont la catégorie correspond au nom du lot.
function ordersForLot(project, lot) {
  const name = normalize(lot.name);
  if (!name) return [];
  return (Array.isArray(project.supplyOrders) ? project.supplyOrders : []).filter((order) => {
    const category = normalize(order?.category);
    return category && category !== "a classer" && (category === name || category.includes(name) || name.includes(category));
  });
}

function createPlanning({ db, auth, stateStore, readJsonBody, sendJson }) {
  // ---------- Données ----------
  async function loadState() {
    const { data } = await stateStore.get();
    const projects = (Array.isArray(data?.projects) ? data.projects : []).filter((project) => project && project.id && !project.archived);
    return { data: data || {}, projects };
  }

  async function scheduleRows(executor = db) {
    const rows = await executor.query("SELECT * FROM site_schedule ORDER BY starts_on, id");
    return new Map(rows.map((row) => [`${row.project_id}\u0000${row.lot_id}`, {
      id: Number(row.id), projectId: row.project_id, lotId: row.lot_id, lotName: row.lot_name, quoteId: row.quote_id,
      startsOn: isoDate(row.starts_on), endsOn: isoDate(row.ends_on), status: row.status, confirmedAt: row.confirmed_at, updatedAt: row.updated_at,
    }]));
  }

  // Sous-traitant d'un lot : l'attribution validée du devis (Nova+), sinon le ST choisi dans le suivi du bureau.
  async function stResolver(data) {
    const rows = await db.query("SELECT id, legacy_id, name, phone, email FROM subcontractors");
    const byId = new Map(rows.map((row) => [row.id, row]));
    const byLegacy = new Map();
    for (const row of rows) {
      byLegacy.set(`nova-st-${row.id}`, row);
      if (row.legacy_id) byLegacy.set(row.legacy_id, row);
    }
    const legacy = new Map((Array.isArray(data.subcontractors) ? data.subcontractors : []).filter((st) => st && st.id).map((st) => [st.id, st]));
    const assigned = new Map();
    for (const row of await db.query("SELECT quote_id, subcontractor_id, lots FROM st_assignments WHERE status = 'validated' ORDER BY decided_at NULLS FIRST, prepared_at")) {
      for (const name of Array.isArray(row.lots) ? row.lots : []) assigned.set(`${row.quote_id}\u0000${bareLotName(name)}`, row.subcontractor_id);
    }
    const fromRow = (row) => {
      const record = legacy.get(row.legacy_id) || legacy.get(`nova-st-${row.id}`);
      // Coordonnées : la fiche Nova+, sinon celle du suivi du bureau (l'import ne les reprend pas toujours).
      return { key: `st:${row.id}`, id: row.id, name: row.name, phone: row.phone || record?.phone || "", email: row.email || record?.email || "", capacity: capacityOf(record) };
    };
    return (lot) => {
      const viaAssignment = lot.novaQuoteId ? byId.get(assigned.get(`${lot.novaQuoteId}\u0000${bareLotName(lot.name)}`)) : null;
      if (viaAssignment) return fromRow(viaAssignment);
      if (lot.laborType !== "subcontractor" || !lot.subcontractorId) return null;
      const row = byLegacy.get(lot.subcontractorId);
      if (row) return fromRow(row);
      const record = legacy.get(lot.subcontractorId);
      return record ? { key: `legacy:${record.id}`, id: null, name: record.companyName || record.name || "Sous-traitant", phone: record.phone || "", email: record.email || "", capacity: capacityOf(record) } : null;
    };
  }

  async function quotesInfo(projects) {
    const ids = [...new Set(projects.flatMap((project) => lotsOf(project).map((lot) => lot.novaQuoteId)).filter((id) => UUID.test(String(id || ""))))];
    if (!ids.length) return new Map();
    const rows = await db.query(
      `SELECT id, number, withdrawal_until, early_start_requested FROM quotes WHERE id IN (${ids.map((_, index) => `$${index + 1}`).join(", ")})`,
      ids,
    );
    return new Map(rows.map((row) => [row.id, { number: row.number, withdrawalUntil: isoDate(row.withdrawal_until), earlyStart: Boolean(row.early_start_requested) }]));
  }

  async function contractsFor(quoteIds) {
    const ids = [...new Set(quoteIds)].filter((id) => UUID.test(String(id || "")));
    if (!ids.length) return [];
    return db.query(
      `SELECT c.id, c.number, c.status, c.quote_id, c.subcontractor_id, c.starts_on, c.ends_on, c.parent_contract_id, a.lots, s.name AS st_name
         FROM st_contracts c
         JOIN subcontractors s ON s.id = c.subcontractor_id
         LEFT JOIN st_assignments a ON a.id = c.assignment_id
        WHERE c.status <> 'cancelled' AND c.parent_contract_id IS NULL AND c.quote_id IN (${ids.map((_, index) => `$${index + 1}`).join(", ")})
        ORDER BY c.number`,
      ids,
    );
  }

  // Période couverte par un contrat ST d'après le planning : ses lots, sur le devis du contrat.
  function contractWindow(contract, project, schedule, resolve) {
    const names = Array.isArray(contract.lots) ? new Set(contract.lots.map(bareLotName)) : null;
    const entries = lotsOf(project)
      .filter((lot) => lot.novaQuoteId === contract.quote_id && (names ? names.has(bareLotName(lot.name)) : resolve(lot)?.id === contract.subcontractor_id))
      .map((lot) => schedule.get(`${project.id}\u0000${lot.id}`))
      .filter(Boolean);
    if (!entries.length) return null;
    return {
      startsOn: entries.reduce((min, entry) => (entry.startsOn < min ? entry.startsOn : min), entries[0].startsOn),
      endsOn: entries.reduce((max, entry) => (entry.endsOn > max ? entry.endsOn : max), entries[0].endsOn),
    };
  }

  // Tous les lots de tous les chantiers ouverts, avec dates, phase, ST et avancement.
  async function snapshot() {
    const { data, projects } = await loadState();
    const [schedule, overlay, resolve, quotes] = await Promise.all([scheduleRows(), latestProgress(db), stResolver(data), quotesInfo(projects)]);
    const today = parisToday();
    const items = [];
    for (const project of projects) {
      for (const lot of lotsOf(project)) {
        const entry = schedule.get(`${project.id}\u0000${lot.id}`) || null;
        const terrain = overlay.get(`${project.id}\u0000${lot.id}`);
        const progress = terrain ? terrain.percent : Math.max(0, Math.min(100, Number(lot.progress) || 0));
        const phase = phaseOf(entry, progress, today);
        items.push({
          project, lot, entry, progress, phase, st: resolve(lot), quote: quotes.get(lot.novaQuoteId) || null,
        });
      }
    }
    return { data, projects, schedule, resolve, items, today };
  }

  function alertsFor(items, today) {
    const alerts = [];
    const lotRef = (item) => ({ projectId: item.project.id, projectName: item.project.name || "Chantier", lotId: item.lot.id, lotName: item.lot.name || "Lot" });

    // Un ST au-delà de sa capacité de chantiers en même temps (capacité réglée dans la fiche ST de Nova+).
    const bySt = new Map();
    for (const item of items) {
      if (!item.st || !item.entry || item.phase === "done") continue;
      if (!bySt.has(item.st.key)) bySt.set(item.st.key, []);
      bySt.get(item.st.key).push(item);
    }
    for (const list of bySt.values()) {
      const st = list[0].st;
      const seen = new Set();
      for (const point of [...new Set(list.map((item) => item.entry.startsOn))].sort()) {
        const active = list.filter((item) => item.entry.startsOn <= point && item.entry.endsOn >= point);
        const projects = [...new Set(active.map((item) => item.project.id))];
        if (projects.length <= st.capacity) continue;
        const signature = projects.sort().join("|");
        if (seen.has(signature)) continue;
        seen.add(signature);
        alerts.push({
          type: "overlap", level: "danger", subcontractor: st.name, date: point, lots: active.map(lotRef),
          message: `${st.name} est prévu sur ${projects.length} chantiers le ${frDate(point)} (${st.capacity === 1 ? "1 chantier à la fois" : `${st.capacity} chantiers à la fois`}) : ${[...new Set(active.map((item) => item.project.name || "Chantier"))].join(", ")}.`,
        });
      }
    }

    for (const item of items) {
      if (!item.entry || item.phase === "done") continue;
      const ref = lotRef(item);
      // Rétractation de 14 jours (contrat hors établissement) : pas de début avant la fin sans demande écrite du client.
      if (item.quote?.withdrawalUntil && !item.quote.earlyStart && item.entry.startsOn <= item.quote.withdrawalUntil) {
        alerts.push({ type: "withdrawal", level: "danger", ...ref, lots: [ref], message: `${ref.lotName} commence le ${frDate(item.entry.startsOn)}, pendant le délai de rétractation du devis ${item.quote.number} (jusqu'au ${frDate(item.quote.withdrawalUntil)}), sans demande de démarrage anticipé du client.` });
      }
      // Matériel : un lot ne démarre pas sans son matériel livré.
      const startsIn = daysBetween(today, item.entry.startsOn);
      for (const order of ordersForLot(item.project, item.lot)) {
        if (order.status === "received") continue;
        const delivery = isoDate(order.deliveryDate);
        const late = order.status === "delayed" || (delivery && delivery > item.entry.startsOn);
        if (!late && startsIn > SOON_DAYS) continue;
        const what = [order.label, order.supplier && `(${order.supplier})`].filter(Boolean).join(" ") || "Commande";
        const why = order.status === "delayed" ? "en retard" : delivery ? `livraison prévue le ${frDate(delivery)}` : order.status === "to_order" ? "pas encore commandé" : "pas encore livré";
        alerts.push({ type: "delivery", level: late || startsIn <= 3 ? "danger" : "warning", ...ref, lots: [ref], message: `${ref.lotName} commence le ${frDate(item.entry.startsOn)} : ${what} ${why}.` });
      }
      if (item.phase === "late") {
        alerts.push({ type: "late", level: "warning", ...ref, lots: [ref], message: `${ref.lotName} devait finir le ${frDate(item.entry.endsOn)} (avancement ${item.progress} %).` });
      }
    }
    const rank = { danger: 0, warning: 1 };
    return alerts.sort((a, b) => rank[a.level] - rank[b.level]);
  }

  function publicItem(item) {
    return {
      projectId: item.project.id, projectName: item.project.name || "Chantier", client: item.project.client || "", address: item.project.address || "",
      lotId: item.lot.id, lotName: item.lot.name || "Lot", detail: item.lot.source || "", progress: item.progress,
      startsOn: item.entry?.startsOn || null, endsOn: item.entry?.endsOn || null, status: item.entry?.status || null,
      phase: item.phase, phaseLabel: PHASES[item.phase],
      subcontractor: item.st ? { key: item.st.key, name: item.st.name, phone: item.st.phone } : null,
    };
  }

  // ---------- Contrats ST : la fiche D suit le planning tant que le contrat est en brouillon ----------
  async function syncContracts(project, schedule, resolve, { user, ip }) {
    const contracts = await contractsFor(lotsOf(project).map((lot) => lot.novaQuoteId));
    const updated = [];
    const mismatches = [];
    for (const contract of contracts) {
      const window = contractWindow(contract, project, schedule, resolve);
      if (!window) continue;
      const current = { startsOn: isoDate(contract.starts_on), endsOn: isoDate(contract.ends_on) };
      if (current.startsOn === window.startsOn && current.endsOn === window.endsOn) continue;
      if (contract.status === "draft") {
        await db.query("UPDATE st_contracts SET starts_on = $2, ends_on = $3, updated_at = now() WHERE id = $1 AND status = 'draft'", [contract.id, window.startsOn, window.endsOn]);
        await auth.audit({ user, action: "contract.dates_from_planning", entity: "st_contract", entityId: contract.id, details: { from: current, to: window }, ip });
        updated.push({ number: contract.number, subcontractor: contract.st_name, ...window });
      } else {
        mismatches.push({ number: contract.number, subcontractor: contract.st_name, status: contract.status, contract: current, planning: window });
      }
    }
    return { updated, mismatches };
  }

  async function contractsView(project, schedule, resolve) {
    const contracts = await contractsFor(lotsOf(project).map((lot) => lot.novaQuoteId));
    return contracts.map((contract) => {
      const window = contractWindow(contract, project, schedule, resolve);
      const current = { startsOn: isoDate(contract.starts_on), endsOn: isoDate(contract.ends_on) };
      return {
        number: contract.number, subcontractor: contract.st_name, status: contract.status, ...current, planning: window,
        matches: !window || (window.startsOn === current.startsOn && window.endsOn === current.endsOn),
      };
    });
  }

  // ---------- Vues ----------
  async function projectPlanning(user, projectId) {
    permissions.require(user, "terrain.read");
    const snap = await snapshot();
    const project = snap.projects.find((item) => item.id === projectId);
    if (!project) throw httpError(404, "Chantier introuvable.");
    const mine = snap.items.filter((item) => item.project.id === project.id);
    const ids = new Set(mine.map((item) => item.lot.id));
    const alerts = alertsFor(snap.items, snap.today).filter((alert) => alert.lots.some((ref) => ref.projectId === project.id && ids.has(ref.lotId)));
    const history = await db.query("SELECT * FROM site_schedule_history WHERE project_id = $1 ORDER BY id DESC LIMIT 200", [project.id]);
    const names = new Map((await db.query("SELECT id, display_name FROM users")).map((row) => [row.id, row.display_name]));
    const contracts = await contractsView(project, snap.schedule, snap.resolve);
    for (const contract of contracts) {
      if (contract.matches || contract.status === "draft") continue;
      alerts.push({ type: "contract", level: "warning", projectId: project.id, lots: [], message: `Contrat ${contract.number} (${contract.subcontractor}) ${contract.status === "signed" ? "signé" : "envoyé"} du ${frDate(contract.startsOn)} au ${frDate(contract.endsOn)} : le planning prévoit du ${frDate(contract.planning.startsOn)} au ${frDate(contract.planning.endsOn)}. Prévenir le ST ; un avenant peut être nécessaire.` });
    }
    const ordered = [...mine].sort((a, b) => {
      if (a.entry && b.entry) return a.entry.startsOn.localeCompare(b.entry.startsOn) || a.entry.endsOn.localeCompare(b.entry.endsOn);
      return a.entry ? -1 : b.entry ? 1 : 0;
    });
    return {
      project: { id: project.id, name: project.name || "Chantier", client: project.client || "", address: project.address || "", startDate: project.startDate || "", endDate: project.endDate || "" },
      today: snap.today,
      lots: ordered.map((item) => ({
        ...publicItem(item),
        alerts: alerts.filter((alert) => alert.lots.some((ref) => ref.lotId === item.lot.id)).map((alert) => ({ type: alert.type, level: alert.level, message: alert.message })),
        history: history.filter((row) => row.lot_id === item.lot.id).slice(0, 5).map((row) => ({
          startsOn: isoDate(row.starts_on), endsOn: isoDate(row.ends_on), previousStartsOn: isoDate(row.previous_starts_on), previousEndsOn: isoDate(row.previous_ends_on),
          status: row.status, reason: row.reason || "", at: row.created_at, by: names.get(row.created_by) || "",
        })),
      })),
      alerts,
      contracts,
      canWrite: permissions.can(user, "terrain.write"),
    };
  }

  // Vue par ST : tous ses chantiers sur la période (semaine, mois).
  async function overview(user, query = {}) {
    permissions.require(user, "terrain.read");
    const snap = await snapshot();
    const from = query.from && ISO.test(query.from) ? query.from : addDays(snap.today, -((new Date(`${snap.today}T12:00:00Z`).getUTCDay() + 6) % 7));
    const to = query.to && ISO.test(query.to) && query.to >= from ? query.to : addDays(from, 34);
    if (daysBetween(from, to) > 400) throw httpError(400, "Période trop longue (un an maximum).");
    // Un lot en retard occupe toujours son ST : il reste visible tant qu'il n'est pas terminé.
    const visible = snap.items.filter((item) => item.entry && item.entry.startsOn <= to && (item.entry.endsOn >= from || (item.phase === "late" && snap.today >= from)));
    const groups = new Map();
    for (const item of visible) {
      const key = item.st?.key || "none";
      if (!groups.has(key)) groups.set(key, { key, name: item.st?.name || "Équipe HSM / sans ST", capacity: item.st?.capacity || null, phone: item.st?.phone || "", items: [] });
      groups.get(key).items.push(publicItem(item));
    }
    const subcontractors = [...groups.values()]
      .map((group) => ({ ...group, items: group.items.sort((a, b) => a.startsOn.localeCompare(b.startsOn)) }))
      .sort((a, b) => (a.key === "none") - (b.key === "none") || a.name.localeCompare(b.name, "fr"));
    const unscheduled = snap.items.filter((item) => !item.entry && item.phase !== "done" && item.project.status !== "Devis").map(publicItem);
    // Retours HSM du 17/12 (Otar) : les dates se modifient directement depuis la page Planning.
    return { from, to, today: snap.today, subcontractors, unscheduled, alerts: alertsFor(snap.items, snap.today), canWrite: permissions.can(user, "terrain.write") };
  }

  // ---------- Saisie ----------
  async function setLot(user, projectId, lotId, body, ip) {
    permissions.require(user, "terrain.write", "Seuls le chargé de projet et le patron modifient le planning.");
    const { data, projects } = await loadState();
    const project = projects.find((item) => item.id === projectId);
    if (!project) throw httpError(404, "Chantier introuvable.");
    const lot = lotsOf(project).find((item) => item.id === lotId);
    if (!lot) throw httpError(404, "Lot introuvable sur ce chantier.");
    const schedule = await scheduleRows();
    const current = schedule.get(`${project.id}\u0000${lot.id}`) || null;
    const startsOn = body?.startsOn !== undefined ? checkDate(body.startsOn, "Date de début") : current?.startsOn;
    const endsOn = body?.endsOn !== undefined ? checkDate(body.endsOn, "Date de fin") : current?.endsOn;
    if (!startsOn || !endsOn) throw httpError(400, "Indiquez la date de début et la date de fin.");
    if (endsOn < startsOn) throw httpError(400, "La date de fin précède la date de début.");
    if (daysBetween(startsOn, endsOn) > 730) throw httpError(400, "Un lot dure deux ans au plus.");
    if (body?.status !== undefined && !["proposed", "confirmed"].includes(body.status)) throw httpError(400, "Statut : proposé ou confirmé.");
    const datesChanged = !current || current.startsOn !== startsOn || current.endsOn !== endsOn;
    // Nouvelles dates = à reconfirmer avec le ST, sauf confirmation donnée en même temps.
    const status = body?.status || (datesChanged ? "proposed" : current.status);
    if (!datesChanged && status === current.status) throw httpError(409, "Rien n'a changé.");
    const reason = text(body?.reason, 300) || null;
    const delta = current && body?.shiftFollowing ? daysBetween(current.startsOn, startsOn) : 0;
    const overlay = await latestProgress(db, project.id);
    const following = delta
      ? lotsOf(project)
        .filter((other) => other.id !== lot.id)
        .map((other) => ({ lot: other, entry: schedule.get(`${project.id}\u0000${other.id}`) }))
        .filter(({ lot: other, entry }) => {
          if (!entry || entry.startsOn <= current.startsOn) return false;
          const progress = overlay.get(`${project.id}\u0000${other.id}`)?.percent ?? (Number(other.progress) || 0);
          return progress < 100;
        })
      : [];
    const quoteId = (item) => (UUID.test(String(item.novaQuoteId || "")) ? item.novaQuoteId : null);

    await db.tx(async (tx) => {
      const write = async (target, previous, next, nextStatus, why) => {
        await tx.query(
          `INSERT INTO site_schedule (project_id, lot_id, lot_name, quote_id, starts_on, ends_on, status, confirmed_by, confirmed_at, updated_by, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $8, now())
           ON CONFLICT (project_id, lot_id) DO UPDATE SET lot_name = EXCLUDED.lot_name, quote_id = EXCLUDED.quote_id, starts_on = EXCLUDED.starts_on,
             ends_on = EXCLUDED.ends_on, status = EXCLUDED.status, confirmed_by = EXCLUDED.confirmed_by, confirmed_at = EXCLUDED.confirmed_at,
             updated_by = EXCLUDED.updated_by, updated_at = now()`,
          [project.id, target.id, target.name || "Lot", quoteId(target), next.startsOn, next.endsOn, nextStatus, nextStatus === "confirmed" ? user.id : null, nextStatus === "confirmed" ? new Date().toISOString() : null],
        );
        await tx.query(
          `INSERT INTO site_schedule_history (project_id, lot_id, lot_name, starts_on, ends_on, previous_starts_on, previous_ends_on, status, reason, created_by)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
          [project.id, target.id, target.name || "Lot", next.startsOn, next.endsOn, previous?.startsOn || null, previous?.endsOn || null, nextStatus, why, user.id],
        );
      };
      await write(lot, current, { startsOn, endsOn }, status, reason);
      for (const { lot: other, entry } of following) {
        await write(other, entry, { startsOn: addDays(entry.startsOn, delta), endsOn: addDays(entry.endsOn, delta) }, "proposed", `Décalé de ${delta > 0 ? "+" : ""}${delta} j avec ${lot.name || "le lot précédent"}`);
      }
    });
    await auth.audit({
      user, action: "planning.update", entity: "project", entityId: project.id,
      details: { lot: lot.name, from: current ? { startsOn: current.startsOn, endsOn: current.endsOn, status: current.status } : null, to: { startsOn, endsOn, status }, shifted: following.length, delta },
      ip,
    });

    // ST à prévenir : ceux dont les dates ont bougé (pas d'envoi automatique tant que la messagerie n'est pas branchée).
    const resolve = await stResolver(data);
    const changed = [...(datesChanged ? [lot] : []), ...following.map((item) => item.lot)];
    const fresh = await scheduleRows();
    const notify = new Map();
    for (const target of changed) {
      const st = resolve(target);
      if (!st) continue;
      if (!notify.has(st.key)) notify.set(st.key, { subcontractor: st.name, phone: st.phone, email: st.email, lots: [] });
      const entry = fresh.get(`${project.id}\u0000${target.id}`);
      notify.get(st.key).lots.push({ name: target.name || "Lot", startsOn: entry.startsOn, endsOn: entry.endsOn });
    }
    const contracts = await syncContracts(project, fresh, resolve, { user, ip });
    return {
      ok: true,
      shifted: following.map(({ lot: other }) => other.name || "Lot"),
      notify: [...notify.values()],
      contracts,
      planning: await projectPlanning(user, project.id),
    };
  }

  // ---------- Accueil du bureau (cahier Nova Prod : « Tableau de bord, colonnes %, retard, prochaine facture ») ----------
  // Par chantier : lots en retard sur le planning, fin prévue, part des lots planifiés et PV de réception signé
  // (qui rend le solde exigible). Lecture seule.
  async function pilotage(user) {
    permissions.require(user, "terrain.read");
    const snap = await snapshot();
    const receptions = await receptionStatus(db, snap.projects.map((project) => project.id));
    const rows = new Map(snap.projects.map((project) => [project.id, { projectId: project.id, lots: 0, scheduled: 0, done: 0, plannedEnd: null, late: [] }]));
    for (const item of snap.items) {
      const row = rows.get(item.project.id);
      if (!row) continue;
      row.lots += 1;
      if (item.phase === "done") row.done += 1;
      if (item.entry) {
        row.scheduled += 1;
        if (!row.plannedEnd || item.entry.endsOn > row.plannedEnd) row.plannedEnd = item.entry.endsOn;
      }
      if (item.phase === "late") {
        row.late.push({ lotName: item.lot.name || "Lot", endsOn: item.entry.endsOn, days: daysBetween(item.entry.endsOn, snap.today), progress: item.progress, subcontractor: item.st?.name || "" });
      }
    }
    return {
      today: snap.today,
      projects: [...rows.values()].map((row) => {
        const reception = receptions.get(row.projectId);
        const late = row.late.sort((a, b) => b.days - a.days);
        return { ...row, late, lateDays: late[0]?.days || 0, receivedOn: reception?.receivedOn || null, openReserves: reception?.openTotal || 0 };
      }),
    };
  }

  async function handle({ request, response, pathname, method, user, ip, url }) {
    if (pathname === "/api/planning/pilotage" && method === "GET") return sendJson(response, await pilotage(user)), true;
    if (pathname === "/api/planning" && method === "GET") {
      const params = url?.searchParams || new URL(request.url, "http://localhost").searchParams;
      return sendJson(response, await overview(user, { from: params.get("from"), to: params.get("to") })), true;
    }
    const match = pathname.match(/^\/api\/terrain\/chantiers\/([^/]+)\/(?:planning|lots\/([^/]+)\/planning)$/);
    if (!match) return false;
    const projectId = decodeURIComponent(match[1]);
    if (!match[2] && method === "GET") return sendJson(response, await projectPlanning(user, projectId)), true;
    if (match[2] && method === "PUT") return sendJson(response, await setLot(user, projectId, decodeURIComponent(match[2]), await readJsonBody(request, 64 * 1024), ip)), true;
    return false;
  }

  // ---------- Relances (lib/reminders.js) ----------
  // Dates proposées à un ST et pas encore confirmées, pour un début dans les `days` prochains jours.
  async function unconfirmedSoon(today, days) {
    const snap = await snapshot();
    return snap.items
      .filter((item) => item.entry && item.entry.status === "proposed" && item.st && item.phase !== "done"
        && item.entry.startsOn >= today && daysBetween(today, item.entry.startsOn) <= days)
      .map((item) => ({
        projectId: item.project.id, projectName: item.project.name || "Chantier", address: item.project.address || "",
        lotId: item.lot.id, lotName: item.lot.name || "Lot", startsOn: item.entry.startsOn, endsOn: item.entry.endsOn,
        daysLeft: daysBetween(today, item.entry.startsOn), st: { key: item.st.key, name: item.st.name, email: item.st.email || "" },
      }));
  }

  // Annuaire des ST par clé (st:<uuid> ou legacy:<id>, comme sur les réserves) et noms des chantiers, archivés compris.
  async function stDirectory() {
    const { data } = await stateStore.get();
    const legacy = new Map((Array.isArray(data?.subcontractors) ? data.subcontractors : []).filter((st) => st && st.id).map((st) => [st.id, st]));
    const byKey = new Map();
    for (const record of legacy.values()) byKey.set(`legacy:${record.id}`, { key: `legacy:${record.id}`, name: record.companyName || record.name || "Sous-traitant", email: record.email || "" });
    for (const row of await db.query("SELECT id, legacy_id, name, email FROM subcontractors")) {
      const record = legacy.get(row.legacy_id) || legacy.get(`nova-st-${row.id}`);
      byKey.set(`st:${row.id}`, { key: `st:${row.id}`, name: row.name, email: row.email || record?.email || "" });
    }
    const projects = new Map((Array.isArray(data?.projects) ? data.projects : []).filter((project) => project && project.id).map((project) => [project.id, project]));
    return { st: (key) => byKey.get(key) || null, project: (id) => projects.get(id) || null };
  }

  return { handle, projectPlanning, overview, pilotage, setLot, stResolver, unconfirmedSoon, stDirectory };
}

// À la création d'un contrat ST : dates du planning de ses lots, s'il y en a (appelé dans la transaction).
async function plannedWindowInTx(tx, quoteId, lotNames) {
  if (!quoteId || !Array.isArray(lotNames) || !lotNames.length) return null;
  const names = new Set(lotNames.map(bareLotName));
  const rows = (await tx.query("SELECT lot_name, starts_on, ends_on FROM site_schedule WHERE quote_id = $1", [quoteId])).filter((row) => names.has(bareLotName(row.lot_name)));
  if (!rows.length) return null;
  return {
    startsOn: rows.map((row) => isoDate(row.starts_on)).sort()[0],
    endsOn: rows.map((row) => isoDate(row.ends_on)).sort().at(-1),
  };
}

module.exports = { createPlanning, plannedWindowInTx, PHASES, phaseOf, parisToday };
