"use strict";

// Contrats de sous-traitance automatiques (cahier des charges § 7).
// Un contrat naît de chaque attribution de lots validée par le patron. Tant qu'il est en brouillon, sa fiche
// (rubriques A à E) se recalcule depuis l'entreprise, la fiche ST, le dossier et le devis signé ; elle est figée
// à l'envoi au sous-traitant. Pas d'envoi si l'assurance ou l'attestation de vigilance du ST est périmée.

const permissions = require("./permissions");
const { httpError } = require("./security");
const { plannedWindowInTx } = require("./planning");

const STATUS_LABELS = { draft: "Brouillon", sent: "Envoyé au ST", signed: "Signé", cancelled: "Annulé" };
const COMPLETION_LABELS = { none: "Travaux en cours", reserves: "PV signé avec réserves", clear: "PV signé · solde débloqué" };
const SCOPE_NAMES = { labor: "Pose seule", both: "Fourniture et pose" };
const text = (value, max = 200) => String(value ?? "").trim().slice(0, max);
const isoDate = (value) => (value ? (value instanceof Date ? value.toISOString() : String(value)).slice(0, 10) : null);
const frDate = (iso) => (iso ? iso.split("-").reverse().join("/") : "");

// Forme juridique à partir du code INSEE (catégories les plus courantes du bâtiment).
const LEGAL_FORMS = {
  1000: "Entrepreneur individuel", 5410: "SARL nationale", 5415: "SARL d'économie mixte", 5422: "SARL immobilière", 5426: "SARL immobilière de gestion",
  5430: "SAFER", 5431: "SARL mixte d'intérêt agricole", 5432: "SARL d'intérêt collectif agricole", 5442: "SARL d'attribution", 5443: "SARL coopérative de construction",
  5451: "SARL coopérative de consommation", 5453: "SARL coopérative artisanale", 5454: "SARL coopérative d'intérêt maritime", 5455: "SARL coopérative de transport",
  5458: "SARL coopérative ouvrière de production (SCOP)", 5459: "SARL union de sociétés coopératives", 5460: "Autre SARL coopérative", 5470: "Société de participations financières de profession libérale SARL",
  5485: "Société d'exercice libéral à responsabilité limitée", 5498: "EURL", 5499: "SARL", 5505: "SA à participation ouvrière", 5599: "SA", 5605: "SA à directoire",
  5699: "SA à directoire", 5710: "SAS", 5720: "SASU", 5785: "Société d'exercice libéral par action simplifiée", 6540: "SCI", 6599: "Société civile",
};

