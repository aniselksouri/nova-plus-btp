"use strict";

// Relances automatiques par e-mail (Brevo), activables séparément dans les réglages de l'entreprise :
// - paiements clients (§ 8) : facture envoyée et non réglée → J+3, J+10, J+20 après l'échéance ;
// - documents des sous-traitants (§ 10) : alerte 30 jours avant expiration, puis rappel chaque semaine
//   (4 fois au plus) tant qu'un document est périmé ou manquant ; l'attestation de vigilance URSSAF est
//   redemandée tous les 6 mois pour un ST engagé sur 5 000 € HT ou plus.
// Une relance n'est jamais envoyée deux fois (table reminders) ; tout est tracé dans le journal des envois.

const permissions = require("./permissions");
const { httpError } = require("./security");
const { isEmail } = require("./messaging");

const DOC_NAMES = { kbis: "Kbis ou carte d'artisan", urssaf: "Attestation de vigilance URSSAF", decennale: "Attestation d'assurance décennale", rc_pro: "Attestation d'assurance RC pro" };
const CLIENT_STAGES = [
  { stage: "j20", days: 20, label: "3e relance (J+20)" },
  { stage: "j10", days: 10, label: "2e relance (J+10)" },
  { stage: "j3", days: 3, label: "1re relance (J+3)" },
];
const ST_REPEAT_DAYS = 7;
const ST_MAX_REPEATS = 4;
const SYSTEM = { id: null, role: "admin", display_name: "Nova+ (automatique)", email: "" };

const moneyFr = (value) => new Intl.NumberFormat("fr-FR", { style: "currency", currency: "EUR" }).format(Number(value || 0));
const dateFr = (iso) => (iso ? new Date(`${String(iso).slice(0, 10)}T12:00:00Z`).toLocaleDateString("fr-FR", { day: "numeric", month: "long", year: "numeric" }) : "");

