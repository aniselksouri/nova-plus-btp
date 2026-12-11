"use strict";

// Paiements et trésorerie (cahier des charges § 8) et vue patron (§ 11).
// Règle : pas d'encaissement, pas de sortie. Tout se calcule à partir du registre `payments` :
//   - à encaisser : échéances des devis signés du dossier (devis initial + avenants) ;
//   - à payer ST : échéancier 30/30/30/10 du contrat, payable à 30 jours date de facture, solde après PV ;
//   - à payer matériaux : factures fournisseurs rattachées au chantier et au lot (coût réel) ;
//   - commissions : au prorata de ce qui est encaissé sur le dossier.
// En attendant iPaidThat (§ 9), les encaissements et factures se saisissent à la main ; le patron valide les sorties.
// Rien ne s'efface : une saisie erronée est annulée avec un motif.

const permissions = require("./permissions");
const { httpError } = require("./security");
const pricing = require("./pricing");
const { latestProgress, projectPercent } = require("./terrain");
const { receptionStatus } = require("./receptions");

const round2 = pricing.round2;
const text = (value, max = 200) => String(value ?? "").trim().slice(0, max);
const isoDate = (value) => (value ? (value instanceof Date ? value.toISOString() : String(value)).slice(0, 10) : null);
const ISO_RE = /^\d{4}-\d{2}-\d{2}$/;
const addDays = (iso, days) => {
  const date = new Date(`${iso}T12:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
};
const daysBetween = (from, to) => Math.round((new Date(`${to}T12:00:00Z`) - new Date(`${from}T12:00:00Z`)) / 86400000);
const TOLERANCE = 0.5; // point de pourcentage

function createPayments(db, { auth, company, stateStore, fileStore, subcontractors, contracts, now }) {
  now = now || (() => new Date());
  const today = () => now().toISOString().slice(0, 10);
  // Fin de la semaine en cours (dimanche) : la liste du lundi couvre tout ce qui tombe d'ici là, retards compris.
  const weekEnd = () => {
    const iso = today();
    const day = new Date(`${iso}T12:00:00Z`).getUTCDay(); // 0 = dimanche
    return addDays(iso, day === 0 ? 0 : 7 - day);
  };

  // Dates d'échéance client posées dans la facturation du chantier (module 1), par libellé.
  async function legacyDueDates() {
    const map = new Map();
    if (!stateStore) return map;
    const { data } = await stateStore.get();
    for (const project of data.projects || []) {
      map.set(project.id, new Map((project.invoices || []).map((invoice) => [invoice.label, { date: invoice.date || null, sent: invoice.status === "done" }])));
    }
    return map;
  }

  // Avancement global de chaque chantier (Nova Prod : saisie terrain, sinon valeur du bureau).
  async function siteProgress() {
    if (!stateStore) return new Map();
    const { data } = await stateStore.get();
    const overlay = await latestProgress(db);
    return new Map((data.projects || []).filter((project) => project && project.id).map((project) => [project.id, projectPercent(project, overlay)]));
  }

  // Palier d'avancement qui rend une échéance client facturable (cahier Nova Prod, « paliers liés à
  // l'échéancier »). La 1re échéance part à la signature et la dernière à la réception : seules les
  // échéances intermédiaires suivent l'avancement, réparties jusqu'à 100 % (30/30/30/10 : 50 % puis
  // 100 %). Un palier propre à l'échéance (progressAt) l'emporte quand il est défini.
  function progressThreshold(schedule, index) {
    const count = schedule.length;
    if (count < 3 || index === 0 || index === count - 1) return null;
    const own = Number(schedule[index]?.progressAt);
    if (Number.isFinite(own) && own > 0 && own <= 100) return own;
    return Math.round((100 * index) / (count - 2));
  }

  // Échéancier du contrat (rubrique E) ; les avenants en moins-value signés sont déduits des dernières
  // échéances non payées du contrat initial.
  function adjustedSteps(contract, allContracts, pay) {
    const steps = (contract.fiche?.E || []).map((step) => ({ ...step, amount: Number(step.amount), deducted: 0 }));
    let toDeduct = round2(-allContracts.filter((row) => row.parent_contract_id === contract.id && row.status === "signed" && Number(row.price) < 0).reduce((acc, row) => acc + Number(row.price), 0));
    for (let index = steps.length - 1; index >= 0 && toDeduct > 0.005; index -= 1) {
      if (pay.some((p) => p.kind === "st" && p.contract_id === contract.id && p.step_key === String(index) && p.paid_on)) continue;
      const cut = round2(Math.min(steps[index].amount, toDeduct));
      steps[index].amount = round2(steps[index].amount - cut);
      steps[index].deducted = cut;
      toDeduct = round2(toDeduct - cut);
    }
    return steps;
  }

  // ---------- Calcul d'un dossier (chantier) ----------
  async function load({ dossierId = null } = {}) {
    const quotes = await db.query(
      `SELECT q.*, d.client_name, d.project_id, d.site_address, u.display_name AS commercial_name
         FROM quotes q JOIN dossiers d ON d.id = q.dossier_id LEFT JOIN users u ON u.id = q.commercial_id
        WHERE q.status = 'signed' ${dossierId ? "AND q.dossier_id = $1" : ""}
        ORDER BY d.client_name, q.amendment_no`,
      dossierId ? [dossierId] : [],
    );
    const ids = [...new Set(quotes.map((q) => q.dossier_id))];
    if (!ids.length) return [];
    const payments = await db.query("SELECT * FROM payments WHERE dossier_id = ANY($1::uuid[]) AND cancelled_at IS NULL ORDER BY created_at", [ids]);
    const contractRows = await db.query(
      `SELECT c.*, s.name AS st_name, p.completion_status AS parent_completion FROM st_contracts c JOIN subcontractors s ON s.id = c.subcontractor_id
         LEFT JOIN st_contracts p ON p.id = c.parent_contract_id
        WHERE c.quote_id = ANY($1::uuid[]) AND c.status IN ('sent', 'signed') ORDER BY c.number`,
      [quotes.map((q) => q.id)],
    );
    const assignments = await db.query("SELECT quote_id, lots, price FROM st_assignments WHERE quote_id = ANY($1::uuid[]) AND status = 'validated'", [quotes.map((q) => q.id)]);
    const compliance = new Map();
    for (const stId of new Set(contractRows.map((row) => row.subcontractor_id))) compliance.set(stId, await subcontractors.compliance(stId));
    const legacy = await legacyDueDates();
    const progressByProject = await siteProgress();
    // Réception terrain (Nova Prod 2) : PV signé → solde client exigible ; réserves d'un ST levées → son solde.
    const receptionByProject = await receptionStatus(db, quotes.map((q) => q.project_id));
    const minimumNet = (await company.get()).margins.minimumNet;
    const todayIso = today();
    const endOfWeek = weekEnd();

    return ids.map((id) => {
      const own = quotes.filter((q) => q.dossier_id === id);
      const main = own.find((q) => q.amendment_no === 0) || own[0];
      const pay = payments.filter((p) => p.dossier_id === id);
      const dueDates = legacy.get(main.project_id) || new Map();
      const progress = progressByProject.has(main.project_id) ? progressByProject.get(main.project_id) : null;
      const reception = main.project_id ? receptionByProject.get(main.project_id) || null : null;
      const total = (q) => Number(q.totals?.total || 0);

      // À encaisser : devis initial (+ avenants ajoutés aux échéances) puis avenants payés à part.
      const merged = own.filter((q) => q.amendment_no > 0 && q.schedule_mode === "merge");
      const groups = [{ quote: main, base: round2(total(main) + merged.reduce((sum, q) => sum + total(q), 0)), source: main.number }];
      for (const q of own.filter((x) => x.amendment_no > 0 && x.schedule_mode !== "merge")) groups.push({ quote: q, base: total(q), source: `Avenant ${q.amendment_no} · ${q.number}` });
      const client = [];
      for (const group of groups) {
        const steps = pricing.splitSchedule(group.base, group.quote.schedule || []);
        steps.forEach((step, index) => {
          const key = `${group.quote.id}:${index}`;
          const paid = pay.find((p) => p.kind === "client" && p.step_key === key);
          const legacyStep = group.quote.id === main.id ? dueDates.get(step.label) : null;
          // Solde (dernière échéance du devis initial) : exigible à la signature du PV de réception.
          const balanceAtReception = Boolean(reception) && group.quote.id === main.id && steps.length >= 2 && index === steps.length - 1;
          // Le PV signé rend le solde exigible à sa date, même si le suivi du bureau prévoyait plus tard.
          const dueOn = balanceAtReception && !legacyStep?.sent ? reception.receivedOn : legacyStep?.date || (index === 0 ? isoDate(group.quote.signed_at) : null);
          const status = paid ? "paid" : dueOn && dueOn < todayIso ? "late" : "due";
          const progressAt = group.quote.id === main.id ? progressThreshold(group.quote.schedule || [], index) : null;
          const toInvoice = !paid && !legacyStep?.sent && ((progressAt !== null && progress !== null && progress >= progressAt) || balanceAtReception);
          client.push({
            key, label: step.label, percent: step.percent, amount: step.amount, source: group.source, dueOn, invoiced: Boolean(legacyStep?.sent), progressAt, toInvoice,
            reception: balanceAtReception ? { receivedOn: reception.receivedOn, openReserves: reception.openTotal } : null,
            status, paymentId: paid?.id || null, paidOn: isoDate(paid?.paid_on), lateDays: status === "late" ? daysBetween(dueOn, todayIso) : 0,
          });
        });
      }
      const totalTtc = round2(client.reduce((sum, step) => sum + step.amount, 0));
      const collected = round2(client.filter((step) => step.status === "paid").reduce((sum, step) => sum + step.amount, 0));
      const collectedRate = totalTtc ? round2((collected / totalTtc) * 100) : 0;

      // Chiffres du devis signé (figés à la signature).
      const sum = (key) => round2(own.reduce((acc, q) => acc + Number(q.totals?.[key] || 0), 0));
      const sale = sum("sale");
      const commissionTotal = sum("commission");

      // Commissions : au prorata de l'encaissé.
      const commissionEarned = round2((commissionTotal * collectedRate) / 100);
      const commissionPaid = round2(pay.filter((p) => p.kind === "commission").reduce((acc, p) => acc + Number(p.amount), 0));
      const commission = {
        commercialId: main.commercial_id, commercialName: main.commercial_name || "Sans commercial", rate: Number(main.commission_rate ?? 0),
        total: commissionTotal, earned: commissionEarned, paid: commissionPaid, due: round2(Math.max(0, commissionEarned - commissionPaid)),
      };

      // À payer ST : échéancier du contrat (rubrique E), facture du ST, blocages.
      const st = [];
      for (const contract of contractRows.filter((row) => own.some((q) => q.id === row.quote_id))) {
        const steps = adjustedSteps(contract, contractRows, pay);
        const docs = compliance.get(contract.subcontractor_id);
        const docIssues = (docs?.issues || []).filter((issue) => issue.level !== "expiring").map((issue) => issue.message);
        let cumulative = 0;
        steps.forEach((step, index) => {
          cumulative += Number(step.percent);
          const key = String(index);
          const row = pay.find((p) => p.kind === "st" && p.contract_id === contract.id && p.step_key === key);
          const last = index === steps.length - 1;
          const blocked = [];
          if (!row?.paid_on) {
            if (contract.status !== "signed") blocked.push("Contrat non signé");
            if (docIssues.length) blocked.push(`Documents du ST : ${docIssues.join(", ")}`);
            // Le PV du contrat initial vaut pour ses avenants.
            if (last && (contract.parent_contract_id ? contract.parent_completion : contract.completion_status) !== "clear") {
              // Le parcours de réception terrain vaut PV de fin de chantier : PV signé et réserves du ST toutes levées.
              const openForSt = reception ? reception.open.get(`st:${contract.subcontractor_id}`) || 0 : null;
              if (openForSt === null) blocked.push("Solde : PV de fin de chantier requis (réception signée sur le terrain, réserves du ST levées)");
              else if (openForSt > 0) blocked.push(`Solde : ${openForSt} réserve${openForSt > 1 ? "s" : ""} du ST à lever`);
            }
            if (!row) blocked.push("Facture du ST non reçue");
            if (cumulative > collectedRate + TOLERANCE) blocked.push(`Encaissement client insuffisant : ${String(collectedRate).replace(".", ",")} % encaissé pour ${String(cumulative).replace(".", ",")} % payé au ST`);
          }
          const dueOn = isoDate(row?.due_on);
          const status = row?.paid_on ? "paid" : blocked.length ? "blocked" : dueOn <= endOfWeek ? "this_week" : "upcoming";
          // Date estimée pour la trésorerie quand la facture n'est pas encore là.
          const starts = isoDate(contract.starts_on);
          const ends = isoDate(contract.ends_on);
          let expectedOn = dueOn;
          if (!expectedOn && starts) {
            const mid = ends ? addDays(starts, Math.round(daysBetween(starts, ends) / 2)) : starts;
            expectedOn = addDays([starts, mid, ends || mid, ends || mid][Math.min(index, 3)], index === 3 ? 45 : 30);
          }
          st.push({
            key, contractId: contract.id, contractNumber: contract.number, subcontractorId: contract.subcontractor_id, subcontractorName: contract.st_name,
            label: step.label, percent: Number(step.percent), amount: Number(step.amount), deducted: step.deducted || 0, status, blocked,
            paymentId: row?.id || null, invoiceRef: row?.invoice_ref || "", invoiceOn: isoDate(row?.invoice_on), dueOn, expectedOn,
            invoiceUrl: row?.invoice_file_key ? `/uploads/${row.invoice_file_key}` : null, paidOn: isoDate(row?.paid_on),
          });
        });
      }

      // À payer matériaux : factures fournisseurs.
      const suppliers = pay.filter((p) => p.kind === "supplier").map((p) => {
        const amount = Number(p.amount);
        const ttc = round2(amount * (1 + Number(p.vat_rate) / 100));
        const dueOn = isoDate(p.due_on);
        return {
          paymentId: p.id, supplier: p.supplier, lotName: p.lot_name, invoiceRef: p.invoice_ref, invoiceOn: isoDate(p.invoice_on), dueOn, amount, vatRate: Number(p.vat_rate), amountTtc: ttc,
          invoiceUrl: p.invoice_file_key ? `/uploads/${p.invoice_file_key}` : null, paidOn: isoDate(p.paid_on),
          status: p.paid_on ? "paid" : dueOn <= endOfWeek ? "this_week" : "upcoming",
        };
      });

      // Marge prévue (devis signé) et marge réelle (prix ST convenus, factures matériaux).
      const lots = own.flatMap((q) => (q.totals?.lots || []).map((lot) => ({ ...lot, quoteId: q.id })));
      const plannedSt = round2(lots.reduce((acc, lot) => acc + Number(lot.stCost || 0), 0));
      const plannedOwn = round2(lots.reduce((acc, lot) => acc + Number(lot.ownCost || 0), 0));
      let agreedSt = 0;
      const covered = new Set();
      for (const a of assignments.filter((row) => own.some((q) => q.id === row.quote_id))) {
        agreedSt += Number(a.price);
        (a.lots || []).forEach((lot) => covered.add(`${a.quote_id}|${lot}`));
      }
      const uncoveredSt = lots.filter((lot) => !covered.has(`${lot.quoteId}|${lot.name}`)).reduce((acc, lot) => acc + Number(lot.stCost || 0), 0);
      const realSt = round2(agreedSt + uncoveredSt);
      const invoicedMaterials = round2(suppliers.reduce((acc, item) => acc + item.amount, 0));
      // Prudence : tant que les factures n'atteignent pas le prévu, le prévu reste la référence.
      const realMaterials = round2(Math.max(invoicedMaterials, plannedOwn));
      const plannedNet = sum("net");
      const realNet = round2(sale - realSt - realMaterials - commissionTotal);
      const margin = {
        sale, plannedNet, plannedRate: sale ? round2((plannedNet / sale) * 100) : 0, realNet, realRate: sale ? round2((realNet / sale) * 100) : 0,
        plannedSt, realSt, plannedMaterials: plannedOwn, invoicedMaterials, commission: commissionTotal, minimumNet,
      };
      margin.belowMinimum = sale > 0 && margin.realRate < minimumNet - 0.05;

      return {
        dossierId: id, clientName: main.client_name, siteAddress: main.site_address, quoteNumber: main.number, mainQuoteId: main.id, projectId: main.project_id || null, siteProgress: progress,
        reception: reception ? { receivedOn: reception.receivedOn, reserves: reception.total, openReserves: reception.openTotal } : null,
        signedAt: main.signed_at, totalTtc, collected, collectedRate, remaining: round2(totalTtc - collected),
        client, st, suppliers, commission, margin,
      };
    });
  }

  // ---------- Lecture ----------
  async function list(user, { dossierId = null } = {}) {
    permissions.require(user, "payments.read");
    const dossiers = await load({ dossierId });
    const week = [];
    for (const d of dossiers) {
      for (const step of d.st) if (step.status === "this_week") week.push({ type: "st", id: step.paymentId, dossierId: d.dossierId, clientName: d.clientName, who: step.subcontractorName, what: `${step.contractNumber} · ${step.label} (${step.percent} %)`, ref: step.invoiceRef, dueOn: step.dueOn, amount: step.amount, amountLabel: "HT · autoliquidation" });
      for (const item of d.suppliers) if (item.status === "this_week") week.push({ type: "supplier", id: item.paymentId, dossierId: d.dossierId, clientName: d.clientName, who: item.supplier, what: `Matériaux · ${item.lotName || "chantier"}`, ref: item.invoiceRef, dueOn: item.dueOn, amount: item.amountTtc, amountLabel: "TTC" });
      if (d.commission.due > 0.01 && d.commission.commercialId) week.push({ type: "commission", id: d.dossierId, dossierId: d.dossierId, clientName: d.clientName, who: d.commission.commercialName, what: `Commission ${String(d.commission.rate).replace(".", ",")} % au prorata de l'encaissé (${String(d.collectedRate).replace(".", ",")} %)`, ref: d.quoteNumber, dueOn: today(), amount: d.commission.due, amountLabel: "" });
    }
    week.sort((a, b) => String(a.dueOn).localeCompare(String(b.dueOn)));
    const blocked = dossiers.flatMap((d) => d.st.filter((step) => step.status === "blocked").map((step) => ({ ...step, dossierId: d.dossierId, clientName: d.clientName })));
    // Factures d'acompte à envoyer : palier d'avancement atteint sur le terrain, facture pas encore partie.
    const toInvoice = dossiers.flatMap((d) => d.client.filter((step) => step.toInvoice).map((step) => ({ ...step, dossierId: d.dossierId, clientName: d.clientName, quoteNumber: d.quoteNumber, projectId: d.projectId, siteProgress: d.siteProgress })));
    const totals = {
      toCollect: round2(dossiers.reduce((acc, d) => acc + d.remaining, 0)),
      late: round2(dossiers.reduce((acc, d) => acc + d.client.filter((s) => s.status === "late").reduce((x, s) => x + s.amount, 0), 0)),
      thisWeek: round2(week.reduce((acc, item) => acc + item.amount, 0)),
      blocked: blocked.length,
      toInvoice: toInvoice.length,
      commissionsDue: round2(dossiers.reduce((acc, d) => acc + d.commission.due, 0)),
    };
    // Commissions : le patron seul (§ 3.2) ; l'assistante et la comptable ne les voient pas.
    const commissions = permissions.can(user, "commissions.all");
    if (!commissions) {
      dossiers.forEach((d) => delete d.commission);
      totals.thisWeek = round2(week.filter((item) => item.type !== "commission").reduce((acc, item) => acc + item.amount, 0));
      delete totals.commissionsDue;
    }
    // Marge en € : rôles qui voient les coûts (§ 3.2).
    if (!permissions.can(user, "quotes.costs")) dossiers.forEach((d) => delete d.margin);
    return {
      today: today(), weekEnd: weekEnd(), dossiers, week: commissions ? week : week.filter((item) => item.type !== "commission"), blocked, toInvoice, totals,
      canValidate: permissions.can(user, "payments.validate"), canRecord: permissions.can(user, "payments.record"), canSeeCommissions: commissions,
    };
  }

  // ---------- Saisies ----------
  async function dossierState(dossierId, user = null) {
    const [state] = await load({ dossierId });
    if (!state) throw httpError(404, "Aucun devis signé sur ce dossier.");
    if (user && !permissions.can(user, "commissions.all")) delete state.commission;
    if (user && !permissions.can(user, "quotes.costs")) delete state.margin;
    return state;
  }
  const paidOnOf = (value) => {
    const iso = isoDate(value) || today();
    if (!ISO_RE.test(iso)) throw httpError(400, "Date invalide.");
    if (iso > today()) throw httpError(400, "La date ne peut pas être dans le futur.");
    return iso;
  };
  async function storeFile(file, name, ctx) {
    if (!file?.dataUrl) return null;
    const stored = await fileStore.store({ name: file.name || name, type: file.type, dataUrl: file.dataUrl }, ctx);
    return stored.url.split("/").pop();
  }

  // Encaissement d'une échéance client (en attendant le rapprochement bancaire iPaidThat).
  async function recordClient(input, { user, ip }) {
    permissions.require(user, "payments.record");
    const state = await dossierState(input.dossierId);
    const step = state.client.find((item) => item.key === input.stepKey);
    if (!step) throw httpError(404, "Échéance introuvable.");
    if (step.status === "paid") throw httpError(409, "Échéance déjà encaissée.");
    const paidOn = paidOnOf(input.paidOn);
    const [row] = await db.query(
      `INSERT INTO payments (kind, dossier_id, quote_id, step_key, label, amount, paid_on, paid_by, created_by) VALUES ('client', $1, $2, $3, $4, $5, $6, $7, $7) RETURNING id`,
      [state.dossierId, step.key.split(":")[0], step.key, step.label, step.amount, paidOn, user.id],
    );
    await auth.audit({ user, action: "payment.client", entity: "dossier", entityId: state.dossierId, details: { step: step.label, amount: step.amount, paidOn }, ip });
    return { id: row.id, dossier: await dossierState(state.dossierId, user) };
  }

  // Facture d'une échéance ST reçue : payable à 30 jours date de facture.
  async function recordStInvoice(input, { user, ip }) {
    permissions.require(user, "payments.record");
    const [contract] = await db.query("SELECT c.*, q.dossier_id FROM st_contracts c JOIN quotes q ON q.id = c.quote_id WHERE c.id = $1", [input.contractId]);
    if (!contract) throw httpError(404, "Contrat introuvable.");
    if (!["sent", "signed"].includes(contract.status)) throw httpError(409, "Contrat pas encore envoyé au sous-traitant.");
    const index = Number(input.stepIndex);
    const children = await db.query("SELECT id, parent_contract_id, status, price FROM st_contracts WHERE parent_contract_id = $1", [contract.id]);
    const paidRows = await db.query("SELECT * FROM payments WHERE contract_id = $1 AND cancelled_at IS NULL", [contract.id]);
    const step = adjustedSteps(contract, children, paidRows)[index];
    if (!step) throw httpError(404, "Échéance introuvable.");
    const invoiceOn = isoDate(input.invoiceOn);
    if (!invoiceOn || !ISO_RE.test(invoiceOn)) throw httpError(400, "Date de facture manquante ou invalide.");
    if (invoiceOn > today()) throw httpError(400, "La date de facture ne peut pas être dans le futur.");
    const invoiceRef = text(input.invoiceRef, 60);
    if (!invoiceRef) throw httpError(400, "Indiquez le numéro de la facture du sous-traitant.");
    const [existing] = await db.query("SELECT id FROM payments WHERE kind = 'st' AND contract_id = $1 AND step_key = $2 AND cancelled_at IS NULL", [contract.id, String(index)]);
    if (existing) throw httpError(409, "Facture déjà enregistrée pour cette échéance.");
    const key = await storeFile(input.file, `${contract.number}-facture-${index + 1}.pdf`, { user, ip });
    const [row] = await db.query(
      `INSERT INTO payments (kind, dossier_id, quote_id, contract_id, step_key, label, amount, invoice_ref, invoice_on, due_on, invoice_file_key, created_by)
       VALUES ('st', $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING id`,
      [contract.dossier_id, contract.quote_id, contract.id, String(index), step.label, Number(step.amount), invoiceRef, invoiceOn, addDays(invoiceOn, 30), key, user.id],
    );
    await auth.audit({ user, action: "payment.st_invoice", entity: "st_contract", entityId: contract.id, details: { step: step.label, invoiceRef, amount: Number(step.amount) }, ip });
    return { id: row.id, dossier: await dossierState(contract.dossier_id, user) };
  }

  // Facture fournisseur (matériaux) rattachée au chantier et au lot : met à jour le coût réel.
  async function recordSupplier(input, { user, ip }) {
    permissions.require(user, "payments.record");
    const state = await dossierState(input.dossierId);
    const amount = Number(String(input.amount ?? "").replace(",", "."));
    if (!Number.isFinite(amount) || amount <= 0 || amount > 10000000) throw httpError(400, "Montant HT invalide.");
    const vatRate = input.vatRate === undefined || input.vatRate === "" ? 20 : Number(input.vatRate);
    if (![0, 5.5, 10, 20].includes(vatRate)) throw httpError(400, "Taux de TVA invalide.");
    const supplier = text(input.supplier, 120);
    if (!supplier) throw httpError(400, "Indiquez le fournisseur.");
    const invoiceOn = isoDate(input.invoiceOn);
    if (!invoiceOn || !ISO_RE.test(invoiceOn) || invoiceOn > today()) throw httpError(400, "Date de facture manquante ou invalide.");
    const dueOn = isoDate(input.dueOn) || addDays(invoiceOn, 30);
    if (!ISO_RE.test(dueOn)) throw httpError(400, "Échéance invalide.");
    const key = await storeFile(input.file, "facture-fournisseur.pdf", { user, ip });
    const [row] = await db.query(
      `INSERT INTO payments (kind, dossier_id, quote_id, lot_name, supplier, label, amount, vat_rate, invoice_ref, invoice_on, due_on, invoice_file_key, created_by)
       VALUES ('supplier', $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) RETURNING id`,
      [state.dossierId, state.mainQuoteId, text(input.lotName, 80), supplier, "Facture matériaux", round2(amount), vatRate, text(input.invoiceRef, 60), invoiceOn, dueOn, key, user.id],
    );
    await auth.audit({ user, action: "payment.supplier_invoice", entity: "dossier", entityId: state.dossierId, details: { supplier, amount: round2(amount) }, ip });
    return { id: row.id, dossier: await dossierState(state.dossierId, user) };
  }

  // Validation du lundi : le patron valide en un clic ce qui est à payer cette semaine.
  async function validate(input, { user, ip }) {
    permissions.require(user, "payments.validate", "Seul le patron valide les paiements.");
    const items = Array.isArray(input.items) ? input.items.slice(0, 200) : [];
    if (!items.length) throw httpError(400, "Aucun paiement sélectionné.");
    const { week } = await list(user);
    const payable = new Map(week.map((item) => [`${item.type}:${item.id}`, item]));
    const paidOn = today();
    const done = [];
    for (const item of items) {
      const entry = payable.get(`${item.type}:${item.id}`);
      if (!entry) throw httpError(409, "Un des paiements n'est plus payable (bloqué, déjà payé ou pas encore dû). Rechargez la liste.");
      if (entry.type === "commission") {
        const [d] = await load({ dossierId: entry.dossierId });
        await db.query(
          `INSERT INTO payments (kind, dossier_id, quote_id, commercial_id, label, amount, paid_on, paid_by, created_by) VALUES ('commission', $1, $2, $3, $4, $5, $6, $7, $7)`,
          [d.dossierId, d.mainQuoteId, d.commission.commercialId, `Commission au prorata (${d.collectedRate} % encaissé)`, d.commission.due, paidOn, user.id],
        );
      } else {
        await db.query("UPDATE payments SET paid_on = $2, paid_by = $3, updated_at = now() WHERE id = $1 AND paid_on IS NULL AND cancelled_at IS NULL", [entry.id, paidOn, user.id]);
      }
      done.push({ type: entry.type, who: entry.who, amount: entry.amount });
    }
    await auth.audit({ user, action: "payments.validated", entity: "payments", entityId: null, details: { count: done.length, total: round2(done.reduce((acc, item) => acc + item.amount, 0)) }, ip });
    return { validated: done.length, total: round2(done.reduce((acc, item) => acc + item.amount, 0)) };
  }

  // Annulation d'une saisie erronée (jamais d'effacement). Une sortie déjà payée ne s'annule que par le patron.
  async function cancel(id, input, { user, ip }) {
    permissions.require(user, "payments.record");
    const [row] = await db.query("SELECT * FROM payments WHERE id = $1 AND cancelled_at IS NULL", [id]);
    if (!row) throw httpError(404, "Saisie introuvable.");
    if (row.kind !== "client" && row.paid_on) permissions.require(user, "payments.validate", "Paiement déjà validé : seul le patron peut l'annuler.");
    const reason = text(input.reason, 300);
    if (!reason) throw httpError(400, "Indiquez le motif de l'annulation.");
    await db.query("UPDATE payments SET cancelled_at = now(), cancelled_by = $2, cancel_reason = $3, updated_at = now() WHERE id = $1", [id, user.id, reason]);
    await auth.audit({ user, action: "payment.cancelled", entity: "payment", entityId: id, details: { kind: row.kind, amount: Number(row.amount), reason }, ip });
    return { ok: true };
  }

  // ---------- Vue patron (§ 11) ----------
  async function overview(user) {
    permissions.require(user, "boss.view");
    const { dossiers, week, totals } = await list(user);
    const todayIso = today();
    const horizons = [30, 60, 90].map((days) => ({ days, until: addDays(todayIso, days), in: 0, out: 0 }));
    const add = (date, amount, side) => {
      if (!date) return;
      for (const h of horizons) if (date <= h.until) h[side] = round2(h[side] + amount);
    };
    let undated = 0;
    const remainingSt = { amount: 0 };
    for (const d of dossiers) {
      for (const step of d.client.filter((s) => s.status !== "paid")) {
        if (!step.dueOn) undated = round2(undated + step.amount);
        add(step.dueOn, step.amount, "in");
        // Commission versée au rythme de l'encaissement.
        if (d.totalTtc) add(step.dueOn, round2((d.commission.total * step.amount) / d.totalTtc), "out");
      }
      for (const step of d.st.filter((s) => s.status !== "paid")) {
        remainingSt.amount = round2(remainingSt.amount + step.amount);
        add(step.expectedOn, step.amount, "out");
      }
      for (const item of d.suppliers.filter((s) => s.status !== "paid")) add(item.dueOn, item.amountTtc, "out");
      if (d.commission.due > 0) add(todayIso, d.commission.due, "out");
    }
    horizons.forEach((h) => (h.net = round2(h.in - h.out)));
    const signedSale = round2(dossiers.reduce((acc, d) => acc + d.margin.sale, 0));
    const collected = round2(dossiers.reduce((acc, d) => acc + d.collected, 0));
    const remainingMaterials = round2(dossiers.reduce((acc, d) => acc + d.suppliers.filter((s) => s.status !== "paid").reduce((x, s) => x + s.amountTtc, 0), 0));
    const remainingCommissions = round2(dossiers.reduce((acc, d) => acc + d.commission.total - d.commission.paid, 0));
    // Alertes : seulement ce qui demande une décision.
    const alerts = [];
    for (const d of dossiers) {
      if (d.margin.belowMinimum) alerts.push({ level: "bad", kind: "margin", dossierId: d.dossierId, message: `${d.clientName} : marge réelle ${String(d.margin.realRate).replace(".", ",")} %, sous le minimum de ${String(d.margin.minimumNet).replace(".", ",")} %` });
      for (const step of d.client.filter((s) => s.status === "late")) alerts.push({ level: "bad", kind: "late", dossierId: d.dossierId, message: `${d.clientName} : ${step.label} en retard de ${step.lateDays} jour${step.lateDays > 1 ? "s" : ""} (${String(step.amount.toFixed(2)).replace(".", ",")} € TTC)` });
    }
    if (week.length) alerts.push({ level: "warn", kind: "week", message: `${week.length} paiement${week.length > 1 ? "s" : ""} à valider cette semaine · ${String(totals.thisWeek.toFixed(2)).replace(".", ",")} €` });
    const stAlerts = contracts ? (await contracts.complianceAlerts(user)).filter((alert) => alert.blocked && alert.activeContracts > 0) : [];
    for (const alert of stAlerts) alerts.push({ level: "bad", kind: "st_documents", subcontractorId: alert.subcontractorId, message: `${alert.name} : ${alert.issues.filter((i) => i.level !== "expiring").map((i) => i.message).join(", ")}` });
    return {
      today: todayIso,
      figures: {
        signedSale, collected, remainingToCollect: totals.toCollect, late: totals.late,
        remainingSt: remainingSt.amount, remainingMaterials, remainingCommissions: round2(Math.max(0, remainingCommissions)),
      },
      treasury: { horizons, undated },
      sites: dossiers.map((d) => ({ dossierId: d.dossierId, clientName: d.clientName, quoteNumber: d.quoteNumber, collectedRate: d.collectedRate, ...d.margin })),
      alerts,
    };
  }

  return { list, load, recordClient, recordStInvoice, recordSupplier, validate, cancel, overview };
}

module.exports = { createPayments };
