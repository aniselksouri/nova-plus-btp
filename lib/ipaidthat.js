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
const { toCsv } = require("./csv");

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
function createIpaidthat({ db, auth, stateStore, payments = null, env = process.env, fetchImpl = globalThis.fetch, readJsonBody, sendJson, now = () => new Date(), logger = console, sleep }) {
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
        const applied = await applyPaid();
        counts.stInvoicesPaid = applied.stInvoices;
        counts.clientStepsPaid = applied.clientSteps;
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
    return (data.projects || []).filter((p) => p && p.id).map((p) => ({
      id: p.id,
      name: text(p.name, 120) || "Chantier",
      client: text(p.client, 120),
      archived: Boolean(p.archived),
      sale: round2((p.lots || []).reduce((sum, lot) => sum + (Number(lot?.sale) || 0), 0)),
      lots: (p.lots || []).filter((lot) => lot && lot.id).map((lot) => ({ id: String(lot.id), name: text(lot.name, 120) || "Lot" })),
      orders: (p.supplyOrders || []).filter((o) => o && o.id).map((o) => ({
        id: String(o.id), label: text(o.label, 160), supplier: text(o.supplier, 120), category: text(o.category, 120),
        price: round2(Number(o.purchasePrice ?? o.finalPrice ?? o.totalHT ?? o.ttc ?? o.unitHT ?? 0)),
      })),
    }));
  }

  // Échéances client des devis signés dans Nova, par chantier (registre des paiements, § 8).
  async function clientSteps() {
    const map = new Map();
    if (!payments) return map;
    let dossiers = [];
    try {
      dossiers = await payments.load();
    } catch (error) {
      logger.error("[ipaidthat] échéances client illisibles :", error.message);
      return map;
    }
    for (const d of dossiers) {
      if (!d.projectId) continue;
      const list = map.get(d.projectId) || [];
      for (const step of d.client || []) list.push({ dossierId: d.dossierId, quoteNumber: d.quoteNumber, key: step.key, label: step.label, amount: round2(step.amount), status: step.status, paidOn: step.paidOn || null });
      map.set(d.projectId, list);
    }
    return map;
  }

  const htOf = (doc) => round2(Number(doc.total) - (doc.vat === null || doc.vat === undefined ? 0 : Number(doc.vat)));
  const fullyPaid = (row) => !(VOID_GROUPS.has(row.status_group) || row.is_deleted) && Number(row.paid_amount) > 0 && Number(row.amount_to_pay) <= 0.004;

  // Effets d'un règlement vu dans iPaidThat (lecture seule chez eux, écriture additive dans Nova) :
  // la facture ST rattachée passe en payée, l'échéance client rattachée est encaissée (ce qui débloque
  // commissions et paiements ST dans le registre). Jamais d'écrasement : seulement ce qui n'est pas encore payé.
  async function applyPaid({ iptId = null } = {}) {
    const done = { stInvoices: 0, clientSteps: 0 };
    const rows = await db.query(
      `SELECT l.id AS link_id, l.ipt_id, l.project_id, l.st_invoice_id, l.dossier_id, l.step_key, d.invoice_number, d.total, d.paid_amount, d.amount_to_pay,
              d.paid_on, d.status_group, d.is_deleted
         FROM ipaidthat_links l JOIN ipaidthat_documents d ON d.ipt_id = l.ipt_id
        WHERE l.removed_at IS NULL AND d.gone_at IS NULL AND (l.st_invoice_id IS NOT NULL OR l.step_key IS NOT NULL) ${iptId ? "AND l.ipt_id = $1" : ""}`,
      iptId ? [iptId] : [],
    );
    const today = parisToday(now());
    let steps = null;
    for (const row of rows) {
      if (!fullyPaid(row)) continue;
      const paidOn = isoDay(row.paid_on) && isoDay(row.paid_on) <= today ? isoDay(row.paid_on) : today;
      if (row.st_invoice_id) {
        const updated = await db.query(
          "UPDATE site_st_invoices SET paid_on = $2, paid_at = now(), paid_source = 'ipaidthat' WHERE id = $1 AND paid_on IS NULL AND cancelled_at IS NULL RETURNING id, project_id, amount, ref",
          [row.st_invoice_id, paidOn],
        );
        if (updated.length) {
          done.stInvoices += 1;
          await auth.audit({ user: null, action: "ipaidthat.st_invoice_paid", entity: "site_st_invoice", entityId: String(updated[0].id), details: { projectId: updated[0].project_id, ref: updated[0].ref, amount: round2(updated[0].amount), paidOn, iptId: Number(row.ipt_id) } });
        }
      }
      if (row.step_key && row.dossier_id) {
        steps = steps || await clientSteps();
        const step = (steps.get(row.project_id) || []).find((item) => item.dossierId === row.dossier_id && item.key === row.step_key);
        if (!step || step.status === "paid") continue;
        // Un encaissement iPaidThat annulé à la main dans le registre : décision du bureau, jamais recréé.
        const [undone] = await db.query("SELECT 1 FROM payments WHERE kind = 'client' AND dossier_id = $1 AND step_key = $2 AND source = 'ipaidthat' AND cancelled_at IS NOT NULL LIMIT 1", [row.dossier_id, step.key]);
        if (undone) continue;
        const inserted = await db.query(
          `INSERT INTO payments (kind, dossier_id, quote_id, step_key, label, amount, invoice_ref, paid_on, source)
           VALUES ('client', $1, $2, $3, $4, $5, $6, $7, 'ipaidthat') ON CONFLICT DO NOTHING RETURNING id`,
          [row.dossier_id, step.key.split(":")[0], step.key, step.label, step.amount, text(row.invoice_number, 120), paidOn],
        );
        if (inserted.length) {
          done.clientSteps += 1;
          step.status = "paid";
          await auth.audit({ user: null, action: "ipaidthat.client_step_paid", entity: "dossier", entityId: row.dossier_id, details: { step: step.label, amount: step.amount, paidOn, iptId: Number(row.ipt_id) } });
        }
      }
    }
    return done;
  }

  // Propositions de chantier : jamais appliquées seules, le bureau valide d'un clic.
  function suggest(doc, ctx) {
    let found = null;
    if (doc.kind === "achat" && doc.invoiceNumber) {
      const ref = norm(doc.invoiceNumber);
      const hits = ctx.stInvoices.filter((inv) => norm(inv.ref) === ref && !ctx.takenStInvoices.has(Number(inv.id)) && (!doc.provider || sameName(inv.st_name, doc.provider)));
      if (hits.length === 1) found = { projectId: hits[0].project_id, stInvoiceId: Number(hits[0].id), reason: `Facture ST n° ${hits[0].ref} saisie sur ce chantier` };
    }
    const live = ctx.projects.filter((p) => !p.archived);
    if (!found) {
      for (const tag of doc.tags || []) {
        const t = core(tag);
        if (t.length < 3) continue;
        const hits = live.filter((p) => core(p.name) === t || sameName(p.name, tag));
        if (hits.length === 1) { found = { projectId: hits[0].id, reason: `Étiquette « ${tag} » dans iPaidThat` }; break; }
      }
    }
    if (!found && doc.kind === "vente" && doc.provider) {
      const hits = live.filter((p) => p.client && sameName(p.client, doc.provider));
      if (hits.length === 1) found = { projectId: hits[0].id, reason: "Même client que le chantier" };
    }
    if (!found && doc.kind === "achat" && doc.provider) {
      const st = ctx.stProjects.filter((row) => sameName(row.st_name, doc.provider));
      const ids = [...new Set(st.map((row) => row.project_id))].filter((id) => live.some((p) => p.id === id));
      if (ids.length === 1) found = { projectId: ids[0], reason: "Seul chantier de ce sous-traitant" };
    }
    if (!found) return null;
    // Échéance client au même montant (TTC), encore à encaisser et pas déjà rattachée : la première dans l'ordre
    // de l'échéancier quand plusieurs ont le même montant (acomptes égaux).
    if (doc.kind === "vente") {
      const open = (ctx.steps.get(found.projectId) || []).filter((st) => st.status !== "paid" && !ctx.takenSteps.has(`${st.dossierId}|${st.key}`) && Math.abs(st.amount - doc.total) <= 1);
      if (open.length) Object.assign(found, { dossierId: open[0].dossierId, stepKey: open[0].key, stepLabel: open[0].label });
    }
    // Lot de la facture ST (devis ST rattaché) quand il n'en couvre qu'un.
    if (found.stInvoiceId) {
      const inv = ctx.stInvoices.find((row) => Number(row.id) === found.stInvoiceId);
      const lots = Array.isArray(inv?.lot_names) ? inv.lot_names : [];
      const project = ctx.projects.find((p) => p.id === found.projectId);
      const lot = lots.length === 1 ? project?.lots.find((l) => norm(l.name) === norm(lots[0])) : null;
      if (lot) Object.assign(found, { lotId: lot.id, lotName: lot.name });
    }
    return found;
  }

  // Alertes d'écart : facture iPaidThat comparée à ce que Nova attendait (facture ST HT, commande HT, échéance TTC).
  const eur = (n) => `${Number(n).toLocaleString("fr-FR", { minimumFractionDigits: 2, maximumFractionDigits: 2 }).replace(/\u202f|\u00a0/g, " ")} €`;
  function gapsOf(doc, link, ctx) {
    const gaps = [];
    if (!link) return gaps;
    const ht = htOf(doc);
    if (link.stInvoiceId) {
      const inv = ctx.stInvoices.find((row) => Number(row.id) === link.stInvoiceId);
      if (inv && Math.abs(Number(inv.amount) - ht) > 1) gaps.push({ kind: "st", expected: round2(inv.amount), actual: ht, text: `Facture ST saisie dans Nova : ${eur(inv.amount)} HT, iPaidThat : ${eur(ht)} HT` });
    }
    if (link.orderId) {
      const order = ctx.projects.find((p) => p.id === link.projectId)?.orders.find((o) => o.id === link.orderId);
      if (order && order.price > 0 && Math.abs(order.price - ht) > 1) {
        // Prix d'achat prévu : réservé à ceux qui voient les coûts (comme dans le suivi du bureau).
        gaps.push(ctx.canCosts
          ? { kind: "order", expected: order.price, actual: ht, text: `Commande prévue à ${eur(order.price)} HT, facturée ${eur(ht)} HT` }
          : { kind: "order", expected: null, actual: ht, text: `Facturée ${eur(ht)} HT, différent du prix prévu pour la commande` });
      }
    }
    if (link.stepKey) {
      const step = (ctx.steps.get(link.projectId) || []).find((st) => st.dossierId === link.dossierId && st.key === link.stepKey);
      if (step && Math.abs(step.amount - Number(doc.total)) > 1) gaps.push({ kind: "step", expected: step.amount, actual: round2(doc.total), text: `Échéance « ${step.label} » : ${eur(step.amount)} TTC prévus, facture de ${eur(doc.total)} TTC` });
    }
    return gaps;
  }

  async function context(user = null) {
    const allProjects = await projects();
    const stInvoices = await db.query(
      `SELECT i.id, i.project_id, i.ref, i.amount, i.invoice_on, i.paid_on, i.paid_source, s.name AS st_name, q.lot_names
         FROM site_st_invoices i JOIN subcontractors s ON s.id = i.subcontractor_id LEFT JOIN site_st_quotes q ON q.id = i.quote_id
        WHERE i.cancelled_at IS NULL`,
    );
    const stProjects = await db.query(
      `SELECT DISTINCT q.project_id, s.name AS st_name FROM site_st_quotes q JOIN subcontractors s ON s.id = q.subcontractor_id WHERE q.removed_at IS NULL
       UNION SELECT DISTINCT i.project_id, s.name FROM site_st_invoices i JOIN subcontractors s ON s.id = i.subcontractor_id WHERE i.cancelled_at IS NULL`,
    );
    const steps = await clientSteps();
    const active = await db.query("SELECT st_invoice_id, dossier_id, step_key FROM ipaidthat_links WHERE removed_at IS NULL");
    return {
      canCosts: Boolean(user && permissions.can(user, "quotes.costs")),
      projects: allProjects,
      byId: new Map(allProjects.map((p) => [p.id, p])),
      stInvoices,
      stProjects,
      steps,
      takenStInvoices: new Set(active.filter((l) => l.st_invoice_id).map((l) => Number(l.st_invoice_id))),
      takenSteps: new Set(active.filter((l) => l.step_key).map((l) => `${l.dossier_id}|${l.step_key}`)),
    };
  }

  async function documentsWithLinks() {
    return db.query(
      `SELECT d.*, l.id AS link_id, l.project_id, l.st_invoice_id, l.lot_id, l.lot_name, l.order_id, l.order_label, l.dossier_id, l.step_key,
              l.source AS link_source, l.created_at AS linked_at, u.display_name AS linked_by
         FROM ipaidthat_documents d
         LEFT JOIN ipaidthat_links l ON l.ipt_id = d.ipt_id AND l.removed_at IS NULL
         LEFT JOIN users u ON u.id = l.created_by
        WHERE d.gone_at IS NULL OR l.id IS NOT NULL
        ORDER BY d.doc_date DESC NULLS LAST, d.ipt_id DESC`,
    );
  }

  function docOf(row, ctx, today) {
    const toPay = round2(row.amount_to_pay);
    const voided = VOID_GROUPS.has(row.status_group) || row.is_deleted;
    const late = !voided && toPay > 0 && row.due_date && isoDay(row.due_date) < today;
    const doc = {
      id: Number(row.ipt_id),
      kind: row.kind,
      label: row.label,
      provider: row.provider_name,
      invoiceNumber: row.invoice_number,
      date: isoDay(row.doc_date),
      dueDate: isoDay(row.due_date),
      total: round2(row.total),
      vat: row.vat === null ? null : round2(row.vat),
      ht: htOf(row),
      toPay,
      paidAmount: round2(row.paid_amount),
      paidOn: isoDay(row.paid_on),
      paid: !voided && round2(row.paid_amount) > 0 && toPay <= 0,
      late: Boolean(late),
      voided,
      status: row.status_label || row.status,
      bank: row.bank_count > 0,
      paidWithoutBank: row.paid_without_bank,
      category: row.category,
      tags: row.tags || [],
      gone: Boolean(row.gone_at),
      link: null,
    };
    if (row.link_id) {
      const step = row.step_key ? (ctx.steps.get(row.project_id) || []).find((st) => st.dossierId === row.dossier_id && st.key === row.step_key) : null;
      const inv = row.st_invoice_id ? ctx.stInvoices.find((x) => Number(x.id) === Number(row.st_invoice_id)) : null;
      doc.link = {
        projectId: row.project_id, projectName: ctx.byId.get(row.project_id)?.name || "Chantier introuvable",
        stInvoiceId: row.st_invoice_id ? Number(row.st_invoice_id) : null, stInvoiceRef: inv?.ref || null, stInvoicePaidByIpaidthat: inv?.paid_source === "ipaidthat",
        lotId: row.lot_id || null, lotName: row.lot_name || null, orderId: row.order_id || null, orderLabel: row.order_label || null,
        dossierId: row.dossier_id || null, stepKey: row.step_key || null, stepLabel: step?.label || null, stepPaid: step?.status === "paid",
        by: row.linked_by || "", at: row.linked_at, source: row.link_source,
      };
      doc.gaps = gapsOf(doc, doc.link, ctx);
    }
    return doc;
  }

  // Tableaux de bord : par chantier (ventes, encaissé, achats, marge réelle) et par fournisseur ou ST.
  function summaries(docs, ctx, year = null) {
    const inYear = (d) => !year || String(d.date || "").startsWith(String(year));
    const live = docs.filter((d) => !d.voided && !d.gone && inYear(d));
    const byProject = new Map();
    for (const d of live) {
      if (!d.link) continue;
      const p = ctx.byId.get(d.link.projectId);
      const row = byProject.get(d.link.projectId) || { projectId: d.link.projectId, name: p?.name || "Chantier introuvable", client: p?.client || "", saleHt: p?.sale || 0, salesHt: 0, salesTtc: 0, collected: 0, toCollect: 0, purchasesHt: 0, purchasesTtc: 0, paid: 0, toPay: 0, documents: 0, gaps: 0, lots: new Map() };
      row.documents += 1;
      row.gaps += (d.gaps || []).length;
      if (d.kind === "vente") {
        row.salesHt += d.ht; row.salesTtc += d.total; row.collected += d.paidAmount; row.toCollect += d.toPay;
      } else if (d.kind === "achat") {
        row.purchasesHt += d.ht; row.purchasesTtc += d.total; row.paid += d.paidAmount; row.toPay += d.toPay;
        const lotKey = d.link.lotName || "Sans lot";
        row.lots.set(lotKey, round2((row.lots.get(lotKey) || 0) + d.ht));
      }
      byProject.set(d.link.projectId, row);
    }
    const chantiers = [...byProject.values()].map((row) => {
      const out = { ...row, lots: [...row.lots.entries()].map(([name, ht]) => ({ name, ht })).sort((a, b) => b.ht - a.ht) };
      for (const k of ["salesHt", "salesTtc", "collected", "toCollect", "purchasesHt", "purchasesTtc", "paid", "toPay"]) out[k] = round2(out[k]);
      out.marginHt = round2(out.salesHt - out.purchasesHt);
      out.marginRate = out.salesHt ? round2((out.marginHt / out.salesHt) * 100) : null;
      // Sans aucune dépense rattachée, la « marge » ne veut rien dire : on ne l'affiche pas.
      if (!out.purchasesHt) { out.marginHt = null; out.marginRate = null; }
      return out;
    }).sort((a, b) => b.salesHt - a.salesHt || b.purchasesHt - a.purchasesHt);
    const byProvider = new Map();
    for (const d of live.filter((x) => x.kind === "achat")) {
      const key = core(d.provider) || "?";
      const row = byProvider.get(key) || { name: d.provider || "Tiers inconnu", documents: 0, ht: 0, ttc: 0, paid: 0, toPay: 0, late: 0, chantiers: new Set() };
      row.documents += 1; row.ht += d.ht; row.ttc += d.total; row.paid += d.paidAmount; row.toPay += d.toPay;
      if (d.late) row.late += d.toPay;
      if (d.link) row.chantiers.add(d.link.projectId);
      byProvider.set(key, row);
    }
    const fournisseurs = [...byProvider.values()].map((row) => ({ ...row, chantiers: row.chantiers.size, ht: round2(row.ht), ttc: round2(row.ttc), paid: round2(row.paid), toPay: round2(row.toPay), late: round2(row.late) })).sort((a, b) => b.ht - a.ht);
    return { chantiers, fournisseurs };
  }

  async function overview(user, { year = null } = {}) {
    permissions.require(user, "payments.read");
    const y = /^\d{4}$/.test(String(year || "")) ? String(year) : null;
    const [lastSync] = await db.query("SELECT started_at, finished_at, ok, error, counts, trigger FROM ipaidthat_syncs ORDER BY id DESC LIMIT 1");
    const [lastOk] = await db.query("SELECT finished_at FROM ipaidthat_syncs WHERE ok IS TRUE ORDER BY id DESC LIMIT 1");
    const rows = await documentsWithLinks();
    const ctx = await context(user);
    const today = parisToday(now());
    const month = today.slice(0, 7);
    const totals = { toPay: 0, toPayLate: 0, toPayCount: 0, toCollect: 0, toCollectLate: 0, toCollectCount: 0, collectedMonth: 0, paidMonth: 0, bankLinked: 0, unlinked: 0, purchases: 0, sales: 0, gaps: 0 };
    const documents = rows.map((row) => {
      const doc = docOf(row, ctx, today);
      if (!doc.gone && !doc.voided) {
        if (doc.kind === "achat") {
          totals.purchases += 1;
          if (doc.toPay > 0) { totals.toPay += doc.toPay; totals.toPayCount += 1; if (doc.late) totals.toPayLate += doc.toPay; }
          if (doc.paidOn && doc.paidOn.slice(0, 7) === month) totals.paidMonth += doc.paidAmount;
        } else if (doc.kind === "vente") {
          totals.sales += 1;
          if (doc.toPay > 0) { totals.toCollect += doc.toPay; totals.toCollectCount += 1; if (doc.late) totals.toCollectLate += doc.toPay; }
          if (doc.paidOn && doc.paidOn.slice(0, 7) === month) totals.collectedMonth += doc.paidAmount;
        }
        if (doc.bank) totals.bankLinked += 1;
        if (!doc.link) totals.unlinked += 1;
        totals.gaps += (doc.gaps || []).length;
      }
      if (!doc.link && !doc.gone && !doc.voided) {
        const s = suggest(doc, ctx);
        if (s) doc.suggestion = { ...s, projectName: ctx.byId.get(s.projectId)?.name || "Chantier" };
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
      year: y,
      ...summaries(documents, ctx, y),
      years: [...new Set(documents.map((d) => String(d.date || "").slice(0, 4)).filter(Boolean))].sort().reverse(),
      projects: ctx.projects.filter((p) => !p.archived).map((p) => ({ id: p.id, name: p.name, client: p.client, lots: p.lots, orders: ctx.canCosts ? p.orders : p.orders.map(({ price, ...o }) => o) })),
      stInvoices: ctx.stInvoices.map((inv) => ({ id: Number(inv.id), projectId: inv.project_id, ref: inv.ref, st: inv.st_name, amount: round2(inv.amount), paid: Boolean(inv.paid_on), taken: ctx.takenStInvoices.has(Number(inv.id)) })),
      clientSteps: [...ctx.steps.entries()].flatMap(([projectId, list]) => list.map((st) => ({ ...st, projectId, taken: ctx.takenSteps.has(`${st.dossierId}|${st.key}`) }))),
      canLink: permissions.can(user, "payments.record"),
      canSync: configured && permissions.can(user, "payments.record"),
    };
  }

  async function link(user, iptId, input, ip) {
    permissions.require(user, "payments.record");
    const [doc] = await db.query("SELECT ipt_id, kind FROM ipaidthat_documents WHERE ipt_id = $1", [iptId]);
    if (!doc) throw httpError(404, "Facture iPaidThat introuvable.");
    const projectId = text(input?.projectId, 120);
    const project = (await projects()).find((p) => p.id === projectId);
    if (!project) throw httpError(400, "Choisissez un chantier.");
    let stInvoiceId = null;
    if (input?.stInvoiceId) {
      if (doc.kind !== "achat") throw httpError(400, "Une facture de vente ne se rattache pas à une facture ST.");
      stInvoiceId = Number(input.stInvoiceId);
      const [inv] = await db.query("SELECT id FROM site_st_invoices WHERE id = $1 AND project_id = $2 AND cancelled_at IS NULL", [stInvoiceId, projectId]);
      if (!inv) throw httpError(400, "Cette facture ST n'est pas sur ce chantier.");
      const [taken] = await db.query("SELECT ipt_id FROM ipaidthat_links WHERE st_invoice_id = $1 AND removed_at IS NULL AND ipt_id <> $2", [stInvoiceId, iptId]);
      if (taken) throw httpError(409, "Cette facture ST est déjà rattachée à une autre facture iPaidThat.");
    }
    let lot = null;
    if (input?.lotId) {
      lot = project.lots.find((l) => l.id === String(input.lotId));
      if (!lot) throw httpError(400, "Ce lot n'est pas sur ce chantier.");
    }
    let order = null;
    if (input?.orderId) {
      if (doc.kind !== "achat") throw httpError(400, "Une facture de vente ne se rattache pas à une commande.");
      order = project.orders.find((o) => o.id === String(input.orderId));
      if (!order) throw httpError(400, "Cette commande n'est pas sur ce chantier.");
    }
    let dossierId = null;
    let stepKey = null;
    if (input?.stepKey) {
      if (doc.kind !== "vente") throw httpError(400, "Seule une facture de vente règle une échéance client.");
      const step = ((await clientSteps()).get(projectId) || []).find((st) => st.dossierId === text(input.dossierId, 60) && st.key === text(input.stepKey, 200));
      if (!step) throw httpError(400, "Cette échéance n'est pas sur ce chantier.");
      const [taken] = await db.query("SELECT ipt_id FROM ipaidthat_links WHERE dossier_id = $1 AND step_key = $2 AND removed_at IS NULL AND ipt_id <> $3", [step.dossierId, step.key, iptId]);
      if (taken) throw httpError(409, "Cette échéance est déjà rattachée à une autre facture iPaidThat.");
      dossierId = step.dossierId;
      stepKey = step.key;
    }
    const source = input?.source === "suggestion" ? "suggestion" : "manuel";
    const fields = [projectId, stInvoiceId, lot?.id || null, lot?.name || null, order?.id || null, order?.label || null, dossierId, stepKey];
    const row = await db.tx(async (tx) => {
      const [current] = await tx.query("SELECT id, project_id, st_invoice_id, lot_id, order_id, dossier_id, step_key FROM ipaidthat_links WHERE ipt_id = $1 AND removed_at IS NULL FOR UPDATE", [iptId]);
      const same = current && current.project_id === projectId && Number(current.st_invoice_id || 0) === Number(stInvoiceId || 0) && (current.lot_id || null) === (lot?.id || null)
        && (current.order_id || null) === (order?.id || null) && (current.dossier_id || null) === dossierId && (current.step_key || null) === stepKey;
      if (same) return current;
      if (current) await tx.query("UPDATE ipaidthat_links SET removed_at = now(), removed_by = $2, remove_reason = $3 WHERE id = $1", [current.id, user.id, current.project_id === projectId ? "Rattachement précisé" : "Rattachée à un autre chantier"]);
      const [created] = await tx.query(
        `INSERT INTO ipaidthat_links (ipt_id, project_id, st_invoice_id, lot_id, lot_name, order_id, order_label, dossier_id, step_key, source, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING id, project_id, st_invoice_id`,
        [iptId, ...fields, source, user.id],
      );
      return created;
    });
    await auth.audit({ user, action: "ipaidthat.link", entity: "ipaidthat_document", entityId: String(iptId), details: { projectId, stInvoiceId, lot: lot?.name || null, order: order?.label || null, stepKey, source }, ip });
    const applied = await applyPaid({ iptId });
    return { ok: true, applied, link: { id: Number(row.id), projectId: row.project_id, stInvoiceId: row.st_invoice_id ? Number(row.st_invoice_id) : null } };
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

  // Export annuel (format à confirmer avec l'expert-comptable) : CSV « ; » lisible par Excel.
  async function exportCsv(user, { type, year }) {
    permissions.require(user, "payments.read");
    const y = /^\d{4}$/.test(String(year || "")) ? String(year) : null;
    const ctx = await context(user);
    const today = parisToday(now());
    const docs = (await documentsWithLinks()).map((row) => docOf(row, ctx, today));
    const { chantiers, fournisseurs } = summaries(docs, ctx, y);
    const fr = (n) => (n === null || n === undefined ? "" : String(round2(n)).replace(".", ","));
    // Texte venu d'iPaidThat : une cellule qui commence par = + - @ serait lue comme une formule par Excel.
    const safeCell = (value) => (typeof value === "string" && /^[=+\-@\t\r]/.test(value) && !/^-?\d+(,\d+)?$/.test(value) ? `'${value}` : value);
    let rows;
    if (type === "fournisseurs") {
      rows = [["Fournisseur ou ST", "Factures", "Total HT", "Total TTC", "Payé", "Reste à payer", "Dont en retard", "Chantiers"], ...fournisseurs.map((f) => [f.name, f.documents, fr(f.ht), fr(f.ttc), fr(f.paid), fr(f.toPay), fr(f.late), f.chantiers])];
    } else if (type === "factures") {
      rows = [["Date", "Type", "Tiers", "N° facture", "HT", "TVA", "TTC", "Reste dû", "Échéance", "Réglée le", "Statut iPaidThat", "Chantier", "Lot", "Commande", "Échéance client"],
        ...docs.filter((d) => !d.gone && (!y || String(d.date || "").startsWith(y))).map((d) => [d.date || "", d.kind, d.provider, d.invoiceNumber, fr(d.ht), fr(d.vat), fr(d.total), fr(d.toPay), d.dueDate || "", d.paidOn || "", d.status, d.link?.projectName || "", d.link?.lotName || "", d.link?.orderLabel || "", d.link?.stepLabel || ""])];
    } else {
      rows = [["Chantier", "Client", "Vendu HT (suivi)", "Facturé HT", "Facturé TTC", "Encaissé TTC", "Reste à encaisser TTC", "Achats et ST HT", "Payé TTC", "Reste à payer TTC", "Marge réelle HT", "Marge réelle %"],
        ...chantiers.map((c) => [c.name, c.client, fr(c.saleHt), fr(c.salesHt), fr(c.salesTtc), fr(c.collected), fr(c.toCollect), fr(c.purchasesHt), fr(c.paid), fr(c.toPay), fr(c.marginHt), c.marginRate === null ? "" : fr(c.marginRate)])];
    }
    const label = { fournisseurs: "fournisseurs", factures: "factures" }[type] || "chantiers";
    return { name: `ipaidthat-${label}-${y || "tout"}.csv`, body: toCsv(rows.map((cells) => cells.map(safeCell))) };
  }

  async function handle({ request, response, pathname, method, url, user, ip }) {
    if (!pathname.startsWith("/api/ipaidthat")) return false;
    if (!user) throw httpError(401, "Connexion requise.");
    if (pathname === "/api/ipaidthat" && method === "GET") return sendJson(response, await overview(user, { year: url?.searchParams.get("annee") })), true;
    if (pathname === "/api/ipaidthat/synchroniser" && method === "POST") return sendJson(response, await manualSync(user, ip)), true;
    if (pathname === "/api/ipaidthat/export" && method === "GET") {
      const file = await exportCsv(user, { type: url?.searchParams.get("type"), year: url?.searchParams.get("annee") });
      response.writeHead(200, { "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": `attachment; filename="${file.name}"`, "Cache-Control": "no-store" });
      response.end(file.body);
      return true;
    }
    const match = pathname.match(/^\/api\/ipaidthat\/factures\/(\d{1,15})\/(chantier|detacher)$/);
    if (match && method === "POST") {
      const body = await readJsonBody(request, 16 * 1024);
      return sendJson(response, match[2] === "chantier" ? await link(user, Number(match[1]), body, ip) : await unlink(user, Number(match[1]), body, ip)), true;
    }
    throw httpError(404, "Route iPaidThat inconnue.");
  }

  return { configured, sync, schedule, overview, link, unlink, applyPaid, exportCsv, handle };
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
