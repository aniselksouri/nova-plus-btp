"use strict";

// iPaidThat : pré-comptabilité de l'entreprise (factures d'achat et de vente, rapprochement bancaire).
// Nova ne fait que LIRE iPaidThat. Le seul appel qui n'est pas un GET est l'échange de la clé contre un jeton
// d'accès (authentification) ; rien n'est jamais créé, modifié ni supprimé chez iPaidThat.
// Les factures sont recopiées dans ipaidthat_documents (une facture disparue est marquée, jamais effacée).
// Le rattachement d'une facture à un chantier est une décision humaine : Nova propose, le bureau valide.
// Le « payé » vient d'iPaidThat (reste à payer à zéro, banque rapprochée ou marqué payé) : tant que la banque
// n'est pas reliée chez iPaidThat, Nova ne peut pas savoir ce qui est encaissé.
// Réglages : IPAIDTHAT_API_KEY (clé d'organisation, jamais affichée), IPAIDTHAT_BASE_URL (tests).

const permissions = require("./permissions");
const { httpError } = require("./security");

const BASE_URL = "https://app.ipaidthat.io";
const PAGE = 100;
const MAX_PAGES = 200; // 20 000 factures : garde-fou contre une pagination qui ne finit pas
const MAX_DETAILS = 300; // fiches détaillées relues par synchronisation, le reste suit à la suivante
const TICK_MS = 30 * 60 * 1000;
const MIN_MANUAL_GAP_MS = 60 * 1000;

const round2 = (value) => Math.round((Number(value) || 0) * 100) / 100;
const text = (value, max = 300) => String(value ?? "").trim().slice(0, max);
const isoDay = (value) => {
  const iso = typeof value === "string" ? value.slice(0, 10) : value instanceof Date ? value.toISOString().slice(0, 10) : "";
  return /^\d{4}-\d{2}-\d{2}$/.test(iso) ? iso : null;
};
const parisToday = (date = new Date()) => date.toLocaleDateString("sv-SE", { timeZone: "Europe/Paris" });
const norm = (value) => String(value || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
const LEGAL = /\b(sarl|sas|sasu|eurl|sa|sci|ets|entreprise|societe|ste|et fils|batiment|btp)\b/g;
const core = (value) => norm(value).replace(LEGAL, " ").replace(/\s+/g, " ").trim();
// Deux noms désignent le même tiers : égaux, ou l'un contient l'autre (au moins 4 lettres), formes sociales ôtées.
function sameName(a, b) {
  const x = core(a);
  const y = core(b);
  if (!x || !y) return false;
  if (x === y) return true;
  const [short, long] = x.length <= y.length ? [x, y] : [y, x];
  return short.length >= 4 && ` ${long} `.includes(` ${short} `);
}

const KIND = { Debit: "achat", Credit: "vente" };
const STATUS_GROUP = {
  TO_TREAT: "À traiter",
  TO_APPROVE: "À approuver",
  TO_ASSOCIATE: "À rapprocher",
  TO_PAY: "À payer",
  VALIDATED: "Validée",
  CANCELLED: "Annulée",
  REJECTED: "Rejetée",
  DELETED: "Supprimée",
};
const VOID_GROUPS = new Set(["CANCELLED", "REJECTED", "DELETED"]);

// ---------- Client HTTP (lecture seule) ----------
function createClient({ key, baseUrl = BASE_URL, fetchImpl, timeoutMs = 30000, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)) }) {
  let access = null;
  let accessUntil = 0;

  async function request(url, init) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await fetchImpl(url, { ...init, signal: controller.signal, redirect: "manual" });
    } catch (error) {
      throw new Error(error.name === "AbortError" ? "iPaidThat ne répond pas (délai dépassé)." : "iPaidThat injoignable.");
    } finally {
      clearTimeout(timer);
    }
  }

  async function token(force = false) {
    if (!force && access && Date.now() < accessUntil) return access;
    const response = await request(`${baseUrl}/api/jwt/auth/token/refresh/`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ refresh: key }),
    });
    if (!response.ok) throw new Error(response.status === 401 || response.status === 400 ? "iPaidThat refuse la clé : elle est peut-être expirée ou révoquée." : `iPaidThat a répondu ${response.status} à l'authentification.`);
    const body = await response.json().catch(() => ({}));
    if (!body.access) throw new Error("iPaidThat n'a pas renvoyé de jeton d'accès.");
    access = body.access;
    const until = body.access_expires_at ? Date.parse(body.access_expires_at) : NaN;
    accessUntil = Number.isFinite(until) ? until - 60 * 1000 : Date.now() + 4 * 60 * 1000;
    return access;
  }

  // Seule lecture possible : GET. Aucune autre méthode n'est exposée.
  async function get(path, params = {}) {
    const url = new URL(`${baseUrl}${path.endsWith("/") ? path : `${path}/`}`);
    for (const [name, value] of Object.entries(params)) if (value !== undefined && value !== null && value !== "") url.searchParams.set(name, String(value));
    let refreshed = false;
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const response = await request(url, { method: "GET", headers: { authorization: `Bearer ${await token()}`, accept: "application/json" } });
      if (response.status === 401 && !refreshed) {
        refreshed = true;
        await token(true);
        continue;
      }
      if (response.status === 429 && attempt < 3) {
        const wait = Number(response.headers?.get?.("retry-after"));
        await sleep(Math.min(20000, Number.isFinite(wait) && wait > 0 ? wait * 1000 : 2000 * 2 ** attempt));
        continue;
      }
      if (!response.ok) throw new Error(`iPaidThat a répondu ${response.status} sur ${url.pathname}.`);
      return response.json();
    }
    throw new Error(`iPaidThat ne répond plus sur ${url.pathname}.`);
  }

  return { get };
}