function createContracts(db, { auth, company, fileStore, subcontractors, pdf, now }) {
  now = now || (() => new Date());
  const canRead = (user) => permissions.can(user, "st.assign") || permissions.can(user, "orders.read");

  async function loadRow(id) {
    const [row] = await db.query("SELECT * FROM st_contracts WHERE id = $1", [id]);
    if (!row) throw httpError(404, "Contrat introuvable.");
    return row;
  }

  // Dernier document de chaque type (date de fin la plus lointaine).
  async function latestDocuments(subcontractorId) {
    const rows = await db.query("SELECT * FROM subcontractor_documents WHERE subcontractor_id = $1 AND archived_at IS NULL ORDER BY expires_on DESC NULLS LAST, uploaded_at DESC", [subcontractorId]);
    const latest = {};
    for (const row of rows) if (!latest[row.kind]) latest[row.kind] = row;
    return latest;
  }

  // ---------- Fiche du contrat (rubriques A à E et annexe 3) ----------
  async function buildFiche(row) {
    const profile = await company.get();
    const [quote] = await db.query("SELECT * FROM quotes WHERE id = $1", [row.quote_id]);
    const [dossier] = await db.query("SELECT * FROM dossiers WHERE id = $1", [quote.dossier_id]);
    const [st] = await db.query("SELECT * FROM subcontractors WHERE id = $1", [row.subcontractor_id]);
    const [assignment] = row.assignment_id ? await db.query("SELECT * FROM st_assignments WHERE id = $1", [row.assignment_id]) : [null];
    const [order] = row.purchase_order_id ? await db.query("SELECT * FROM purchase_orders WHERE id = $1", [row.purchase_order_id]) : [null];
    const docs = await latestDocuments(row.subcontractor_id);
    const address = [profile.address?.line, [profile.address?.postalCode, profile.address?.city].filter(Boolean).join(" ")].filter(Boolean).join(", ");
    const insuranceLine = (doc) => (doc ? [doc.insurer, doc.policy_number && `police n° ${doc.policy_number}`, doc.expires_on && `valable jusqu'au ${frDate(isoDate(doc.expires_on))}`].filter(Boolean).join(", ") : "");
    const dateLine = (doc) => (doc ? (doc.issued_on ? `délivrée le ${frDate(isoDate(doc.issued_on))}` : doc.expires_on ? `valable jusqu'au ${frDate(isoDate(doc.expires_on))}` : "fournie") : "");
    const quoteLabel = `${quote.number}${quote.amendment_no ? ` · avenant ${quote.amendment_no}` : ""}`;
    const lines = (order?.lines || []).map((line) => ({ lotName: line.lotName, code: line.code, label: line.label, description: line.description, unit: line.unit, quantity: Number(line.quantity) }));
    const price = Number(row.price);
    return {
      A: {
        name: profile.name,
        legalForm: [profile.legalForm, profile.capital && `au capital de ${profile.capital}`].filter(Boolean).join(" "),
        siren: [profile.siret ? `SIREN ${String(profile.siret).slice(0, 9)}` : "", profile.rcsCity && `RCS ${profile.rcsCity}`].filter(Boolean).join(" · "),
        address,
        representative: profile.representative,
      },
      B: {
        name: st.name,
        legalForm: st.legal_form,
        siret: st.siret,
        address: st.address,
        representative: st.representative || st.contact_name,
        contact: [st.phone, st.email].filter(Boolean).join(" · "),
        decennale: insuranceLine(docs.decennale),
        rcPro: insuranceLine(docs.rc_pro),
        urssaf: dateLine(docs.urssaf),
        kbis: dateLine(docs.kbis),
      },
      C: {
        reference: `${quote.number} · ${dossier.client_name}`,
        siteAddress: dossier.site_address || dossier.client_address,
        client: [dossier.client_name, dossier.client_address].filter(Boolean).join(", "),
        quote: `n° ${quoteLabel}${quote.signed_at ? `, signé le ${frDate(isoDate(quote.signed_at))}` : ""}`,
      },
      D: {
        lots: (assignment?.lots || [...new Set(lines.map((line) => line.lotName))]).join(", "),
        scope: assignment?.scope || "labor",
        scopeLabel: SCOPE_NAMES[assignment?.scope || "labor"],
        price,
        startsOn: isoDate(row.starts_on),
        endsOn: isoDate(row.ends_on),
      },
      // Moins-value d'un avenant : pas d'échéancier propre, elle est déduite des dernières échéances du contrat initial.
      E: price < 0 ? [] : (order?.schedule || []).map((step, index) => ({ label: ["Acompte 1", "Acompte 2", "Acompte 3", "Solde"][index] || step.label, when: step.label, percent: Number(step.percent), amount: Number(step.amount) })),
      annex: lines,
    };
  }

  // Ce qui manque pour envoyer le contrat (la fiche doit être complète).
  function missingOf(fiche, { amendment = false } = {}) {
    const missing = [];
    const need = (value, label) => { if (!String(value ?? "").trim()) missing.push(label); };
    need(fiche.A.name, "Entreprise : raison sociale");
    need(fiche.A.siren, "Entreprise : SIRET et ville du RCS");
    need(fiche.A.address, "Entreprise : adresse du siège");
    need(fiche.A.representative, "Entreprise : représentant légal");
    need(fiche.B.legalForm, "Sous-traitant : forme juridique");
    need(fiche.B.siret, "Sous-traitant : SIRET");
    need(fiche.B.address, "Sous-traitant : adresse du siège");
    need(fiche.B.representative, "Sous-traitant : représentant");
    need(fiche.B.decennale, "Sous-traitant : assurance décennale");
    need(fiche.B.rcPro, "Sous-traitant : assurance RC pro");
    need(fiche.B.urssaf, "Sous-traitant : attestation de vigilance URSSAF");
    need(fiche.B.kbis, "Sous-traitant : Kbis ou carte d'artisan");
    need(fiche.C.siteAddress, "Chantier : adresse");
    if (!amendment) {
      need(fiche.D.startsOn, "Date de début des travaux");
      need(fiche.D.endsOn, "Date de fin des travaux");
    }
    if (fiche.D.startsOn && fiche.D.endsOn && fiche.D.endsOn < fiche.D.startsOn) missing.push("La date de fin précède la date de début");
    return missing;
  }

  const signatureOut = (value) => (value ? { signerName: value.signerName, signedAt: value.signedAt, method: value.method } : null);
  async function requestOut(type, id) {
    const [request] = await db.query("SELECT status, signer_name, signer_email, created_at, viewed_at, signed_at FROM signature_requests WHERE document_type = $1 AND document_id = $2 ORDER BY created_at DESC LIMIT 1", [type, id]);
    return request ? { status: request.status, signerName: request.signer_name, email: request.signer_email, sentAt: request.created_at, viewedAt: request.viewed_at, signedAt: request.signed_at } : null;
  }

  async function out(row, user) {
    const fiche = row.status === "draft" || !row.fiche ? await buildFiche(row) : row.fiche;
    const [parent] = row.parent_contract_id ? await db.query("SELECT id, number, price FROM st_contracts WHERE id = $1", [row.parent_contract_id]) : [null];
    // Prix du contrat avant cet avenant : contrat initial + avenants précédents encore valables.
    const before = parent
      ? Number(parent.price) + Number((await db.query("SELECT coalesce(sum(price), 0)::float AS total FROM st_contracts WHERE parent_contract_id = $1 AND id <> $2 AND status <> 'cancelled' AND created_at < $3", [parent.id, row.id, row.created_at]))[0].total)
      : null;
    const amendments = parent ? [] : await db.query("SELECT id, number, price, status, st_signature IS NOT NULL AS st_signed FROM st_contracts WHERE parent_contract_id = $1 AND status <> 'cancelled' ORDER BY created_at", [row.id]);
    const compliance = await subcontractors.compliance(row.subcontractor_id);
    const blocking = compliance.issues.filter((issue) => issue.level !== "expiring");
    const contract = {
      id: row.id, number: row.number, quoteId: row.quote_id, assignmentId: row.assignment_id, purchaseOrderId: row.purchase_order_id, subcontractorId: row.subcontractor_id,
      price: Number(row.price), startsOn: isoDate(row.starts_on), endsOn: isoDate(row.ends_on),
      status: row.status, statusLabel: row.status === "sent" && row.st_signature ? "Signé par le ST · à contresigner" : STATUS_LABELS[row.status],
      isAmendment: Boolean(parent), parentContractId: parent?.id || null, parentNumber: parent?.number || null, parentPrice: before,
      amendments: amendments.map((item) => ({ id: item.id, number: item.number, price: Number(item.price), status: item.status, statusLabel: item.status === "sent" && item.st_signed ? "À contresigner" : STATUS_LABELS[item.status] })),
      stSignature: signatureOut(row.st_signature), companySignature: signatureOut(row.company_signature),
      signatureRequest: await requestOut("st_contract", row.id), acceptanceRequest: await requestOut("st_acceptance", row.id),
      sentAt: row.sent_at, signedAt: row.signed_at, signedUrl: row.signed_file_key ? `/uploads/${row.signed_file_key}` : null,
      clientAcceptedAt: row.client_accepted_at, clientAcceptanceUrl: row.client_acceptance_file_key ? `/uploads/${row.client_acceptance_file_key}` : null,
      fiche, missing: row.status === "draft" ? missingOf(fiche, { amendment: Boolean(parent) }) : [],
      compliance: { blocked: blocking.length > 0, issues: compliance.issues.map(({ level, message }) => ({ level, message })) },
      completionStatus: row.completion_status || "none",
      completionLabel: COMPLETION_LABELS[row.completion_status || "none"],
      completion: completionOut(row.completion),
      balanceUnlockedAt: row.balance_unlocked_at,
    };
    contract.canSend = row.status === "draft" && !contract.missing.length && !contract.compliance.blocked;
    if (!user || !canRead(user)) return null;
    return contract;
  }

  function completionOut(value) {
    if (!value) return null;
    return {
      visitOn: value.visitOn || null,
      reserves: Array.isArray(value.reserves) ? value.reserves : [],
      recordedAt: value.recordedAt || null,
      signedUrl: value.signedFileKey ? `/uploads/${value.signedFileKey}` : null,
      liftedOn: value.liftedOn || null,
      liftedUrl: value.liftedFileKey ? `/uploads/${value.liftedFileKey}` : null,
    };
  }

  async function get(id, user) {
    if (!canRead(user)) throw httpError(403, "Accès réservé.");
    return out(await loadRow(id), user);
  }

  async function listFor({ quoteId = null, subcontractorId = null }, user) {
    if (!canRead(user)) return [];
    const rows = quoteId
      ? await db.query("SELECT * FROM st_contracts WHERE quote_id = $1 AND status <> 'cancelled' ORDER BY created_at", [quoteId])
      : await db.query("SELECT * FROM st_contracts WHERE subcontractor_id = $1 ORDER BY created_at DESC", [subcontractorId]);
    const list = [];
    for (const row of rows) {
      const [quote] = await db.query("SELECT q.number, d.client_name FROM quotes q JOIN dossiers d ON d.id = q.dossier_id WHERE q.id = $1", [row.quote_id]);
      list.push({ id: row.id, number: row.number, status: row.status, statusLabel: STATUS_LABELS[row.status], price: Number(row.price), quoteId: row.quote_id, quoteNumber: quote?.number, clientName: quote?.client_name, assignmentId: row.assignment_id, startsOn: isoDate(row.starts_on), endsOn: isoDate(row.ends_on), signedAt: row.signed_at });
    }
    return list;
  }

  // Création à la validation d'une attribution (appelée dans la transaction de la validation).
  // Avenant ST (parentContractId) : numéro du contrat initial suivi de « -A1 », « -A2 »…, dates reprises du contrat initial.
  async function createInTx(tx, { quoteRow, assignmentId, orderId, subcontractorId, price, userId, parentContractId = null }) {
    if (parentContractId) {
      const [parent] = await tx.query("SELECT * FROM st_contracts WHERE id = $1", [parentContractId]);
      if (!parent || parent.status === "cancelled") throw httpError(409, "Contrat initial introuvable ou annulé.");
      const [{ count }] = await tx.query("SELECT count(*)::int AS count FROM st_contracts WHERE parent_contract_id = $1", [parentContractId]);
      const [row] = await tx.query(
        `INSERT INTO st_contracts (number, quote_id, assignment_id, purchase_order_id, subcontractor_id, price, starts_on, ends_on, parent_contract_id, created_by) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING id, number`,
        [`${parent.number}-A${Number(count) + 1}`, quoteRow.id, assignmentId, orderId, subcontractorId, price, parent.starts_on, parent.ends_on, parentContractId, userId],
      );
      return row;
    }
    const [{ count }] = await tx.query("SELECT count(*)::int AS count FROM st_contracts WHERE quote_id IN (SELECT id FROM quotes WHERE number = $1) AND parent_contract_id IS NULL", [quoteRow.number]);
    const number = `CST-${quoteRow.number}-${String(Number(count) + 1).padStart(2, "0")}`;
    // Fiche D : dates des lots du ST au planning chantier (Nova Prod) s'il y en a, sinon le début des travaux du devis.
    const [assignment] = assignmentId ? await tx.query("SELECT lots FROM st_assignments WHERE id = $1", [assignmentId]) : [];
    const planned = await plannedWindowInTx(tx, quoteRow.id, assignment?.lots);
    const [row] = await tx.query(
      `INSERT INTO st_contracts (number, quote_id, assignment_id, purchase_order_id, subcontractor_id, price, starts_on, ends_on, created_by) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id, number`,
      [number, quoteRow.id, assignmentId, orderId, subcontractorId, price, planned?.startsOn || quoteRow.work_start_on || null, planned?.endsOn || null, userId],
    );
    return row;
  }

  async function update(id, input, { user, ip }) {
    permissions.require(user, "st.assign");
    const row = await loadRow(id);
    if (row.status !== "draft") throw httpError(409, "Contrat envoyé : il ne se modifie plus.");
    const startsOn = input.startsOn !== undefined ? isoDate(input.startsOn) : isoDate(row.starts_on);
    const endsOn = input.endsOn !== undefined ? isoDate(input.endsOn) : isoDate(row.ends_on);
    for (const value of [startsOn, endsOn]) if (value && !/^\d{4}-\d{2}-\d{2}$/.test(value)) throw httpError(400, "Date invalide.");
    await db.query("UPDATE st_contracts SET starts_on = $2, ends_on = $3, updated_at = now() WHERE id = $1", [id, startsOn, endsOn]);
    await auth.audit({ user, action: "contract.update", entity: "st_contract", entityId: id, details: { startsOn, endsOn }, ip });
    return get(id, user);
  }

  // Signatures électroniques enregistrées sur le contrat, avec le chemin de leur image pour le PDF.
  function signaturesOf(row) {
    const withImage = (value) => (value ? { ...value, imagePath: value.imageKey ? fileStore.resolve(value.imageKey) : null } : null);
    return { st: withImage(row.st_signature), company: withImage(row.company_signature) };
  }

  // PDF du contrat (ou de l'avenant) ; signatures : celles enregistrées, ou celles passées pour le document final.
  async function documentPdf(row, { signatures = null } = {}) {
    const contract = await out(row, { role: "admin" });
    const profile = await company.get();
    const context = { contract, company: profile, logoPath: profile.logoKey ? fileStore.resolve(profile.logoKey) : null, signatures: signatures || signaturesOf(row) };
    return row.parent_contract_id ? pdf.stAmendment(context) : pdf.stContract(context);
  }

  async function renderPdf(id, user) {
    if (!canRead(user)) throw httpError(403, "Accès réservé.");
    const row = await loadRow(id);
    return { buffer: await documentPdf(row), number: row.number };
  }

  // ---------- Signatures électroniques (appelées par esign.js) ----------
  async function applyStSignature(id, signature) {
    const row = await loadRow(id);
    if (row.status !== "sent") throw httpError(409, "Ce contrat n'attend plus de signature.");
    if (row.st_signature) throw httpError(409, "Le sous-traitant a déjà signé ce contrat.");
    await db.query("UPDATE st_contracts SET st_signature = $2::jsonb, updated_at = now() WHERE id = $1", [id, JSON.stringify(signature)]);
    await auth.audit({ user: null, action: "contract.st_signed", entity: "st_contract", entityId: id, details: { number: row.number, signer: signature.signerName, method: signature.method }, ip: signature.ip });
    return loadRow(id);
  }

  async function applyCompanySignature(id, signature, fileKey, { user, ip }) {
    const row = await loadRow(id);
    if (row.status !== "sent" || !row.st_signature) throw httpError(409, "Le contrat doit d'abord être signé par le sous-traitant.");
    await db.query("UPDATE st_contracts SET status = 'signed', signed_at = $2, signed_file_key = $3, company_signature = $4::jsonb, updated_at = now() WHERE id = $1", [id, signature.signedAt, fileKey, JSON.stringify(signature)]);
    await auth.audit({ user, action: "contract.signed", entity: "st_contract", entityId: id, details: { number: row.number, method: "electronic" }, ip });
    return loadRow(id);
  }

  async function acceptancePdf(row, signature = null) {
    const contract = await out(row, { role: "admin" });
    const profile = await company.get();
    return pdf.stAcceptance({ contract, company: profile, logoPath: profile.logoKey ? fileStore.resolve(profile.logoKey) : null, signature });
  }

  async function applyClientAcceptance(id, fileKey, { ip }) {
    const row = await loadRow(id);
    if (row.status === "cancelled") throw httpError(409, "Contrat annulé.");
    await db.query("UPDATE st_contracts SET client_accepted_at = now(), client_acceptance_file_key = $2, updated_at = now() WHERE id = $1", [id, fileKey]);
    await auth.audit({ user: null, action: "contract.client_accepted", entity: "st_contract", entityId: id, details: { number: row.number, method: "remote" }, ip });
  }

  // Envoi : fiche complète et documents du ST à jour ; la fiche est figée.
  async function markSent(id, { user, ip }) {
    permissions.require(user, "st.assign");
    const row = await loadRow(id);
    if (row.status !== "draft") throw httpError(409, "Ce contrat a déjà été envoyé.");
    const contract = await out(row, user);
    if (contract.compliance.blocked) throw httpError(409, `Envoi bloqué : ${contract.compliance.issues.filter((issue) => issue.level !== "expiring").map((issue) => issue.message).join(" · ")}.`, { code: "st_documents" });
    if (contract.missing.length) throw httpError(400, `Fiche incomplète : ${contract.missing.join(" · ")}.`, { code: "contract_incomplete" });
    await db.query("UPDATE st_contracts SET status = 'sent', sent_at = $2, fiche = $3::jsonb, updated_at = now() WHERE id = $1", [id, now().toISOString(), JSON.stringify(contract.fiche)]);
    await auth.audit({ user, action: "contract.sent", entity: "st_contract", entityId: id, details: { number: row.number }, ip });
    return get(id, user);
  }

  async function storeFile(file, name, { user, ip }) {
    if (!file?.dataUrl) throw httpError(400, "Joignez le document signé (PDF ou photo).");
    const stored = await fileStore.store({ name: file.name || name, type: file.type, dataUrl: file.dataUrl }, { user, ip });
    return stored.url.split("/").pop();
  }

  // Contrat signé par le ST puis par le patron (papier ou prestataire de signature) : dépôt du PDF.
  async function uploadSigned(id, input, { user, ip }) {
    permissions.require(user, "st.assign");
    const row = await loadRow(id);
    if (row.status !== "sent") throw httpError(409, row.status === "draft" ? "Envoyez d'abord le contrat au sous-traitant." : "Ce contrat n'attend pas de signature.");
    const key = await storeFile(input.file, `${row.number}-signe.pdf`, { user, ip });
    await db.query("UPDATE st_contracts SET status = 'signed', signed_at = $2, signed_file_key = $3, updated_at = now() WHERE id = $1", [id, now().toISOString(), key]);
    await auth.audit({ user, action: "contract.signed", entity: "st_contract", entityId: id, details: { number: row.number }, ip });
    return get(id, user);
  }

  // Annexe 1 : acceptation du sous-traitant par le client (loi de 1975, art. 3).
  async function uploadClientAcceptance(id, input, { user, ip }) {
    permissions.require(user, "st.assign");
    const row = await loadRow(id);
    if (row.status === "cancelled") throw httpError(409, "Contrat annulé.");
    if (row.status === "draft") throw httpError(409, "Envoyez d'abord le contrat au sous-traitant.");
    const key = await storeFile(input.file, `${row.number}-acceptation-client.pdf`, { user, ip });
    await db.query("UPDATE st_contracts SET client_accepted_at = $2, client_acceptance_file_key = $3, updated_at = now() WHERE id = $1", [id, now().toISOString(), key]);
    await auth.audit({ user, action: "contract.client_accepted", entity: "st_contract", entityId: id, details: { number: row.number }, ip });
    return get(id, user);
  }

  // ---------- PV de fin de chantier (annexe 2, article 9) ----------
  const addDays = (iso, days) => {
    const date = new Date(`${iso}T12:00:00Z`);
    date.setUTCDate(date.getUTCDate() + days);
    return date.toISOString().slice(0, 10);
  };
  const validDate = (value, label) => {
    const iso = isoDate(value);
    if (!iso || !/^\d{4}-\d{2}-\d{2}$/.test(iso)) throw httpError(400, `${label} : date manquante ou invalide.`);
    return iso;
  };

  // PV signé des deux côtés, déposé après la visite commune. Sans réserve, le solde de 10 % est débloqué.
  async function recordCompletion(id, input, { user, ip }) {
    permissions.require(user, "st.assign");
    const row = await loadRow(id);
    if (row.status !== "signed") throw httpError(409, "Le PV se dépose une fois le contrat signé.");
    if (row.parent_contract_id) throw httpError(409, "Le PV de fin de chantier se dépose sur le contrat initial : il vaut aussi pour ses avenants.");
    if ((row.completion_status || "none") !== "none") throw httpError(409, "Le PV de fin de chantier est déjà enregistré.");
    const visitOn = validDate(input.visitOn, "Date de la visite commune");
    if (visitOn > now().toISOString().slice(0, 10)) throw httpError(400, "La visite commune ne peut pas être dans le futur.");
    const reserves = (Array.isArray(input.reserves) ? input.reserves : [])
      .map((item) => ({ item: text(item?.item, 120), reserve: text(item?.reserve, 400), dueOn: isoDate(item?.dueOn) }))
      .filter((item) => item.reserve)
      .map((item) => ({ ...item, dueOn: item.dueOn && /^\d{4}-\d{2}-\d{2}$/.test(item.dueOn) ? item.dueOn : addDays(visitOn, 15) }));
    const key = await storeFile(input.file, `${row.number}-pv-fin-de-chantier.pdf`, { user, ip });
    const status = reserves.length ? "reserves" : "clear";
    const completion = { visitOn, reserves, signedFileKey: key, recordedAt: now().toISOString(), recordedBy: user?.id || null };
    await db.query(
      "UPDATE st_contracts SET completion = $2::jsonb, completion_status = $3, balance_unlocked_at = $4, updated_at = now() WHERE id = $1",
      [id, JSON.stringify(completion), status, status === "clear" ? now().toISOString() : null],
    );
    await auth.audit({ user, action: "contract.completion", entity: "st_contract", entityId: id, details: { number: row.number, visitOn, reserves: reserves.length }, ip });
    return get(id, user);
  }

  // Levée de toutes les réserves, constatée par écrit (article 9.2) : débloque le solde.
  async function liftReserves(id, input, { user, ip }) {
    permissions.require(user, "st.assign");
    const row = await loadRow(id);
    if (row.completion_status !== "reserves") throw httpError(409, "Aucune réserve en attente sur ce contrat.");
    const liftedOn = validDate(input.liftedOn, "Date de levée des réserves");
    if (liftedOn < row.completion.visitOn) throw httpError(400, "La levée ne peut pas précéder la visite commune.");
    const key = await storeFile(input.file, `${row.number}-levee-reserves.pdf`, { user, ip });
    const completion = { ...row.completion, liftedOn, liftedFileKey: key, liftedAt: now().toISOString(), liftedBy: user?.id || null };
    await db.query(
      "UPDATE st_contracts SET completion = $2::jsonb, completion_status = 'clear', balance_unlocked_at = $3, updated_at = now() WHERE id = $1",
      [id, JSON.stringify(completion), now().toISOString()],
    );
    await auth.audit({ user, action: "contract.reserves_lifted", entity: "st_contract", entityId: id, details: { number: row.number, liftedOn }, ip });
    return get(id, user);
  }

  async function renderCompletionPdf(id, user) {
    if (!canRead(user)) throw httpError(403, "Accès réservé.");
    const row = await loadRow(id);
    if (row.status === "draft" || row.status === "cancelled") throw httpError(409, "Le PV s'édite pour un contrat envoyé ou signé.");
    const contract = await out(row, user);
    const profile = await company.get();
    return { buffer: await pdf.stCompletion({ contract, company: profile, logoPath: profile.logoKey ? fileStore.resolve(profile.logoKey) : null }), number: row.number };
  }

  // ---------- Conformité des sous-traitants (cahier des charges § 10) ----------
  // Alerte 30 jours avant expiration, blocage après. Attestation de vigilance à redemander tous les 6 mois
  // pour un ST engagé sur 5 000 € HT ou plus (art. L. 8222-1 du Code du travail).
  const VIGILANCE_THRESHOLD = 5000;
  async function complianceAlerts(user) {
    permissions.require(user, "st.read");
    const list = await subcontractors.list();
    const engaged = await db.query(
      `SELECT subcontractor_id, count(*)::int AS count, coalesce(sum(price), 0)::float AS amount
         FROM st_contracts WHERE status <> 'cancelled' AND completion_status <> 'clear' GROUP BY subcontractor_id`,
    );
    const bySt = new Map(engaged.map((row) => [row.subcontractor_id, row]));
    const rank = { expired: 0, missing: 1, expiring: 2 };
    const alerts = [];
    for (const st of list) {
      const active = bySt.get(st.id);
      const activeContracts = active ? Number(active.count) : 0;
      const activeAmount = active ? Number(active.amount) : 0;
      // Sans contrat en cours, un document jamais fourni n'est pas une urgence ; un document périmé ou qui expire, si.
      const issues = st.compliance.issues
        .filter((issue) => activeContracts > 0 || issue.level !== "missing")
        .map((issue) => ({ ...issue, expiresOn: st.compliance.latest[issue.kind]?.expiresOn || null }))
        .sort((a, b) => rank[a.level] - rank[b.level] || String(a.expiresOn).localeCompare(String(b.expiresOn)));
      if (!issues.length) continue;
      const vigilanceRequired = activeAmount >= VIGILANCE_THRESHOLD;
      alerts.push({
        subcontractorId: st.id, name: st.name, email: st.email || "", contactName: st.contactName || "",
        activeContracts, activeAmount, vigilanceRequired,
        urssafToRequest: issues.some((issue) => issue.kind === "urssaf"),
        blocked: issues.some((issue) => issue.level !== "expiring"),
        issues,
      });
    }
    alerts.sort((a, b) => Number(b.blocked) - Number(a.blocked) || b.activeContracts - a.activeContracts || rank[a.issues[0].level] - rank[b.issues[0].level] || a.name.localeCompare(b.name, "fr"));
    return alerts;
  }

  // ---------- Recherche SIRET (API Recherche d'entreprises, sans clé) ----------
  async function siretLookup(siret, user, fetchImpl = globalThis.fetch) {
    permissions.require(user, "st.write");
    const clean = String(siret || "").replace(/\s/g, "");
    if (!/^\d{14}$/.test(clean)) throw httpError(400, "Le SIRET contient 14 chiffres.");
    let data;
    try {
      const response = await fetchImpl(`https://recherche-entreprises.api.gouv.fr/search?q=${clean}&per_page=1`, { headers: { Accept: "application/json" }, signal: AbortSignal.timeout(8000) });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      data = await response.json();
    } catch (error) {
      throw httpError(502, "Annuaire des entreprises injoignable : saisissez les informations à la main.");
    }
    const found = (data.results || [])[0];
    if (!found) throw httpError(404, "Aucune entreprise trouvée pour ce SIRET.");
    const establishment = (found.matching_etablissements || []).find((item) => item.siret === clean) || found.siege || {};
    const leader = (found.dirigeants || []).find((item) => item.type_dirigeant === "personne physique") || (found.dirigeants || [])[0];
    const titleCase = (value) => String(value || "").toLowerCase().replace(/(^|[\s'-])\p{L}/gu, (match) => match.toUpperCase());
    const leaderName = leader ? (leader.type_dirigeant === "personne morale" ? leader.denomination : [titleCase(leader.prenoms?.split(" ")[0]), String(leader.nom || "").toUpperCase()].filter(Boolean).join(" ")) : "";
    return {
      siret: clean,
      name: found.nom_raison_sociale || found.nom_complet || "",
      legalForm: LEGAL_FORMS[Number(found.nature_juridique)] || "",
      address: establishment.adresse || found.siege?.adresse || "",
      representative: leaderName ? `${leaderName}${leader.qualite ? `, ${String(leader.qualite).toLowerCase()}` : ""}` : "",
      active: (establishment.etat_administratif || found.etat_administratif) !== "F",
    };
  }

  // Contrats en attente de signature, par devis : statut « Contrat ST à signer » des cartes chantier.
  async function toSign(user) {
    if (!canRead(user)) return [];
    const rows = await db.query(
      `SELECT c.id, c.number, c.status, c.quote_id, c.st_signature IS NOT NULL AS st_signed, s.name AS st_name, d.project_id
         FROM st_contracts c JOIN subcontractors s ON s.id = c.subcontractor_id JOIN quotes q ON q.id = c.quote_id JOIN dossiers d ON d.id = q.dossier_id
        WHERE c.status IN ('draft', 'sent') ORDER BY c.number`,
    );
    return rows.map((row) => ({ id: row.id, number: row.number, quoteId: row.quote_id, projectId: row.project_id, subcontractorName: row.st_name, status: row.status, statusLabel: row.status === "draft" ? "à envoyer" : row.st_signed ? "à contresigner" : "attend la signature du ST" }));
  }

  return { get, listFor, createInTx, update, renderPdf, documentPdf, markSent, uploadSigned, uploadClientAcceptance, recordCompletion, liftReserves, renderCompletionPdf, complianceAlerts, siretLookup, buildFiche, loadRow, applyStSignature, applyCompanySignature, acceptancePdf, applyClientAcceptance, toSign, out };
}

module.exports = { createContracts, STATUS_LABELS, LEGAL_FORMS };