function createReminders(db, { auth, company, messaging, payments, contracts, now, logger = console }) {
  now = now || (() => new Date());
  const today = () => now().toISOString().slice(0, 10);

  async function settings() {
    const profile = await company.get();
    return { clientPayments: profile.reminders?.clientPayments === true, stDocuments: profile.reminders?.stDocuments === true, companyName: profile.name || "", companyEmail: profile.email || "", companyPhone: profile.phone || "" };
  }

  async function sentFor(kind, ref) {
    return db.query("SELECT stage, sent_at FROM reminders WHERE kind = $1 AND ref = $2 ORDER BY sent_at", [kind, ref]);
  }

  // ---------- Paiements clients ----------
  async function clientCandidates() {
    const dossiers = await payments.load();
    if (!dossiers.length) return [];
    const contacts = new Map((await db.query("SELECT id, client_name, client_email FROM dossiers WHERE id = ANY($1::uuid[])", [dossiers.map((d) => d.dossierId)])).map((row) => [row.id, row]));
    const list = [];
    for (const dossier of dossiers) {
      const contact = contacts.get(dossier.dossierId);
      for (const step of dossier.client) {
        // Seule une facture réellement envoyée au client, échue depuis 3 jours au moins, se relance.
        if (step.status !== "late" || !step.invoiced || step.lateDays < 3) continue;
        const level = CLIENT_STAGES.find((entry) => step.lateDays >= entry.days);
        const ref = `${dossier.dossierId}:${step.key}`;
        const done = await sentFor("client_payment", ref);
        list.push({
          kind: "client_payment", ref, stage: level.stage, stageLabel: level.label, dossierId: dossier.dossierId,
          recipient: contact?.client_email || "", recipientName: contact?.client_name || dossier.clientName,
          site: dossier.clientName, label: step.label, amount: step.amount, dueOn: step.dueOn, lateDays: step.lateDays,
          alreadySent: done.some((row) => row.stage === level.stage), lastSentAt: done.at(-1)?.sent_at || null,
          blocked: !isEmail(contact?.client_email) ? "Pas d'e-mail client sur le dossier" : null,
        });
      }
    }
    return list;
  }

  function clientEmail(item, s) {
    const due = `la facture « ${item.label} » de ${moneyFr(item.amount)} TTC, échue le ${dateFr(item.dueOn)}`;
    const texts = {
      j3: [`Sauf erreur de notre part, nous n'avons pas encore reçu le règlement de ${due}.`, "Si votre paiement est déjà parti, merci de ne pas tenir compte de ce message."],
      j10: [`Nous revenons vers vous au sujet de ${due} : elle reste impayée à ce jour.`, "Merci de procéder au règlement dans les meilleurs délais, ou de nous contacter si vous rencontrez une difficulté."],
      j20: [`Malgré nos précédents rappels, ${due} reste impayée (${item.lateDays} jours de retard).`, "Sans règlement ou nouvelle de votre part sous 8 jours, nous devrons engager la procédure de recouvrement prévue à nos conditions générales."],
    };
    return {
      to: item.recipient, toName: item.recipientName,
      subject: `${item.stage === "j3" ? "Rappel" : "Relance"} de paiement · ${item.label} · ${s.companyName || "Nova+"}`,
      title: item.stage === "j3" ? "Petit rappel de paiement" : "Relance de paiement",
      paragraphs: [`Bonjour ${item.recipientName},`, ...texts[item.stage], `Chantier : ${item.site}.`],
      note: [s.companyEmail && `Une question ? Répondez à cet e-mail`, s.companyPhone && `ou appelez-nous au ${s.companyPhone}`].filter(Boolean).join(" ") + (s.companyEmail || s.companyPhone ? "." : ""),
      category: "relance-paiement", entity: "dossier", entityId: item.dossierId,
    };
  }

  // ---------- Documents des sous-traitants ----------
  async function stCandidates() {
    const alerts = await contracts.complianceAlerts(SYSTEM);
    const list = [];
    for (const alert of alerts) {
      if (!alert.activeContracts) continue;
      const due = [];
      for (const issue of alert.issues) {
        const ref = `${alert.subcontractorId}:${issue.kind}:${issue.expiresOn || "aucun"}`;
        const done = (await sentFor("st_document", ref)).filter((row) => row.stage.startsWith(issue.level));
        const last = done.at(-1);
        const repeatable = issue.level !== "expiring" && done.length < ST_MAX_REPEATS && (!last || now() - new Date(last.sent_at) >= ST_REPEAT_DAYS * 86400000);
        const send = issue.level === "expiring" ? !done.length : repeatable;
        due.push({ ...issue, ref, stage: `${issue.level}-${done.length + 1}`, send, lastSentAt: last?.sent_at || null });
      }
      list.push({
        kind: "st_document", subcontractorId: alert.subcontractorId, recipient: alert.email, recipientName: alert.contactName || alert.name, name: alert.name,
        vigilanceRequired: alert.vigilanceRequired, activeAmount: alert.activeAmount, issues: due,
        alreadySent: !due.some((item) => item.send), lastSentAt: due.map((item) => item.lastSentAt).filter(Boolean).sort().at(-1) || null,
        blocked: !isEmail(alert.email) ? "Pas d'e-mail sur la fiche du sous-traitant" : null,
      });
    }
    return list;
  }

  function stEmail(item, s) {
    const lines = item.issues.map((issue) => {
      const name = DOC_NAMES[issue.kind] || issue.kind;
      if (issue.level === "missing") return `• ${name} : document manquant`;
      if (issue.level === "expired") return `• ${name} : expirée le ${dateFr(issue.expiresOn)}`;
      return `• ${name} : expire le ${dateFr(issue.expiresOn)}`;
    });
    const blocked = item.issues.some((issue) => issue.level !== "expiring");
    return {
      to: item.recipient, toName: item.recipientName,
      subject: `Documents à mettre à jour · ${s.companyName || "Nova+"}`,
      title: "Vos documents à mettre à jour",
      paragraphs: [
        `Bonjour ${item.recipientName},`,
        `Pour continuer à travailler ensemble sur nos chantiers, merci de nous transmettre les documents à jour suivants :`,
        ...lines,
        item.vigilanceRequired && item.issues.some((issue) => issue.kind === "urssaf") ? "La loi nous impose de vérifier l'attestation de vigilance URSSAF tous les 6 mois pour toute prestation de 5 000 € HT ou plus (article L. 8222-1 du Code du travail)." : "",
        blocked ? "Tant qu'un document est manquant ou périmé, aucun nouveau contrat ni paiement ne peut être validé." : "",
        "Il vous suffit de répondre à cet e-mail en joignant les documents.",
      ],
      category: "relance-documents-st", entity: "subcontractor", entityId: item.subcontractorId,
    };
  }

  // ---------- Exécution ----------
  async function record(kind, ref, stage, recipient, messageId) {
    await db.query("INSERT INTO reminders (kind, ref, stage, recipient, message_id) VALUES ($1, $2, $3, $4, $5) ON CONFLICT (kind, ref, stage) DO NOTHING", [kind, ref, stage, recipient, messageId || null]);
  }

  async function run({ user = null, ip = null } = {}) {
    const s = await settings();
    const result = { sent: 0, failed: 0, skipped: 0, mode: messaging.mode, details: [] };
    if (messaging.mode === "off") return { ...result, reason: "Brevo non configuré" };
    if (s.clientPayments) {
      for (const item of await clientCandidates()) {
        if (item.alreadySent || item.blocked) { result.skipped += 1; continue; }
        const message = await messaging.sendEmail(clientEmail(item, s), { userId: user?.id || null, throwOnError: false });
        if (message.failed) { result.failed += 1; continue; }
        await record("client_payment", item.ref, item.stage, item.recipient, message.id);
        result.sent += 1;
        result.details.push(`${item.site} · ${item.label} · ${item.stageLabel}`);
      }
    }
    if (s.stDocuments) {
      for (const item of await stCandidates()) {
        if (item.alreadySent || item.blocked) { result.skipped += 1; continue; }
        const message = await messaging.sendEmail(stEmail(item, s), { userId: user?.id || null, throwOnError: false });
        if (message.failed) { result.failed += 1; continue; }
        for (const issue of item.issues.filter((entry) => entry.send)) await record("st_document", issue.ref, issue.stage, item.recipient, message.id);
        result.sent += 1;
        result.details.push(`${item.name} · documents`);
      }
    }
    if (user || result.sent) await auth.audit({ user, action: "reminders.run", entity: "reminders", details: { sent: result.sent, failed: result.failed, manual: Boolean(user) }, ip });
    return result;
  }

  // Demande immédiate au ST depuis la page Conformité (en plus des relances automatiques).
  async function requestStDocuments(subcontractorId, { user, ip }) {
    permissions.require(user, "st.write");
    const s = await settings();
    const alerts = await contracts.complianceAlerts(user);
    const alert = alerts.find((entry) => entry.subcontractorId === subcontractorId);
    if (!alert) throw httpError(409, "Les documents de ce sous-traitant sont à jour.");
    if (!isEmail(alert.email)) throw httpError(400, "Ajoutez l'e-mail du sous-traitant sur sa fiche pour lui envoyer la demande.");
    const item = { subcontractorId, recipient: alert.email, recipientName: alert.contactName || alert.name, name: alert.name, vigilanceRequired: alert.vigilanceRequired, issues: alert.issues };
    const message = await messaging.sendEmail(stEmail(item, s), { userId: user.id });
    for (const issue of alert.issues) await record("st_document", `${subcontractorId}:${issue.kind}:${issue.expiresOn || "aucun"}`, `manual-${now().toISOString()}`, alert.email, message.id);
    await auth.audit({ user, action: "reminders.st_request", entity: "subcontractor", entityId: subcontractorId, details: { to: alert.email }, ip });
    return { sentAt: now().toISOString(), simulated: Boolean(message.simulated) };
  }

  async function lastStRequests() {
    const rows = await db.query("SELECT split_part(ref, ':', 1) AS st, max(sent_at) AS at FROM reminders WHERE kind = 'st_document' GROUP BY 1");
    return Object.fromEntries(rows.map((row) => [row.st, row.at]));
  }

  async function overview(user) {
    permissions.require(user, "payments.read");
    const s = await settings();
    const history = await db.query(
      `SELECT r.kind, r.stage, r.recipient, r.sent_at, m.subject, m.status FROM reminders r LEFT JOIN outbound_messages m ON m.id = r.message_id ORDER BY r.sent_at DESC LIMIT 40`,
    );
    const client = await clientCandidates();
    const st = permissions.can(user, "st.read") ? await stCandidates() : [];
    return {
      settings: { clientPayments: s.clientPayments, stDocuments: s.stDocuments },
      messaging: messaging.status(),
      canEdit: user.role === "admin",
      pending: [
        ...client.filter((item) => !item.alreadySent).map((item) => ({ kind: "client_payment", to: item.recipientName, detail: `${item.label} · ${moneyFr(item.amount)} TTC · ${item.lateDays} j de retard`, stage: item.stageLabel, blocked: item.blocked })),
        ...st.filter((item) => !item.alreadySent).map((item) => ({ kind: "st_document", to: item.name, detail: item.issues.filter((issue) => issue.send).map((issue) => `${DOC_NAMES[issue.kind] || issue.kind} ${issue.level === "expiring" ? "à renouveler" : issue.level === "expired" ? "périmée" : "manquante"}`).join(" · "), stage: "Documents", blocked: item.blocked })),
      ],
      history: history.map((row) => ({ kind: row.kind, stage: row.stage, recipient: row.recipient, sentAt: row.sent_at, subject: row.subject || "", status: row.status || "sent" })),
    };
  }

  // Tâche quotidienne : jours ouvrés, à partir de 9 h (heure de Paris), une seule fois par jour même avec plusieurs serveurs.
  async function runDaily() {
    if (messaging.mode === "off") return null;
    const parts = Object.fromEntries(new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Paris", weekday: "short", hour: "numeric", hour12: false }).formatToParts(now()).map((part) => [part.type, part.value]));
    if (["Sat", "Sun"].includes(parts.weekday) || Number(parts.hour) < 9 || Number(parts.hour) >= 19) return null;
    const [claimed] = await db.query("INSERT INTO job_runs (job, run_on) VALUES ('reminders', $1) ON CONFLICT DO NOTHING RETURNING job", [today()]);
    if (!claimed) return null;
    try {
      const result = await run();
      await db.query("UPDATE job_runs SET details = $3::jsonb WHERE job = $1 AND run_on = $2", ["reminders", today(), JSON.stringify({ sent: result.sent, failed: result.failed, skipped: result.skipped })]);
      if (result.sent || result.failed) logger.log(`[relances] ${result.sent} envoyée(s), ${result.failed} échec(s).`);
      return result;
    } catch (error) {
      logger.error("[relances] échec :", error.message);
      return null;
    }
  }

  function schedule() {
    const tick = () => runDaily().catch(() => {});
    const first = setTimeout(tick, 60 * 1000);
    const timer = setInterval(tick, 30 * 60 * 1000);
    first.unref?.();
    timer.unref?.();
    return () => { clearTimeout(first); clearInterval(timer); };
  }

  return { run, runDaily, schedule, overview, requestStDocuments, lastStRequests, clientCandidates, stCandidates };
}

module.exports = { createReminders };
