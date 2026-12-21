"use strict";

// Devis et factures des sous-traitants, chantier par chantier (retour HSM du 17/12/2026, Hans : « un onglet pour
// les devis des sous-traitants et un deuxième avec leurs factures au fur et à mesure, voir ce qui a été payé, ce
// qui doit être payé, et une notif à Otar à chaque nouvelle facture ou demande de paiement »).
// Réponses d'Anis du 17/12 :
//   - le chargé de projet, le secrétariat et la comptabilité saisissent (le patron aussi) ;
//   - l'échéancier reste celui de l'entreprise (30/30/30/10 par défaut), figé sur chaque devis ST à la saisie ;
//   - un e-mail au patron à chaque facture ou demande de paiement ;
//   - le devis du ST est comparé au « Prix ST max » des lots qu'il couvre (même calcul que la fiche chantier).
// Circuit d'une facture : reçue → bon à payer (le patron) → payée (patron, secrétariat ou comptabilité).
// Montants HT (sous-traitance du bâtiment : autoliquidation de la TVA).
// Rien ne s'efface : un devis se retire avec un motif, une facture s'annule avec un motif, tout est audité.
// Le suivi du bureau (app_state) n'est jamais écrit : les lots et leur ST sont seulement lus.

const crypto = require("crypto");
const permissions = require("./permissions");
const { RULES } = permissions;
const { httpError } = require("./security");
const { latestProgress, lotPercent, lotsOf } = require("./terrain");
const { isEmail } = require("./messaging");

