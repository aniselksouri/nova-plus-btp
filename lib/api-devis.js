"use strict";

// Routes HTTP des modules V1 : bibliothèque, sous-traitants et grilles, dossiers, devis,
// avenants, signatures, bons de commande, PV de réception, rapport des exceptions.

const crypto = require("crypto");
const { httpError } = require("./security");
const permissions = require("./permissions");
const { createLibrary } = require("./library");
const { createSubcontractors } = require("./subcontractors");
const { QUOTE_OWNER_ROLES } = require("./crm");
const { createQuotes } = require("./quotes");
const { createContracts } = require("./contracts");
const { createPayments } = require("./payments");
const { createEsign } = require("./esign");
const { createReminders } = require("./reminders");
const { createMessaging } = require("./messaging");
const pdf = require("./pdf");

function createDevisApi({ db, auth, company, stateStore, fileStore, readJsonBody, sendJson, now, hooks = {}, messaging = null, env = process.env, logger = console }) {
  const library = createLibrary(db, { auth });
  const subcontractors = createSubcontractors(db, { auth, fileStore, stateStore });
  const contracts = createContracts(db, { auth, company, fileStore, subcontractors, pdf, now });
  const payments = createPayments(db, { auth, company, stateStore, fileStore, subcontractors, contracts, now });
  const quotes = createQuotes(db, { auth, company, subcontractors, contracts, stateStore, fileStore, pdf, now });
  messaging = messaging || createMessaging(db, { env, company, logger });
  const esign = createEsign(db, { auth, company, fileStore, messaging, quotes, contracts, subcontractors, now, hooks: { quoteSigned: (quote) => quoteEvent(quote, "signed") } });
  const reminders = createReminders(db, { auth, company, messaging, payments, contracts, now, logger });

  // Adresse publique des liens envoyés par e-mail : NOVA_PUBLIC_URL, sinon l'adresse de la requête.
  function publicOrigin(request) {
    if (env.NOVA_PUBLIC_URL) return String(env.NOVA_PUBLIC_URL).replace(/\/+$/, "");
    const proto = String(request.headers["x-forwarded-proto"] || "").split(",")[0].trim() || (request.socket?.encrypted ? "https" : "http");
    const host = String(request.headers["x-forwarded-host"] || request.headers.host || "localhost").split(",")[0].trim();
    return `${proto}://${host}`;
  }

  function sendPdf(response, buffer, filename) {
    response.writeHead(200, {
      "Content-Type": "application/pdf",
      "Content-Disposition": `inline; filename="${filename.replace(/[^\w.-]+/g, "-")}"`,
      "Cache-Control": "no-store",
    });
    response.end(buffer);
  }

  function sendCsv(response, csv, filename) {
    response.writeHead(200, { "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": `attachment; filename="${filename}"`, "Cache-Control": "no-store" });
    response.end(csv);
  }

  const UUID = "([0-9a-f-]{36})";
  const routes = [];
  const route = (method, pattern, handler) => routes.push({ method, regex: new RegExp(`^${pattern.replace(/:id/g, UUID)}$`), handler });
  const body = (request, limit = 2 * 1024 * 1024) => readJsonBody(request, limit);
  // Le CRM suit les devis (envoyé, signé, refusé) ; une erreur du CRM ne bloque jamais le devis.
  async function quoteEvent(quote, kind) {
    if (!hooks.quoteEvent || !quote) return;
    try {
      await hooks.quoteEvent({ quote, kind });
    } catch (error) {
      console.error(`[crm] suivi du devis impossible : ${error.message}`);
    }
  }

  // ---------- Contexte de l'écran Devis ----------
  route("GET", "/api/devis/context", async ({ user }) => {
    const profile = await company.get();
    const users = await db.query("SELECT id, display_name, role, active FROM users WHERE active ORDER BY display_name");
    return {
      user: { id: user.id, role: user.role, displayName: user.display_name },
      grants: permissions.grantsFor(user),
      company: { name: profile.name, margins: profile.margins, billing: profile.billing, hasLogo: Boolean(profile.logoKey), hasInsurance: Boolean(profile.insurance?.insurer && profile.insurance?.policyNumber) },
      commercials: users.filter((u) => QUOTE_OWNER_ROLES.includes(u.role)).map((u) => ({ id: u.id, displayName: u.display_name, role: u.role })),
    };
  });

  // ---------- Bibliothèque ----------
  route("GET", "/api/library/lots", async ({ user, url }) => {
    permissions.require(user, "library.read");
    return { lots: await library.listLots({ includeArchived: url.searchParams.get("archived") === "1" }) };
  });
  route("POST", "/api/library/lots", async ({ user, ip, request }) => ({ lot: await library.saveLot(await body(request), { user, ip }) }));
  route("GET", "/api/library/items", async ({ user, url }) => {
    permissions.require(user, "library.read");
    const items = await library.listItems({ q: url.searchParams.get("q") || "", lotId: url.searchParams.get("lot") || null, includeArchived: url.searchParams.get("archived") === "1", toReview: url.searchParams.get("review") === "1" });
    // Sans accès aux coûts (commerciale, assistante) : prix de vente seulement (cahier des charges § 3.2).
    return { items: permissions.can(user, "quotes.costs") ? items : await quotes.blindLibraryItems(items) };
  });
  route("GET", "/api/library/items/:id", async ({ user, params }) => {
    permissions.require(user, "library.read");
    const item = await library.getItem(params[0]);
    return { item: permissions.can(user, "quotes.costs") ? item : (await quotes.blindLibraryItems([item]))[0] };
  });
  route("POST", "/api/library/items", async ({ user, ip, request }) => ({ item: await library.saveItem(await body(request), { user, ip }) }));
  route("GET", "/api/library/items/:id/compare", async ({ user, params }) => {
    permissions.require(user, "st.read");
    permissions.require(user, "quotes.costs");
    return { item: await library.getItem(params[0]), prices: await subcontractors.compare(params[0]) };
  });
  route("POST", "/api/library/import", async ({ user, ip, request }) => {
    const payload = await body(request, 8 * 1024 * 1024);
    return { report: await library.importCsv(payload.csv, { apply: payload.apply === true, user, ip }) };
  });
  route("GET", "/api/library/export.csv", async ({ user, response }) => {
    permissions.require(user, "library.read");
    permissions.require(user, "quotes.costs"); // le fichier contient les coûts
    sendCsv(response, await library.exportCsv(), "bibliotheque-ouvrages.csv");
  });

  // ---------- Sous-traitants ----------
  route("GET", "/api/st", async ({ user, url }) => {
    permissions.require(user, "st.read");
    return { subcontractors: await subcontractors.list({ includeInactive: url.searchParams.get("all") === "1" }) };
  });
  route("POST", "/api/st", async ({ user, ip, request }) => ({ subcontractor: await subcontractors.save(await body(request), { user, ip }) }));
  route("GET", "/api/st/:id", async ({ user, params }) => {
    permissions.require(user, "st.read");
    return { subcontractor: await subcontractors.get(params[0]) };
  });
  route("POST", "/api/st/:id/documents", async ({ user, ip, request, params }) => ({ document: await subcontractors.addDocument(params[0], await body(request, 30 * 1024 * 1024), { user, ip }) }));
  route("DELETE", "/api/st/documents/:id", async ({ user, ip, params }) => subcontractors.removeDocument(params[0], { user, ip }));

  // ---------- Grilles ----------
  route("GET", "/api/grids", async ({ user, url }) => {
    permissions.require(user, "st.read");
    return { grids: await subcontractors.listGrids({ subcontractorId: url.searchParams.get("st") || null }) };
  });
  route("POST", "/api/grids", async ({ user, ip, request }) => ({ grid: await subcontractors.createGrid(await body(request), { user, ip }) }));
  route("GET", "/api/grids/:id", async ({ user, params }) => {
    permissions.require(user, "st.read");
    return { grid: await subcontractors.getGrid(params[0]) };
  });
  route("PUT", "/api/grids/:id", async ({ user, ip, request, params }) => ({ grid: await subcontractors.updateGrid(params[0], await body(request), { user, ip }) }));
  async function gridPdf(id) {
    const grid = await subcontractors.getGrid(id);
    const [st] = await db.query("SELECT * FROM subcontractors WHERE id = $1", [grid.subcontractorId]);
    const profile = await company.get();
    const buffer = await pdf.grid({ grid, subcontractor: { ...st, contactName: st.contact_name }, company: profile, logoPath: profile.logoKey ? fileStore.resolve(profile.logoKey) : null });
    return { buffer, grid, st };
  }
  route("GET", "/api/grids/:id/pdf", async ({ user, params, response }) => {
    permissions.require(user, "st.read");
    const { buffer, grid, st } = await gridPdf(params[0]);
    sendPdf(response, buffer, `grille-${st.name}-v${grid.version}.pdf`);
  });
  route("POST", "/api/grids/:id/send", async ({ user, ip, params }) => {
    const { buffer, st } = await gridPdf(params[0]);
    return { grid: await subcontractors.markSent(params[0], { user, ip, recipient: st.email || null, documentHash: crypto.createHash("sha256").update(buffer).digest("hex") }) };
  });
  route("POST", "/api/grids/:id/signed", async ({ user, ip, request, params }) => ({ grid: await subcontractors.uploadSigned(params[0], (await body(request, 30 * 1024 * 1024)).file, { user, ip }) }));
  route("POST", "/api/grids/:id/new-version", async ({ user, ip, params }) => ({ grid: await subcontractors.newVersion(params[0], { user, ip }) }));

  // ---------- Dossiers et devis ----------
  route("GET", "/api/dossiers", async ({ user, url }) => ({ dossiers: await quotes.listDossiers(user, { q: url.searchParams.get("q") || "", includeArchived: url.searchParams.get("archived") === "1" }) }));
  route("POST", "/api/dossiers", async ({ user, ip, request }) => ({ dossier: await quotes.saveDossier(await body(request), { user, ip }) }));
  route("GET", "/api/dossiers/:id", async ({ user, params }) => ({ dossier: await quotes.getDossier(params[0], user) }));
  route("POST", "/api/dossiers/:id/quotes", async ({ user, ip, request, params }) => ({ quote: await quotes.createQuote(params[0], await body(request), { user, ip }) }));
  route("POST", "/api/dossiers/:id/receptions", async ({ user, ip, request, params }) => ({ reception: await quotes.createReception(params[0], await body(request), { user, ip }) }));
  route("GET", "/api/quotes/:id", async ({ user, params }) => ({ quote: { ...(await quotes.getQuote(params[0], user)), signatureRequest: await esign.latestFor("quote", params[0]) } }));
  // Signature électronique à distance (lien + code SMS) : devis, contrats ST, annexe 1, contre-signature.
  route("POST", "/api/quotes/:id/esign", async ({ user, ip, request, params }) => {
    const result = await esign.requestQuote(params[0], await body(request), { user, ip, origin: publicOrigin(request) });
    await quoteEvent(result.quote, "sent");
    return result;
  });
  route("POST", "/api/contracts/:id/esign", async ({ user, ip, request, params }) => ({ contract: await esign.requestContract(params[0], await body(request), { user, ip, origin: publicOrigin(request) }) }));
  route("POST", "/api/contracts/:id/acceptance-esign", async ({ user, ip, request, params }) => ({ contract: await esign.requestAcceptance(params[0], await body(request), { user, ip, origin: publicOrigin(request) }) }));
  route("POST", "/api/contracts/:id/countersign", async ({ user, ip, request, params }) => ({ contract: await esign.countersign(params[0], await body(request), { user, ip, userAgent: request.headers["user-agent"] }) }));
  route("POST", "/api/esign/:id/cancel", async ({ user, ip, params }) => esign.cancelRequest(params[0], { user, ip }));
  route("GET", "/api/contracts/to-sign", async ({ user }) => ({ contracts: await contracts.toSign(user) }));
  // Relances automatiques et journal des envois (Brevo).
  route("GET", "/api/reminders", async ({ user }) => reminders.overview(user));
  route("POST", "/api/reminders/run", async ({ user, ip }) => {
    if (user.role !== "admin") throw httpError(403, "Réservé au patron (administrateur).");
    return reminders.run({ user, ip });
  });
  route("POST", "/api/st/:id/request-documents", async ({ user, ip, params }) => reminders.requestStDocuments(params[0], { user, ip }));
  route("GET", "/api/messages", async ({ user }) => {
    if (user.role !== "admin") throw httpError(403, "Réservé à l'administrateur.");
    return { status: messaging.status(), messages: await messaging.list({ limit: 150 }) };
  });
  route("PUT", "/api/quotes/:id", async ({ user, ip, request, params }) => ({ quote: await quotes.saveQuote(params[0], await body(request), { user, ip }) }));
  route("POST", "/api/quotes/:id/lines-from-library", async ({ user, ip, request, params }) => ({ quote: await quotes.addFromLibrary(params[0], await body(request), { user, ip }) }));
  route("POST", "/api/quotes/:id/new-version", async ({ user, ip, params }) => ({ quote: await quotes.newVersion(params[0], { user, ip }) }));
  route("POST", "/api/quotes/:id/amendment", async ({ user, ip, request, params }) => ({ quote: await quotes.createAmendment(params[0], await body(request), { user, ip }) }));
  route("GET", "/api/quotes/:id/pdf", async ({ user, params, response }) => {
    const { buffer, quote } = await quotes.clientPdf(params[0], user);
    sendPdf(response, buffer, `${quote.amendmentNo ? `avenant-${quote.amendmentNo}-` : "devis-"}${quote.number}-v${quote.version}.pdf`);
  });
  route("POST", "/api/quotes/:id/send", async ({ user, ip, params }) => {
    const quote = await quotes.markSent(params[0], { user, ip });
    await quoteEvent(quote, "sent");
    return { quote };
  });
  route("POST", "/api/quotes/:id/margin-approval", async ({ user, ip, request, params }) => ({ quote: await quotes.requestMarginApproval(params[0], await body(request), { user, ip }) }));
  route("POST", "/api/quotes/:id/margin-approval/decide", async ({ user, ip, request, params }) => ({ quote: await quotes.decideMarginApproval(params[0], await body(request), { user, ip }) }));
  route("GET", "/api/reports/margin-approvals", async ({ user }) => ({ approvals: await quotes.pendingMarginApprovals(user) }));
  route("POST", "/api/quotes/:id/refuse", async ({ user, ip, request, params }) => {
    const quote = await quotes.refuse(params[0], await body(request), { user, ip });
    await quoteEvent(quote, "refused");
    return { quote };
  });
  route("POST", "/api/quotes/:id/sign", async ({ user, ip, request, params }) => {
    const result = await quotes.sign(params[0], await body(request, 30 * 1024 * 1024), { user, ip, userAgent: request.headers["user-agent"] });
    await quoteEvent(result.quote, "signed");
    return result;
  });
  route("GET", "/api/orders/:id/pdf", async ({ user, params, response }) => {
    const order = await quotes.getOrder(params[0], user);
    sendPdf(response, await quotes.orderPdf(params[0], user), `${order.number}.pdf`);
  });
  route("POST", "/api/quotes/:id/assignments/preview", async ({ user, request, params }) => ({ preview: await quotes.previewAssignment(params[0], await body(request), user) }));
  route("POST", "/api/quotes/:id/assignments", async ({ user, ip, request, params }) => ({ quote: await quotes.prepareAssignment(params[0], await body(request), { user, ip }) }));
  route("POST", "/api/assignments/:id/decide", async ({ user, ip, request, params }) => ({ quote: await quotes.decideAssignment(params[0], await body(request), { user, ip }) }));
  route("POST", "/api/assignments/:id/cancel", async ({ user, ip, params }) => ({ quote: await quotes.cancelAssignment(params[0], { user, ip }) }));
  // ---------- Contrats de sous-traitance (§ 7) ----------
  route("GET", "/api/contracts/:id", async ({ user, params }) => ({ contract: await contracts.get(params[0], user) }));
  route("PUT", "/api/contracts/:id", async ({ user, ip, request, params }) => ({ contract: await contracts.update(params[0], await body(request), { user, ip }) }));
  route("GET", "/api/contracts/:id/pdf", async ({ user, params, response }) => {
    const { buffer, number } = await contracts.renderPdf(params[0], user);
    sendPdf(response, buffer, `${number}.pdf`);
  });
  route("POST", "/api/contracts/:id/sent", async ({ user, ip, params }) => ({ contract: await contracts.markSent(params[0], { user, ip }) }));
  route("POST", "/api/contracts/:id/signed", async ({ user, ip, request, params }) => ({ contract: await contracts.uploadSigned(params[0], await body(request, 30 * 1024 * 1024), { user, ip }) }));
  route("POST", "/api/contracts/:id/client-acceptance", async ({ user, ip, request, params }) => ({ contract: await contracts.uploadClientAcceptance(params[0], await body(request, 30 * 1024 * 1024), { user, ip }) }));
  route("POST", "/api/contracts/:id/completion", async ({ user, ip, request, params }) => ({ contract: await contracts.recordCompletion(params[0], await body(request, 30 * 1024 * 1024), { user, ip }) }));
  route("POST", "/api/contracts/:id/reserves-lifted", async ({ user, ip, request, params }) => ({ contract: await contracts.liftReserves(params[0], await body(request, 30 * 1024 * 1024), { user, ip }) }));
  route("GET", "/api/contracts/:id/completion-pdf", async ({ user, params, response }) => {
    const { buffer, number } = await contracts.renderCompletionPdf(params[0], user);
    sendPdf(response, buffer, `${number}-pv-fin-de-chantier.pdf`);
  });
  // Paiements et trésorerie (§ 8), vue patron (§ 11).
  route("GET", "/api/payments", async ({ user, url }) => payments.list(user, { dossierId: /^[0-9a-f-]{36}$/.test(url.searchParams.get("dossier") || "") ? url.searchParams.get("dossier") : null }));
  route("GET", "/api/payments/overview", async ({ user }) => ({ overview: await payments.overview(user) }));
  route("POST", "/api/payments/client", async ({ user, ip, request }) => payments.recordClient(await body(request), { user, ip }));
  route("POST", "/api/payments/st-invoice", async ({ user, ip, request }) => payments.recordStInvoice(await body(request, 30 * 1024 * 1024), { user, ip }));
  route("POST", "/api/payments/supplier", async ({ user, ip, request }) => payments.recordSupplier(await body(request, 30 * 1024 * 1024), { user, ip }));
  route("POST", "/api/payments/validate", async ({ user, ip, request }) => payments.validate(await body(request), { user, ip }));
  route("POST", "/api/payments/:id/cancel", async ({ user, ip, request, params }) => payments.cancel(params[0], await body(request), { user, ip }));
  route("GET", "/api/compliance/st", async ({ user }) => {
    const alerts = await contracts.complianceAlerts(user);
    const last = await reminders.lastStRequests();
    return { alerts: alerts.map((alert) => ({ ...alert, lastRequestedAt: last[alert.subcontractorId] || null })), messaging: messaging.status() };
  });
  route("GET", "/api/st/:id/contracts", async ({ user, params }) => ({ contracts: await contracts.listFor({ subcontractorId: params[0] }, user) }));
  route("GET", "/api/st/siret/(\\d{14})", async ({ user, params }) => ({ company: await contracts.siretLookup(params[0], user) }));
  route("POST", "/api/orders/:id/recheck", async ({ user, ip, params }) => ({ order: await quotes.recheckOrder(params[0], { user, ip }) }));
  route("POST", "/api/receptions/:id/sign", async ({ user, ip, request, params }) => ({ reception: await quotes.signReception(params[0], await body(request), { user, ip, userAgent: request.headers["user-agent"] }) }));
  route("GET", "/api/reports/exceptions", async ({ user, url }) => ({ report: await quotes.exceptionsReport(user, { month: url.searchParams.get("month") }) }));
  route("POST", "/api/devis/numbering", async ({ user, ip, request }) => ({ numbering: await quotes.setNumberStart(await body(request), { user, ip }) }));

  async function handle(context) {
    const { pathname, method } = context;
    for (const entry of routes) {
      if (entry.method !== method) continue;
      const match = pathname.match(entry.regex);
      if (!match) continue;
      const result = await entry.handler({ ...context, params: match.slice(1) });
      if (result !== undefined && !context.response.headersSent) sendJson(context.response, result);
      return true;
    }
    return false;
  }

  // ---------- Page publique de signature (sans compte : le lien personnel et le code font foi) ----------
  async function handlePublic({ request, response, pathname, method, ip }) {
    if (!pathname.startsWith("/api/sign/")) return false;
    const userAgent = request.headers["user-agent"] || "";
    const documentMatch = pathname.match(/^\/api\/sign\/document\/([A-Za-z0-9_-]{30,80})$/);
    if (documentMatch && method === "GET") {
      const { buffer, name } = await esign.publicDocument(documentMatch[1]);
      response.writeHead(200, { "Content-Type": "application/pdf", "Content-Disposition": `inline; filename="${name}"`, "Cache-Control": "no-store", "X-Robots-Tag": "noindex" });
      response.end(buffer);
      return true;
    }
    if (method !== "POST") throw httpError(405, "Méthode non autorisée.");
    const payload = await body(request, pathname === "/api/sign/complete" ? 1024 * 1024 : 8 * 1024);
    if (pathname === "/api/sign/view") return sendJson(response, await esign.publicView(payload.token, { ip, userAgent })), true;
    if (pathname === "/api/sign/code") return sendJson(response, await esign.sendCode(payload.token, { ip, userAgent })), true;
    if (pathname === "/api/sign/complete") return sendJson(response, await esign.complete(payload.token, payload, { ip, userAgent })), true;
    throw httpError(404, "Ressource introuvable.");
  }

  return { handle, handlePublic, library, subcontractors, quotes, contracts, esign, reminders, messaging, payments };
}

module.exports = { createDevisApi };