// ---------- Lecture d'une facture iPaidThat ----------
function bankInfo(list) {
  const items = Array.isArray(list) ? list : [];
  let date = null;
  for (const item of items) {
    if (!item || typeof item !== "object") continue;
    for (const field of ["date", "value_date", "transaction_date", "booking_date", "operation_date"]) {
      const iso = isoDay(item[field]) || isoDay(item.transaction?.[field]);
      if (iso && (!date || iso > date)) date = iso;
    }
  }
  return { count: items.length, date };
}

function fromList(entry) {
  return {
    ipt_id: Number(entry.id),
    kind: KIND[entry.type] || text(entry.type, 20) || "autre",
    label: text(entry.label),
    invoice_number: text(entry.invoice_number, 120),
    provider_id: entry.provider && typeof entry.provider === "object" ? Number(entry.provider.id) || null : Number(entry.provider) || null,
    provider_name: text(entry.provider_computed_name || entry.provider?.name || entry.suggestion_name, 200),
    doc_date: isoDay(entry.date),
    due_date: isoDay(entry.duedate),
    total: round2(entry.total),
    amount_to_pay: round2(entry.amount_to_pay),
    currency: text(entry.currency?.code || entry.currency || "EUR", 8) || "EUR",
    status: text(entry.status, 40),
    status_group: text(entry.status_group, 40),
    status_label: entry.status === "PAID" ? "Payée" : STATUS_GROUP[entry.status_group] || text(entry.status_description, 80),
    is_deleted: Boolean(entry.is_deleted),
  };
}

function listHash(row) {
  return JSON.stringify([row.kind, row.label, row.invoice_number, row.provider_id, row.provider_name, row.doc_date, row.due_date, row.total, row.amount_to_pay, row.status, row.status_group, row.is_deleted]);
}

function fromDetail(detail) {
  const bank = bankInfo(detail.associated_bank_transactions);
  const tags = (Array.isArray(detail.tags) ? detail.tags : []).map((tag) => text(typeof tag === "object" ? tag?.name : tag, 80)).filter(Boolean);
  const category = detail.category && typeof detail.category === "object" ? text(detail.category.name || detail.category.accounting_name, 120) : "";
  return {
    vat: detail.vat === null || detail.vat === undefined || detail.vat === "" ? null : round2(detail.vat),
    category,
    tags,
    bank_count: bank.count,
    bank_date: bank.date,
    paid_without_bank: Boolean(detail.is_marked_as_paid_without_bank),
  };
}

// Montant réglé : total moins reste à payer (statut « PAID » = tout réglé). Une facture annulée ne compte pas.
function paidAmount(row) {
  if (VOID_GROUPS.has(row.status_group) || row.is_deleted) return 0;
  const total = Math.abs(round2(row.total));
  if (row.status === "PAID") return total;
  return round2(Math.min(total, Math.max(0, total - Math.abs(round2(row.amount_to_pay)))));
}

