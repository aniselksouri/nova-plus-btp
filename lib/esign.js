"use strict";

// Signature électronique intégrée à Nova+ (sans prestataire) : signature électronique simple au sens de
// l'article 25 du règlement eIDAS et des articles 1366-1367 du Code civil.
//
// Circuit : lien personnel envoyé par e-mail → le signataire lit le document → code à usage unique par SMS
// (ou par e-mail sans mobile) → signature à main levée → PDF final avec certificat de preuve.
// Preuves conservées : empreinte SHA-256 du document présenté, horodatage de chaque étape, IP, appareil,
// canal du code. Le lien et le code ne sont jamais stockés en clair.
//
// Documents : devis et avenants clients, contrats et avenants de sous-traitance (ST puis contre-signature
// du patron dans Nova+), annexe 1 (acceptation du ST par le client, loi de 1975).

const crypto = require("crypto");
const fs = require("fs");
const permissions = require("./permissions");
const { httpError } = require("./security");
const { isEmail, isMobile, maskPhone, maskEmail } = require("./messaging");

const CODE_TTL_MINUTES = 10;
const MAX_CODE_ATTEMPTS = 5;
const MAX_CODE_SENDS = 6;
const CODE_RESEND_SECONDS = 45;
const STATUS_LABELS = { pending: "En attente de signature", signed: "Signé", cancelled: "Lien annulé", expired: "Lien expiré", locked: "Lien bloqué (trop d'essais)" };

const pick = (input, key, fallback) => (input[key] !== undefined && input[key] !== null ? input[key] : fallback);
const sha256 = (value) => crypto.createHash("sha256").update(value).digest("hex");
const text = (value, max = 200) => String(value ?? "").trim().slice(0, max);
const moneyFr = (value) => new Intl.NumberFormat("fr-FR", { style: "currency", currency: "EUR" }).format(Number(value || 0));
const dateFr = (value) => new Date(value).toLocaleDateString("fr-FR", { timeZone: "Europe/Paris", day: "numeric", month: "long", year: "numeric" });