const ISO = /^\d{4}-\d{2}-\d{2}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const KINDS = { invoice: "Facture", request: "Demande de paiement" };
const round2 = (value) => Math.round((Number(value) || 0) * 100) / 100;
const text = (value, max) => String(value ?? "").trim().slice(0, max);
const isoDate = (value) => (value ? (value instanceof Date ? value.toISOString() : String(value)).slice(0, 10) : null);
const parisToday = (date = new Date()) => date.toLocaleDateString("sv-SE", { timeZone: "Europe/Paris" });
const addDays = (iso, days) => {
  const date = new Date(`${iso}T12:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
};
const euros = (value) => `${new Intl.NumberFormat("fr-FR", { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(round2(value)).replace(/ | /g, " ")} €`;
const frDate = (iso) => (iso ? `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}` : "");
const entityUuid = (seed) => {
  const hex = crypto.createHash("sha256").update(String(seed)).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
};

function amountOf(value, label = "Montant HT") {
  const amount = Number(String(value ?? "").replace(/[\s  €]/g, "").replace(",", "."));
  if (!Number.isFinite(amount) || amount <= 0 || amount > 10000000) throw httpError(400, `${label} invalide.`);
  return round2(amount);
}

function dateOf(value, label, { required = true, today = null } = {}) {
  const iso = isoDate(value);
  if (!iso) {
    if (required) throw httpError(400, `${label} manquante.`);
    return null;
  }
  if (!ISO.test(iso) || Number.isNaN(Date.parse(`${iso}T00:00:00Z`))) throw httpError(400, `${label} invalide.`);
  if (today && iso > today) throw httpError(400, `${label} ne peut pas être dans le futur.`);
  return iso;
}

// « Prix ST max » d'un lot : même règle que la fiche chantier (app.js, stBudgetFor). Devis signé dans Nova :
// budget figé à la signature ; devis importé en PDF : vente HT − marge visée − matériaux − commission − autres frais.
function lotBudget(lot, settings) {
  if (lot.stBudget !== undefined && lot.stBudget !== null && lot.stBudget !== "") return round2(lot.stBudget);
  const sale = Number(lot.sale || 0);
  if (!(sale > 0)) return null;
  const target = Number(lot.targetMargin || settings?.targetMargin || 0);
  const rate = lot.commercialRate !== undefined ? Number(lot.commercialRate || 0) : (Number(lot.commercial || 0) / sale) * 100;
  return round2(sale * (1 - target / 100) - Number(lot.material || 0) - sale * (rate / 100) - Number(lot.other || 0));
}

// Tranches d'un devis : montant de chaque échéance, la dernière reçoit l'arrondi pour tomber juste.
function tranches(amount, schedule) {
  const steps = Array.isArray(schedule) ? schedule : [];
  let left = round2(amount);
  return steps.map((step, index) => {
    const value = index === steps.length - 1 ? left : round2((amount * Number(step.percent || 0)) / 100);
    left = round2(left - value);
    return { index, label: text(step.label, 60) || `Échéance ${index + 1}`, percent: Number(step.percent || 0), expected: value };
  });
}

function createStBilling({ db, auth, stateStore, fileStore, company, messaging, planning, env = {}, readJsonBody, sendJson, now = () => new Date(), logger = console }) {
  const today = () => parisToday(now());
  const emailsOn = () => messaging && messaging.mode !== "off"
    && String(env.NOVA_MESSAGE_EMAILS || "").toLowerCase() !== "off"
    && String(env.NOVA_ST_INVOICE_EMAILS || "").toLowerCase() !== "off";

  async function stateData() {
    const { data } = await stateStore.get();
    return data || {};
  }
  const projectsOf = (data) => (Array.isArray(data.projects) ? data.projects : []).filter((project) => project && project.id);

  async function findProject(projectId) {
    const data = await stateData();
    const project = projectsOf(data).find((item) => item.id === projectId);
    if (!project) throw httpError(404, "Chantier introuvable.");
    return { data, project };
  }

  async function storeFile(file, name, ctx) {
    if (!file?.dataUrl) return null;
    const stored = await fileStore.store({ name: text(file.name, 160) || name, type: file.type, dataUrl: file.dataUrl }, ctx);
    return stored.url.split("/").pop();
  }

  async function subcontractor(id) {
    if (!UUID.test(String(id || ""))) throw httpError(400, "Choisissez le sous-traitant.");
    const [row] = await db.query("SELECT id, name FROM subcontractors WHERE id = $1", [id]);
    if (!row) throw httpError(400, "Sous-traitant introuvable.");
    return row;
  }

  // ---------- Lecture ----------
  async function rows(projectId = null) {
    const where = projectId ? "WHERE x.project_id = $1" : "";
    const params = projectId ? [projectId] : [];
    const quotes = await db.query(
      `SELECT x.*, s.name AS st_name, c.display_name AS created_by_name
         FROM site_st_quotes x JOIN subcontractors s ON s.id = x.subcontractor_id LEFT JOIN users c ON c.id = x.created_by
         ${where} ORDER BY x.id`,
      params,
    );
    const invoices = await db.query(
      `SELECT x.*, s.name AS st_name, c.display_name AS created_by_name, a.display_name AS approved_by_name, p.display_name AS paid_by_name, k.display_name AS cancelled_by_name
         FROM site_st_invoices x JOIN subcontractors s ON s.id = x.subcontractor_id
         LEFT JOIN users c ON c.id = x.created_by LEFT JOIN users a ON a.id = x.approved_by
         LEFT JOIN users p ON p.id = x.paid_by LEFT JOIN users k ON k.id = x.cancelled_by
         ${where} ORDER BY x.invoice_on, x.id`,
      params,
    );
    return { quotes, invoices };
  }

  const statusOf = (row) => (row.cancelled_at ? "cancelled" : row.paid_on ? "paid" : row.approved_at ? "approved" : "received");

  function invoiceView(row, quoteById, todayIso) {
    const quote = row.quote_id ? quoteById.get(String(row.quote_id)) : null;
    const step = quote && row.step_index !== null && row.step_index !== undefined ? quote.tranches[Number(row.step_index)] : null;
    const amount = round2(row.amount);
    const status = statusOf(row);
    const dueOn = isoDate(row.due_on);
    return {
      id: Number(row.id), kind: row.kind, kindLabel: KINDS[row.kind] || "Facture", ref: row.ref || "", invoiceOn: isoDate(row.invoice_on), dueOn, amount,
      subcontractorId: row.subcontractor_id, subcontractorName: row.st_name,
      quoteId: quote ? quote.id : null, quoteRef: quote ? quote.ref || `Devis du ${frDate(quote.quoteOn) || "—"}` : null,
      stepIndex: step ? step.index : null, stepLabel: step ? `${step.label} · ${String(step.percent).replace(".", ",")} %` : null,
      expected: step ? step.expected : null, gap: step ? round2(amount - step.expected) : null,
      status, late: (status === "received" || status === "approved") && Boolean(dueOn) && dueOn < todayIso,
      fileUrl: row.file_key ? `/uploads/${row.file_key}` : null, note: row.note || "",
      createdByName: row.created_by_name || "", createdAt: row.created_at, notified: Boolean(row.notified_at),
      approvedAt: row.approved_at, approvedByName: row.approved_by_name || "", paidOn: isoDate(row.paid_on), paidByName: row.paid_by_name || (row.paid_source === "ipaidthat" ? "iPaidThat (banque)" : ""), paidSource: row.paid_source || null,
      cancelledAt: row.cancelled_at, cancelledByName: row.cancelled_by_name || "", cancelReason: row.cancel_reason || "",
    };
  }

  // Vue d'un chantier : un groupe par sous-traitant (ses devis, ses factures, ses totaux, ses alertes).
  function buildProject(project, data, { quotes, invoices }, overlay, resolve, user) {
    const canBudget = permissions.can(user, "quotes.st_budget");
    const todayIso = today();
    const lots = lotsOf(project);
    const lotById = new Map(lots.map((lot) => [lot.id, lot]));
    const settings = data.settings || {};

    const quoteById = new Map();
    const quoteViews = quotes.map((row) => {
      const amount = round2(row.amount);
      const ids = Array.isArray(row.lot_ids) ? row.lot_ids : [];
      const names = Array.isArray(row.lot_names) ? row.lot_names : [];
      const covered = ids.map((id, index) => ({ id, lot: lotById.get(id), name: lotById.get(id)?.name || names[index] || "Lot supprimé" }));
      const live = covered.filter((entry) => entry.lot);
      const budgets = live.map((entry) => lotBudget(entry.lot, settings)).filter((value) => value !== null);
      const weights = live.map((entry) => Math.max(0, Number(entry.lot.sale) || 0));
      const weight = weights.reduce((sum, value) => sum + value, 0);
      const progress = live.length
        ? Math.round((weight > 0
          ? live.reduce((sum, entry, index) => sum + lotPercent(project, entry.lot, overlay) * weights[index], 0) / weight
          : live.reduce((sum, entry) => sum + lotPercent(project, entry.lot, overlay), 0) / live.length) * 10) / 10
        : null;
      const view = {
        id: Number(row.id), subcontractorId: row.subcontractor_id, subcontractorName: row.st_name, ref: row.ref || "", quoteOn: isoDate(row.quote_on), amount,
        lots: covered.map((entry) => ({ id: entry.id, name: entry.name, missing: !entry.lot })), progress,
        budget: canBudget && budgets.length ? round2(budgets.reduce((sum, value) => sum + value, 0)) : null,
        tranches: tranches(amount, row.schedule), fileUrl: row.file_key ? `/uploads/${row.file_key}` : null, note: row.note || "",
        createdByName: row.created_by_name || "", createdAt: row.created_at, updatedAt: row.updated_at,
        removed: Boolean(row.removed_at), removedAt: row.removed_at, removeReason: row.remove_reason || "",
      };
      quoteById.set(String(row.id), view);
      return view;
    });

    const invoiceViews = invoices.map((row) => invoiceView(row, quoteById, todayIso));
    const liveInvoices = invoiceViews.filter((item) => item.status !== "cancelled");

    // Tranches : ce qui a été facturé et payé sur chacune.
    for (const quote of quoteViews) {
      const own = liveInvoices.filter((item) => item.quoteId === quote.id);
      quote.invoiced = round2(own.reduce((sum, item) => sum + item.amount, 0));
      quote.paid = round2(own.filter((item) => item.status === "paid").reduce((sum, item) => sum + item.amount, 0));
      quote.invoicedRate = quote.amount ? Math.round((quote.invoiced / quote.amount) * 1000) / 10 : 0;
      for (const step of quote.tranches) {
        const onStep = own.filter((item) => item.stepIndex === step.index);
        step.invoiced = round2(onStep.reduce((sum, item) => sum + item.amount, 0));
        step.paid = round2(onStep.filter((item) => item.status === "paid").reduce((sum, item) => sum + item.amount, 0));
        step.state = !onStep.length ? "todo" : onStep.every((item) => item.status === "paid") ? "paid" : "invoiced";
      }
      const next = quote.tranches.find((step) => step.state === "todo");
      quote.nextStep = next ? next.index : null;
      const alerts = [];
      if (!quote.removed) {
        if (quote.budget !== null && quote.amount > quote.budget + 0.005) alerts.push({ level: "warning", message: `Devis au-dessus du Prix ST max (${euros(quote.budget)}) : +${euros(quote.amount - quote.budget)}` });
        if (quote.invoiced > quote.amount + 0.005) alerts.push({ level: "danger", message: `Facturé au-delà du devis : +${euros(quote.invoiced - quote.amount)}` });
        if (quote.progress !== null && quote.invoicedRate > quote.progress + 0.5) alerts.push({ level: "warning", message: `Facturé ${String(quote.invoicedRate).replace(".", ",")} % pour un avancement de ${String(quote.progress).replace(".", ",")} %` });
        if (quote.lots.some((lot) => lot.missing)) alerts.push({ level: "info", message: "Un lot de ce devis n'existe plus dans le chantier (renommé, fusionné ou supprimé)." });
      }
      quote.alerts = alerts;
    }

    // Un groupe par ST : les lots où il est choisi dans le suivi, ses devis, ses factures.
    const groups = new Map();
    const groupOf = (id, name) => {
      if (!groups.has(id)) groups.set(id, { subcontractorId: id, subcontractorName: name, lots: [], quotes: [], invoices: [] });
      return groups.get(id);
    };
    for (const lot of lots) {
      const st = resolve(lot);
      if (st?.id) groupOf(st.id, st.name).lots.push({ id: lot.id, name: lot.name, budget: canBudget ? lotBudget(lot, settings) : null });
    }
    for (const quote of quoteViews) groupOf(quote.subcontractorId, quote.subcontractorName).quotes.push(quote);
    for (const invoice of invoiceViews) groupOf(invoice.subcontractorId, invoice.subcontractorName).invoices.push(invoice);
    const list = [...groups.values()].map((group) => {
      const liveQuotes = group.quotes.filter((quote) => !quote.removed);
      const live = group.invoices.filter((item) => item.status !== "cancelled");
      const quoted = round2(liveQuotes.reduce((sum, quote) => sum + quote.amount, 0));
      const invoiced = round2(live.reduce((sum, item) => sum + item.amount, 0));
      const paid = round2(live.filter((item) => item.status === "paid").reduce((sum, item) => sum + item.amount, 0));
      const budgets = liveQuotes.map((quote) => quote.budget).filter((value) => value !== null);
      return {
        ...group,
        totals: {
          quoted, invoiced, paid, toPay: round2(invoiced - paid), toInvoice: round2(Math.max(0, quoted - invoiced)),
          budget: canBudget && budgets.length ? round2(budgets.reduce((sum, value) => sum + value, 0)) : null,
          // Prix ST max des lots où ce ST est choisi dans le suivi (repère avant même la saisie du devis).
          lotsBudget: canBudget && group.lots.some((lot) => lot.budget !== null) ? round2(group.lots.reduce((sum, lot) => sum + (lot.budget || 0), 0)) : null,
          awaiting: live.filter((item) => item.status === "received").length,
          approved: live.filter((item) => item.status === "approved").length,
          late: live.filter((item) => item.late).length,
        },
      };
    }).sort((a, b) => (b.quotes.length + b.invoices.length > 0) - (a.quotes.length + a.invoices.length > 0) || a.subcontractorName.localeCompare(b.subcontractorName, "fr"));

    const sum = (key) => round2(list.reduce((acc, group) => acc + group.totals[key], 0));
    return {
      project: { id: project.id, name: project.name || "Chantier", client: project.client || "", address: project.address || "", archived: Boolean(project.archived) },
      groups: list,
      invoices: invoiceViews,
      totals: {
        quoted: sum("quoted"), invoiced: sum("invoiced"), paid: sum("paid"), toPay: sum("toPay"), toInvoice: sum("toInvoice"),
        awaiting: list.reduce((acc, group) => acc + group.totals.awaiting, 0), late: list.reduce((acc, group) => acc + group.totals.late, 0),
        quotes: quoteViews.filter((quote) => !quote.removed).length, invoices: liveInvoices.length,
      },
    };
  }

  function rights(user) {
    return {
      canWrite: permissions.can(user, "st_billing.write"),
      canApprove: permissions.can(user, "st_billing.approve"),
      canPay: permissions.can(user, "st_billing.pay"),
      canSeeBudget: permissions.can(user, "quotes.st_budget"),
    };
  }

  async function projectView(user, projectId) {
    permissions.require(user, "st_billing.read");
    const { data, project } = await findProject(projectId);
    const [records, overlay, resolve, subcontractors, profile] = await Promise.all([
      rows(projectId), latestProgress(db, projectId), planning.stResolver(data),
      db.query("SELECT id, name FROM subcontractors WHERE active = true ORDER BY name"), company.get(),
    ]);
    const view = buildProject(project, data, records, overlay, resolve, user);
    return {
      today: today(), ...rights(user), ...view,
      lots: lotsOf(project).map((lot) => ({ id: lot.id, name: lot.name, subcontractorId: resolve(lot)?.id || null })),
      subcontractors: subcontractors.map((row) => ({ id: row.id, name: row.name })),
      schedule: (profile.billing?.invoiceSchedule || []).map((step) => ({ label: step.label, percent: Number(step.percent) })),
      paymentTermsDays: Number(profile.billing?.paymentTermsDays ?? 30),
    };
  }

  // Tous les chantiers : totaux par chantier et file « à traiter » (à valider par le patron, puis à payer).
  async function overview(user) {
    permissions.require(user, "st_billing.read");
    const data = await stateData();
    const [records, overlay, resolve] = await Promise.all([rows(), latestProgress(db), planning.stResolver(data)]);
    const byProject = new Map();
    const bucket = (id) => {
      if (!byProject.has(id)) byProject.set(id, { quotes: [], invoices: [] });
      return byProject.get(id);
    };
    records.quotes.forEach((row) => bucket(row.project_id).quotes.push(row));
    records.invoices.forEach((row) => bucket(row.project_id).invoices.push(row));
    const projects = [];
    const queue = [];
    for (const project of projectsOf(data)) {
      const own = byProject.get(project.id) || { quotes: [], invoices: [] };
      if (project.archived && !own.quotes.length && !own.invoices.length) continue;
      const view = buildProject(project, data, own, overlay, resolve, user);
      const stOnLots = view.groups.filter((group) => group.lots.length).length;
      projects.push({ ...view.project, totals: view.totals, subcontractors: view.groups.filter((group) => group.quotes.length || group.invoices.length).length, stOnLots });
      for (const invoice of view.invoices) if (invoice.status === "received" || invoice.status === "approved") queue.push({ ...invoice, projectId: project.id, projectName: view.project.name });
    }
    projects.sort((a, b) => (b.totals.awaiting - a.totals.awaiting) || ((b.totals.quotes + b.totals.invoices > 0) - (a.totals.quotes + a.totals.invoices > 0)) || ((b.stOnLots > 0) - (a.stOnLots > 0)) || a.name.localeCompare(b.name, "fr"));
    queue.sort((a, b) => (a.status === "received" ? 0 : 1) - (b.status === "received" ? 0 : 1) || String(a.dueOn).localeCompare(String(b.dueOn)) || a.id - b.id);
    const sum = (key) => round2(projects.reduce((acc, item) => acc + item.totals[key], 0));
    return {
      today: today(), ...rights(user), projects, queue,
      totals: {
        quoted: sum("quoted"), invoiced: sum("invoiced"), paid: sum("paid"), toPay: sum("toPay"),
        awaiting: queue.filter((item) => item.status === "received").length,
        approved: round2(queue.filter((item) => item.status === "approved").reduce((acc, item) => acc + item.amount, 0)),
        late: queue.filter((item) => item.late).length,
      },
    };
  }

  async function awaitingCount(user) {
    permissions.require(user, "st_billing.read");
    const [row] = await db.query("SELECT count(*)::int AS n FROM site_st_invoices WHERE cancelled_at IS NULL AND paid_on IS NULL AND approved_at IS NULL");
    return { count: row.n };
  }

  // ---------- Devis des sous-traitants ----------
  function lotSelection(project, value) {
    const wanted = [...new Set((Array.isArray(value) ? value : []).map(String))].slice(0, 60);
    const byId = new Map(lotsOf(project).map((lot) => [String(lot.id), lot]));
    const unknown = wanted.filter((id) => !byId.has(id));
    if (unknown.length) throw httpError(400, "Un des lots choisis n'existe plus : rechargez la page.");
    return { ids: wanted, names: wanted.map((id) => text(byId.get(id).name, 160)) };
  }

  async function createQuote(user, projectId, input, ctx) {
    permissions.require(user, "st_billing.write");
    const { project } = await findProject(projectId);
    const st = await subcontractor(input.subcontractorId);
    const lots = lotSelection(project, input.lotIds);
    const amount = amountOf(input.amount);
    const quoteOn = dateOf(input.quoteOn, "Date du devis", { required: false, today: today() });
    const profile = await company.get();
    const schedule = (profile.billing?.invoiceSchedule || []).map((step) => ({ label: text(step.label, 60), percent: Number(step.percent) }));
    const fileKey = await storeFile(input.file, `devis-${st.name}.pdf`, ctx);
    const [row] = await db.query(
      `INSERT INTO site_st_quotes (project_id, subcontractor_id, lot_ids, lot_names, ref, quote_on, amount, schedule, file_key, note, created_by)
       VALUES ($1, $2, $3::jsonb, $4::jsonb, $5, $6, $7, $8::jsonb, $9, $10, $11) RETURNING id`,
      [project.id, st.id, JSON.stringify(lots.ids), JSON.stringify(lots.names), text(input.ref, 60), quoteOn, amount, JSON.stringify(schedule), fileKey, text(input.note, 500), user.id],
    );
    await auth.audit({ user, action: "st_billing.quote.create", entity: "site_st_quote", entityId: String(row.id), details: { projectId: project.id, subcontractor: st.name, amount, lots: lots.names }, ip: ctx.ip });
    return { id: Number(row.id), ...(await projectView(user, project.id)) };
  }

  async function liveQuote(id) {
    const [row] = await db.query("SELECT * FROM site_st_quotes WHERE id = $1", [id]);
    if (!row) throw httpError(404, "Devis introuvable.");
    if (row.removed_at) throw httpError(409, "Ce devis a été retiré.");
    return row;
  }

  async function updateQuote(user, id, input, ctx) {
    permissions.require(user, "st_billing.write");
    const row = await liveQuote(id);
    const { project } = await findProject(row.project_id);
    const changes = {};
    const next = { lot_ids: row.lot_ids, lot_names: row.lot_names, ref: row.ref, quote_on: isoDate(row.quote_on), amount: round2(row.amount), note: row.note, file_key: row.file_key };
    if (input.lotIds !== undefined) {
      const lots = lotSelection(project, input.lotIds);
      next.lot_ids = lots.ids;
      next.lot_names = lots.names;
    }
    if (input.ref !== undefined) next.ref = text(input.ref, 60);
    if (input.quoteOn !== undefined) next.quote_on = dateOf(input.quoteOn, "Date du devis", { required: false, today: today() });
    if (input.amount !== undefined) next.amount = amountOf(input.amount);
    if (input.note !== undefined) next.note = text(input.note, 500);
    if (input.file?.dataUrl) next.file_key = await storeFile(input.file, "devis-st.pdf", ctx);
    for (const key of ["ref", "quote_on", "amount", "note", "file_key"]) if (String(next[key] ?? "") !== String((key === "quote_on" ? isoDate(row[key]) : key === "amount" ? round2(row[key]) : row[key]) ?? "")) changes[key] = { from: key === "amount" ? round2(row[key]) : key === "quote_on" ? isoDate(row[key]) : row[key], to: next[key] };
    if (JSON.stringify(next.lot_ids) !== JSON.stringify(row.lot_ids)) changes.lots = { from: row.lot_names, to: next.lot_names };
    if (!Object.keys(changes).length) throw httpError(409, "Rien n'a changé.");
    await db.query(
      `UPDATE site_st_quotes SET lot_ids = $2::jsonb, lot_names = $3::jsonb, ref = $4, quote_on = $5, amount = $6, note = $7, file_key = $8, updated_by = $9, updated_at = now() WHERE id = $1 AND removed_at IS NULL`,
      [row.id, JSON.stringify(next.lot_ids), JSON.stringify(next.lot_names), next.ref, next.quote_on, next.amount, next.note, next.file_key, user.id],
    );
    await auth.audit({ user, action: "st_billing.quote.update", entity: "site_st_quote", entityId: String(row.id), details: { projectId: row.project_id, changes }, ip: ctx.ip });
    return projectView(user, row.project_id);
  }

  async function removeQuote(user, id, input, ctx) {
    permissions.require(user, "st_billing.write");
    const row = await liveQuote(id);
    const reason = text(input.reason, 300);
    if (!reason) throw httpError(400, "Indiquez pourquoi ce devis est retiré.");
    const [linked] = await db.query("SELECT count(*)::int AS n FROM site_st_invoices WHERE quote_id = $1 AND cancelled_at IS NULL", [row.id]);
    if (linked.n) throw httpError(409, `${linked.n} facture${linked.n > 1 ? "s sont rattachées" : " est rattachée"} à ce devis : annulez-la d'abord ou gardez le devis.`);
    await db.query("UPDATE site_st_quotes SET removed_at = now(), removed_by = $2, remove_reason = $3 WHERE id = $1 AND removed_at IS NULL", [row.id, user.id, reason]);
    await auth.audit({ user, action: "st_billing.quote.remove", entity: "site_st_quote", entityId: String(row.id), details: { projectId: row.project_id, amount: round2(row.amount), reason }, ip: ctx.ip });
    return projectView(user, row.project_id);
  }

  // ---------- Factures et demandes de paiement ----------
  async function createInvoice(user, projectId, input, ctx) {
    permissions.require(user, "st_billing.write");
    const { project } = await findProject(projectId);
    const st = await subcontractor(input.subcontractorId);
    const kind = input.kind === "request" ? "request" : "invoice";
    const ref = text(input.ref, 60);
    if (kind === "invoice" && !ref) throw httpError(400, "Indiquez le numéro de la facture du sous-traitant.");
    const invoiceOn = dateOf(input.invoiceOn, kind === "invoice" ? "Date de la facture" : "Date de la demande", { today: today() });
    const amount = amountOf(input.amount);
    let quote = null;
    let stepIndex = null;
    if (input.quoteId !== undefined && input.quoteId !== null && input.quoteId !== "") {
      const [row] = await db.query("SELECT * FROM site_st_quotes WHERE id = $1 AND project_id = $2 AND removed_at IS NULL", [Number(input.quoteId) || 0, project.id]);
      if (!row) throw httpError(400, "Devis introuvable sur ce chantier.");
      if (row.subcontractor_id !== st.id) throw httpError(400, "Ce devis est celui d'un autre sous-traitant.");
      quote = row;
      if (input.stepIndex !== undefined && input.stepIndex !== null && input.stepIndex !== "") {
        stepIndex = Number(input.stepIndex);
        if (!Number.isInteger(stepIndex) || stepIndex < 0 || stepIndex >= (Array.isArray(row.schedule) ? row.schedule.length : 0)) throw httpError(400, "Échéance invalide.");
      }
    }
    if (ref) {
      const [twin] = await db.query("SELECT id FROM site_st_invoices WHERE subcontractor_id = $1 AND lower(ref) = lower($2) AND kind = $3 AND cancelled_at IS NULL", [st.id, ref, kind]);
      if (twin) throw httpError(409, `${KINDS[kind]} n° ${ref} de ${st.name} déjà enregistrée.`);
    }
    const profile = await company.get();
    const dueOn = addDays(invoiceOn, Math.max(0, Math.min(120, Number(profile.billing?.paymentTermsDays ?? 30))));
    const fileKey = await storeFile(input.file, `${kind === "invoice" ? "facture" : "demande"}-${st.name}.pdf`, ctx);
    const [row] = await db.query(
      `INSERT INTO site_st_invoices (project_id, subcontractor_id, quote_id, step_index, kind, ref, invoice_on, due_on, amount, file_key, note, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) RETURNING id`,
      [project.id, st.id, quote ? quote.id : null, stepIndex, kind, ref, invoiceOn, dueOn, amount, fileKey, text(input.note, 500), user.id],
    );
    const id = Number(row.id);
    await auth.audit({ user, action: "st_billing.invoice.create", entity: "site_st_invoice", entityId: String(id), details: { projectId: project.id, subcontractor: st.name, kind, ref, amount }, ip: ctx.ip });
    const view = await projectView(user, project.id);
    const notified = await notifyBoss(user, id, ctx.origin).catch((error) => {
      logger.error("[factures ST] e-mail au patron impossible :", error.message);
      return 0;
    });
    return { id, notified, ...view };
  }

  // E-mail au patron (rôles qui donnent le bon à payer), sauf à la personne qui vient de saisir.
  async function notifyBoss(author, invoiceId, origin) {
    if (!emailsOn()) return 0;
    const recipients = await db.query("SELECT id, email, display_name FROM users WHERE active = true AND role = ANY($1::text[]) ORDER BY id", [RULES["st_billing.approve"] || []]);
    const targets = recipients.filter((user) => user.id !== author.id && isEmail(user.email));
    if (!targets.length) return 0;
    const [row] = await db.query("SELECT project_id FROM site_st_invoices WHERE id = $1", [invoiceId]);
    const data = await stateData();
    const project = projectsOf(data).find((item) => item.id === row.project_id);
    if (!project) return 0;
    const [records, overlay, resolve] = await Promise.all([rows(project.id), latestProgress(db, project.id), planning.stResolver(data)]);
    const view = buildProject(project, data, records, overlay, resolve, { role: "admin" });
    const invoice = view.invoices.find((item) => item.id === invoiceId);
    const group = view.groups.find((item) => item.subcontractorId === invoice.subcontractorId);
    const quote = invoice.quoteId ? group.quotes.find((item) => item.id === invoice.quoteId) : null;
    const what = invoice.kind === "request" ? "une demande de paiement" : `la facture n° ${invoice.ref}`;
    const lines = [
      "Bonjour,",
      `${author.display_name || "Quelqu'un"} vient d'enregistrer ${what} de ${invoice.subcontractorName} pour le chantier ${view.project.name}.`,
      `Montant : ${euros(invoice.amount)} HT, du ${frDate(invoice.invoiceOn)}, à payer avant le ${frDate(invoice.dueOn)}.`,
      invoice.stepLabel ? `Échéance du devis : ${invoice.stepLabel}, prévue à ${euros(invoice.expected)} HT${Math.abs(invoice.gap) >= 0.01 ? ` (écart ${invoice.gap > 0 ? "+" : "−"}${euros(Math.abs(invoice.gap))})` : ""}.` : "",
      quote ? `Devis du sous-traitant : ${euros(quote.amount)} HT${quote.budget !== null ? ` (Prix ST max ${euros(quote.budget)})` : ""}. Facturé à ce jour : ${euros(quote.invoiced)}, déjà payé : ${euros(quote.paid)}.` : "Aucun devis du sous-traitant n'est rattaché à cette facture.",
      ...(quote?.alerts || []).filter((alert) => alert.level !== "info").map((alert) => `Attention : ${alert.message}.`),
    ];
    const url = origin ? `${origin}/factures-st.html#chantier/${encodeURIComponent(project.id)}/factures` : null;
    let sent = 0;
    for (const target of targets) {
      const result = await messaging.sendEmail({
        to: target.email, toName: target.display_name,
        subject: `Nova+ · ${invoice.kind === "request" ? "Demande de paiement" : "Facture"} de ${invoice.subcontractorName} à valider · ${view.project.name}`,
        title: invoice.kind === "request" ? "Nouvelle demande de paiement d'un sous-traitant" : "Nouvelle facture de sous-traitant",
        paragraphs: lines,
        button: url ? { label: "Voir et donner le bon à payer", url } : null,
        note: "Vous recevez cet e-mail à chaque facture ou demande de paiement de sous-traitant enregistrée dans Nova+.",
        category: "st_invoice", entity: "site_st_invoice", entityId: entityUuid(`nova-st-invoice-${invoiceId}`),
      }, { throwOnError: false }).catch((error) => ({ failed: true, error }));
      if (!result.failed) sent += 1;
    }
    if (sent) await db.query("UPDATE site_st_invoices SET notified_at = now() WHERE id = $1", [invoiceId]);
    return sent;
  }

  async function liveInvoice(id) {
    const [row] = await db.query("SELECT * FROM site_st_invoices WHERE id = $1", [id]);
    if (!row) throw httpError(404, "Facture introuvable.");
    if (row.cancelled_at) throw httpError(409, "Cette facture a été annulée.");
    return row;
  }

  async function approve(user, id, ctx) {
    permissions.require(user, "st_billing.approve", "Seul le patron donne le bon à payer.");
    const row = await liveInvoice(id);
    if (row.paid_on) throw httpError(409, "Facture déjà payée.");
    if (row.approved_at) throw httpError(409, "Bon à payer déjà donné.");
    await db.query("UPDATE site_st_invoices SET approved_at = now(), approved_by = $2 WHERE id = $1 AND approved_at IS NULL AND cancelled_at IS NULL", [row.id, user.id]);
    await auth.audit({ user, action: "st_billing.invoice.approve", entity: "site_st_invoice", entityId: String(row.id), details: { projectId: row.project_id, amount: round2(row.amount), ref: row.ref }, ip: ctx.ip });
    return projectView(user, row.project_id);
  }

  async function pay(user, id, input, ctx) {
    permissions.require(user, "st_billing.pay");
    const row = await liveInvoice(id);
    if (row.paid_on) throw httpError(409, "Facture déjà payée.");
    const boss = permissions.can(user, "st_billing.approve");
    if (!row.approved_at && !boss) throw httpError(409, "Le patron doit d'abord donner le bon à payer.");
    const paidOn = dateOf(input.paidOn || today(), "Date du paiement", { today: today() });
    await db.query(
      `UPDATE site_st_invoices SET paid_on = $2, paid_by = $3, paid_at = now(), approved_at = COALESCE(approved_at, now()), approved_by = COALESCE(approved_by, $3)
        WHERE id = $1 AND paid_on IS NULL AND cancelled_at IS NULL`,
      [row.id, paidOn, user.id],
    );
    await auth.audit({ user, action: "st_billing.invoice.pay", entity: "site_st_invoice", entityId: String(row.id), details: { projectId: row.project_id, amount: round2(row.amount), ref: row.ref, paidOn }, ip: ctx.ip });
    return projectView(user, row.project_id);
  }

  async function cancel(user, id, input, ctx) {
    permissions.require(user, "st_billing.write");
    const row = await liveInvoice(id);
    if (row.paid_on) permissions.require(user, "st_billing.approve", "Facture déjà payée : seul le patron peut l'annuler.");
    const reason = text(input.reason, 300);
    if (!reason) throw httpError(400, "Indiquez le motif de l'annulation.");
    await db.query("UPDATE site_st_invoices SET cancelled_at = now(), cancelled_by = $2, cancel_reason = $3 WHERE id = $1 AND cancelled_at IS NULL", [row.id, user.id, reason]);
    await auth.audit({ user, action: "st_billing.invoice.cancel", entity: "site_st_invoice", entityId: String(row.id), details: { projectId: row.project_id, amount: round2(row.amount), ref: row.ref, wasPaid: Boolean(row.paid_on), reason }, ip: ctx.ip });
    return projectView(user, row.project_id);
  }

  // ---------- Routes ----------
  async function handle({ request, response, pathname, method, user, ip, origin }) {
    if (!pathname.startsWith("/api/factures-st")) return false;
    if (!user) throw httpError(401, "Connexion requise.");
    const ctx = { user, ip, origin };
    const body = async () => readJsonBody(request, 40 * 1024 * 1024);
    if (pathname === "/api/factures-st" && method === "GET") return sendJson(response, await overview(user)), true;
    if (pathname === "/api/factures-st/a-valider" && method === "GET") return sendJson(response, await awaitingCount(user)), true;
    let match = pathname.match(/^\/api\/factures-st\/chantiers\/([^/]+)(?:\/(devis|factures))?$/);
    if (match) {
      const projectId = decodeURIComponent(match[1]);
      if (!match[2] && method === "GET") return sendJson(response, await projectView(user, projectId)), true;
      if (match[2] === "devis" && method === "POST") return sendJson(response, await createQuote(user, projectId, await body(), ctx), 201), true;
      if (match[2] === "factures" && method === "POST") return sendJson(response, await createInvoice(user, projectId, await body(), ctx), 201), true;
    }
    match = pathname.match(/^\/api\/factures-st\/devis\/(\d+)\/(modifier|retirer)$/);
    if (match && method === "POST") {
      const id = Number(match[1]);
      if (match[2] === "modifier") return sendJson(response, await updateQuote(user, id, await body(), ctx)), true;
      return sendJson(response, await removeQuote(user, id, await body(), ctx)), true;
    }
    match = pathname.match(/^\/api\/factures-st\/factures\/(\d+)\/(valider|payer|annuler)$/);
    if (match && method === "POST") {
      const id = Number(match[1]);
      if (match[2] === "valider") return sendJson(response, await approve(user, id, ctx)), true;
      if (match[2] === "payer") return sendJson(response, await pay(user, id, await body(), ctx)), true;
      return sendJson(response, await cancel(user, id, await body(), ctx)), true;
    }
    throw httpError(404, "Route introuvable.");
  }

  return { handle, overview, projectView, awaitingCount, notifyBoss };
}

module.exports = { createStBilling, lotBudget, tranches };