// ---------- Service ----------
function createIpaidthat({ db, auth, stateStore, env = process.env, fetchImpl = globalThis.fetch, readJsonBody, sendJson, now = () => new Date(), logger = console, sleep }) {
  const key = text(env.IPAIDTHAT_API_KEY, 4000);
  const configured = Boolean(key);
  const client = configured ? createClient({ key, baseUrl: text(env.IPAIDTHAT_BASE_URL, 300) || BASE_URL, fetchImpl, sleep }) : null;
  let running = null;

  async function sync({ trigger = "auto", user = null } = {}) {
    if (!configured) return { ok: false, status: "off" };
    if (running) return running;
    running = (async () => {
      const [log] = await db.query("INSERT INTO ipaidthat_syncs (trigger, user_id) VALUES ($1, $2) RETURNING id", [trigger, user?.id || null]);
      const counts = { listed: 0, added: 0, updated: 0, details: 0, detailsLeft: 0, gone: 0, newlyPaid: 0 };
      try {
        const listed = [];
        let complete = false;
        for (let page = 0; page < MAX_PAGES; page += 1) {
          const body = await client.get("/api/v5/entries/", { limit: PAGE, offset: page * PAGE, ordering: "-creation_date,-id" });
          const results = Array.isArray(body?.results) ? body.results : [];
          listed.push(...results);
          if (!body?.next || !results.length) {
            complete = true;
            break;
          }
        }
        counts.listed = listed.length;
        const previous = new Map((await db.query("SELECT * FROM ipaidthat_documents")).map((row) => [Number(row.ipt_id), row]));
        const anyHistory = (await db.query("SELECT 1 FROM ipaidthat_syncs WHERE ok IS TRUE LIMIT 1")).length > 0;
        const today = parisToday(now());
        const seen = [];
        for (const entry of listed) {
          const row = fromList(entry);
          if (!Number.isFinite(row.ipt_id) || row.ipt_id <= 0) continue;
          seen.push(row.ipt_id);
          const prev = previous.get(row.ipt_id) || null;
          const hash = listHash(row);
          let detail = prev ? { vat: prev.vat === null ? null : Number(prev.vat), category: prev.category, tags: prev.tags || [], bank_count: prev.bank_count, bank_date: isoDay(prev.bank_date), paid_without_bank: prev.paid_without_bank } : { vat: null, category: "", tags: [], bank_count: 0, bank_date: null, paid_without_bank: false };
          let storedHash = prev?.list_hash || "";
          let detailAt = prev?.detail_at || null;
          const stale = !prev || prev.list_hash !== hash || !prev.detail_at;
          if (stale && counts.details < MAX_DETAILS) {
            detail = fromDetail(await client.get(`/api/v5/entries/${row.ipt_id}/`));
            counts.details += 1;
            storedHash = hash;
            detailAt = now();
          } else if (stale) {
            counts.detailsLeft += 1;
          }
          const paid = paidAmount(row);
          const prevPaid = prev ? Number(prev.paid_amount) : 0;
          let paidOn = prev ? isoDay(prev.paid_on) : null;
          if (paid <= 0) paidOn = null;
          else if (paid > prevPaid + 0.004) {
            // Date du règlement : celle de la banque si iPaidThat la donne ; sinon le jour où Nova l'a vu passer,
            // sauf à la toute première synchronisation (date réelle inconnue, laissée vide).
            paidOn = detail.bank_date || (prev || anyHistory ? today : null);
            counts.newlyPaid += 1;
          }
          await db.query(
            `INSERT INTO ipaidthat_documents (ipt_id, kind, label, invoice_number, provider_id, provider_name, doc_date, due_date, total, vat, amount_to_pay,
               currency, status, status_group, status_label, category, tags, bank_count, bank_date, paid_without_bank, is_deleted, paid_amount, paid_on,
               list_hash, detail_at, synced_at, gone_at)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17::jsonb,$18,$19,$20,$21,$22,$23,$24,$25, now(), NULL)
             ON CONFLICT (ipt_id) DO UPDATE SET kind = EXCLUDED.kind, label = EXCLUDED.label, invoice_number = EXCLUDED.invoice_number,
               provider_id = EXCLUDED.provider_id, provider_name = EXCLUDED.provider_name, doc_date = EXCLUDED.doc_date, due_date = EXCLUDED.due_date,
               total = EXCLUDED.total, vat = EXCLUDED.vat, amount_to_pay = EXCLUDED.amount_to_pay, currency = EXCLUDED.currency, status = EXCLUDED.status,
               status_group = EXCLUDED.status_group, status_label = EXCLUDED.status_label, category = EXCLUDED.category, tags = EXCLUDED.tags,
               bank_count = EXCLUDED.bank_count, bank_date = EXCLUDED.bank_date, paid_without_bank = EXCLUDED.paid_without_bank, is_deleted = EXCLUDED.is_deleted,
               paid_amount = EXCLUDED.paid_amount, paid_on = EXCLUDED.paid_on, list_hash = EXCLUDED.list_hash, detail_at = EXCLUDED.detail_at,
               synced_at = now(), gone_at = NULL`,
            [row.ipt_id, row.kind, row.label, row.invoice_number, row.provider_id, row.provider_name, row.doc_date, row.due_date, row.total, detail.vat, row.amount_to_pay,
              row.currency, row.status, row.status_group, row.status_label, detail.category, JSON.stringify(detail.tags), detail.bank_count, detail.bank_date, detail.paid_without_bank, row.is_deleted, paid, paidOn,
              storedHash, detailAt],
          );
          counts[prev ? "updated" : "added"] += 1;
        }
        // Factures absentes de la liste : marquées, jamais effacées. Liste incomplète ou anormalement courte
        // (moins de la moitié de ce que Nova connaît) : on ne marque rien, par prudence.
        const known = [...previous.values()].filter((row) => !row.gone_at).length;
        if (complete && seen.length >= known / 2) {
          const gone = await db.query("UPDATE ipaidthat_documents SET gone_at = now() WHERE gone_at IS NULL AND NOT (ipt_id = ANY($1::bigint[])) RETURNING ipt_id", [seen]);
          counts.gone = gone.length;
        } else if (known) {
          counts.goneSkipped = true;
        }
        await db.query("UPDATE ipaidthat_syncs SET finished_at = now(), ok = TRUE, counts = $2::jsonb WHERE id = $1", [log.id, JSON.stringify(counts)]);
        return { ok: true, counts };
      } catch (error) {
        await db.query("UPDATE ipaidthat_syncs SET finished_at = now(), ok = FALSE, error = $2, counts = $3::jsonb WHERE id = $1", [log.id, text(error.message, 300), JSON.stringify(counts)]);
        logger.error("[ipaidthat] synchronisation impossible :", error.message);
        return { ok: false, error: text(error.message, 300), counts };
      }
    })();
    try {
      return await running;
    } finally {
      running = null;
    }
  }

  function schedule() {
    if (!configured) return () => {};
    const tick = () => sync({ trigger: "auto" }).then((r) => { if (r.ok && (r.counts.added || r.counts.newlyPaid)) logger.log(`[ipaidthat] ${r.counts.added} nouvelle(s) facture(s), ${r.counts.newlyPaid} règlement(s).`); }).catch(() => {});
    const first = setTimeout(tick, 2 * 60 * 1000);
    const timer = setInterval(tick, TICK_MS);
    first.unref?.();
    timer.unref?.();
    return () => { clearTimeout(first); clearInterval(timer); };
  }

  async function projects() {
    if (!stateStore) return [];
    const { data } = await stateStore.get();
    return (data.projects || []).filter((p) => p && p.id).map((p) => ({ id: p.id, name: text(p.name, 120) || "Chantier", client: text(p.client, 120), archived: Boolean(p.archived) }));
  }

  // Propositions de chantier : jamais appliquées seules, le bureau valide d'un clic.
  function suggest(doc, ctx) {
    if (doc.kind === "achat" && doc.invoiceNumber) {
      const ref = norm(doc.invoiceNumber);
      const hits = ctx.stInvoices.filter((inv) => norm(inv.ref) === ref && (!doc.provider || sameName(inv.st_name, doc.provider)));
      if (hits.length === 1) return { projectId: hits[0].project_id, stInvoiceId: Number(hits[0].id), reason: `Facture ST n° ${hits[0].ref} saisie sur ce chantier` };
    }
    const live = ctx.projects.filter((p) => !p.archived);
    for (const tag of doc.tags || []) {
      const t = core(tag);
      if (t.length < 3) continue;
      const hits = live.filter((p) => core(p.name) === t || sameName(p.name, tag));
      if (hits.length === 1) return { projectId: hits[0].id, reason: `Étiquette « ${tag} » dans iPaidThat` };
    }
    if (doc.kind === "vente" && doc.provider) {
      const hits = live.filter((p) => p.client && sameName(p.client, doc.provider));
      if (hits.length === 1) return { projectId: hits[0].id, reason: "Même client que le chantier" };
    }
    if (doc.kind === "achat" && doc.provider) {
      const st = ctx.stProjects.filter((row) => sameName(row.st_name, doc.provider));
      const ids = [...new Set(st.map((row) => row.project_id))].filter((id) => live.some((p) => p.id === id));
      if (ids.length === 1) return { projectId: ids[0], reason: "Seul chantier de ce sous-traitant" };
    }
    return null;
  }

  async function overview(user) {
    permissions.require(user, "payments.read");
    const [lastSync] = await db.query("SELECT started_at, finished_at, ok, error, counts, trigger FROM ipaidthat_syncs ORDER BY id DESC LIMIT 1");
    const [lastOk] = await db.query("SELECT finished_at FROM ipaidthat_syncs WHERE ok IS TRUE ORDER BY id DESC LIMIT 1");
    const rows = await db.query(
      `SELECT d.*, l.id AS link_id, l.project_id, l.st_invoice_id, l.source AS link_source, l.created_at AS linked_at, u.display_name AS linked_by
         FROM ipaidthat_documents d
         LEFT JOIN ipaidthat_links l ON l.ipt_id = d.ipt_id AND l.removed_at IS NULL
         LEFT JOIN users u ON u.id = l.created_by
        WHERE d.gone_at IS NULL OR l.id IS NOT NULL
        ORDER BY d.doc_date DESC NULLS LAST, d.ipt_id DESC`,
    );
    const allProjects = await projects();
    const byId = new Map(allProjects.map((p) => [p.id, p]));
    const stInvoices = await db.query(
      `SELECT i.id, i.project_id, i.ref, i.amount, i.invoice_on, s.name AS st_name FROM site_st_invoices i JOIN subcontractors s ON s.id = i.subcontractor_id
        WHERE i.cancelled_at IS NULL AND i.ref <> ''`,
    );
    const stProjects = await db.query(
      `SELECT DISTINCT q.project_id, s.name AS st_name FROM site_st_quotes q JOIN subcontractors s ON s.id = q.subcontractor_id WHERE q.removed_at IS NULL
       UNION SELECT DISTINCT i.project_id, s.name FROM site_st_invoices i JOIN subcontractors s ON s.id = i.subcontractor_id WHERE i.cancelled_at IS NULL`,
    );
    const ctx = { projects: allProjects, stInvoices, stProjects };
    const today = parisToday(now());
    const month = today.slice(0, 7);
    const totals = { toPay: 0, toPayLate: 0, toPayCount: 0, toCollect: 0, toCollectLate: 0, toCollectCount: 0, collectedMonth: 0, paidMonth: 0, bankLinked: 0, unlinked: 0, purchases: 0, sales: 0 };
    const documents = rows.map((row) => {
      const kind = row.kind;
      const toPay = round2(row.amount_to_pay);
      const voided = VOID_GROUPS.has(row.status_group) || row.is_deleted;
      const late = !voided && toPay > 0 && row.due_date && isoDay(row.due_date) < today;
      const paidOn = isoDay(row.paid_on);
      if (!row.gone_at && !voided) {
        if (kind === "achat") {
          totals.purchases += 1;
          if (toPay > 0) { totals.toPay += toPay; totals.toPayCount += 1; if (late) totals.toPayLate += toPay; }
          if (paidOn && paidOn.slice(0, 7) === month) totals.paidMonth += Number(row.paid_amount);
        } else if (kind === "vente") {
          totals.sales += 1;
          if (toPay > 0) { totals.toCollect += toPay; totals.toCollectCount += 1; if (late) totals.toCollectLate += toPay; }
          if (paidOn && paidOn.slice(0, 7) === month) totals.collectedMonth += Number(row.paid_amount);
        }
        if (row.bank_count > 0) totals.bankLinked += 1;
        if (!row.project_id) totals.unlinked += 1;
      }
      const doc = {
        id: Number(row.ipt_id),
        kind,
        label: row.label,
        provider: row.provider_name,
        invoiceNumber: row.invoice_number,
        date: isoDay(row.doc_date),
        dueDate: isoDay(row.due_date),
        total: round2(row.total),
        vat: row.vat === null ? null : round2(row.vat),
        toPay,
        paidAmount: round2(row.paid_amount),
        paidOn,
        paid: !voided && round2(row.paid_amount) > 0 && toPay <= 0,
        late: Boolean(late),
        voided,
        status: row.status_label || row.status,
        bank: row.bank_count > 0,
        paidWithoutBank: row.paid_without_bank,
        category: row.category,
        tags: row.tags || [],
        gone: Boolean(row.gone_at),
        link: row.link_id ? { projectId: row.project_id, projectName: byId.get(row.project_id)?.name || "Chantier introuvable", stInvoiceId: row.st_invoice_id ? Number(row.st_invoice_id) : null, by: row.linked_by || "", at: row.linked_at, source: row.link_source } : null,
      };
      if (!doc.link && !doc.gone && !voided) {
        const s = suggest(doc, ctx);
        if (s) doc.suggestion = { ...s, projectName: byId.get(s.projectId)?.name || "Chantier" };
      }
      return doc;
    });
    for (const name of ["toPay", "toPayLate", "toCollect", "toCollectLate", "collectedMonth", "paidMonth"]) totals[name] = round2(totals[name]);
    return {
      configured,
      lastSync: lastSync ? { at: lastSync.finished_at || lastSync.started_at, ok: lastSync.ok, error: lastSync.error || null, counts: lastSync.counts || {}, running: lastSync.ok === null } : null,
      lastOkAt: lastOk?.finished_at || null,
      totals,
      documents,
      projects: allProjects.filter((p) => !p.archived).map((p) => ({ id: p.id, name: p.name, client: p.client })),
      stInvoices: stInvoices.map((inv) => ({ id: Number(inv.id), projectId: inv.project_id, ref: inv.ref, st: inv.st_name, amount: round2(inv.amount) })),
      canLink: permissions.can(user, "payments.record"),
      canSync: configured && permissions.can(user, "payments.record"),
    };
  }

  async function link(user, iptId, input, ip) {
    permissions.require(user, "payments.record");
    const [doc] = await db.query("SELECT ipt_id, kind, label, provider_name FROM ipaidthat_documents WHERE ipt_id = $1", [iptId]);
    if (!doc) throw httpError(404, "Facture iPaidThat introuvable.");
    const projectId = text(input?.projectId, 120);
    const project = (await projects()).find((p) => p.id === projectId);
    if (!project) throw httpError(400, "Choisissez un chantier.");
    let stInvoiceId = null;
    if (input?.stInvoiceId) {
      stInvoiceId = Number(input.stInvoiceId);
      const [inv] = await db.query("SELECT id FROM site_st_invoices WHERE id = $1 AND project_id = $2 AND cancelled_at IS NULL", [stInvoiceId, projectId]);
      if (!inv) throw httpError(400, "Cette facture ST n'est pas sur ce chantier.");
    }
    const source = input?.source === "suggestion" ? "suggestion" : "manuel";
    const row = await db.tx(async (tx) => {
      const [current] = await tx.query("SELECT id, project_id, st_invoice_id FROM ipaidthat_links WHERE ipt_id = $1 AND removed_at IS NULL FOR UPDATE", [iptId]);
      if (current && current.project_id === projectId && Number(current.st_invoice_id || 0) === Number(stInvoiceId || 0)) return current;
      if (current) await tx.query("UPDATE ipaidthat_links SET removed_at = now(), removed_by = $2, remove_reason = $3 WHERE id = $1", [current.id, user.id, "Rattachée à un autre chantier"]);
      const [created] = await tx.query("INSERT INTO ipaidthat_links (ipt_id, project_id, st_invoice_id, source, created_by) VALUES ($1, $2, $3, $4, $5) RETURNING id, project_id, st_invoice_id", [iptId, projectId, stInvoiceId, source, user.id]);
      return created;
    });
    await auth.audit({ user, action: "ipaidthat.link", entity: "ipaidthat_document", entityId: String(iptId), details: { projectId, stInvoiceId, source }, ip });
    return { ok: true, link: { id: Number(row.id), projectId: row.project_id, stInvoiceId: row.st_invoice_id ? Number(row.st_invoice_id) : null } };
  }

  async function unlink(user, iptId, input, ip) {
    permissions.require(user, "payments.record");
    const reason = text(input?.reason, 300);
    if (!reason) throw httpError(400, "Indiquez le motif.");
    const rows = await db.query("UPDATE ipaidthat_links SET removed_at = now(), removed_by = $2, remove_reason = $3 WHERE ipt_id = $1 AND removed_at IS NULL RETURNING id, project_id", [iptId, user.id, reason]);
    if (!rows.length) throw httpError(404, "Cette facture n'est rattachée à aucun chantier.");
    await auth.audit({ user, action: "ipaidthat.unlink", entity: "ipaidthat_document", entityId: String(iptId), details: { projectId: rows[0].project_id, reason }, ip });
    return { ok: true };
  }

  async function manualSync(user, ip) {
    permissions.require(user, "payments.record");
    if (!configured) throw httpError(409, "iPaidThat n'est pas branché : la clé n'est pas posée sur le serveur.");
    const [last] = await db.query("SELECT finished_at FROM ipaidthat_syncs WHERE trigger = 'manuel' AND finished_at IS NOT NULL ORDER BY id DESC LIMIT 1");
    if (last && now() - new Date(last.finished_at) < MIN_MANUAL_GAP_MS) throw httpError(429, "Synchronisation faite il y a moins d'une minute.");
    const result = await sync({ trigger: "manuel", user });
    await auth.audit({ user, action: "ipaidthat.sync", entity: "ipaidthat", entityId: "", details: { ok: result.ok, counts: result.counts }, ip });
    if (!result.ok) throw httpError(502, result.error || "Synchronisation impossible.");
    return result;
  }

  async function handle({ request, response, pathname, method, user, ip }) {
    if (!pathname.startsWith("/api/ipaidthat")) return false;
    if (!user) throw httpError(401, "Connexion requise.");
    if (pathname === "/api/ipaidthat" && method === "GET") return sendJson(response, await overview(user)), true;
    if (pathname === "/api/ipaidthat/synchroniser" && method === "POST") return sendJson(response, await manualSync(user, ip)), true;
    const match = pathname.match(/^\/api\/ipaidthat\/factures\/(\d{1,15})\/(chantier|detacher)$/);
    if (match && method === "POST") {
      const body = await readJsonBody(request, 16 * 1024);
      return sendJson(response, match[2] === "chantier" ? await link(user, Number(match[1]), body, ip) : await unlink(user, Number(match[1]), body, ip)), true;
    }
    throw httpError(404, "Route iPaidThat inconnue.");
  }

  return { configured, sync, schedule, overview, link, unlink, handle };
}

// CA encaissé (objectifs du CRM) : règlements des factures de vente vus dans iPaidThat sur la période, HT.
// null tant qu'aucune synchronisation n'a réussi (iPaidThat non branché).
async function collectedBetween(db, start, end) {
  const [ok] = await db.query("SELECT 1 AS ok FROM ipaidthat_syncs WHERE ok IS TRUE LIMIT 1");
  if (!ok) return null;
  const from = parisToday(new Date(start));
  const to = parisToday(new Date(end));
  const rows = await db.query("SELECT paid_amount, total, vat FROM ipaidthat_documents WHERE kind = 'vente' AND gone_at IS NULL AND paid_on >= $1 AND paid_on < $2", [from, to]);
  return round2(rows.reduce((sum, row) => {
    const total = Number(row.total);
    const paid = Number(row.paid_amount);
    const ht = row.vat !== null && total ? paid * ((total - Number(row.vat)) / total) : paid;
    return sum + ht;
  }, 0));
}

module.exports = { createIpaidthat, createClient, collectedBetween, sameName, paidAmount, fromList, fromDetail };