function createEsign(db, { auth, company, fileStore, messaging, quotes, contracts, subcontractors, now, hooks = {} }) {
  now = now || (() => new Date());
  // Types de documents ajoutés par d'autres modules (documents chantier de Nova Prod) :
  // { permission, stillSignable(row), info(row), complete(row, ctx) → { signedFileKey, attachments } }.
  const extraTypes = new Map();
  const registerType = (type, handler) => extraTypes.set(type, handler);

  // ---------- Outils ----------
  async function storePdf(buffer, name, ctx) {
    const stored = await fileStore.store({ name, type: "application/pdf", dataUrl: `data:application/pdf;base64,${buffer.toString("base64")}` }, ctx);
    return { key: stored.url.split("/").pop(), sha256: stored.sha256 };
  }

  async function storeSignatureImage(image, name, ctx) {
    if (!/^data:image\/png;base64,/.test(String(image || ""))) throw httpError(400, "Signature manquante : signez dans le cadre.");
    if (image.length > 600 * 1024) throw httpError(413, "Signature trop lourde.");
    const stored = await fileStore.store({ name, type: "image/png", dataUrl: image }, ctx);
    return stored.url.split("/").pop();
  }

  function readFile(key) {
    const filePath = key ? fileStore.resolve(key) : null;
    if (!filePath || !fs.existsSync(filePath)) throw httpError(404, "Document introuvable.");
    return fs.readFileSync(filePath);
  }

  const pushEvent = (evidence, event) => ({ ...evidence, timeline: [...(evidence?.timeline || []), event] });

  function contactsOf({ email, phone }) {
    const cleanEmail = text(email, 200);
    if (!isEmail(cleanEmail)) throw httpError(400, "Adresse e-mail du signataire manquante ou invalide : le lien de signature part par e-mail.", { code: "signer_email" });
    const cleanPhone = text(phone, 40);
    return { email: cleanEmail, phone: isMobile(cleanPhone) ? cleanPhone : "", channel: isMobile(cleanPhone) ? "sms" : "email" };
  }

  // Lien en cours remplacé : un seul lien valable par document.
  async function cancelPending(type, documentId, reason, userId = null) {
    await db.query(
      "UPDATE signature_requests SET status = 'cancelled', cancelled_at = now(), cancelled_by = $3, cancel_reason = $4 WHERE document_type = $1 AND document_id = $2 AND status = 'pending'",
      [type, documentId, userId, reason],
    );
  }

  async function createRequest({ type, documentId, role, signerName, contacts, buffer, fileName, version = "", validDays = 30, user, ip }) {
    messaging.requireAvailable();
    await cancelPending(type, documentId, "Nouveau lien envoyé", user?.id);
    const file = await storePdf(buffer, fileName, { user, ip });
    const token = crypto.randomBytes(32).toString("base64url");
    const expires = new Date(now().getTime() + Math.max(7, validDays) * 86400000);
    const [row] = await db.query(
      `INSERT INTO signature_requests (token_hash, document_type, document_id, signer_role, signer_name, signer_email, signer_phone, document_sha256, document_file_key, document_version, otp_channel, expires_at, evidence, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13::jsonb, $14) RETURNING *`,
      [sha256(token), type, documentId, role, text(signerName, 160), contacts.email, contacts.phone, file.sha256, file.key, version, contacts.channel, expires.toISOString(),
        JSON.stringify({ timeline: [{ event: "sent", at: now().toISOString(), to: contacts.email, by: user?.email || null }] }), user?.id || null],
    );
    return { row, token, link: (origin) => `${origin}/signer.html#${token}` };
  }

  async function sendLink({ row, link }, { origin, subject, title, paragraphs, buttonLabel, user }) {
    const url = link(origin);
    const code = row.otp_channel === "sms" ? `un code vous sera envoyé par SMS au ${maskPhone(row.signer_phone)}` : `un code vous sera envoyé à cette adresse e-mail`;
    try {
      await messaging.sendEmail({
        to: row.signer_email, toName: row.signer_name, subject, title, paragraphs,
        button: { label: buttonLabel, url },
        note: `Pour confirmer votre identité au moment de signer, ${code}. Ce lien personnel est valable jusqu'au ${dateFr(row.expires_at)} : ne le transférez pas.`,
        category: "signature", entity: row.document_type, entityId: row.document_id,
      }, { userId: user?.id || null });
    } catch (error) {
      await db.query("UPDATE signature_requests SET status = 'cancelled', cancelled_at = now(), cancel_reason = 'Envoi impossible' WHERE id = $1", [row.id]);
      throw error;
    }
  }

  function requestOut(row) {
    if (!row) return null;
    return {
      id: row.id, status: row.status, statusLabel: STATUS_LABELS[row.status], signerName: row.signer_name, email: row.signer_email,
      phoneMasked: maskPhone(row.signer_phone), channel: row.otp_channel, sentAt: row.created_at, viewedAt: row.viewed_at, signedAt: row.signed_at, expiresAt: row.expires_at,
      cancelReason: row.cancel_reason || null,
    };
  }

  async function latestFor(type, documentId) {
    const [row] = await db.query("SELECT * FROM signature_requests WHERE document_type = $1 AND document_id = $2 ORDER BY created_at DESC LIMIT 1", [type, documentId]);
    return requestOut(row);
  }

  // ---------- Envoi pour signature (utilisateurs connectés) ----------
  async function requestQuote(id, input, { user, ip, origin }) {
    permissions.require(user, "quotes.write");
    messaging.requireAvailable();
    const prepared = await quotes.prepareRemote(id, { user, ip });
    const { row, dossier } = prepared;
    const contacts = contactsOf({ email: pick(input, "email", dossier.client_email), phone: pick(input, "phone", dossier.client_phone) });
    // Coordonnées saisies à l'envoi : reportées sur le dossier quand il n'en avait pas.
    if (!dossier.client_email || (!dossier.client_phone && contacts.phone)) {
      await db.query("UPDATE dossiers SET client_email = CASE WHEN client_email = '' THEN $2 ELSE client_email END, client_phone = CASE WHEN client_phone = '' THEN $3 ELSE client_phone END, updated_at = now() WHERE id = $1", [dossier.id, contacts.email, contacts.phone]);
    }
    const profile = await company.get();
    const label = row.amendment_no ? `l'avenant n° ${row.amendment_no} au devis n° ${row.number}` : `le devis n° ${row.number}`;
    const signerName = text(input.signerName, 160) || dossier.client_name;
    const created = await createRequest({
      type: "quote", documentId: id, role: "client", signerName, contacts, buffer: prepared.buffer,
      fileName: `devis-${row.number}${row.amendment_no ? `-avenant-${row.amendment_no}` : ""}-a-signer.pdf`, version: prepared.version, validDays: Number(row.valid_days || 30), user, ip,
    });
    await sendLink(created, {
      origin, user,
      subject: `${row.amendment_no ? "Avenant" : "Devis"} n° ${row.number} à signer · ${profile.name || "Nova+"}`,
      title: row.amendment_no ? "Votre avenant est prêt à signer" : "Votre devis est prêt à signer",
      paragraphs: [`Bonjour ${signerName},`, `${profile.name || "Notre entreprise"} vous adresse ${label}, d'un montant de ${moneyFr(prepared.total)} TTC.`, "Vous pouvez le lire et le signer en ligne, depuis votre téléphone ou votre ordinateur, en deux minutes."],
      buttonLabel: row.amendment_no ? "Lire et signer l'avenant" : "Lire et signer le devis",
    });
    await db.query("INSERT INTO signature_events (document_type, document_id, event, recipient, method, document_sha256, user_id, ip) VALUES ('quote', $1, 'sent', $2, 'remote', $3, $4, $5)", [id, contacts.email, created.row.document_sha256, user.id, ip]);
    await auth.audit({ user, action: "esign.requested", entity: "quote", entityId: id, details: { to: contacts.email, channel: contacts.channel }, ip });
    return { request: requestOut(created.row), quote: await quotes.getQuote(id, user) };
  }

  async function stContacts(row, input) {
    const [st] = await db.query("SELECT * FROM subcontractors WHERE id = $1", [row.subcontractor_id]);
    const contacts = contactsOf({ email: pick(input, "email", st.email), phone: pick(input, "phone", st.phone) });
    if (!st.email && contacts.email) await db.query("UPDATE subcontractors SET email = $2, updated_at = now() WHERE id = $1 AND email = ''", [st.id, contacts.email]);
    if (!st.phone && contacts.phone) await db.query("UPDATE subcontractors SET phone = $2, updated_at = now() WHERE id = $1 AND phone = ''", [st.id, contacts.phone]);
    return { st, contacts, signerName: text(input.signerName, 160) || String(st.representative || "").split(",")[0].trim() || st.contact_name || st.name };
  }

  async function requestContract(id, input, { user, ip, origin }) {
    permissions.require(user, "st.assign");
    messaging.requireAvailable();
    let row = await contracts.loadRow(id);
    if (row.status === "draft") {
      await contracts.markSent(id, { user, ip });
      row = await contracts.loadRow(id);
    }
    if (row.status !== "sent") throw httpError(409, "Ce contrat n'attend pas de signature.");
    if (row.st_signature) throw httpError(409, "Le sous-traitant a déjà signé : il reste votre contre-signature.");
    const { st, contacts, signerName } = await stContacts(row, input);
    const profile = await company.get();
    const amendment = Boolean(row.parent_contract_id);
    const buffer = await contracts.documentPdf(row);
    const created = await createRequest({ type: "st_contract", documentId: id, role: "subcontractor", signerName, contacts, buffer, fileName: `${row.number}-a-signer.pdf`, validDays: 30, user, ip });
    await sendLink(created, {
      origin, user,
      subject: `${amendment ? "Avenant" : "Contrat de sous-traitance"} ${row.number} à signer · ${profile.name || "Nova+"}`,
      title: amendment ? "Avenant à votre contrat de sous-traitance" : "Votre contrat de sous-traitance est prêt",
      paragraphs: [`Bonjour ${signerName},`, `${profile.name || "Notre entreprise"} vous adresse ${amendment ? "l'avenant" : "le contrat de sous-traitance"} n° ${row.number} (${st.name}, ${moneyFr(row.price)} HT).`, `Lisez-le et signez-le en ligne. ${profile.representative ? profile.representative.split(",")[0] : "Le dirigeant"} le contresignera ensuite et vous recevrez l'exemplaire définitif par e-mail.`],
      buttonLabel: amendment ? "Lire et signer l'avenant" : "Lire et signer le contrat",
    });
    await auth.audit({ user, action: "esign.requested", entity: "st_contract", entityId: id, details: { to: contacts.email, channel: contacts.channel }, ip });
    return contracts.get(id, user);
  }

  async function requestAcceptance(id, input, { user, ip, origin }) {
    permissions.require(user, "st.assign");
    messaging.requireAvailable();
    const row = await contracts.loadRow(id);
    if (row.parent_contract_id) throw httpError(409, "L'acceptation du sous-traitant se signe sur le contrat initial.");
    if (!["sent", "signed"].includes(row.status)) throw httpError(409, "Envoyez d'abord le contrat au sous-traitant.");
    if (row.client_accepted_at) throw httpError(409, "Le client a déjà accepté ce sous-traitant.");
    const [dossier] = await db.query("SELECT d.* FROM dossiers d JOIN quotes q ON q.dossier_id = d.id WHERE q.id = $1", [row.quote_id]);
    const contacts = contactsOf({ email: pick(input, "email", dossier.client_email), phone: pick(input, "phone", dossier.client_phone) });
    const profile = await company.get();
    const [st] = await db.query("SELECT name FROM subcontractors WHERE id = $1", [row.subcontractor_id]);
    const signerName = text(input.signerName, 160) || dossier.client_name;
    const buffer = await contracts.acceptancePdf(row);
    const created = await createRequest({ type: "st_acceptance", documentId: id, role: "client", signerName, contacts, buffer, fileName: `${row.number}-acceptation-client.pdf`, validDays: 30, user, ip });
    await sendLink(created, {
      origin, user,
      subject: `Votre chantier : acceptation de l'entreprise ${st.name} · ${profile.name || "Nova+"}`,
      title: "Acceptation d'un sous-traitant sur votre chantier",
      paragraphs: [`Bonjour ${signerName},`, `Pour une partie des travaux, ${profile.name || "notre entreprise"} fait appel à l'entreprise ${st.name}. La loi (n° 75-1334 du 31 décembre 1975) prévoit que vous l'acceptiez et agréiez ses conditions de paiement.`, "Cela ne change rien à votre devis ni à vos paiements : il s'agit d'une formalité qui protège le chantier."],
      buttonLabel: "Lire et signer l'acceptation",
    });
    await auth.audit({ user, action: "esign.requested", entity: "st_acceptance", entityId: id, details: { to: contacts.email, channel: contacts.channel }, ip });
    return contracts.get(id, user);
  }

  async function cancelRequest(requestId, { user, ip }) {
    const [row] = await db.query("SELECT * FROM signature_requests WHERE id = $1", [requestId]);
    if (!row) throw httpError(404, "Demande de signature introuvable.");
    permissions.require(user, extraTypes.get(row.document_type)?.permission || (row.document_type === "quote" ? "quotes.write" : "st.assign"));
    if (row.status !== "pending") throw httpError(409, "Ce lien n'est plus actif.");
    await db.query("UPDATE signature_requests SET status = 'cancelled', cancelled_at = now(), cancelled_by = $2, cancel_reason = 'Annulé par l''entreprise' WHERE id = $1", [requestId, user.id]);
    await auth.audit({ user, action: "esign.cancelled", entity: row.document_type, entityId: row.document_id, ip });
    return { ok: true };
  }

  // Contre-signature du patron dans Nova+ (après la signature du ST) : PDF définitif envoyé au ST.
  async function countersign(id, input, { user, ip, userAgent }) {
    permissions.require(user, "st.assign_validate", "Réservé au patron (administrateur).");
    const row = await contracts.loadRow(id);
    if (row.status !== "sent" || !row.st_signature) throw httpError(409, "Le sous-traitant doit signer avant vous.");
    const profile = await company.get();
    const imageKey = await storeSignatureImage(input.signatureImage, `signature-${row.number}-entreprise.png`, { user, ip });
    const signedAt = now().toISOString();
    const companySignature = {
      method: "account", signerName: profile.representative || user.display_name, userEmail: user.email, signedAt, ip, userAgent: text(userAgent, 200), imageKey,
      documentSha256: row.st_signature.documentSha256,
    };
    const withImage = (value) => ({ ...value, imagePath: fileStore.resolve(value.imageKey) });
    const buffer = await contracts.documentPdf(row, { signatures: { st: withImage(row.st_signature), company: withImage(companySignature) } });
    const file = await storePdf(buffer, `${row.number}-signe.pdf`, { user, ip });
    await contracts.applyCompanySignature(id, companySignature, file.key, { user, ip });
    const [st] = await db.query("SELECT name, email, contact_name FROM subcontractors WHERE id = $1", [row.subcontractor_id]);
    if (isEmail(st?.email) && messaging.mode !== "off") {
      await messaging.sendEmail({
        to: st.email, toName: row.st_signature.signerName, subject: `${row.parent_contract_id ? "Avenant" : "Contrat"} ${row.number} signé · ${profile.name || "Nova+"}`,
        title: "Votre exemplaire signé",
        paragraphs: [`Bonjour ${row.st_signature.signerName},`, `${row.parent_contract_id ? "L'avenant" : "Le contrat de sous-traitance"} n° ${row.number} est maintenant signé par les deux parties. Votre exemplaire est joint à cet e-mail, avec son certificat de signature.`],
        attachments: [{ name: `${row.number}-signe.pdf`, content: buffer.toString("base64") }],
        category: "signature", entity: "st_contract", entityId: id,
      }, { userId: user.id, throwOnError: false });
    }
    return contracts.get(id, user);
  }

  // ---------- Page publique de signature ----------
  async function find(token) {
    const clean = String(token || "").trim();
    if (!/^[A-Za-z0-9_-]{30,80}$/.test(clean)) throw httpError(404, "Lien de signature inconnu.");
    const [row] = await db.query("SELECT * FROM signature_requests WHERE token_hash = $1", [sha256(clean)]);
    if (!row) throw httpError(404, "Lien de signature inconnu ou remplacé par un lien plus récent.");
    if (row.status === "pending" && new Date(row.expires_at) < now()) {
      await db.query("UPDATE signature_requests SET status = 'expired' WHERE id = $1", [row.id]);
      row.status = "expired";
    }
    return row;
  }

  // Le document est-il toujours celui qui doit être signé ? Sinon le lien est annulé.
  async function stillSignable(row) {
    if (extraTypes.has(row.document_type)) return extraTypes.get(row.document_type).stillSignable(row);
    if (row.document_type === "quote") {
      const state = await quotes.remoteState(row.document_id);
      if (!state || state.status !== "sent") return state?.status === "signed" ? "Ce devis a déjà été signé." : "Ce devis a été modifié ou retiré : un nouveau lien vous sera envoyé si nécessaire.";
      return null;
    }
    const contract = await contracts.loadRow(row.document_id).catch(() => null);
    if (!contract || contract.status === "cancelled") return "Ce contrat a été annulé.";
    if (row.document_type === "st_contract" && (contract.status !== "sent" || contract.st_signature)) return "Ce contrat a déjà été signé.";
    if (row.document_type === "st_acceptance" && contract.client_accepted_at) return "Cette acceptation a déjà été signée.";
    return null;
  }

  async function documentInfo(row) {
    const profile = await company.get();
    const base = { companyName: profile.name || "", companyEmail: profile.email || "", companyPhone: profile.phone || "" };
    if (extraTypes.has(row.document_type)) return { ...base, reducedVat: null, offPremises: false, ...(await extraTypes.get(row.document_type).info(row)) };
    if (row.document_type === "quote") {
      const state = await quotes.remoteState(row.document_id);
      const q = state.row;
      const reducedRates = (q.totals?.vatLines || []).filter((entry) => entry.rate < 20 && entry.base !== 0).map((entry) => Number(entry.rate));
      return {
        ...base,
        kind: q.amendment_no ? "Avenant" : "Devis",
        title: q.amendment_no ? `Avenant n° ${q.amendment_no} au devis n° ${q.number}` : `Devis n° ${q.number}`,
        subtitle: q.title || "",
        amount: `${moneyFr(q.totals?.total || 0)} TTC`,
        consentLabel: `Bon pour accord : j'accepte ${q.amendment_no ? "l'avenant" : "le devis"} n° ${q.number} d'un montant de ${moneyFr(q.totals?.total || 0)} TTC et ses conditions.`,
        reducedVat: reducedRates.length ? { rates: reducedRates, mention: [profile.documents?.reducedVatMention, reducedRates.includes(5.5) ? profile.documents?.energyVatMention : ""].filter(Boolean).join(" ") } : null,
        offPremises: Boolean(q.off_premises),
        buttonLabel: q.amendment_no ? "Signer l'avenant" : "Signer le devis",
      };
    }
    const contract = await contracts.loadRow(row.document_id);
    const [st] = await db.query("SELECT name FROM subcontractors WHERE id = $1", [contract.subcontractor_id]);
    if (row.document_type === "st_acceptance") {
      return {
        ...base, kind: "Acceptation", title: "Acceptation du sous-traitant", subtitle: `${st.name} · contrat ${contract.number}`, amount: `${moneyFr(contract.price)} HT`,
        consentLabel: `J'accepte l'entreprise ${st.name} comme sous-traitant sur mon chantier et j'agrée ses conditions de paiement (loi n° 75-1334 du 31 décembre 1975).`,
        reducedVat: null, offPremises: false, buttonLabel: "Signer l'acceptation",
      };
    }
    const amendment = Boolean(contract.parent_contract_id);
    return {
      ...base,
      kind: amendment ? "Avenant" : "Contrat",
      title: amendment ? `Avenant n° ${contract.number}` : `Contrat de sous-traitance n° ${contract.number}`,
      subtitle: st.name, amount: `${moneyFr(contract.price)} HT`,
      consentLabel: `Lu et approuvé : j'accepte ${amendment ? "l'avenant" : "le contrat de sous-traitance"} n° ${contract.number} et ses conditions, au nom de ${st.name}.`,
      reducedVat: null, offPremises: false, buttonLabel: amendment ? "Signer l'avenant" : "Signer le contrat",
    };
  }

  async function publicView(token, { ip, userAgent }) {
    const row = await find(token);
    const info = await documentInfo(row).catch(() => ({}));
    const out = { status: row.status, statusLabel: STATUS_LABELS[row.status], signerName: row.signer_name, channel: row.otp_channel, sentTo: row.otp_channel === "sms" ? maskPhone(row.signer_phone) : maskEmail(row.signer_email), signedAt: row.signed_at, expiresAt: row.expires_at, ...info };
    if (row.status !== "pending") return out;
    const reason = await stillSignable(row);
    if (reason) {
      await db.query("UPDATE signature_requests SET status = 'cancelled', cancelled_at = now(), cancel_reason = $2 WHERE id = $1", [row.id, reason]);
      return { ...out, status: "cancelled", statusLabel: STATUS_LABELS.cancelled, reason };
    }
    if (!row.viewed_at) {
      const at = now().toISOString();
      await db.query("UPDATE signature_requests SET viewed_at = $2, evidence = $3::jsonb WHERE id = $1", [row.id, at, JSON.stringify(pushEvent(row.evidence, { event: "viewed", at, ip, userAgent: text(userAgent, 200) }))]);
      if (row.document_type === "quote") await db.query("INSERT INTO signature_events (document_type, document_id, event, recipient, method, document_sha256, ip) VALUES ('quote', $1, 'opened', $2, 'remote', $3, $4)", [row.document_id, row.signer_email, row.document_sha256, ip]);
    }
    return out;
  }

  async function publicDocument(token) {
    const row = await find(token);
    const signed = row.status === "signed" && row.signed_file_key;
    return { buffer: readFile(signed ? row.signed_file_key : row.document_file_key), name: signed ? "document-signe.pdf" : "document-a-signer.pdf" };
  }

  async function sendCode(token, { ip, userAgent }) {
    const row = await find(token);
    if (row.status !== "pending") throw httpError(409, `Ce lien n'est plus actif (${STATUS_LABELS[row.status].toLowerCase()}).`);
    const reason = await stillSignable(row);
    if (reason) throw httpError(409, reason);
    if (row.otp_sent_at && now() - new Date(row.otp_sent_at) < CODE_RESEND_SECONDS * 1000) throw httpError(429, "Un code vient de partir : patientez quelques secondes avant d'en redemander un.");
    if (row.otp_sends >= MAX_CODE_SENDS) throw httpError(429, "Trop de codes demandés pour ce lien : contactez l'entreprise pour en recevoir un nouveau.");
    const code = String(crypto.randomInt(0, 1000000)).padStart(6, "0");
    const profile = await company.get();
    const name = profile.name || "Nova+";
    const at = now();
    if (row.otp_channel === "sms") {
      await messaging.sendSms({ to: row.signer_phone, toName: row.signer_name, content: `${name} : votre code de signature est ${code}. Valable ${CODE_TTL_MINUTES} minutes. Ne le communiquez à personne.`, logContent: `${name} : votre code de signature est ••••••.`, category: "signature-code", entity: row.document_type, entityId: row.document_id });
    } else {
      await messaging.sendEmail({ to: row.signer_email, toName: row.signer_name, subject: `Votre code de signature · ${name}`, title: "Votre code de signature", paragraphs: [`Votre code : ${code}`, `Il est valable ${CODE_TTL_MINUTES} minutes. Ne le communiquez à personne : ${name} ne vous le demandera jamais par téléphone.`], logParagraphs: ["Votre code : ••••••"], category: "signature-code", entity: row.document_type, entityId: row.document_id });
    }
    await db.query(
      "UPDATE signature_requests SET otp_hash = $2, otp_expires_at = $3, otp_sent_at = $4, otp_attempts = 0, otp_sends = otp_sends + 1, evidence = $5::jsonb WHERE id = $1",
      [row.id, sha256(`${row.id}:${code}`), new Date(at.getTime() + CODE_TTL_MINUTES * 60000).toISOString(), at.toISOString(), JSON.stringify(pushEvent(row.evidence, { event: "code_sent", at: at.toISOString(), channel: row.otp_channel, ip, userAgent: text(userAgent, 200) }))],
    );
    return { channel: row.otp_channel, sentTo: row.otp_channel === "sms" ? maskPhone(row.signer_phone) : maskEmail(row.signer_email), expiresInMinutes: CODE_TTL_MINUTES };
  }

  async function checkCode(row, code) {
    if (!row.otp_hash || !row.otp_expires_at) throw httpError(400, "Demandez d'abord votre code de confirmation.");
    if (new Date(row.otp_expires_at) < now()) throw httpError(400, "Ce code a expiré : demandez-en un nouveau.");
    const given = Buffer.from(sha256(`${row.id}:${String(code || "").replace(/\s/g, "")}`));
    const expected = Buffer.from(row.otp_hash);
    if (given.length === expected.length && crypto.timingSafeEqual(given, expected)) return;
    const attempts = row.otp_attempts + 1;
    if (attempts >= MAX_CODE_ATTEMPTS) {
      await db.query("UPDATE signature_requests SET otp_attempts = $2, status = 'locked' WHERE id = $1", [row.id, attempts]);
      throw httpError(423, "Trop d'essais : ce lien est bloqué par sécurité. Contactez l'entreprise pour en recevoir un nouveau.");
    }
    await db.query("UPDATE signature_requests SET otp_attempts = $2 WHERE id = $1", [row.id, attempts]);
    const left = MAX_CODE_ATTEMPTS - attempts;
    throw httpError(400, `Code incorrect. Il vous reste ${left} essai${left > 1 ? "s" : ""}.`);
  }

  async function actorFor(row) {
    const [creator] = row.created_by ? await db.query("SELECT * FROM users WHERE id = $1", [row.created_by]) : [];
    if (creator) return creator;
    const [admin] = await db.query("SELECT * FROM users WHERE role = 'admin' AND active ORDER BY created_at LIMIT 1");
    return admin;
  }

  async function complete(token, input, { ip, userAgent }) {
    const row = await find(token);
    if (row.status !== "pending") throw httpError(409, `Ce lien n'est plus actif (${STATUS_LABELS[row.status].toLowerCase()}).`);
    const reason = await stillSignable(row);
    if (reason) throw httpError(409, reason);
    const info = await documentInfo(row);
    // Contrôles du formulaire avant le code : un code valide n'est consommé que par une signature complète.
    if (input.accepted !== true) throw httpError(400, "Cochez la case d'accord pour signer.");
    if (!/^data:image\/png;base64,/.test(String(input.signatureImage || ""))) throw httpError(400, "Signature manquante : signez dans le cadre.");
    if (info.reducedVat && input.reducedVatCertified !== true) throw httpError(400, "TVA à taux réduit : cochez l'attestation pour signer.");
    await checkCode(row, input.code);
    await db.query("UPDATE signature_requests SET otp_hash = NULL WHERE id = $1", [row.id]);

    const signedAt = now().toISOString();
    const evidence = {
      requestId: row.id, email: row.signer_email, emailMasked: maskEmail(row.signer_email), phoneMasked: maskPhone(row.signer_phone), otpChannel: row.otp_channel,
      sentAt: new Date(row.created_at).toISOString(), viewedAt: row.viewed_at ? new Date(row.viewed_at).toISOString() : null, codeSentAt: row.otp_sent_at ? new Date(row.otp_sent_at).toISOString() : null,
      documentSha256: row.document_sha256, consent: info.consentLabel,
    };
    const ctx = { user: null, ip };
    let signedFileKey = null;
    let imageKey = null;
    let attachment = null;
    let attachments = null;
    if (extraTypes.has(row.document_type)) {
      imageKey = await storeSignatureImage(input.signatureImage, `signature-${row.document_type}-${row.id}.png`, ctx);
      const done = await extraTypes.get(row.document_type).complete(row, { imageKey, imagePath: fileStore.resolve(imageKey), evidence, signedAt, ip, userAgent: text(userAgent, 200), info });
      signedFileKey = done.signedFileKey;
      attachments = done.attachments || null;
    } else if (row.document_type === "quote") {
      const actor = await actorFor(row);
      const result = await quotes.sign(row.document_id, {
        method: "remote", signerName: row.signer_name, signatureImage: input.signatureImage, accepted: true,
        reducedVatCertified: input.reducedVatCertified === true, earlyStartRequested: input.earlyStartRequested === true, remote: evidence,
      }, { user: actor, ip, userAgent });
      const [signedRow] = await db.query("SELECT signed_file_key, signature FROM quotes WHERE id = $1", [row.document_id]);
      signedFileKey = signedRow.signed_file_key;
      imageKey = signedRow.signature?.imageKey || null;
      if (hooks.quoteSigned) await hooks.quoteSigned(result.quote).catch(() => {});
    } else if (row.document_type === "st_contract") {
      imageKey = await storeSignatureImage(input.signatureImage, `signature-st-${row.id}.png`, ctx);
      await contracts.applyStSignature(row.document_id, { method: "remote", signerName: row.signer_name, signedAt, ip, userAgent: text(userAgent, 200), imageKey, documentSha256: row.document_sha256, remote: evidence, consentLabel: info.consentLabel });
    } else {
      imageKey = await storeSignatureImage(input.signatureImage, `signature-acceptation-${row.id}.png`, ctx);
      const contract = await contracts.loadRow(row.document_id);
      const buffer = await contracts.acceptancePdf(contract, { method: "remote", signerName: row.signer_name, signedAt, ip, userAgent: text(userAgent, 200), imagePath: fileStore.resolve(imageKey), documentSha256: row.document_sha256, remote: evidence });
      const file = await storePdf(buffer, `${contract.number}-acceptation-client-signee.pdf`, ctx);
      signedFileKey = file.key;
      attachment = buffer;
      await contracts.applyClientAcceptance(row.document_id, file.key, { ip });
    }
    const finalEvidence = pushEvent({ ...row.evidence, ...evidence }, { event: "signed", at: signedAt, ip, userAgent: text(userAgent, 200) });
    await db.query("UPDATE signature_requests SET status = 'signed', signed_at = $2, signature_image_key = $3, signed_file_key = $4, evidence = $5::jsonb WHERE id = $1", [row.id, signedAt, imageKey, signedFileKey, JSON.stringify(finalEvidence)]);

    // Copie du document signé au signataire (support durable) ; un échec d'envoi ne remet pas la signature en cause.
    const profile = await company.get();
    if (signedFileKey && !attachment && !attachments) attachment = readFile(signedFileKey);
    await messaging.sendEmail({
      to: row.signer_email, toName: row.signer_name,
      subject: `${info.title} : signature enregistrée · ${profile.name || "Nova+"}`,
      title: "Signature enregistrée",
      paragraphs: [`Bonjour ${row.signer_name},`, `Votre signature du document « ${info.title} » est enregistrée le ${dateFr(signedAt)}.`,
        row.document_type === "st_contract" ? `${profile.name || "L'entreprise"} va maintenant le contresigner ; vous recevrez l'exemplaire définitif par e-mail.` : "Votre exemplaire signé est joint à cet e-mail, avec son certificat de signature. Conservez-le."],
      attachments: attachments
        ? attachments.map((file) => ({ name: file.name, content: file.buffer.toString("base64") }))
        : attachment ? [{ name: `${info.title.replace(/[^\w-]+/g, "-")}-signe.pdf`, content: attachment.toString("base64") }] : [],
      category: "signature", entity: row.document_type, entityId: row.document_id,
    }, { throwOnError: false }).catch(() => {});
    // Le patron est prévenu qu'un contrat attend sa contre-signature.
    if (row.document_type === "st_contract" && isEmail(profile.email)) {
      await messaging.sendEmail({ to: profile.email, subject: `Contrat ${info.title.split("n° ")[1] || ""} signé par le sous-traitant : à contresigner`, title: "Un contrat attend votre signature", paragraphs: [`${row.signer_name} (${info.subtitle}) a signé le ${info.title.toLowerCase()}.`, "Ouvrez la fiche du contrat dans Nova+ pour le contresigner : le sous-traitant recevra alors son exemplaire."], category: "signature", entity: "st_contract", entityId: row.document_id }, { throwOnError: false }).catch(() => {});
    }
    return { status: "signed", signedAt, title: info.title };
  }

  return {
    requestQuote, requestContract, requestAcceptance, cancelRequest, countersign, latestFor, publicView, publicDocument, sendCode, complete, STATUS_LABELS,
    // Pour les types enregistrés par d'autres modules.
    registerType, createRequest, sendLink, requestOut, contactsOf, readFile,
  };
}

module.exports = { createEsign };
