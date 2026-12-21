const STORAGE_KEY = "nova-plus-mvp-state-v3";
const SERVER_STORAGE_ENABLED = window.location.protocol !== "file:";
let serverSaveTimer = null;
// Version des données serveur connue de ce poste. null = pas encore chargée : aucun envoi n'est autorisé,
// pour qu'un poste déconnecté ou en retard ne puisse jamais écraser les données des autres.
let serverStateVersion = null;
let serverSyncBlocked = false;
let serverSaveInFlight = false;
let serverSaveQueued = false;
let pendingProjectDocumentFiles = [];

const defaultState = {
  activeView: "dashboard",
  activeProjectId: "maison-delcourt",
  calendarMonth: "",
  pendingImport: null,
  settings: {
    targetMargin: 28,
    redThreshold: 12,
    invoiceWarningDays: 5,
    vatRate: 20,
  },
  subcontractors: [
    {
      id: "nord-elec-services",
      companyName: "Nord Elec Services",
      trade: "Électricité",
      maxProjects: 1,
      documents: {
        kbis: null,
        insurance: null,
        idCard: null,
      },
      createdAt: "2026-07-16T08:00:00.000Z",
    },
    {
      id: "bati-second-oeuvre",
      companyName: "Bati Second Oeuvre",
      trade: "Second oeuvre",
      maxProjects: 2,
      documents: {
        kbis: null,
        insurance: null,
        idCard: null,
      },
      createdAt: "2026-07-16T08:00:00.000Z",
    },
  ],
  suppliers: [
    {
      id: "cedeo-lille",
      companyName: "CEDEO Lille",
      referent: "Service comptoir",
      phone: "03 20 00 00 00",
      email: "lille@cedeo.fr",
      createdAt: "2026-07-16T08:00:00.000Z",
    },
    {
      id: "rexel-lens",
      companyName: "Rexel Lens",
      referent: "Référent pro",
      phone: "03 21 00 00 00",
      email: "lens@rexel.fr",
      createdAt: "2026-07-16T08:00:00.000Z",
    },
  ],
  projects: [
    {
      id: "maison-delcourt",
      name: "Maison Delcourt - Extension et rénovation",
      client: "Famille Delcourt",
      address: "Marcq-en-Baroeul",
      startDate: "2026-07-02",
      endDate: "2026-09-18",
      status: "En cours",
      quoteFile: "devis-delcourt-extension.pdf",
      lots: [
        {
          id: "gros-oeuvre",
          name: "Gros oeuvre",
          source: "Démolition, reprise dalle, seuils",
          sale: 18400,
          material: 5200,
          labor: 6100,
          commercial: 920,
          other: 1480,
          real: 13950,
        },
        {
          id: "plomberie",
          name: "Plomberie",
          source: "PER, nourrices, sanitaires, chauffe-eau",
          sale: 12800,
          material: 4400,
          labor: 3100,
          commercial: 640,
          other: 380,
          real: 9100,
        },
        {
          id: "electricite",
          name: "Électricité",
          source: "Tableau, appareillage, prises, VMC",
          sale: 9600,
          material: 2850,
          labor: 2600,
          commercial: 480,
          other: 240,
          real: 5850,
        },
        {
          id: "menuiserie",
          name: "Menuiserie",
          source: "Châssis alu, portes intérieures",
          sale: 15100,
          material: 9100,
          labor: 1800,
          commercial: 755,
          other: 520,
          real: 13280,
        },
        {
          id: "placo-isolation",
          name: "Placo isolation",
          source: "Rails, BA13, laine, bandes",
          sale: 11200,
          material: 3300,
          labor: 4100,
          commercial: 560,
          other: 610,
          real: 7950,
        },
        {
          id: "peinture",
          name: "Peinture",
          source: "Préparation, impression, finitions",
          sale: 6800,
          material: 980,
          labor: 2350,
          commercial: 340,
          other: 180,
          real: 3220,
        },
        {
          id: "frais",
          name: "Frais chantier",
          source: "Décharge, carburant, location matériel",
          sale: 4200,
          material: 0,
          labor: 0,
          commercial: 210,
          other: 2680,
          real: 3510,
        },
      ],
      invoices: [
        {
          id: "inv-acompte",
          label: "Acompte signature",
          action: "Facture 30% envoyée",
          percent: 30,
          date: "2026-07-02",
          status: "done",
        },
        {
          id: "inv-demarrage",
          label: "Situation démarrage",
          action: "Facture 30% à envoyer",
          percent: 30,
          date: "2026-07-16",
          status: "pending",
        },
        {
          id: "inv-mi-chantier",
          label: "Situation mi-chantier",
          action: "Facture 30% à préparer",
          percent: 30,
          date: "2026-08-14",
          status: "pending",
        },
        {
          id: "inv-solde",
          label: "Solde réception",
          action: "Facture solde 10%",
          percent: 10,
          date: "2026-09-18",
          status: "pending",
        },
      ],
    },
    {
      id: "local-motte",
      name: "Local Motte - Aménagement cellule",
      client: "SARL Motte Distribution",
      address: "Villeneuve-d'Ascq",
      startDate: "2026-07-20",
      endDate: "2026-08-28",
      status: "Devis signé",
      quoteFile: "devis-local-motte.pdf",
      lots: [
        { id: "placo", name: "Placo isolation", source: "Cloisons, doublage, plafond", sale: 14600, material: 4200, labor: 5100, commercial: 730, other: 600, real: 9900 },
        { id: "electricite", name: "Électricité", source: "Tableau divisionnaire, éclairage", sale: 11800, material: 4100, labor: 2400, commercial: 590, other: 340, real: 0 },
        { id: "peinture", name: "Peinture", source: "Finitions murs et plafonds", sale: 7200, material: 1100, labor: 2600, commercial: 360, other: 190, real: 0 },
      ],
      invoices: [
        { id: "motte-acompte", label: "Acompte", action: "Facture 40% à envoyer", percent: 40, date: "2026-07-20", status: "pending" },
        { id: "motte-solde", label: "Solde réception", action: "Facture solde 60%", percent: 60, date: "2026-08-28", status: "pending" },
      ],
    },
  ],
  library: [
    { name: "Gros oeuvre", keywords: ["dalle", "seuil", "démolition", "maçonnerie", "béton"] },
    { name: "Plomberie", keywords: ["PER", "nourrice", "sanitaire", "chauffe-eau", "robinet"] },
    { name: "Électricité", keywords: ["tableau", "prise", "disjoncteur", "VMC", "gaine"] },
    { name: "Menuiserie", keywords: ["porte", "châssis", "fenêtre", "alu", "bois"] },
    { name: "Placo isolation", keywords: ["BA13", "rail", "laine", "bande", "cloison"] },
    { name: "Peinture", keywords: ["impression", "finition", "enduit", "ponçage", "murs"] },
    { name: "Frais chantier", keywords: ["décharge", "location", "carburant", "transport", "nacelle"] },
  ],
  extractedLines: [
    { label: "Pose réseau PER + nourrice sanitaire", lot: "Plomberie", amount: 3280, confidence: 94 },
    { label: "Tableau électrique divisionnaire", lot: "Électricité", amount: 2140, confidence: 91 },
    { label: "Évacuation gravats et benne", lot: "Frais chantier", amount: 780, confidence: 82 },
    { label: "Préparation supports peinture", lot: "Peinture", amount: 1260, confidence: 88 },
  ],
};

let state;

const formatter = new Intl.NumberFormat("fr-FR", {
  style: "currency",
  currency: "EUR",
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

const percentFormatter = new Intl.NumberFormat("fr-FR", {
  maximumFractionDigits: 1,
});

const dateFormatter = new Intl.DateTimeFormat("fr-FR", {
  day: "2-digit",
  month: "long",
  year: "numeric",
});

const ORDER_STATUSES = {
  to_order: { label: "À commander", tone: "warning" },
  in_progress: { label: "En cours", tone: "active" },
  received: { label: "Reçu", tone: "done" },
  delayed: { label: "Retard", tone: "late" },
};

const PROJECT_COLORS = [
  { color: "#5347CE", bg: "#F1EFFF" },
  { color: "#1FC8C7", bg: "#E9FBFA" },
  { color: "#4896FB", bg: "#EEF5FF" },
  { color: "#DC5A70", bg: "#FFF2F5" },
  { color: "#C99121", bg: "#FFFAF0" },
  { color: "#6D688A", bg: "#F4F5F8" },
];

const today = new Date();
today.setHours(0, 0, 0, 0);

if (window.pdfjsLib) {
  pdfjsLib.GlobalWorkerOptions.workerSrc = "https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js";
}

const elements = {
  targetMarginSetting: document.querySelector("#targetMarginSetting"),
  redThreshold: document.querySelector("#redThreshold"),
  invoiceWarningDays: document.querySelector("#invoiceWarningDays"),
  vatRate: document.querySelector("#vatRate"),
  lotsTable: document.querySelector("#lotsTable"),
  invoiceTimeline: document.querySelector("#invoiceTimeline"),
  recommendationList: document.querySelector("#recommendationList"),
  pdfInput: document.querySelector("#pdfInput"),
  pdfInputSecondary: document.querySelector("#pdfInputSecondary"),
  pdfStatus: document.querySelector("#pdfStatus"),
  extractedLines: document.querySelector("#extractedLines"),
  importReview: document.querySelector("#importReview"),
  projectsGrid: document.querySelector("#projectsGrid"),
  billingList: document.querySelector("#billingList"),
  billingSummary: document.querySelector("#billingSummary"),
  orderPdfInput: document.querySelector("#orderPdfInput"),
  orderStatus: document.querySelector("#orderStatus"),
  orderProjectContext: document.querySelector("#orderProjectContext"),
  ordersDashboard: document.querySelector("#ordersDashboard"),
  ordersList: document.querySelector("#ordersList"),
  exportOrdersButton: document.querySelector("#exportOrdersButton"),
  projectDocumentsStatus: document.querySelector("#projectDocumentsStatus"),
  projectDocumentsContext: document.querySelector("#projectDocumentsContext"),
  projectDocumentForm: document.querySelector("#projectDocumentForm"),
  projectDocumentFilesInput: document.querySelector("#projectDocumentFilesInput"),
  pendingProjectDocumentsSummary: document.querySelector("#pendingProjectDocumentsSummary"),
  pendingProjectDocumentsList: document.querySelector("#pendingProjectDocumentsList"),
  documentPreviewModal: document.querySelector("#documentPreviewModal"),
  documentPreviewTitle: document.querySelector("#documentPreviewTitle"),
  documentPreviewBody: document.querySelector("#documentPreviewBody"),
  projectDocumentsList: document.querySelector("#projectDocumentsList"),
  calendarProjectFilter: document.querySelector("#calendarProjectFilter"),
  calendarTypeFilter: document.querySelector("#calendarTypeFilter"),
  calendarStats: document.querySelector("#calendarStats"),
  calendarLegend: document.querySelector("#calendarLegend"),
  calendarGrid: document.querySelector("#calendarGrid"),
  calendarList: document.querySelector("#calendarList"),
  libraryGrid: document.querySelector("#libraryGrid"),
  suppliersGrid: document.querySelector("#suppliersGrid"),
  supplierSummary: document.querySelector("#supplierSummary"),
  supplierForm: document.querySelector("#supplierForm"),
  supplierNameOptions: document.querySelector("#supplierNameOptions"),
  subcontractorsGrid: document.querySelector("#subcontractorsGrid"),
  subcontractorSummary: document.querySelector("#subcontractorSummary"),
  subcontractorForm: document.querySelector("#subcontractorForm"),
  lotSubcontractorSelect: document.querySelector("#lotSubcontractorSelect"),
  newProjectButton: document.querySelector("#newProjectButton"),
  globalSearch: document.querySelector("#globalSearch"),
  viewTitle: document.querySelector("#viewTitle"),
  exportButton: document.querySelector("#exportButton"),
  projectPaymentSchedule: document.querySelector("#projectPaymentSchedule"),
  lotForm: document.querySelector("#lotForm"),
  projectForm: document.querySelector("#projectForm"),
  invoiceForm: document.querySelector("#invoiceForm"),
  libraryForm: document.querySelector("#libraryForm"),
};

function searchTerm() {
  return (elements.globalSearch.value || "").trim().toLowerCase();
}

function includesSearch(...values) {
  const term = searchTerm();
  if (!term) return true;
  return values.join(" ").toLowerCase().includes(term);
}

document.querySelector("#todayLabel").textContent = `Aujourd'hui ${dateFormatter.format(today)}`;

function loadState() {
  try {
    const saved = localStorage.getItem(STORAGE_KEY);
    if (!saved) return hydrateSupplyOrders(structuredClone(defaultState));
    return hydrateSupplyOrders(mergeState(structuredClone(defaultState), JSON.parse(saved)));
  } catch {
    return hydrateSupplyOrders(structuredClone(defaultState));
  }
}

function mergeState(base, saved) {
  return {
    ...base,
    ...saved,
    settings: { ...base.settings, ...(saved.settings || {}) },
    projects: Array.isArray(saved.projects) ? saved.projects : base.projects,
    library: Array.isArray(saved.library) ? saved.library : base.library,
    subcontractors: Array.isArray(saved.subcontractors) ? saved.subcontractors : base.subcontractors,
    suppliers: Array.isArray(saved.suppliers) ? saved.suppliers : base.suppliers,
    extractedLines: Array.isArray(saved.extractedLines) ? saved.extractedLines : base.extractedLines,
    pendingImport: saved.pendingImport || base.pendingImport,
  };
}

function hydrateSupplyOrders(nextState) {
  (nextState.projects || []).forEach((project) => {
    if (!Array.isArray(project.documents)) project.documents = [];
    const invoices = project.invoices || [];
    if (invoices.length === 2 && Number(invoices[0].percent) === 30 && Number(invoices[1].percent) === 70 && invoices[1].status !== "done") {
      project.invoiceScheduleHistory = [...(project.invoiceScheduleHistory || []), structuredClone(invoices)];
      const schedule = defaultInvoiceSchedule(invoices[0].date || project.startDate, invoices[1].date || project.endDate, STANDARD_INVOICE_SCHEDULE);
      schedule[0] = invoices[0];
      project.invoices = schedule;
    }
    if (project.archived === undefined) project.archived = false;
    (project.supplyOrders || []).forEach((line) => {
      if (line.purchasePrice === undefined) line.purchasePrice = Number(line.finalPrice ?? line.totalHT ?? line.ttc ?? line.unitHT ?? 0);
      if (line.salePrice === undefined) line.salePrice = 0;
      if (line.deliveryPrice === undefined) line.deliveryPrice = 0;
    });
  });
  (nextState.subcontractors || []).forEach((subcontractor) => {
    if (subcontractor.trade === undefined) subcontractor.trade = "";
    if (subcontractor.maxProjects === undefined) subcontractor.maxProjects = 1;
  });
  if (!Array.isArray(nextState.suppliers)) nextState.suppliers = [];
  (nextState.suppliers || []).forEach((supplier) => {
    if (supplier.referent === undefined) supplier.referent = "";
    if (supplier.phone === undefined) supplier.phone = "";
    if (supplier.email === undefined) supplier.email = "";
  });
  return nextState;
}

function saveState() {
  let savedLocally = true;
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
  } catch (error) {
    savedLocally = false;
    console.warn("Sauvegarde navigateur impossible, tentative serveur.", error);
  }
  scheduleServerSave();
  return savedLocally;
}

function trySaveState() {
  const savedLocally = saveState();
  return SERVER_STORAGE_ENABLED || savedLocally;
}

function scheduleServerSave() {
  if (!SERVER_STORAGE_ENABLED) return;
  clearTimeout(serverSaveTimer);
  serverSaveTimer = setTimeout(() => {
    serverSaveTimer = null;
    saveStateToServer();
  }, 350);
}

async function saveStateToServer() {
  if (!SERVER_STORAGE_ENABLED || serverSyncBlocked) return;
  if (serverStateVersion === null) {
    showSyncBanner("offline");
    return;
  }
  if (serverSaveInFlight) {
    serverSaveQueued = true;
    return;
  }
  serverSaveInFlight = true;
  try {
    const response = await fetch("/api/state", {
      method: "PUT",
      headers: { "Content-Type": "application/json", "X-Nova-State-Version": String(serverStateVersion) },
      credentials: "same-origin",
      body: JSON.stringify(state),
    });
    if (response.status === 401) return window.NovaSession?.toLogin();
    const payload = await response.json().catch(() => ({}));
    if (response.ok) {
      serverStateVersion = Number(payload.version);
      showSyncBanner(null);
      return;
    }
    if (response.status === 403 && payload.code === "delete_forbidden") {
      serverSyncBlocked = true;
      showSyncBanner("delete_forbidden", payload.error);
      return;
    }
    if (response.status === 409) {
      serverSyncBlocked = true;
      showSyncBanner(payload.code === "mass_delete" ? "mass_delete" : "conflict", payload.error);
      return;
    }
    showSyncBanner("error", payload.error);
  } catch (error) {
    console.warn("Sauvegarde serveur indisponible.", error);
    showSyncBanner("error");
  } finally {
    serverSaveInFlight = false;
    if (serverSaveQueued && !serverSyncBlocked) {
      serverSaveQueued = false;
      scheduleServerSave();
    }
  }
}

function hasPendingServerSave() {
  return SERVER_STORAGE_ENABLED && serverStateVersion !== null && !serverSyncBlocked && (serverSaveInFlight || serverSaveQueued || serverSaveTimer !== null);
}

function showSyncBanner(kind, detail) {
  const session = window.NovaSession;
  if (!session) return;
  const reload = () => window.location.reload();
  if (!kind) return session.banner(null);
  if (kind === "conflict") {
    return session.banner({
      tone: "danger",
      message: "Nova+ a été modifié depuis un autre poste. Votre dernière modification n'a pas été enregistrée ici (elle reste conservée par le serveur). Rechargez pour repartir de la version à jour.",
      actionLabel: "Recharger la version à jour",
      onAction: reload,
    });
  }
  if (kind === "delete_forbidden") {
    return session.banner({ tone: "danger", message: detail || "Seul l'administrateur peut supprimer un chantier. Rien n'a été effacé.", actionLabel: "Recharger", onAction: reload });
  }
  if (kind === "mass_delete") {
    return session.banner({ tone: "danger", message: detail || "Enregistrement bloqué : trop de chantiers supprimés d'un coup.", actionLabel: "Recharger", onAction: reload });
  }
  if (kind === "offline") {
    return session.banner({
      tone: "warning",
      message: "Serveur injoignable au chargement : vos modifications ne sont pas enregistrées sur le serveur. Rechargez dès que la connexion revient.",
      actionLabel: "Recharger",
      onAction: reload,
    });
  }
  return session.banner({ tone: "warning", message: detail || "Enregistrement serveur impossible pour le moment. Nouvel essai à la prochaine modification." });
}

// Une seule fois par navigateur : si la copie locale diffère des données du serveur (par exemple
// une modification que l'ancienne version n'avait pas réussi à envoyer), elle est mise de côté
// avant d'être remplacée, pour pouvoir la récupérer. Elle n'est jamais renvoyée automatiquement.
const BROWSER_COPY_KEY = "nova-plus-copie-navigateur-avant-migration";
function keepBrowserCopyOnce(serverState) {
  try {
    if (localStorage.getItem(BROWSER_COPY_KEY)) return;
    const saved = localStorage.getItem(STORAGE_KEY);
    if (!saved) return;
    const local = JSON.parse(saved);
    if (JSON.stringify(local.projects || []) === JSON.stringify(serverState.projects || [])) return;
    localStorage.setItem(BROWSER_COPY_KEY, JSON.stringify({ keptAt: new Date().toISOString(), data: local }));
    console.warn("Nova+ : copie locale différente du serveur, conservée sous", BROWSER_COPY_KEY);
  } catch {
    // Copie navigateur facultative (stockage plein ou désactivé).
  }
}

async function hydrateStateFromServer() {
  if (!SERVER_STORAGE_ENABLED) return;
  try {
    const response = await fetch("/api/state", { cache: "no-store", credentials: "same-origin" });
    if (response.status === 401) return window.NovaSession?.toLogin();
    if (!response.ok) return showSyncBanner("offline");
    const version = Number(response.headers.get("X-Nova-State-Version"));
    const serverState = await response.json();
    serverStateVersion = Number.isInteger(version) ? version : null;
    if (!serverState || !Array.isArray(serverState.projects)) return;
    keepBrowserCopyOnce(serverState);
    state = hydrateSupplyOrders(mergeState(structuredClone(defaultState), serverState));
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
    } catch {
      // Copie navigateur facultative.
    }
  } catch (error) {
    console.warn("Chargement serveur indisponible, fallback navigateur.", error);
    showSyncBanner("offline");
  }
}

window.addEventListener?.("beforeunload", (event) => {
  if (!hasPendingServerSave()) return;
  event.preventDefault();
  event.returnValue = "";
});

function activeProject() {
  return state.projects.find((project) => project.id === state.activeProjectId) || state.projects[0];
}

// Chantier créé par « Nouveau chantier » et resté vide (ni lot, ni document, ni devis) : l'import d'un
// devis le complète au lieu d'en créer un second (doublons « Nouveau chantier N » vides, retour HSM du 17/12).
function isBlankProject(project) {
  if (!project) return false;
  const lots = Array.isArray(project.lots) ? project.lots : [];
  return !project.quoteFile && !(project.documents || []).length && !(project.amendments || []).length
    && !(project.supplyOrders || []).length
    && lots.every((lot) => !Number(lot.sale) && !(lot.extractedLines || []).length && !Number(lot.progress));
}

const PLACEHOLDER_CLIENT = "Client à renseigner";
const PLACEHOLDER_ADDRESS = "Adresse à renseigner";
const DRAFT_DELETE_DAYS = 14;

function projectCreatedAt(project) {
  const stamp = Date.parse(project?.createdAt || "");
  if (Number.isFinite(stamp)) return stamp;
  const fromId = Number(String(project?.id || "").match(/^(?:chantier|pdf)-(\d{12,})$/)?.[1]);
  return Number.isFinite(fromId) && fromId > 0 ? fromId : null;
}

// Même règle que le serveur (lib/state-store.js) : hors administrateur, on ne supprime qu'un chantier vide
// ou un devis importé depuis moins de 14 jours qui n'a encore rien (avancement, facture réglée, avenant,
// commande). Le serveur vérifie en plus les données terrain. Tout part dans la corbeille, restaurable.
function canDeleteProject(project) {
  const user = window.NovaSession?.user;
  if (!user || !project) return false;
  if (user.role === "admin") return true;
  if (!window.NovaSession?.can?.("projects.delete_draft")) return false;
  if (isBlankProject(project)) return true;
  const created = projectCreatedAt(project);
  if (!created || Date.now() - created > DRAFT_DELETE_DAYS * 86400000) return false;
  return !(project.lots || []).some((lot) => Number(lot.progress) > 0)
    && !(project.invoices || []).some((invoice) => invoice.status === "done")
    && !(project.amendments || []).length && !(project.supplyOrders || []).length;
}

function money(value) {
  return formatter.format(value || 0);
}

function supplyPurchasePrice(line) {
  return Number(line.purchasePrice ?? line.finalPrice ?? line.totalHT ?? line.ttc ?? line.unitHT ?? 0);
}

function supplySalePrice(line) {
  return Number(line.salePrice || 0);
}

function supplyDeliveryPrice(line) {
  return Number(line.deliveryPrice || 0);
}

function supplyRealMargin(line) {
  return supplySalePrice(line) - supplyPurchasePrice(line) - supplyDeliveryPrice(line);
}

function supplyMarginRate(line) {
  const sale = supplySalePrice(line);
  if (!sale) return null;
  return (supplyRealMargin(line) / sale) * 100;
}

function supplyMarginTone(line) {
  const sale = supplySalePrice(line);
  if (!sale) return "empty";
  return supplyRealMargin(line) >= 0 ? "positive" : "negative";
}

function supplyMarginHtml(line) {
  const sale = supplySalePrice(line);
  if (!sale) {
    return "<strong>À renseigner</strong><small>Prix de vente manquant</small>";
  }
  const margin = supplyRealMargin(line);
  const rate = supplyMarginRate(line);
  return `<strong>${money(margin)}</strong><small>${percentFormatter.format(rate)}% de marge réelle</small>`;
}

function plannedCost(lot) {
  const planned = Number(lot.planned || 0);
  return planned > 0 ? planned : 0;
}

function realCost(lot) {
  return Number(lot.material || 0) + Number(lot.labor || 0) + commercialCost(lot) + Number(lot.other || 0);
}

function commercialRate(lot) {
  if (lot.commercialRate !== undefined) return Number(lot.commercialRate || 0);
  const sale = Number(lot.sale || 0);
  if (!sale) return 0;
  return (Number(lot.commercial || 0) / sale) * 100;
}

function commercialCost(lot) {
  return Number(lot.sale || 0) * (commercialRate(lot) / 100);
}

function laborType(lot) {
  return lot.laborType === "subcontractor" ? "subcontractor" : "employee";
}

function subcontractorName(id) {
  return state.subcontractors.find((item) => item.id === id)?.companyName || "Sous-traitant non renseigné";
}

function supplierOrderHistory(supplier) {
  const supplierName = normalizeForMatch(supplier.companyName);
  if (!supplierName) return [];
  return state.projects
    .flatMap((project) =>
      (project.supplyOrders || [])
        .filter((line) => supplierMatches(line.supplier, supplier.companyName))
        .map((line) => ({
          projectId: project.id,
          projectName: project.name,
          category: line.category || "Commande",
          label: line.label || "Ligne sans nom",
          amount: Number(line.finalPrice || line.purchasePrice || line.totalHT || line.ttc || 0),
          status: line.status || "to_order",
          sourceFile: line.sourceFile || project.supplyOrderFile || "",
        }))
    )
    .sort((a, b) => b.amount - a.amount);
}

function supplierMatches(lineSupplier = "", supplierName = "") {
  const lineValue = normalizeForMatch(lineSupplier);
  const supplierValue = normalizeForMatch(supplierName);
  if (!lineValue || !supplierValue) return false;
  return lineValue === supplierValue || lineValue.includes(supplierValue) || supplierValue.includes(lineValue);
}

function subcontractorAssignments(subcontractorId) {
  return state.projects.filter((project) => !project.archived).flatMap((project) => {
    const lots = (project.lots || []).filter((lot) => laborType(lot) === "subcontractor" && lot.subcontractorId === subcontractorId);
    if (!lots.length) return [];
    return [{ projectId: project.id, projectName: project.name, client: project.client,
      lotName: lots.map((lot) => lot.name).join(", "),
      startDate: project.startDate || "", endDate: project.endDate || project.startDate || "",
      progress: lots.reduce((sum, lot) => sum + lotProgress(lot), 0) / lots.length,
      sale: lots.reduce((sum, lot) => sum + Number(lot.sale || 0), 0),
      amount: lots.reduce((sum, lot) => sum + Number(lot.labor || 0), 0) }];
  }).sort((a, b) => a.startDate.localeCompare(b.startDate));
}

function subcontractorInvoiceProjects(subcontractorId) {
  const targetMargin = Number(state.settings.targetMargin || 0);
  return state.projects
    .map((project) => {
      const lots = (project.lots || [])
        .filter((lot) => laborType(lot) === "subcontractor" && lot.subcontractorId === subcontractorId)
        .map((lot) => {
          const subcontractorAmount = Number(lot.labor || 0);
          const marginDeduction = subcontractorAmount * (targetMargin / 100);
          return {
            id: lot.id,
            name: lot.name,
            source: lot.source || "",
            progress: lotProgress(lot),
            subcontractorAmount,
            marginDeduction,
            netHt: Math.max(0, subcontractorAmount - marginDeduction),
          };
        });
      const totalSubcontractor = lots.reduce((sum, lot) => sum + lot.subcontractorAmount, 0);
      const totalMarginDeduction = lots.reduce((sum, lot) => sum + lot.marginDeduction, 0);
      const totalNetHt = lots.reduce((sum, lot) => sum + lot.netHt, 0);
      return {
        projectId: project.id,
        projectName: project.name,
        client: project.client,
        address: project.address,
        startDate: project.startDate,
        endDate: project.endDate,
        lots,
        totalSubcontractor,
        totalMarginDeduction,
        totalNetHt,
      };
    })
    .filter((project) => project.lots.length)
    .sort((a, b) => (a.startDate || "").localeCompare(b.startDate || ""));
}

function subcontractorInvoiceReminders(subcontractorId) {
  return state.projects.flatMap((project) => {
    const subcontractorLots = (project.lots || []).filter((lot) => laborType(lot) === "subcontractor" && lot.subcontractorId === subcontractorId);
    if (!subcontractorLots.length) return [];
    const baseAmount = subcontractorLots.reduce((sum, lot) => sum + Number(lot.labor || 0), 0);
    return (project.invoices || []).map((invoice) => {
      const meta = invoiceMeta(invoice);
      return {
        projectId: project.id,
        projectName: project.name,
        client: project.client,
        date: invoice.date,
        label: invoice.label,
        percent: Number(invoice.percent || 0),
        amount: baseAmount * (Number(invoice.percent || 0) / 100),
        lots: subcontractorLots.map((lot) => lot.name),
        tone: meta.color,
        note: invoice.status === "done" ? "Échéance client envoyée" : meta.note,
      };
    });
  }).sort((a, b) => (a.date || "").localeCompare(b.date || ""));
}

function maxSimultaneousAssignments(assignments) {
  const dated = assignments.filter((assignment) => assignment.startDate && assignment.endDate);
  if (!dated.length) return 0;
  const points = dated
    .flatMap((assignment) => [assignment.startDate, assignment.endDate])
    .filter(Boolean);
  return Math.max(
    ...points.map((date) => dated.filter((assignment) => assignment.startDate <= date && assignment.endDate >= date).length)
  );
}

function subcontractorCapacity(subcontractor) {
  return Math.max(1, Number(subcontractor.maxProjects || 1));
}

function projectSale(project) {
  return project.lots.reduce((sum, lot) => sum + Number(lot.sale || 0), 0);
}

function projectPlanned(project) {
  return project.lots.reduce((sum, lot) => sum + plannedCost(lot), 0);
}

function projectReal(project) {
  return project.lots.reduce((sum, lot) => sum + effectiveCost(lot), 0);
}

function lotProgress(lot) {
  return Math.max(0, Math.min(100, Number(lot.progress || 0)));
}

function projectProgress(project) {
  const lots = project.lots.filter((lot) => Number(lot.sale) > 0);
  const total = lots.reduce((sum, lot) => sum + Number(lot.sale), 0);
  return total ? lots.reduce((sum, lot) => sum + lotProgress(lot) * Number(lot.sale), 0) / total : 0;
}

// Avancement depuis la fiche chantier (retours HSM du 14/12) : même historique que le terrain,
// au pourcentage près et sans photo. Réservé aux rôles qui peuvent saisir sur le terrain.
function canWriteProgress() {
  return ["admin", "conducteur_travaux"].includes(window.NovaSession?.user?.role);
}

function previewLotProgress(row, value) {
  if (!row) return;
  const info = progressState(value);
  const cell = row.querySelector('[data-row-field="progress"]');
  if (cell) cell.textContent = `${value}%`;
  const status = row.querySelector('[data-row-field="progressStatus"]');
  if (status) status.textContent = info.label;
  const control = row.querySelector(".progress-control");
  if (control) {
    control.style.setProperty("--progress", `${value}%`);
    control.dataset.progressTone = info.tone;
  }
}

async function saveLotProgressFromOffice(input) {
  const project = activeProject();
  const lot = project.lots.find((item) => item.id === input.dataset.lotId);
  if (!lot) return;
  const percent = Math.round(Number(input.value));
  const before = lotProgress(lot);
  if (percent === Math.round(before)) return;
  input.disabled = true;
  try {
    const response = await fetch(`/api/terrain/chantiers/${encodeURIComponent(project.id)}/lots/${encodeURIComponent(lot.id)}/avancement`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      credentials: "same-origin",
      body: JSON.stringify({ percent, source: "bureau" }),
    });
    if (response.status === 401) return window.NovaSession?.toLogin();
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(payload.error || "Avancement non enregistré. Réessayez.");
    lot.progress = percent;
    saveState();
  } catch (error) {
    alert(error.message);
    input.value = Math.round(before);
    previewLotProgress(input.closest("tr"), Math.round(before));
  } finally {
    input.disabled = !canWriteProgress();
    updateLotRow(input.closest("tr"), lot);
    renderSummary();
    renderProjects();
  }
}

function progressState(progress) {
  if (progress >= 100) return { label: "Terminé", tone: "done" };
  if (progress >= 70) return { label: "Finalisation", tone: "high" };
  if (progress >= 15) return { label: "En cours", tone: "active" };
  if (progress > 0) return { label: "Démarré", tone: "low" };
  return { label: "À lancer", tone: "idle" };
}

function effectiveCost(lot) {
  return realCost(lot);
}

function marginRate(sale, cost) {
  if (!sale) return 0;
  return ((sale - cost) / sale) * 100;
}

function statusFromMargin(rate) {
  if (rate < Number(state.settings.redThreshold)) return "red";
  if (rate < Number(state.settings.targetMargin)) return "yellow";
  return "green";
}

function statusLabel(status) {
  if (status === "neutral") return "À saisir";
  if (status === "green") return "Rentable";
  if (status === "yellow") return "Limite";
  return "Danger";
}

function advisedPrice(cost) {
  return cost / (1 - Number(state.settings.targetMargin) / 100);
}

function invoiceMeta(invoice) {
  const fallbackDate = activeProject()?.startDate || localIsoDate(today);
  const due = new Date(`${invoice.date || fallbackDate}T00:00:00`);
  const diffDays = Math.round((due - today) / 86400000);
  let color = "green";
  let note = "Validé";

  if (invoice.status !== "done") {
    if (diffDays <= 0) {
      color = "red";
      note = diffDays === 0 ? "À faire aujourd'hui" : `En retard de ${Math.abs(diffDays)} jour(s)`;
    } else if (diffDays <= Number(state.settings.invoiceWarningDays)) {
      color = "yellow";
      note = `À préparer dans ${diffDays} jour(s)`;
    } else {
      color = "green";
      note = `Prévu dans ${diffDays} jour(s)`;
    }
  }

  return { due, diffDays, color, note };
}

// Chaque écran a son adresse (menu unique, liens partageables, bouton retour du navigateur).
// L'écran affiché et le chantier ouvert sont propres à chaque poste : ils restent dans ce navigateur
// et ne sont plus envoyés au serveur (avant : une version enregistrée à chaque clic de menu).
const VIEW_ROUTES = {
  dashboard: "accueil",
  projects: "chantiers",
  pdf: "import-pdf",
  billing: "facturation",
  orders: "commandes",
  documents: "documents",
  calendar: "calendrier",
  suppliers: "fournisseurs",
  library: "mots-cles",
  subcontractors: "sous-traitants",
  settings: "reglages",
};
const UI_STORAGE_KEY = "nova-plus-ui-v1";

function viewFromHash() {
  const route = decodeURIComponent(String(window.location.hash || "").replace(/^#/, "")).split("/")[0];
  return Object.keys(VIEW_ROUTES).find((view) => VIEW_ROUTES[view] === route) || null;
}

function restoreLocalUi() {
  try {
    const saved = JSON.parse(localStorage.getItem(UI_STORAGE_KEY) || "{}");
    if (saved.activeProjectId && state.projects.some((project) => project.id === saved.activeProjectId)) state.activeProjectId = saved.activeProjectId;
    if (typeof saved.calendarMonth === "string") state.calendarMonth = saved.calendarMonth;
  } catch {
    // Préférences d'affichage facultatives.
  }
  if (!state.projects.some((project) => project.id === state.activeProjectId)) {
    state.activeProjectId = state.projects.find((project) => !project.archived)?.id || state.projects[0]?.id || "";
  }
  if (!viewFromHash()) {
    // Arrivée sans écran demandé : page d'accueil du rôle (même règle que le menu, nav.js).
    const home = window.NovaNav?.HOME_BY_ROLE?.[window.NovaSession?.user?.role] || "/#accueil";
    if (home.startsWith("/#")) window.history?.replaceState(null, "", home.slice(1));
  }
  state.activeView = viewFromHash() || "dashboard";
}

function rememberLocalUi() {
  try {
    localStorage.setItem(UI_STORAGE_KEY, JSON.stringify({ activeProjectId: state.activeProjectId, calendarMonth: state.calendarMonth }));
  } catch {
    // Préférences d'affichage facultatives.
  }
}

function setView(view) {
  state.activeView = view;
  renderAll();
}

window.addEventListener?.("hashchange", () => {
  const view = viewFromHash();
  if (view && view !== state.activeView) {
    state.activeView = view;
    renderAll();
    window.scrollTo({ top: 0 });
  }
});

function renderNavigation() {
  const route = `#${VIEW_ROUTES[state.activeView] || VIEW_ROUTES.dashboard}`;
  if (String(window.location.hash || "").split("/")[0] !== route) window.history?.replaceState(null, "", route);
  rememberLocalUi();
  document.querySelectorAll("[data-view]").forEach((button) => {
    button.classList.toggle("active", button.dataset.view === state.activeView);
  });

  document.querySelectorAll("[data-view-panel]").forEach((panel) => {
    panel.classList.toggle("hidden", panel.dataset.viewPanel !== state.activeView);
  });

  const titles = {
    dashboard: "Pilotage marge, facturation et coûts réels",
    projects: "Chantiers et rentabilité par dossier",
    pdf: "Import devis PDF et tri automatique par lot",
    billing: "Facturation dynamique et rappels d'échéance",
    orders: "Suivi commande fournisseur par chantier",
    documents: "Documents stockés par chantier actif",
    calendar: "Calendrier global des chantiers",
    suppliers: "Fournisseurs et contacts achat",
    library: "Bibliothèque de lots et mots-clés",
    subcontractors: "Sous-traitants affectés aux lots de chantier",
    settings: "Réglages de marge et seuils d'alerte",
  };
  elements.viewTitle.textContent = titles[state.activeView] || titles.dashboard;
}

function renderSettingsControls() {
  elements.targetMarginSetting.value = state.settings.targetMargin;
  elements.redThreshold.value = state.settings.redThreshold;
  elements.invoiceWarningDays.value = state.settings.invoiceWarningDays;
  elements.vatRate.value = state.settings.vatRate;
  renderLotSubcontractorSelect();
}

function renderLotSubcontractorSelect() {
  if (!elements.lotSubcontractorSelect) return;
  elements.lotSubcontractorSelect.innerHTML = subcontractorOptions("");
}

// Prix maximum de la main d'œuvre (sous-traitant ou salariés) pour tenir la marge visée.
// Devis signé dans Nova : budget figé à la signature (lot.stBudget). Devis importé en PDF : calculé ici,
// vente HT − marge visée − matériaux − commission − autres frais (retour HSM du 17/12, Hans).
// Visible du patron et du chargé de projet (droit quotes.st_budget, accord d'Anis du 17/12).
function stBudgetFor(lot) {
  if (lot.stBudget !== undefined && lot.stBudget !== null && lot.stBudget !== "") return { value: Number(lot.stBudget), frozen: true };
  const sale = Number(lot.sale || 0);
  if (!(sale > 0)) return null;
  const target = Number(lot.targetMargin || state.settings.targetMargin || 0);
  const value = sale * (1 - target / 100) - Number(lot.material || 0) - commercialCost(lot) - Number(lot.other || 0);
  return { value: roundCurrency(value), frozen: false, target };
}

function stBudgetHtml(lot) {
  const budget = stBudgetFor(lot);
  if (!budget) return "";
  const who = laborType(lot) === "subcontractor" ? "Prix ST max" : "Main d'œuvre max";
  const labor = Number(lot.labor || 0);
  const remaining = budget.value - labor;
  const target = budget.frozen ? lot.targetMargin : budget.target;
  const title = `${who} = vente HT − marge visée${target ? ` ${String(target).replace(".", ",")} %` : ""} − matériaux − commission${budget.frozen ? " (figé à la signature du devis)" : " − autres frais"}`;
  const tone = budget.value <= 0 ? "over" : labor > 0 && remaining < 0 ? "over" : "ok";
  const detail = budget.value <= 0 ? "Marge visée impossible à tenir"
    : labor > 0 ? `${remaining >= 0 ? "Reste" : "Dépassement"} ${remaining >= 0 ? "+" : "−"}${money(Math.abs(remaining))}` : `pour ${target ? `${String(target).replace(".", ",")} %` : "la marge visée"} de marge`;
  return `<span class="st-budget ${tone}" data-row-field="stBudget" title="${escapeHtml(title)}">${who} ${money(Math.max(budget.value, 0))}<br>${detail}</span>`;
}

function renderStBudget(lot) {
  if (!window.NovaSession?.can?.("quotes.st_budget")) return "";
  return stBudgetHtml(lot);
}

function renderLots() {
  const project = activeProject();
  elements.lotsTable.innerHTML = "";
  pruneDetailSelection(project);
  // Lots en double (même nom au devis et à l'avenant, ou casse différente) : bouton « Fusionner » sur le second.
  const twinNames = new Set(project.lots.filter((lot, index) => project.lots.findIndex((item) => lotKey(item.name) === lotKey(lot.name)) !== index).map((lot) => lot.id));

  project.lots.filter((lot) => includesSearch(lot.name, lot.source)).forEach((lot) => {
    const planned = plannedCost(lot);
    const real = effectiveCost(lot);
    const hasCost = real > 0;
    const margin = hasCost ? marginRate(lot.sale, real) : null;
    const profit = hasCost ? Number(lot.sale || 0) - real : null;
    const status = hasCost ? statusFromMargin(margin) : "neutral";
    const suggested = hasCost ? advisedPrice(real) : null;
    const currentLaborType = laborType(lot);
    const currentCommercialRate = commercialRate(lot);
    const progress = lotProgress(lot);
    const progressInfo = progressState(progress);

    const row = document.createElement("tr");
    row.dataset.lotId = lot.id;
    row.innerHTML = `
      <td class="lot-name">
        <div class="lot-title-row">
          <strong>${escapeHtml(lot.name)}</strong>
          <span class="lot-title-actions">
            ${twinNames.has(lot.id) ? `<button type="button" class="lot-merge-button" data-merge-lot="${lot.id}" aria-label="Fusionner ${escapeHtml(lot.name)} avec le lot du même nom">Fusionner</button>` : ""}
            <button type="button" data-rename-lot="${lot.id}" aria-label="Renommer ${escapeHtml(lot.name)}">Renommer</button>
            <button type="button" data-delete-lot="${lot.id}" aria-label="Supprimer ${escapeHtml(lot.name)}">Supprimer</button>
          </span>
        </div>
        <span class="small-note">${escapeHtml(lot.source)}</span>
        ${renderLotDetails(lot)}
      </td>
      <td>
        <div class="progress-control" style="--progress: ${progress}%" data-progress-tone="${progressInfo.tone}">
          <div class="progress-readout">
            <strong data-row-field="progress">${progress}%</strong>
            <span data-row-field="progressStatus">${progressInfo.label}</span>
          </div>
          <input type="range" min="0" max="100" step="1" value="${Math.round(progress)}" data-lot-id="${lot.id}" data-lot-field="progress" aria-label="Avancement ${escapeHtml(lot.name)}" ${canWriteProgress() ? 'title="Réglez l\'avancement : il est enregistré au relâchement."' : 'disabled title="Seuls le patron et les conducteurs de travaux mettent à jour l\'avancement."'} />
          <a class="progress-terrain-link" href="/terrain.html#chantier/${encodeURIComponent(project.id)}">Avec photo, sur le terrain</a>
        </div>
      </td>
      <td class="number">${money(lot.sale)}</td>
      <td>
        <div class="money-control">
          <input class="cost-input" type="number" min="0" step="50" value="${lot.material || 0}" data-lot-id="${lot.id}" data-lot-field="material" aria-label="Matériaux ${lot.name}" />
          <span class="calculated-note spacer" aria-hidden="true">&nbsp;</span>
        </div>
      </td>
      <td>
        <div class="stacked-control labor-control">
          <label class="labor-amount">
            <span>Montant</span>
            <input class="cost-input" type="number" min="0" step="50" value="${lot.labor || 0}" data-lot-id="${lot.id}" data-lot-field="labor" aria-label="Montant main d'oeuvre ${lot.name}" />
          </label>
          <label class="select-shell">
            <span>Type</span>
            <select data-lot-id="${lot.id}" data-lot-field="laborType" aria-label="Type main d'oeuvre ${lot.name}">
              <option value="employee"${currentLaborType === "employee" ? " selected" : ""}>Salarié</option>
              <option value="subcontractor"${currentLaborType === "subcontractor" ? " selected" : ""}>Sous-traitant</option>
            </select>
          </label>
          ${renderStBudget(lot)}
          <label class="select-shell subcontractor-shell">
            <span>Sous-traitant</span>
            <select data-lot-id="${lot.id}" data-lot-field="subcontractorId" ${currentLaborType === "subcontractor" ? "" : "disabled"} aria-label="Sous-traitant ${lot.name}">
              ${subcontractorOptions(lot.subcontractorId)}
            </select>
          </label>
        </div>
      </td>
      <td>
        <div class="money-control">
          <input class="cost-input" type="number" min="0" max="100" step="0.5" value="${roundCurrency(currentCommercialRate)}" data-lot-id="${lot.id}" data-lot-field="commercialRate" aria-label="Pourcentage commercial ${lot.name}" />
          <span class="calculated-note" data-row-field="commercialCost">${money(commercialCost(lot))}</span>
        </div>
      </td>
      <td>
        <div class="money-control">
          <input class="cost-input" type="number" min="0" step="50" value="${lot.other || 0}" data-lot-id="${lot.id}" data-lot-field="other" aria-label="Autres frais ${lot.name}" />
          <span class="calculated-note spacer" aria-hidden="true">&nbsp;</span>
        </div>
      </td>
      <td>
        <div class="money-control">
          <input class="cost-input" type="number" min="0" step="50" value="${lot.planned || 0}" data-lot-id="${lot.id}" data-lot-field="planned" aria-label="Coût prévu ${lot.name}" />
          <span class="calculated-note spacer" aria-hidden="true">&nbsp;</span>
        </div>
      </td>
      <td class="number"><span class="value-align" data-row-field="real">${money(real)}</span></td>
      <td class="number"><span class="value-align" data-row-field="margin">${hasCost ? `${percentFormatter.format(margin)}%` : "—"}</span></td>
      <td class="number"><span class="value-align" data-row-field="profit">${hasCost ? money(profit) : "—"}</span></td>
      <td class="number"><span class="value-align" data-row-field="suggested">${hasCost ? money(suggested) : "À renseigner"}</span></td>
      <td><span class="value-align" data-row-field="status"><span class="badge ${status}">${statusLabel(status)}</span></span></td>
    `;
    elements.lotsTable.appendChild(row);
  });
  renderLineMoveBar();
}

// Lignes de devis cochées pour être déplacées ensemble (retours HSM du 14/12), et lots dont le détail
// est ouvert : gardés d'un affichage à l'autre, jamais enregistrés.
const selectedDetailLines = new Set();
const openLotDetails = new Set();

function detailSelectionKey(projectId, lotId, index) {
  return `${projectId}|${lotId}|${index}`;
}

function pruneDetailSelection(project) {
  [...selectedDetailLines].forEach((key) => {
    const [projectId, lotId, index] = key.split("|");
    const lot = project.lots.find((item) => item.id === lotId);
    if (projectId !== project.id || !lot?.extractedLines?.[Number(index)]) selectedDetailLines.delete(key);
  });
}

function selectedDetailRefs() {
  return [...selectedDetailLines].map((key) => {
    const [, lotId, index] = key.split("|");
    return { lotId, index: Number(index) };
  });
}

function renderLineMoveBar() {
  const bar = document.querySelector("#lineMoveBar");
  if (!bar) return;
  const count = selectedDetailLines.size;
  bar.hidden = count === 0;
  if (!count) return;
  document.querySelector("#lineMoveCount").textContent = `${count} ligne${count > 1 ? "s" : ""} sélectionnée${count > 1 ? "s" : ""}`;
  const select = document.querySelector("#lineMoveTarget");
  select.innerHTML = `<option value="">Choisir le lot…</option>${lotOptions("", activeProject().lots.map((item) => item.name))}`;
}

function renderLotDetails(lot) {
  if (!Array.isArray(lot.extractedLines) || !lot.extractedLines.length) return "";
  const project = activeProject();
  const projectLotNames = project.lots.map((item) => item.name);
  return `
    <details class="lot-details" data-lot-details="${lot.id}"${openLotDetails.has(lot.id) ? " open" : ""}>
      <summary>${lot.extractedLines.length} ligne(s) du devis</summary>
      <div class="lot-detail-list">
        ${lot.extractedLines
          .map(
            (line, index) => `
              <div class="lot-detail-line">
                <input type="checkbox" data-select-line="${lot.id}" data-line-index="${index}"${selectedDetailLines.has(detailSelectionKey(project.id, lot.id, index)) ? " checked" : ""} aria-label="Sélectionner la ligne ${escapeHtml(detailLineText(line))}" />
                <span>${escapeHtml(detailLineText(line))}</span>
                <strong>${money(line.amount)}</strong>
                <select data-detail-lot-id="${lot.id}" data-detail-line-index="${index}" aria-label="Lot de la ligne ${escapeHtml(detailLineText(line))}">
                  ${lotOptions(lot.name, projectLotNames)}
                </select>
              </div>
            `
          )
          .join("")}
      </div>
    </details>
  `;
}

function updateLotRow(row, lot) {
  const real = effectiveCost(lot);
  const hasCost = real > 0;
  const margin = hasCost ? marginRate(lot.sale, real) : null;
  const profit = hasCost ? Number(lot.sale || 0) - real : null;
  const status = hasCost ? statusFromMargin(margin) : "neutral";
  const suggested = hasCost ? advisedPrice(real) : null;

  const commercialCell = row.querySelector('[data-row-field="commercialCost"]');
  if (commercialCell) commercialCell.textContent = money(commercialCost(lot));
  const progressCell = row.querySelector('[data-row-field="progress"]');
  if (progressCell) progressCell.textContent = `${lotProgress(lot)}%`;
  const progressInfo = progressState(lotProgress(lot));
  const progressStatus = row.querySelector('[data-row-field="progressStatus"]');
  if (progressStatus) progressStatus.textContent = progressInfo.label;
  const progressControl = row.querySelector(".progress-control");
  if (progressControl) {
    progressControl.style.setProperty("--progress", `${lotProgress(lot)}%`);
    progressControl.dataset.progressTone = progressInfo.tone;
  }
  row.querySelector('[data-row-field="real"]').textContent = money(real);
  row.querySelector('[data-row-field="margin"]').textContent = hasCost ? `${percentFormatter.format(margin)}%` : "—";
  row.querySelector('[data-row-field="profit"]').textContent = hasCost ? money(profit) : "—";
  row.querySelector('[data-row-field="suggested"]').textContent = hasCost ? money(suggested) : "À renseigner";
  row.querySelector('[data-row-field="status"]').innerHTML = `<span class="badge ${status}">${statusLabel(status)}</span>`;
  const budgetCell = row.querySelector('[data-row-field="stBudget"]');
  if (budgetCell) budgetCell.outerHTML = renderStBudget(lot) || "";
}

function renderSummary() {
  const project = activeProject();
  const totalSale = projectSale(project);
  const totalPlanned = projectPlanned(project);
  const totalReal = projectReal(project);
  const hasRealCosts = totalReal > 0;
  const realMargin = hasRealCosts ? marginRate(totalSale, totalReal) : null;
  const delta = totalReal - totalPlanned;
  const status = hasRealCosts ? statusFromMargin(realMargin) : "neutral";
  const missingSale = hasRealCosts ? Math.max(0, advisedPrice(totalReal) - totalSale) : 0;
  const progress = projectProgress(project);

  document.querySelector("#totalSale").textContent = money(totalSale);
  document.querySelector("#vatEstimate").textContent = `TVA estimée à récupérer : ${money(totalSale * (Number(state.settings.vatRate || 0) / 100))}`;
  document.querySelector("#totalRealCost").textContent = money(totalReal);
  document.querySelector("#realCostDelta").textContent = `Écart prévu : ${delta >= 0 ? "+" : ""}${money(delta)}`;
  document.querySelector("#realMargin").textContent = hasRealCosts ? `${percentFormatter.format(realMargin)}%` : "À renseigner";
  document.querySelector("#marginGap").textContent = hasRealCosts
    ? `Objectif : ${state.settings.targetMargin}% | écart ${percentFormatter.format(realMargin - state.settings.targetMargin)} pts`
    : `Objectif : ${state.settings.targetMargin}%`;
  document.querySelector("#globalStatus").textContent = statusLabel(status);
  document.querySelector("#projectProgressPill").textContent = `Avancement chantier : ${percentFormatter.format(progress)}%`;

  const statusCard = document.querySelector("#globalStatusCard");
  statusCard.className = `metric alert ${status}`;

  if (!hasRealCosts) {
    document.querySelector("#globalAdvice").textContent = "Renseignez matériaux, main d’œuvre, commercial % ou autres frais pour calculer la rentabilité.";
  } else if (status === "green") {
    document.querySelector("#globalAdvice").textContent = "Chantier rentable. Marge au-dessus de l'objectif.";
  } else if (status === "yellow") {
    document.querySelector("#globalAdvice").textContent = `Rentable mais trop serré. Il manque ${money(missingSale)} de vente cible.`;
  } else {
    document.querySelector("#globalAdvice").textContent = "Marge dangereuse. Revoir prix, coûts ou avenant rapidement.";
  }
}

function renderProjectHeader() {
  const project = activeProject();
  document.querySelector(".project-panel h3").textContent = project.name;
  document.querySelector(".status-pill").textContent = project.status;

  const meta = document.querySelectorAll(".project-meta div strong");
  meta[0].textContent = project.client;
  meta[1].textContent = project.address;
  meta[2].textContent = formatShortDate(project.startDate);
  meta[3].textContent = formatShortDate(project.endDate);
}

function formatShortDate(date) {
  return new Intl.DateTimeFormat("fr-FR", { day: "2-digit", month: "2-digit", year: "numeric" }).format(new Date(`${date}T00:00:00`));
}

function isoDate(date) {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function renderTimeline() {
  const project = activeProject();
  const totalSale = projectSale(project);
  elements.invoiceTimeline.innerHTML = "";

  project.invoices.forEach((invoice) => {
    const meta = invoiceMeta(invoice);
    const amount = totalSale * (invoice.percent / 100);
    const item = document.createElement("div");
    item.className = "timeline-item";
    item.innerHTML = `
      <i class="bar ${meta.color}"></i>
      <div>
        <h4>${invoice.label}</h4>
        <p>${invoice.action} - ${dateFormatter.format(meta.due)} - ${meta.note}</p>
      </div>
      <strong>${money(amount)}</strong>
    `;
    elements.invoiceTimeline.appendChild(item);
  });
}

function renderRecommendations() {
  const project = activeProject();
  const lotsWithMargin = project.lots
    .filter((lot) => Number(lot.sale || 0) > 0 && effectiveCost(lot) > 0)
    .map((lot) => {
      const real = effectiveCost(lot);
      const margin = marginRate(lot.sale, real);
      return { ...lot, margin, real, gap: advisedPrice(real) - lot.sale };
    })
    .sort((a, b) => a.margin - b.margin);

  const invoiceToday = project.invoices.find((invoice) => {
    const meta = invoiceMeta(invoice);
    return invoice.status !== "done" && meta.diffDays <= 0;
  });

  let recommendations;
  if (!lotsWithMargin.length) {
    recommendations = [
      {
        color: "yellow",
        title: "Coûts réels à renseigner",
        text: "Complétez matériaux, main d'œuvre, commercial % et autres frais pour obtenir la marge réelle du chantier.",
      },
      {
        color: "green",
        title: "Commandes liées au chantier actif",
        text: "Importez une liste fournisseur dans Suivi commande pour piloter les achats ligne par ligne.",
      },
      {
        color: invoiceToday ? "red" : "green",
        title: invoiceToday ? "Facturation urgente" : "Facturation sous contrôle",
        text: invoiceToday ? `${invoiceToday.action} aujourd'hui.` : "Aucune facture critique à envoyer aujourd'hui.",
      },
    ];
  } else {
    const weakest = lotsWithMargin[0];
    const strongest = lotsWithMargin[lotsWithMargin.length - 1];
    recommendations = [
      {
        color: weakest.margin < state.settings.redThreshold ? "red" : "yellow",
        title: `${weakest.name} tire la marge vers le bas`,
        text: `Marge réelle ${percentFormatter.format(weakest.margin)}%. Prix futur conseillé : ${money(advisedPrice(weakest.real))}, soit ${money(Math.max(0, weakest.gap))} à récupérer.`,
      },
      {
        color: "green",
        title: `${strongest.name} supporte plus de marge`,
        text: `Marge réelle ${percentFormatter.format(strongest.margin)}%. Ce lot peut servir de référence pour les prochains devis similaires.`,
      },
      {
        color: invoiceToday ? "red" : "green",
        title: invoiceToday ? "Facturation urgente" : "Facturation sous contrôle",
        text: invoiceToday ? `${invoiceToday.action} aujourd'hui. L'alerte doit remonter dès l'ouverture du logiciel.` : "Aucune facture critique à envoyer aujourd'hui.",
      },
    ];
  }

  elements.recommendationList.innerHTML = "";
  recommendations.forEach((recommendation) => {
    const item = document.createElement("div");
    item.className = "recommendation";
    item.innerHTML = `
      <i class="bar ${recommendation.color}"></i>
      <div>
        <h4>${recommendation.title}</h4>
        <p>${recommendation.text}</p>
      </div>
    `;
    elements.recommendationList.appendChild(item);
  });
}

// Photos de couverture des chantiers (choisies sur le terrain) : lues au plus une fois par minute.
const projectCovers = { at: 0, map: {}, pending: false };

function loadProjectCovers() {
  if (!SERVER_STORAGE_ENABLED || projectCovers.pending || Date.now() - projectCovers.at < 60000) return;
  projectCovers.pending = true;
  fetch("/api/terrain/couvertures", { credentials: "same-origin", cache: "no-store" })
    .then((response) => (response.ok ? response.json() : null))
    .catch(() => null)
    .then((data) => {
      const next = data?.covers && typeof data.covers === "object" ? data.covers : {};
      const changed = JSON.stringify(next) !== JSON.stringify(projectCovers.map);
      Object.assign(projectCovers, { at: Date.now(), map: next, pending: false });
      if (changed) applyProjectCovers();
    });
}

const safeCoverUrl = (projectId) => (/^\/uploads\/[^"'()\s]+$/.test(String(projectCovers.map[projectId] || "")) ? projectCovers.map[projectId] : "");

// Pose les couvertures sur les cartes déjà affichées, sans redessiner la page (aucune saisie en cours n'est touchée).
function applyProjectCovers() {
  elements.projectsGrid.querySelectorAll("[data-select-project]").forEach((button) => {
    const card = button.closest(".project-card");
    const url = safeCoverUrl(button.dataset.selectProject);
    if (!card) return;
    let cover = card.querySelector(".project-card-cover");
    card.classList.toggle("has-cover", Boolean(url));
    if (!url) return cover?.remove();
    if (!cover) {
      cover = document.createElement("span");
      cover.className = "project-card-cover";
      cover.setAttribute("aria-hidden", "true");
      card.prepend(cover);
    }
    cover.style.backgroundImage = `url('${url}')`;
  });
}

function renderProjects() {
  loadProjectCovers();
  elements.projectsGrid.innerHTML = "";
  const filteredProjects = state.projects.filter((project) => includesSearch(project.name, project.client, project.address, project.status, project.archived ? "archive archivé" : "actif"));
  const activeProjects = filteredProjects.filter((project) => !project.archived);
  const archivedProjects = filteredProjects.filter((project) => project.archived);
  elements.projectsGrid.innerHTML = `
    ${renderProjectGroup("Chantiers actifs", activeProjects, "Les dossiers en cours de pilotage apparaissent ici.")}
    ${renderProjectGroup("Archives", archivedProjects, "Les chantiers archivés restent consultables et restaurables.")}
  `;
  renderProjectForm();
}

function renderProjectGroup(title, projects, emptyText) {
  if (!projects.length) {
    return `
      <section class="project-group">
        <div class="project-group-head">
          <h4>${title}</h4>
          <span>0</span>
        </div>
        <div class="empty-review">
          <strong>Aucun chantier</strong>
          <span>${emptyText}</span>
        </div>
      </section>
    `;
  }
  return `
    <section class="project-group">
      <div class="project-group-head">
        <h4>${title}</h4>
        <span>${projects.length}</span>
      </div>
      <div class="project-group-grid">
        ${projects.map(renderProjectCard).join("")}
      </div>
    </section>
  `;
}

function renderProjectCard(project) {
    const sale = projectSale(project);
    const real = projectReal(project);
    const hasCost = real > 0;
    const margin = hasCost ? marginRate(sale, real) : null;
    const status = hasCost ? statusFromMargin(margin) : "neutral";
    const progress = projectProgress(project);
    const progressInfo = progressState(progress);
    const cover = safeCoverUrl(project.id);
    return `
      <article class="data-card project-card ${project.id === state.activeProjectId ? "selected" : ""} ${project.archived ? "is-archived" : ""} ${cover ? "has-cover" : ""}">
      ${cover ? `<span class="project-card-cover" style="background-image: url('${cover}')" aria-hidden="true"></span>` : ""}
      <div class="card-topline">
        <span class="badge ${project.archived ? "neutral" : status}">${project.archived ? "Archivé" : statusLabel(status)}</span>
        <span>${project.archived ? `Archivé le ${formatShortDate(project.archivedAt?.slice(0, 10))}` : project.status}</span>
      </div>
      <h4>${escapeHtml(project.name)}</h4>
      <p>${escapeHtml(project.client)} - ${escapeHtml(project.address)}</p>
      <p class="quote-file">${project.quoteFile ? `Devis : ${escapeHtml(project.quoteFile)}` : "Aucun devis attaché"}</p>
      <div class="card-metrics">
        <strong>${money(sale)}</strong>
        <span>${hasCost ? `${percentFormatter.format(margin)}% marge` : "Coûts à saisir"}</span>
      </div>
      <div class="card-progress" aria-label="Avancement chantier ${project.name}">
        <div>
          <span>${progressInfo.label}</span>
          <strong>${percentFormatter.format(progress)}%</strong>
        </div>
        <i style="--progress: ${progress}%"><b></b></i>
      </div>
      <div class="project-card-actions">
        <button type="button" data-select-project="${project.id}">Ouvrir le chantier</button>
        <button type="button" class="${project.archived ? "restore-button" : "archive-button"}" data-toggle-project-archive="${project.id}">${project.archived ? "Restaurer" : "Archiver"}</button>
        ${canDeleteProject(project) ? `<button type="button" class="danger-button" data-delete-project="${project.id}">Supprimer</button>` : ""}
      </div>
    </article>
  `;
}

function renderProjectForm() {
  const project = activeProject();
  project.invoices = Array.isArray(project.invoices) ? project.invoices : [];
  const form = elements.projectForm;
  form.elements.name.value = project.name;
  form.elements.client.value = project.client;
  form.elements.address.value = project.address;
  form.elements.startDate.value = project.startDate;
  form.elements.endDate.value = project.endDate;
  form.elements.status.value = project.status;
  renderProjectPaymentSchedule(project);
}

function renderProjectPaymentSchedule(project = activeProject()) {
  if (!elements.projectPaymentSchedule) return;
  project.invoices = Array.isArray(project.invoices) ? project.invoices : [];

  if (!project.invoices.length) {
    elements.projectPaymentSchedule.innerHTML = `
      <div class="empty-review compact-empty">
        <strong>Aucune échéance paiement</strong>
        <span>Ajoutez une date pour que Nova+ déclenche les rappels facture sur ce chantier.</span>
      </div>
    `;
    return;
  }

  const scheduleTotal = roundCurrency(project.invoices.reduce((sum, invoice) => sum + Number(invoice.percent || 0), 0));
  elements.projectPaymentSchedule.innerHTML = `<p role="status">Total échéancier : ${scheduleTotal}%${scheduleTotal !== 100 ? " · À corriger pour atteindre 100 %" : ""}</p>` + project.invoices
    .map((invoice) => {
      const meta = invoiceMeta(invoice);
      return `
        <article class="payment-schedule-row ${meta.color}">
          <label>
            <span>Libellé</span>
            <input type="text" value="${escapeHtml(invoice.label)}" data-payment-id="${invoice.id}" data-payment-field="label" />
          </label>
          <label class="wide-payment-field">
            <span>Rappel affiché</span>
            <input type="text" value="${escapeHtml(invoice.action)}" data-payment-id="${invoice.id}" data-payment-field="action" />
          </label>
          <label>
            <span>% facture</span>
            <input type="number" min="1" max="100" step="1" value="${Number(invoice.percent || 0)}" data-payment-id="${invoice.id}" data-payment-field="percent" />
          </label>
          <label>
            <span>Date lancement</span>
            <input type="date" value="${escapeHtml(invoice.date || "")}" data-payment-id="${invoice.id}" data-payment-field="date" />
          </label>
          <div class="payment-schedule-status">
            <span>${invoice.status === "done" ? "Envoyée" : meta.note}</span>
            <button type="button" data-delete-project-invoice="${invoice.id}" aria-label="Supprimer ${escapeHtml(invoice.label)}">Supprimer</button>
          </div>
        </article>
      `;
    })
    .join("");
}

// Ligne d'import qui empêche la validation : libellé vide, description que l'analyse du PDF n'a pas
// trouvée (« Description à compléter », souvent une description écrite sur une autre ligne du PDF),
// ou montant illisible. Les lignes fautives sont nommées et encadrées : sur 90 lignes, on les retrouve.
function importLineProblem(line) {
  const label = String(line?.label ?? "");
  if (!label.trim()) return "libellé vide";
  if (/Description à compléter/.test(label)) return "description à compléter";
  if (!Number.isFinite(Number(line.amount))) return "montant invalide";
  return "";
}

function importProblems(pending = state.pendingImport) {
  return (pending?.lines || []).map((line, index) => ({ index, line, problem: importLineProblem(line) })).filter((item) => item.problem);
}

function importFixHint(line, problem) {
  const page = line.page ? `, page ${line.page}` : "";
  if (problem === "description à compléter") return `Description introuvable dans le PDF : recopiez-la depuis le PDF${page}.`;
  if (problem === "libellé vide") return `Libellé vide : écrivez la désignation de la ligne${page ? ` (PDF${page})` : ""}.`;
  return "Montant illisible : saisissez le montant HT de la ligne.";
}

function importLineRef({ index, line }) {
  const code = (String(line.label || "").match(/^\d+(?:\.\d+)*/) || [""])[0];
  return [`ligne ${index + 1}`, code ? `article ${code}` : "", line.page ? `page ${line.page} du PDF` : ""].filter(Boolean).join(", ");
}

function goToImportLine(index) {
  const input = document.querySelector(`[data-import-edit="label"][data-import-index="${index}"]`);
  if (!input) return false;
  input.scrollIntoView({ block: "center", behavior: window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
  input.focus({ preventScroll: true });
  if (/Description à compléter/.test(input.value)) {
    const start = input.value.indexOf("Description à compléter");
    input.setSelectionRange(start, start + "Description à compléter".length);
  }
  return true;
}

function renderPdf() {
  renderImportReview();
  elements.extractedLines.innerHTML = "";
  (state.pendingImport?.lines || state.extractedLines).forEach((line, index) => {
    if (!includesSearch(line.label, line.lot, line.amount)) return;
    const problem = state.pendingImport ? importLineProblem(line) : "";
    const item = document.createElement("div");
    item.className = `extract-row${problem ? " needs-fix" : ""}`;
    item.innerHTML = `
      <div>
        <input aria-label="Libellé ligne ${index + 1}" data-import-edit="label" data-import-index="${index}" value="${escapeHtml(line.label)}"${problem ? ' aria-invalid="true"' : ""} />
        ${problem ? `<p class="import-fix-note">${escapeHtml(importFixHint(line, problem))}</p>` : ""}
        <small>${line.page ? `Page ${line.page} · ` : ""}${escapeHtml(line.raw || "Ligne ajoutée manuellement")}</small>
      </div>
      <div class="import-edit-controls">
        <input type="number" step="0.01" aria-label="Montant HT ligne ${index + 1}" data-import-edit="amount" data-import-index="${index}" value="${Number(line.amount)}" />
        <select data-import-line-index="${index}" aria-label="Lot ligne ${index + 1}">${lotOptions(line.lot, importLotNames())}</select>
        <button type="button" class="upload-button compact" data-remove-import-line="${index}">Retirer</button>
      </div>`;
    elements.extractedLines.appendChild(item);
  });
}

function renderImportReview() {
  const pending = state.pendingImport;
  if (!pending) {
    elements.importReview.innerHTML = `
      <div class="empty-review">
        <strong>Aucun devis en attente</strong>
        <span>Importez un PDF pour contrôler les lignes avant création du chantier.</span>
      </div>
    `;
    return;
  }

  const extractedTotal = pending.lines.reduce((sum, line) => sum + Number(line.amount || 0), 0);
  const hasTotal = pending.totalVerified && pending.detectedTotal !== null && pending.detectedTotal !== undefined;
  const gap = hasTotal ? roundCurrency(extractedTotal - pending.detectedTotal) : null;
  const ok = hasTotal && Math.abs(gap) <= 0.01;

  elements.importReview.innerHTML = `
    <div class="review-grid">
      <article>
        <span>Fichier</span>
        <strong>${escapeHtml(pending.fileName)}</strong>
      </article>
      <article>
        <span>Lignes détectées</span>
        <strong>${pending.lines.length}</strong>
      </article>
      <article>
        <span>Total détecté</span>
        <strong>${hasTotal ? money(pending.detectedTotal) : "Non détecté"}</strong>
      </article>
      <article>
        <span>Total importé</span>
        <strong>${money(extractedTotal)}</strong>
      </article>
      <article class="${ok ? "ok" : "danger"}">
        <span>Écart</span>
        <strong>${ok ? "OK" : hasTotal ? money(gap) : "À vérifier"}</strong>
      </article>
    </div>
    ${pending.document ? renderDocumentLink("Ouvrir le PDF source", pending.document) : ""}
    <p>${pending.mode === "amendment" ? `Avenant ajouté au chantier : ${escapeHtml(state.projects.find((project) => project.id === pending.targetProjectId)?.name || "introuvable")}` : pending.targetProjectId && state.projects.some((project) => project.id === pending.targetProjectId) ? `Le devis complète le chantier vide : ${escapeHtml(state.projects.find((project) => project.id === pending.targetProjectId).name)}` : "Nouveau chantier"} · Comparez les lignes au PDF : les regroupements restent modifiables.</p>
    ${!ok ? `<label class="import-confirm"><input type="checkbox" data-confirm-import-total ${pending.confirmedTotal ? "checked" : ""} /> J’ai vérifié les lignes et le total HT dans le PDF (${money(extractedTotal)}).</label>` : ""}
    ${(() => {
      const problems = importProblems(pending);
      if (!problems.length) return "";
      return `<div class="import-fix-banner" role="status">
        <strong>${problems.length} ligne${problems.length > 1 ? "s" : ""} à compléter avant de valider</strong>
        <span>${problems.slice(0, 4).map((item) => escapeHtml(importLineRef(item))).join(" · ")}${problems.length > 4 ? ` · et ${problems.length - 4} autre(s)` : ""}</span>
        <button class="upload-button compact" type="button" data-goto-import-line="${problems[0].index}">Aller à la ligne ${problems[0].index + 1}</button>
      </div>`;
    })()}
    <div class="review-actions">
      <button class="upload-button compact" type="button" data-add-import-line>Ajouter une ligne</button>
      <button class="upload-button compact" type="button" data-cancel-import>Annuler</button>
      <button class="primary-button compact" type="button" data-validate-import>${pending.mode === "amendment" ? "Valider l’avenant" : "Valider et créer le chantier"}</button>
    </div>
  `;
}

// Lots proposés pour une ligne : ceux du chantier d'abord, puis la bibliothèque et les lots usuels,
// et « Nouveau lot… » pour en créer un sans quitter la fiche.
const NEW_LOT_VALUE = "__nouveau_lot__";

function lotOptions(selectedLot, projectLotNames = []) {
  const option = (name) => `<option value="${escapeHtml(name)}"${name === selectedLot ? " selected" : ""}>${escapeHtml(name)}</option>`;
  const uniqueNames = (names) => {
    const seen = new Set();
    return names.filter((name) => {
      const key = lotKey(name);
      if (!key || seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  };
  const own = uniqueNames([selectedLot, ...projectLotNames]);
  const ownKeys = new Set(own.map(lotKey));
  const others = uniqueNames([...state.library.map((lot) => lot.name), "Moins-value", "Remise commerciale", "Frais chantier", "Gros oeuvre", "Électricité", "Plomberie", "Salle de bain", "Placo isolation", "Revêtements", "Menuiserie", "Peinture", "À classer"]).filter((name) => !ownKeys.has(lotKey(name)));
  return [
    own.length ? `<optgroup label="Lots de ce chantier">${own.map(option).join("")}</optgroup>` : "",
    others.length ? `<optgroup label="Autres lots">${others.map(option).join("")}</optgroup>` : "",
    `<option value="${NEW_LOT_VALUE}">＋ Nouveau lot…</option>`,
  ].join("");
}

// Lots de la revue d'import : ceux des lignes lues et, pour un avenant, ceux du chantier visé.
function importLotNames() {
  const lines = state.pendingImport?.lines || state.extractedLines || [];
  const target = state.pendingImport?.mode === "amendment" ? state.projects.find((item) => item.id === state.pendingImport.targetProjectId) : null;
  return [...(target?.lots || []).map((lot) => lot.name), ...lines.map((item) => item.lot)];
}

// Clé de comparaison d'un nom de lot : sans casse, accents ni espaces superflus
// (« GROS OEUVRE », « Gros oeuvre » et « Gros œuvre » désignent le même lot).
function lotKey(name) {
  return normalizeSpaces(String(name || "")).toLowerCase().replace(/œ/g, "oe").replace(/æ/g, "ae").normalize("NFD").replace(/[\u0300-\u036f]/g, "");
}

function findLotByName(project, name, exceptId = "") {
  const key = lotKey(name);
  return key ? project.lots.find((lot) => lot.id !== exceptId && lotKey(lot.name) === key) || null : null;
}

// Nom de lot saisi par l'utilisateur : espaces nettoyés, 80 caractères au plus.
function askLotName(message, current = "") {
  const answer = window.prompt(message, current);
  if (answer === null) return "";
  const name = normalizeSpaces(answer).slice(0, 80);
  if (!name) alert("Le nom du lot ne peut pas être vide.");
  return name;
}

// Libellé d'une ligne de devis : le code n'est pas répété quand le libellé le contient déjà (« 1.1.1 - 1.1.1 - … »).
function detailLineText(line) {
  const code = normalizeSpaces(line.code || "");
  const label = String(line.label || "");
  if (!code || label.trim().startsWith(code)) return label;
  return `${code} - ${label}`;
}

// Renommer un lot : ses lignes de devis et les commandes matériaux classées sous l'ancien nom suivent.
// Le nom d'origine d'un lot issu d'un devis signé est gardé (quoteLotName) pour ne pas perdre le lien.
function renameProjectLot(project, lot, newName) {
  const previous = lot.name;
  if (lot.novaQuoteId && !lot.quoteLotName) lot.quoteLotName = previous;
  lot.name = newName;
  (lot.extractedLines || []).forEach((line) => {
    line.lot = newName;
  });
  (project.supplyOrders || []).forEach((order) => {
    if (order.category === previous) order.category = newName;
  });
  state.extractedLines = project.lots.flatMap((item) => item.extractedLines || []);
}

function confirmAndMergeLots(project, lot, existing) {
  const count = (lot.extractedLines || []).length;
  if (!confirm(`Le lot « ${existing.name} » existe déjà sur ce chantier (${money(existing.sale)} HT).\n\nFusionner « ${lot.name} » dedans ? Ses ${count} ligne(s) de devis et ses montants (${money(lot.sale)} HT) y seront regroupés.`)) return false;
  const problem = mergeProjectLots(project, lot, existing);
  if (problem) {
    alert(problem);
    return false;
  }
  return true;
}

// Fusion de deux lots du même chantier (doublons « GROS OEUVRE » / « Gros oeuvre », remise du devis et
// de l'avenant…) : lignes, montants et commandes rejoignent le lot gardé ; rien n'est perdu, la fusion est
// notée sur le lot gardé (mergedFrom). Refusée si les deux lots ont un sous-traitant ou un avancement différent.
function mergeProjectLots(project, source, target) {
  if (source.subcontractorId && target.subcontractorId && source.subcontractorId !== target.subcontractorId) {
    return `Les deux lots ont des sous-traitants différents (${subcontractorName(source.subcontractorId)} et ${subcontractorName(target.subcontractorId)}). Mettez le même sous-traitant, ou retirez-en un, avant de fusionner.`;
  }
  const sourceProgress = Math.round(lotProgress(source));
  const targetProgress = Math.round(lotProgress(target));
  if (sourceProgress > 0 && sourceProgress !== targetProgress) {
    return `« ${source.name} » est à ${sourceProgress} % et « ${target.name} » à ${targetProgress} %. Mettez-les au même avancement avant de fusionner.`;
  }
  const sale = roundCurrency(Number(source.sale || 0) + Number(target.sale || 0));
  const commercial = roundCurrency(commercialCost(source) + commercialCost(target));
  const lines = Array.isArray(source.extractedLines) ? source.extractedLines : [];
  lines.forEach((line) => {
    line.lot = target.name;
  });
  target.extractedLines = [...(Array.isArray(target.extractedLines) ? target.extractedLines : []), ...lines];
  ["material", "labor", "other", "planned"].forEach((field) => {
    target[field] = roundCurrency(Number(target[field] || 0) + Number(source[field] || 0));
  });
  target.sale = sale;
  target.commercial = commercial;
  target.commercialRate = sale ? roundCurrency((commercial / sale) * 100) : commercialRate(target);
  if (!target.subcontractorId && source.subcontractorId) {
    target.subcontractorId = source.subcontractorId;
    target.laborType = source.laborType;
  }
  if (target.extractedLines.length) target.source = summarizeExtractedGroup(target.extractedLines);
  target.mergedFrom = [...(target.mergedFrom || []), { id: source.id, name: source.name, sale: Number(source.sale || 0), lines: lines.length, at: new Date().toISOString() }];
  (project.supplyOrders || []).forEach((order) => {
    if (order.category === source.name) order.category = target.name;
  });
  project.lots = project.lots.filter((lot) => lot.id !== source.id);
  state.extractedLines = project.lots.flatMap((item) => item.extractedLines || []);
  return "";
}

function renderBilling() {
  let pendingAmount = 0;
  elements.billingList.innerHTML = "";

  state.projects.forEach((project) => {
    const sale = projectSale(project);
    project.invoices.forEach((invoice) => {
      if (!includesSearch(project.name, project.client, invoice.label, invoice.action, invoice.date)) return;
      const amount = sale * (invoice.percent / 100);
      const meta = invoiceMeta(invoice);
      if (invoice.status !== "done") pendingAmount += amount;

      const item = document.createElement("div");
      item.className = "billing-row";
      item.innerHTML = `
        <i class="bar ${meta.color}"></i>
        <div>
          <h4>${project.name}</h4>
          <p>${invoice.label} - ${invoice.action} - ${dateFormatter.format(meta.due)} - ${meta.note}</p>
        </div>
        <strong>${money(amount)}</strong>
        <button type="button" data-toggle-invoice="${project.id}:${invoice.id}">${invoice.status === "done" ? "Marquer à faire" : "Marquer envoyée"}</button>
      `;
      elements.billingList.appendChild(item);
    });
  });

  elements.billingSummary.textContent = `${money(pendingAmount)} à facturer`;
}

// Règle menuiserie (Nova Prod 2) : une ligne Menuiserie ne passe pas en commande tant que le client n'a pas
// signé de plan menuiserie (signé depuis le terrain : fiche chantier → Docs → Faire signer).
const joineryPlans = new Map();
const isJoineryLine = (line) => /menuiser/i.test(String(line?.category || "").normalize("NFD").replace(/[\u0300-\u036f]/g, ""));
// Matériel noté « reçu » sur le chantier (terrain) : affiché à côté de la ligne, le bureau la passe en « Reçu » d'un clic.
// Le terrain n'écrit jamais dans le suivi de commandes ; seul ce clic du bureau change la ligne.
const siteDeliveryCache = { map: new Map(), loadedAt: 0, loading: null };
function siteDeliveryFor(project, line) {
  return line && (line.status || "to_order") !== "received" ? siteDeliveryCache.map.get(`${project.id}\u0000${line.id}`) || null : null;
}
function refreshSiteDeliveries({ force = false } = {}) {
  if (siteDeliveryCache.loading || (!force && Date.now() - siteDeliveryCache.loadedAt < 60000)) return;
  siteDeliveryCache.loading = fetch("/api/terrain/livraisons", { credentials: "same-origin", cache: "no-store" })
    .then((response) => (response.ok ? response.json() : null))
    .then((body) => {
      if (!body) return;
      const before = JSON.stringify([...siteDeliveryCache.map.entries()]);
      siteDeliveryCache.map = new Map((body.deliveries || []).map((item) => [`${item.projectId}\u0000${item.orderId}`, item]));
      if (JSON.stringify([...siteDeliveryCache.map.entries()]) !== before && elements.ordersList) renderOrders();
    })
    .catch(() => {})
    .finally(() => {
      siteDeliveryCache.loadedAt = Date.now();
      siteDeliveryCache.loading = null;
    });
}
function siteDeliveryHtml(project, line) {
  const delivery = siteDeliveryFor(project, line);
  if (!delivery) return "";
  const when = delivery.receivedOn ? new Date(`${delivery.receivedOn}T12:00:00Z`).toLocaleDateString("fr-FR") : "";
  return `<span class="supply-site-delivery">
      <span><strong>Reçu sur le chantier le ${escapeHtml(when)}</strong>${delivery.by ? ` par ${escapeHtml(delivery.by)}` : ""}${delivery.note ? ` · ${escapeHtml(delivery.note)}` : ""}${delivery.photoUrl ? ` · <a href="${escapeHtml(delivery.photoUrl)}" target="_blank" rel="noopener">photo</a>` : ""}</span>
      <button type="button" class="supply-site-accept" data-accept-site-delivery="${escapeHtml(line.id)}">Passer en « Reçu »</button>
    </span>`;
}
async function acceptSiteDelivery(button) {
  const project = activeProject();
  const line = (project.supplyOrders || []).find((item) => item.id === button.dataset.acceptSiteDelivery);
  const delivery = siteDeliveryFor(project, line);
  if (!line || !delivery) return;
  if (isJoineryLine(line) && (line.status || "to_order") === "to_order") {
    button.disabled = true;
    const plan = await loadJoineryPlan(project.id, { force: true });
    button.disabled = false;
    if (!plan.signed) {
      alert("Plan menuiserie non signé : cette ligne Menuiserie reste « À commander ». Faites signer le plan au client, puis revenez ici.");
      return;
    }
  }
  line.status = "received";
  line.receivedDate = delivery.receivedOn || line.receivedDate || "";
  saveState();
  renderOrders();
}

async function loadJoineryPlan(projectId, { force = false } = {}) {
  if (!force && joineryPlans.has(projectId)) return joineryPlans.get(projectId);
  const pending = fetch(`/api/terrain/chantiers/${encodeURIComponent(projectId)}/menuiserie`, { credentials: "same-origin", cache: "no-store" })
    .then((response) => (response.ok ? response.json() : { signed: false, error: true }))
    .catch(() => ({ signed: false, error: true }));
  joineryPlans.set(projectId, pending);
  const plan = await pending;
  joineryPlans.set(projectId, plan);
  return plan;
}

function renderJoineryRule(project, orders) {
  let note = document.querySelector("#joineryRule");
  if (!orders.some(isJoineryLine)) {
    note?.remove();
    return;
  }
  if (!note) {
    note = document.createElement("div");
    note.id = "joineryRule";
    elements.orderProjectContext.after(note);
  }
  const plan = joineryPlans.get(project.id);
  if (!plan || typeof plan.then === "function") {
    note.className = "joinery-rule";
    note.textContent = "Vérification du plan menuiserie…";
    if (!plan) loadJoineryPlan(project.id).then(() => activeProject()?.id === project.id && renderJoineryRule(project, orders));
    return;
  }
  note.className = `joinery-rule ${plan.signed ? "ok" : "blocked"}`;
  note.innerHTML = plan.signed
    ? `<strong>Plan menuiserie signé</strong><span>« ${escapeHtml(plan.title)} », signé le ${escapeHtml(new Date(plan.signedAt).toLocaleDateString("fr-FR"))} : les lignes Menuiserie peuvent être commandées.</span>`
    : `<strong>Plan menuiserie non signé</strong><span>Les lignes Menuiserie restent « À commander » tant que le client n'a pas signé le plan. ${plan.pending ? "Une demande de signature est en cours." : "Faites-le signer depuis le terrain : fiche chantier → Docs → Faire signer."}</span>`;
}

async function changeSupplyStatus(select) {
  const project = activeProject();
  const line = (project.supplyOrders || []).find((item) => item.id === select.dataset.supplyId);
  if (line && isJoineryLine(line) && (line.status || "to_order") === "to_order" && select.value !== "to_order") {
    select.disabled = true;
    const plan = await loadJoineryPlan(project.id, { force: true });
    select.disabled = false;
    if (!plan.signed) {
      select.value = line.status || "to_order";
      renderOrders();
      alert(plan.error
        ? "Impossible de vérifier le plan menuiserie (connexion ?). La ligne reste « À commander » : réessayez dans un instant."
        : "Plan menuiserie non signé : cette ligne Menuiserie ne peut pas passer en commande.\n\nFaites signer le plan au client depuis le terrain (fiche chantier → Docs → Faire signer), puis revenez ici.");
      return;
    }
  }
  updateSupplyOrderLine(select);
  saveState();
  renderOrders();
}

function renderOrders() {
  if (!elements.ordersList) return;
  const project = activeProject();
  const orders = Array.isArray(project.supplyOrders) ? project.supplyOrders : [];
  document.querySelector("#supplyCategories").innerHTML = [...new Set([...project.lots.map((lot) => lot.name), ...orders.map((line) => line.category), "À classer"])].filter(Boolean).map((name) => `<option value="${escapeHtml(name)}"></option>`).join("");
  const sort = document.querySelector("#supplySort").value;
  const filtered = orders.filter((line) =>
    includesSearch(line.category, line.label, line.supplier, line.reference, line.packageReference, line.deliveryLocation, line.status, line.deliveryDate)
  );
  filtered.sort((a, b) => sort === "amount" ? supplyPurchasePrice(b) - supplyPurchasePrice(a) : String(a[sort] || "").localeCompare(String(b[sort] || ""), "fr", { numeric: true }));
  const totalFinal = filtered.reduce((sum, line) => sum + Number(line.finalPrice || 0), 0);
  const totalPurchase = filtered.reduce((sum, line) => sum + supplyPurchasePrice(line), 0);
  const totalSale = filtered.reduce((sum, line) => sum + supplySalePrice(line), 0);
  const totalMargin = filtered.reduce((sum, line) => sum + (supplySalePrice(line) ? supplyRealMargin(line) : 0), 0);
  const totalHt = filtered.reduce((sum, line) => sum + Number(line.totalHT || 0), 0);
  const received = filtered.filter((line) => line.status === "received").length;
  const inProgress = filtered.filter((line) => line.status === "in_progress").length;
  const toOrder = filtered.filter((line) => line.status === "to_order").length;
  const delayed = filtered.filter((line) => line.status === "delayed").length;

  elements.orderStatus.textContent = project.supplyOrderFile ? `Import chantier actif : ${project.supplyOrderFile}` : "Aucun PDF commande importé";
  elements.orderProjectContext.innerHTML = `
    <div>
      <span>Chantier actif</span>
      <strong>${escapeHtml(project.name)}</strong>
      <small>${escapeHtml(project.client)} · ${escapeHtml(project.address)}</small>
    </div>
    <p>Les commandes importées, les prix modifiés et les statuts ci-dessous sont enregistrés uniquement sur ce chantier.</p>
  `;
  renderJoineryRule(project, orders);
  refreshSiteDeliveries();
  elements.ordersDashboard.innerHTML = `
    <article>
      <span>Lignes</span>
      <strong>${filtered.length}</strong>
    </article>
    <article>
      <span>À commander</span>
      <strong>${toOrder}</strong>
    </article>
    <article>
      <span>En cours</span>
      <strong>${inProgress}</strong>
    </article>
    <article>
      <span>Reçu</span>
      <strong>${received}</strong>
    </article>
    <article>
      <span>Retard</span>
      <strong>${delayed}</strong>
    </article>
    <article>
      <span>Prix final</span>
      <strong>${money(totalFinal)}</strong>
    </article>
    <article>
      <span>Prix d'achat</span>
      <strong>${money(totalPurchase)}</strong>
    </article>
    <article>
      <span>Prix vente</span>
      <strong>${money(totalSale)}</strong>
    </article>
    <article class="${totalSale && totalMargin >= 0 ? "ok" : totalSale ? "danger" : ""}">
      <span>Marge réelle</span>
      <strong>${totalSale ? money(totalMargin) : "À saisir"}</strong>
    </article>
    <article>
      <span>Total HT importé</span>
      <strong>${money(totalHt)}</strong>
    </article>
  `;

  elements.ordersList.innerHTML = "";
  if (!filtered.length) {
    elements.ordersList.innerHTML = `
      <div class="empty-review">
        <strong>Aucune ligne commande</strong>
        <span>Importez une liste fournisseur PDF pour obtenir les catégories, lignes, prix et statuts.</span>
        <button class="upload-button compact" type="button" data-add-supply-line="À classer">Ajouter une ligne</button>
      </div>
    `;
    return;
  }

  groupedOrders(filtered).forEach(([category, lines]) => {
    const categoryTotal = lines.reduce((sum, line) => sum + Number(line.finalPrice || 0), 0);
    const card = document.createElement("article");
    card.className = "supply-category";
    card.innerHTML = `
      <div class="supply-category-head">
        <div>
          <p class="eyebrow">${escapeHtml(category)}</p>
          <h4>${lines.length} ligne(s)</h4>
        </div>
        <div class="supply-category-actions">
          <strong>${money(categoryTotal)}</strong>
          <button class="upload-button compact" type="button" data-add-supply-line="${escapeHtml(category)}">Ajouter une ligne</button>
        </div>
      </div>
      <div class="supply-lines">
        ${lines
          .map((line) => {
            const status = orderStatus(line.status);
            const marginTone = supplyMarginTone(line);
            return `
              <div class="supply-line">
                <div class="supply-line-main">
                  <span class="order-dot ${status.tone}"></span>
                  <div>
                    <label class="supply-name-field">
                      <span>Ligne</span>
                      <input type="text" value="${escapeHtml(line.label)}" data-supply-field="label" data-supply-id="${line.id}" />
                    </label>
                    <small>${supplyLineMeta(line)}</small>
                    ${siteDeliveryHtml(project, line)}
                  </div>
                </div>
                <label class="supply-supplier-field">
                  <span>Catégorie / lot</span>
                  <input type="text" list="supplyCategories" value="${escapeHtml(line.category || "À classer")}" data-supply-field="category" data-supply-id="${line.id}" />
                </label>
                <label class="supply-supplier-field">
                  <span>Fournisseur</span>
                  <select data-supply-field="supplier" data-supply-id="${line.id}">
                    ${supplierOptions(line.supplier || "")}
                  </select>
                </label>
                <label class="supply-logistics-field">
                  <span>Réf. colis</span>
                  <input type="text" value="${escapeHtml(line.packageReference || "")}" placeholder="Ex : COL-1234" data-supply-field="packageReference" data-supply-id="${line.id}" />
                </label>
                <label class="supply-logistics-field">
                  <span>Lieu livraison</span>
                  <input type="text" value="${escapeHtml(line.deliveryLocation || "")}" placeholder="Dépôt, chantier..." data-supply-field="deliveryLocation" data-supply-id="${line.id}" />
                </label>
                <label class="supply-price-field">
                  <span>Prix final</span>
                  <input type="number" min="0" step="0.01" value="${roundCurrency(line.finalPrice || 0)}" data-supply-field="finalPrice" data-supply-id="${line.id}" />
                </label>
                <label class="supply-price-field">
                  <span>Prix d'achat</span>
                  <input type="number" min="0" step="0.01" value="${roundCurrency(supplyPurchasePrice(line))}" data-supply-field="purchasePrice" data-supply-id="${line.id}" />
                </label>
                <label class="supply-price-field">
                  <span>Prix de vente</span>
                  <input type="number" min="0" step="0.01" value="${roundCurrency(supplySalePrice(line))}" data-supply-field="salePrice" data-supply-id="${line.id}" />
                </label>
                <label class="supply-price-field">
                  <span>Prix livraison</span>
                  <input type="number" min="0" step="0.01" value="${roundCurrency(line.deliveryPrice || 0)}" data-supply-field="deliveryPrice" data-supply-id="${line.id}" />
                </label>
                <div class="supply-margin-field ${marginTone}" data-supply-margin-id="${line.id}">
                  <span>Marge réelle</span>
                  ${supplyMarginHtml(line)}
                </div>
                <label class="supply-status-field ${status.tone}">
                  <span>${status.label}</span>
                  <select data-supply-field="status" data-supply-id="${line.id}">
                    ${orderStatusOptions(line.status)}
                  </select>
                </label>
                <label class="supply-date-field ${line.status === "in_progress" ? "is-visible active" : ""}">
                  <span>Date commande</span>
                  <input type="date" value="${escapeHtml(line.orderDate || "")}" data-supply-field="orderDate" data-supply-id="${line.id}" ${line.status === "in_progress" ? "" : "disabled"} />
                </label>
                <label class="supply-date-field ${line.status === "received" ? "is-visible done" : ""}">
                  <span>Date réception</span>
                  <input type="date" value="${escapeHtml(line.receivedDate || "")}" data-supply-field="receivedDate" data-supply-id="${line.id}" ${line.status === "received" ? "" : "disabled"} />
                </label>
                <label class="supply-date-field ${line.status === "delayed" ? "is-visible late" : ""}">
                  <span>Nouvelle livraison</span>
                  <input type="date" value="${escapeHtml(line.deliveryDate || "")}" data-supply-field="deliveryDate" data-supply-id="${line.id}" ${line.status === "delayed" ? "" : "disabled"} />
                </label>
                <button class="supply-line-delete" type="button" data-delete-supply-line="${line.id}" aria-label="Supprimer ${escapeHtml(line.label)}">Supprimer</button>
              </div>
            `;
          })
          .join("")}
      </div>
    `;
    elements.ordersList.appendChild(card);
  });
}

function renderProjectDocuments() {
  if (!elements.projectDocumentsList) return;
  const project = activeProject();
  const documents = Array.isArray(project.documents) ? project.documents : [];
  const filtered = documents.filter((document) => includesSearch(document.label, document.category, ...projectDocumentFiles(document).map((file) => file.name), project.name, project.client));
  const totalSize = filtered.reduce((sum, document) => sum + projectDocumentSize(document), 0);
  const totalFiles = filtered.reduce((sum, document) => sum + projectDocumentFiles(document).length, 0);
  elements.projectDocumentsStatus.textContent = `${filtered.length} ligne(s) · ${totalFiles} fichier(s) · ${formatFileSize(totalSize)}`;
  elements.projectDocumentsContext.innerHTML = `
    <div>
      <span>Chantier actif</span>
      <strong>${escapeHtml(project.name)}</strong>
      <small>${escapeHtml(project.client)} · ${escapeHtml(project.address)}</small>
    </div>
    <p>Les fichiers importés ici restent attachés à ce chantier et peuvent être téléchargés depuis cette page.</p>
  `;

  if (!filtered.length) {
    elements.projectDocumentsList.innerHTML = `
      <div class="empty-review">
        <strong>Aucun document chantier</strong>
        <span>Importez plans, photos, factures, PV ou documents administratifs pour les centraliser dans ce dossier.</span>
      </div>
    `;
    return;
  }

  elements.projectDocumentsList.innerHTML = groupedProjectDocuments(filtered)
    .map(
      ([category, items]) => `
        <section class="documents-category">
          <div class="documents-category-head">
            <div>
              <p class="eyebrow">${escapeHtml(category)}</p>
              <h4>${items.length} document(s)</h4>
            </div>
            <strong>${items.reduce((sum, document) => sum + projectDocumentFiles(document).length, 0)} fichier(s) · ${formatFileSize(items.reduce((sum, document) => sum + projectDocumentSize(document), 0))}</strong>
          </div>
          <div class="documents-listing">
            ${items
              .map(
                (document) => `
                  <article class="project-document-row">
                    <div class="document-file-icon">${projectDocumentFiles(document).length > 1 ? `${projectDocumentFiles(document).length}F` : documentIcon(projectDocumentFiles(document)[0]?.type || projectDocumentFiles(document)[0]?.name)}</div>
                    <div>
                      <strong>${escapeHtml(document.label)}</strong>
                      <span>${projectDocumentFiles(document).length} fichier(s) · ${formatFileSize(projectDocumentSize(document))} · ajouté le ${formatShortDate(document.uploadedAt?.slice(0, 10))}</span>
                      <div class="document-file-list">
                        ${projectDocumentFiles(document)
                          .map(
                            (file) => `
                              <a href="${file.url || file.dataUrl || "#"}" download="${escapeHtml(file.name || document.label)}">
                                <b>${documentIcon(file.type || file.name)}</b>
                                <span>${escapeHtml(file.name || "Fichier")} · ${formatFileSize(file.size || 0)}</span>
                              </a>
                            `
                          )
                          .join("")}
                      </div>
                    </div>
                    <button class="upload-button compact danger-button" type="button" data-delete-project-document="${document.id}">Supprimer</button>
                  </article>
                `
              )
              .join("")}
          </div>
        </section>
      `
    )
    .join("");
}

function addPendingProjectDocumentFiles(fileList) {
  const incoming = [...(fileList || [])].filter((file) => file?.name && file.size > 0);
  if (!incoming.length) {
    renderPendingProjectDocuments();
    return;
  }
  incoming.forEach((file) => {
    const alreadyExists = pendingProjectDocumentFiles.some(
      (item) => item.name === file.name && item.size === file.size && item.lastModified === file.lastModified
    );
    if (!alreadyExists) pendingProjectDocumentFiles.push(file);
  });
  renderPendingProjectDocuments();
}

function clearPendingProjectDocumentFiles() {
  pendingProjectDocumentFiles = [];
  if (elements.projectDocumentFilesInput) elements.projectDocumentFilesInput.value = "";
  renderPendingProjectDocuments();
}

function removePendingProjectDocumentFile(index) {
  pendingProjectDocumentFiles.splice(index, 1);
  if (elements.projectDocumentFilesInput) elements.projectDocumentFilesInput.value = "";
  renderPendingProjectDocuments();
}

function renderPendingProjectDocuments() {
  if (!elements.pendingProjectDocumentsList || !elements.pendingProjectDocumentsSummary) return;
  const totalSize = pendingProjectDocumentFiles.reduce((sum, file) => sum + Number(file.size || 0), 0);
  elements.pendingProjectDocumentsSummary.textContent = pendingProjectDocumentFiles.length
    ? `${pendingProjectDocumentFiles.length} fichier(s) prêts · ${formatFileSize(totalSize)}`
    : "Aucun fichier sélectionné";

  if (!pendingProjectDocumentFiles.length) {
    elements.pendingProjectDocumentsList.innerHTML = `
      <div class="pending-files-empty">
        Cliquez sur “Choisir des fichiers” autant de fois que nécessaire. Rien n'est ajouté au chantier avant validation.
      </div>
    `;
    return;
  }

  elements.pendingProjectDocumentsList.innerHTML = pendingProjectDocumentFiles
    .map(
      (file, index) => `
        <article class="pending-file-row">
          <button class="document-file-icon preview-trigger" type="button" data-preview-pending-project-document="${index}" aria-label="Aperçu ${escapeHtml(file.name)}">${documentIcon(file.type || file.name)}</button>
          <div>
            <strong>${escapeHtml(file.name)}</strong>
            <span>${escapeHtml(file.type || "Type non détecté")} · ${formatFileSize(file.size || 0)}</span>
          </div>
          <button class="upload-button compact danger-button" type="button" data-remove-pending-project-document="${index}">Retirer</button>
        </article>
      `
    )
    .join("");
}

function openPendingProjectDocumentPreview(index) {
  const file = pendingProjectDocumentFiles[index];
  if (!file || !elements.documentPreviewModal || !elements.documentPreviewTitle || !elements.documentPreviewBody) return;
  const fileUrl = URL.createObjectURL(file);
  const icon = documentIcon(file.type || file.name);
  elements.documentPreviewTitle.textContent = `${file.name} · ${formatFileSize(file.size || 0)}`;
  elements.documentPreviewBody.innerHTML = "";

  if (icon === "IMG") {
    elements.documentPreviewBody.innerHTML = `<img src="${fileUrl}" alt="${escapeHtml(file.name)}" />`;
  } else if (icon === "PDF") {
    elements.documentPreviewBody.innerHTML = `<iframe src="${fileUrl}" title="Aperçu ${escapeHtml(file.name)}"></iframe>`;
  } else if (file.type?.startsWith("text/") || /\.(txt|csv)$/i.test(file.name)) {
    file.text().then((content) => {
      if (!elements.documentPreviewModal.open) URL.revokeObjectURL(fileUrl);
      elements.documentPreviewBody.innerHTML = `<pre>${escapeHtml(content.slice(0, 12000))}${content.length > 12000 ? "\n\n..." : ""}</pre>`;
    });
  } else {
    elements.documentPreviewBody.innerHTML = `
      <div class="document-preview-empty">
        <strong>Aperçu non disponible</strong>
        <span>${escapeHtml(file.name)} · ${escapeHtml(file.type || "Type non détecté")} · ${formatFileSize(file.size || 0)}</span>
      </div>
    `;
  }

  elements.documentPreviewModal.dataset.previewUrl = fileUrl;
  if (typeof elements.documentPreviewModal.showModal === "function") {
    elements.documentPreviewModal.showModal();
  } else {
    elements.documentPreviewModal.setAttribute("open", "");
  }
}

function closeDocumentPreview() {
  if (!elements.documentPreviewModal) return;
  const previewUrl = elements.documentPreviewModal.dataset.previewUrl;
  if (previewUrl) URL.revokeObjectURL(previewUrl);
  delete elements.documentPreviewModal.dataset.previewUrl;
  if (elements.documentPreviewModal.open && typeof elements.documentPreviewModal.close === "function") {
    elements.documentPreviewModal.close();
  } else {
    elements.documentPreviewModal.removeAttribute("open");
  }
  if (elements.documentPreviewBody) elements.documentPreviewBody.innerHTML = "";
}

function projectDocumentFiles(document) {
  if (Array.isArray(document.files)) return document.files.filter(Boolean);
  return document.file ? [document.file] : [];
}

function projectDocumentSize(document) {
  return projectDocumentFiles(document).reduce((sum, file) => sum + Number(file.size || 0), 0);
}

function groupedProjectDocuments(documents) {
  const groups = new Map();
  documents.forEach((document) => {
    const category = document.category || "Autre";
    if (!groups.has(category)) groups.set(category, []);
    groups.get(category).push(document);
  });
  return [...groups.entries()].sort((a, b) => a[0].localeCompare(b[0], "fr"));
}

function documentIcon(typeOrName = "") {
  const value = String(typeOrName).toLowerCase();
  if (value.includes("pdf")) return "PDF";
  if (value.includes("image") || /\.(png|jpe?g|webp|gif)$/i.test(value)) return "IMG";
  if (value.includes("sheet") || /\.(xls|xlsx|csv)$/i.test(value)) return "XLS";
  if (value.includes("word") || /\.(doc|docx)$/i.test(value)) return "DOC";
  return "FIC";
}

function formatFileSize(size) {
  const bytes = Number(size || 0);
  if (bytes < 1024) return `${bytes} o`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} Ko`;
  return `${(bytes / 1024 / 1024).toFixed(1).replace(".", ",")} Mo`;
}

function renderCalendar() {
  if (!elements.calendarGrid) return;
  renderCalendarFilters();
  const selectedProject = elements.calendarProjectFilter.value || "all";
  const selectedType = elements.calendarTypeFilter.value || "all";
  const events = calendarEvents()
    .filter((event) => selectedProject === "all" || event.projectId === selectedProject)
    .filter((event) => selectedType === "all" || event.type === selectedType)
    .filter((event) => includesSearch(event.title, event.projectName, event.detail, event.date))
    .sort((a, b) => a.date.localeCompare(b.date));
  const todayIso = isoDate(today);
  const overdue = events.filter((event) => event.date < todayIso && event.tone === "red").length;
  const nextEvent = events.find((event) => event.date >= todayIso);

  elements.calendarStats.innerHTML = `
    <article>
      <span>Événements</span>
      <strong>${events.length}</strong>
    </article>
    <article>
      <span>En retard</span>
      <strong>${overdue}</strong>
    </article>
    <article>
      <span>Prochain</span>
      <strong>${nextEvent ? formatShortDate(nextEvent.date) : "Aucun"}</strong>
    </article>
  `;
  elements.calendarLegend.innerHTML = state.projects
    .filter((project) => selectedProject === "all" || project.id === selectedProject)
    .map((project) => {
      const color = projectColor(project.id);
      return `<span style="--project-color: ${color.color}; --project-bg: ${color.bg}"><i></i>${escapeHtml(project.name)}</span>`;
    })
    .join("");

  const monthStart = calendarMonthDate();
  const gridStart = new Date(monthStart);
  gridStart.setDate(monthStart.getDate() - ((monthStart.getDay() + 6) % 7));
  const monthLabel = new Intl.DateTimeFormat("fr-FR", { month: "long", year: "numeric" }).format(monthStart);
  const eventsByDate = events.reduce((map, event) => {
    if (!map.has(event.date)) map.set(event.date, []);
    map.get(event.date).push(event);
    return map;
  }, new Map());
  const days = Array.from({ length: 42 }, (_, index) => {
    const date = new Date(gridStart);
    date.setDate(gridStart.getDate() + index);
    const iso = isoDate(date);
    const dayEvents = eventsByDate.get(iso) || [];
    return `
      <div class="calendar-day ${date.getMonth() === monthStart.getMonth() ? "" : "is-muted"} ${iso === todayIso ? "is-today" : ""}">
        <span>${date.getDate()}</span>
        <div>
          ${dayEvents
            .slice(0, 3)
            .map((event) => `<p class="${event.tone}" style="--project-color: ${event.projectColor}; --project-bg: ${event.projectBg}">${escapeHtml(event.shortTitle)}</p>`)
            .join("")}
          ${dayEvents.length > 3 ? `<small>+${dayEvents.length - 3}</small>` : ""}
        </div>
      </div>
    `;
  }).join("");

  elements.calendarGrid.innerHTML = `
    <div class="calendar-month-head">
      <div>
        <h4>${titleCase(monthLabel)}</h4>
        <span>${events.length} événement(s) filtré(s)</span>
      </div>
      <div class="calendar-month-actions">
        <button type="button" data-calendar-month="-1">Précédent</button>
        <button type="button" data-calendar-today>Aujourd'hui</button>
        <button type="button" data-calendar-month="1">Suivant</button>
      </div>
    </div>
    <div class="calendar-weekdays">
      <span>Lun</span><span>Mar</span><span>Mer</span><span>Jeu</span><span>Ven</span><span>Sam</span><span>Dim</span>
    </div>
    <div class="calendar-month-grid">${days}</div>
  `;

  elements.calendarList.innerHTML = events.length
    ? events
        .map(
          (event) => `
            <article class="calendar-event ${event.tone}" style="--project-color: ${event.projectColor}; --project-bg: ${event.projectBg}">
              <i aria-hidden="true"></i>
              <time>${formatShortDate(event.date)}</time>
              <div>
                <strong>${escapeHtml(event.title)}</strong>
                <span>${escapeHtml(event.projectName)}</span>
                <p>${escapeHtml(event.detail)}</p>
              </div>
            </article>
          `
        )
        .join("")
    : `<div class="empty-review"><strong>Aucun événement</strong><span>Modifiez les filtres ou ajoutez des dates chantier, factures ou livraisons.</span></div>`;
}

function renderCalendarFilters() {
  if (!elements.calendarProjectFilter) return;
  const previousProject = elements.calendarProjectFilter.value || "all";
  elements.calendarProjectFilter.innerHTML = `
    <option value="all">Tous les chantiers</option>
    ${state.projects.map((project) => `<option value="${project.id}">${escapeHtml(project.name)}</option>`).join("")}
  `;
  elements.calendarProjectFilter.value = state.projects.some((project) => project.id === previousProject) ? previousProject : "all";
}

function calendarMonthDate() {
  const [year, month] = String(state.calendarMonth || "").split("-").map(Number);
  if (year && month) return new Date(year, month - 1, 1);
  return new Date(today.getFullYear(), today.getMonth(), 1);
}

function setCalendarMonth(offset) {
  const date = calendarMonthDate();
  date.setMonth(date.getMonth() + offset);
  state.calendarMonth = isoDate(date).slice(0, 7);
  saveState();
  renderCalendar();
}

function resetCalendarMonth() {
  state.calendarMonth = isoDate(today).slice(0, 7);
  saveState();
  renderCalendar();
}

function calendarEvents() {
  return state.projects.flatMap((project) => {
    const color = projectColor(project.id);
    const events = [
      {
        projectId: project.id,
        projectName: project.name,
        projectColor: color.color,
        projectBg: color.bg,
        type: "project",
        tone: "active",
        date: project.startDate,
        title: "Début chantier",
        shortTitle: "Début",
        detail: `${project.client} · ${project.address}`,
      },
      {
        projectId: project.id,
        projectName: project.name,
        projectColor: color.color,
        projectBg: color.bg,
        type: "project",
        tone: "done",
        date: project.endDate,
        title: "Fin prévue chantier",
        shortTitle: "Fin prévue",
        detail: `${project.client} · ${project.address}`,
      },
    ];

    (project.invoices || []).forEach((invoice) => {
      const meta = invoiceMeta(invoice);
      events.push({
        projectId: project.id,
        projectName: project.name,
        projectColor: color.color,
        projectBg: color.bg,
        type: "invoice",
        tone: meta.color,
        date: invoice.date,
        title: invoice.label,
        shortTitle: `${invoice.percent || 0}%`,
        detail: `${invoice.action} · ${invoice.status === "done" ? "envoyée" : meta.note}`,
      });
    });

    (project.lots || []).forEach((lot) => {
      if (laborType(lot) !== "subcontractor" || !lot.subcontractorId) return;
      const subcontractor = state.subcontractors.find((item) => item.id === lot.subcontractorId);
      const detail = `${lot.name} · ${subcontractor?.companyName || "Sous-traitant"}${subcontractor?.trade ? ` · ${subcontractor.trade}` : ""}`;
      events.push({
        projectId: project.id,
        projectName: project.name,
        projectColor: color.color,
        projectBg: color.bg,
        type: "project",
        tone: "active",
        date: project.startDate,
        title: "Début intervention sous-traitant",
        shortTitle: "ST début",
        detail,
      });
      events.push({
        projectId: project.id,
        projectName: project.name,
        projectColor: color.color,
        projectBg: color.bg,
        type: "project",
        tone: lotProgress(lot) >= 100 ? "done" : "yellow",
        date: project.endDate,
        title: "Fin intervention sous-traitant",
        shortTitle: "ST fin",
        detail,
      });

      (project.invoices || []).forEach((invoice) => {
        const meta = invoiceMeta(invoice);
        events.push({
          projectId: project.id,
          projectName: project.name,
          projectColor: color.color,
          projectBg: color.bg,
          type: "invoice",
          tone: meta.color,
          date: invoice.date,
          title: "Lancement facture sous-traitant",
          shortTitle: "Facture ST",
          detail: `${subcontractor?.companyName || "Sous-traitant"} · ${lot.name} · ${invoice.percent || 0}% · env. ${money(Number(lot.labor || 0) * (Number(invoice.percent || 0) / 100))}`,
        });
      });
    });

    (project.supplyOrders || []).forEach((line) => {
      const logistics = [line.supplier || "fournisseur à renseigner", line.packageReference ? `colis ${line.packageReference}` : "", line.deliveryLocation || ""].filter(Boolean).join(" · ");
      const baseOrderEvent = {
        projectId: project.id,
        projectName: project.name,
        projectColor: color.color,
        projectBg: color.bg,
        type: "order",
        detail: `${line.category || "Commande"} · ${line.label} · ${logistics}`,
      };
      if (line.status === "in_progress" && line.orderDate) {
        events.push({
          ...baseOrderEvent,
          tone: "active",
          date: line.orderDate,
          title: "Commande passée",
          shortTitle: "Commandé",
        });
      }
      if (line.status === "received" && line.receivedDate) {
        events.push({
          ...baseOrderEvent,
          tone: "done",
          date: line.receivedDate,
          title: "Commande reçue",
          shortTitle: "Reçu",
        });
      }
      if (line.status === "delayed" && line.deliveryDate) {
        events.push({
          ...baseOrderEvent,
          tone: "red",
          date: line.deliveryDate,
          title: "Livraison commande en retard",
          shortTitle: "Retard",
        });
      }
    });

    return events.filter((event) => event.date);
  });
}

function projectColor(projectId) {
  const index = Math.max(0, state.projects.findIndex((project) => project.id === projectId));
  return PROJECT_COLORS[index % PROJECT_COLORS.length];
}

function groupedOrders(lines) {
  const groups = new Map();
  lines.forEach((line) => {
    const category = line.category || "À classer";
    if (!groups.has(category)) groups.set(category, []);
    groups.get(category).push(line);
  });
  return [...groups.entries()].sort(([a], [b]) => a.localeCompare(b, "fr"));
}

function createSupplyOrderLine(category = "À classer") {
  return {
    id: `supply-manual-${Date.now()}-${Math.random().toString(16).slice(2)}`,
    category: category || "À classer",
    label: "Nouvelle ligne",
    supplier: "",
    reference: "",
    quantity: "",
    unit: "",
    unitHT: 0,
    totalHT: 0,
    ttc: 0,
    finalPrice: 0,
    purchasePrice: 0,
    salePrice: 0,
    status: "to_order",
    packageReference: "",
    deliveryLocation: "",
    deliveryPrice: 0,
    orderDate: "",
    receivedDate: "",
    deliveryDate: "",
    sourceFile: "Ajout manuel",
    page: "",
    raw: "",
  };
}

function orderStatus(value) {
  return ORDER_STATUSES[value] || ORDER_STATUSES.to_order;
}

function orderStatusOptions(selected = "to_order") {
  return Object.entries(ORDER_STATUSES)
    .map(([value, status]) => `<option value="${value}"${value === selected ? " selected" : ""}>${status.label}</option>`)
    .join("");
}

function supplyLineMeta(line) {
  return [
    line.quantity ? `Qté ${escapeHtml(line.quantity)}${line.unit ? ` ${escapeHtml(line.unit)}` : ""}` : "",
    line.totalHT ? `HT ${money(line.totalHT)}` : "",
    line.ttc ? `TTC ${money(line.ttc)}` : "",
  ]
    .filter(Boolean)
    .join(" · ");
}

function renderLibrary() {
  elements.libraryGrid.innerHTML = "";
  state.library.filter((lot) => includesSearch(lot.name, ...lot.keywords)).forEach((lot) => {
    const card = document.createElement("article");
    card.className = "data-card";
    card.innerHTML = `
      <h4>${lot.name}</h4>
      <p>${lot.keywords.join(", ")}</p>
      <span class="soft-status">${lot.keywords.length} mots-clés</span>
    `;
    elements.libraryGrid.appendChild(card);
  });
}

function renderSuppliers() {
  if (!elements.suppliersGrid) return;
  renderSupplierNameOptions();
  elements.suppliersGrid.innerHTML = "";
  const filtered = (state.suppliers || []).filter((supplier) => includesSearch(supplier.companyName, supplier.referent, supplier.phone, supplier.email));
  elements.supplierSummary.textContent = `${filtered.length} fiche(s)`;

  if (!filtered.length) {
    elements.suppliersGrid.innerHTML = `
      <div class="empty-review">
        <strong>Aucun fournisseur</strong>
        <span>Ajoutez les contacts fournisseurs pour centraliser les référents achats.</span>
      </div>
    `;
    return;
  }

  filtered.forEach((supplier) => {
    const history = supplierOrderHistory(supplier);
    const historyTotal = history.reduce((sum, item) => sum + item.amount, 0);
    const card = document.createElement("article");
    card.className = "data-card supplier-card";
    card.innerHTML = `
      <div class="card-topline">
        <span class="badge neutral">Fournisseur</span>
        <span>${new Date(supplier.createdAt).toLocaleDateString("fr-FR")}</span>
      </div>
      <h4>${escapeHtml(supplier.companyName)}</h4>
      <div class="supplier-fields">
        <label>
          <span>Référent</span>
          <input type="text" value="${escapeHtml(supplier.referent || "")}" placeholder="Contact" data-supplier-field="referent" data-supplier-id="${supplier.id}" />
        </label>
        <label>
          <span>Téléphone</span>
          <input type="tel" value="${escapeHtml(supplier.phone || "")}" placeholder="Téléphone" data-supplier-field="phone" data-supplier-id="${supplier.id}" />
        </label>
        <label>
          <span>Email</span>
          <input type="email" value="${escapeHtml(supplier.email || "")}" placeholder="Email" data-supplier-field="email" data-supplier-id="${supplier.id}" />
        </label>
      </div>
      <div class="supplier-actions">
        <a class="upload-button compact" href="tel:${escapeHtml((supplier.phone || "").replace(/\s+/g, ""))}">Appeler</a>
        <a class="upload-button compact" href="mailto:${escapeHtml(supplier.email || "")}">Email</a>
        <button type="button" class="danger-button" data-delete-supplier="${supplier.id}">Supprimer</button>
      </div>
      <div class="supplier-history">
        <div class="supplier-history-head">
          <span>Historique commandes</span>
          <strong>${history.length} ligne(s) · ${money(historyTotal)}</strong>
        </div>
        ${renderSupplierHistory(history)}
      </div>
    `;
    elements.suppliersGrid.appendChild(card);
  });
}

function renderSupplierNameOptions() {
  if (!elements.supplierNameOptions) return;
  elements.supplierNameOptions.innerHTML = (state.suppliers || [])
    .map((supplier) => `<option value="${escapeHtml(supplier.companyName)}"></option>`)
    .join("");
}

function renderSupplierHistory(history) {
  if (!history.length) {
    return `<div class="supplier-history-empty">Aucune ligne commande associée pour le moment.</div>`;
  }
  return history
    .slice(0, 6)
    .map((item) => {
      const color = projectColor(item.projectId);
      const status = orderStatus(item.status);
      return `
        <article class="supplier-history-row" style="--project-color: ${color.color}; --project-bg: ${color.bg};">
          <i class="${status.tone}"></i>
          <div>
            <strong>${escapeHtml(item.label)}</strong>
            <span>${escapeHtml(item.projectName)} · ${escapeHtml(item.category)}${item.sourceFile ? ` · ${escapeHtml(item.sourceFile)}` : ""}</span>
          </div>
          <small>${money(item.amount)}</small>
        </article>
      `;
    })
    .join("");
}

function renderSubcontractors() {
  if (!elements.subcontractorsGrid) return;
  elements.subcontractorsGrid.innerHTML = "";
  const overloaded = state.subcontractors.filter((subcontractor) => {
    const assignments = subcontractorAssignments(subcontractor.id);
    return maxSimultaneousAssignments(assignments) > subcontractorCapacity(subcontractor);
  }).length;
  elements.subcontractorSummary.textContent = `${state.subcontractors.length} fiche(s)${overloaded ? ` · ${overloaded} surcharge(s)` : ""}`;

  state.subcontractors.filter((subcontractor) => includesSearch(subcontractor.companyName, subcontractor.trade)).forEach((subcontractor) => {
    const assignments = subcontractorAssignments(subcontractor.id);
    const invoiceReminders = subcontractorInvoiceReminders(subcontractor.id);
    const invoiceProjects = subcontractorInvoiceProjects(subcontractor.id);
    const capacity = subcontractorCapacity(subcontractor);
    const simultaneous = maxSimultaneousAssignments(assignments);
    const overloaded = simultaneous > capacity;
    const card = document.createElement("article");
    card.className = `data-card subcontractor-card ${overloaded ? "is-overloaded" : ""}`;
    card.innerHTML = `
      <div class="card-topline">
        <span class="badge ${overloaded ? "red" : "green"}">${overloaded ? "Surcharge" : "Disponible"}</span>
        <span>${new Date(subcontractor.createdAt).toLocaleDateString("fr-FR")}</span>
      </div>
      <h4>${escapeHtml(subcontractor.companyName)}</h4>
      <div class="subcontractor-fields">
        <label>
          <span>Corps de métier</span>
          <input type="text" value="${escapeHtml(subcontractor.trade || "")}" placeholder="Métier à renseigner" data-subcontractor-field="trade" data-subcontractor-id="${subcontractor.id}" />
        </label>
        <label>
          <span>Capacité max</span>
          <input type="number" min="1" step="1" value="${capacity}" data-subcontractor-field="maxProjects" data-subcontractor-id="${subcontractor.id}" />
        </label>
      </div>
      <div class="subcontractor-capacity ${overloaded ? "danger" : "ok"}">
        <div>
          <span>Planning</span>
          <strong>${simultaneous}/${capacity} chantier(s) simultané(s)</strong>
        </div>
        <small>${overloaded ? "Capacité dépassée sur au moins une période." : assignments.length ? "Charge compatible avec sa capacité." : "Aucun chantier assigné pour le moment."}</small>
      </div>
      <div class="subcontractor-planning">
        ${renderSubcontractorPlanning(assignments)}
      </div>
      <div class="subcontractor-invoices">
        <div class="subcontractor-section-title">
          <span>Échéances client (repères)</span>
          <strong>${invoiceReminders.length}</strong>
        </div>
        ${renderSubcontractorInvoices(invoiceReminders)}
      </div>
      <div class="subcontractor-invoices">
        <div class="subcontractor-section-title">
          <span>Factures HT par chantier</span>
          <strong>${invoiceProjects.length}</strong>
        </div>
        ${renderSubcontractorInvoiceExports(subcontractor, invoiceProjects)}
        ${renderSubcontractorPayments(subcontractor, invoiceProjects)}
      </div>
      <div class="documents-list">
        ${renderDocumentLink("KBIS", subcontractor.documents?.kbis)}
        ${renderDocumentLink("Assurance", subcontractor.documents?.insurance)}
        ${renderDocumentLink("Carte d'identité", subcontractor.documents?.idCard)}
      </div>
      <button type="button" data-delete-subcontractor="${subcontractor.id}">Supprimer la fiche</button>
    `;
    elements.subcontractorsGrid.appendChild(card);
  });
}

function renderSubcontractorInvoiceExports(subcontractor, invoiceProjects) {
  if (!invoiceProjects.length) {
    return `<div class="subcontractor-empty">Aucun lot de chantier sélectionné pour ce sous-traitant.</div>`;
  }
  return invoiceProjects
    .map((invoiceProject) => {
      const color = projectColor(invoiceProject.projectId);
      const isActive = invoiceProject.projectId === activeProject().id;
      return `
        <article class="subcontractor-export-row ${isActive ? "is-active-project" : ""}" style="--project-color: ${color.color}; --project-bg: ${color.bg};">
          <div>
            <span>${isActive ? "Chantier actif" : "Chantier"}</span>
            <strong>${escapeHtml(invoiceProject.projectName)}</strong>
            <small>${invoiceProject.lots.length} lot(s) · ${escapeHtml(invoiceProject.client || "Client non renseigné")}</small>
          </div>
          <div class="subcontractor-export-metrics">
            <span>${money(invoiceProject.totalSubcontractor)}</span>
            <small>Montant ST</small>
          </div>
          <div class="subcontractor-export-metrics">
            <span>${money(invoiceProject.totalNetHt)}</span>
            <small>Net HT</small>
          </div>
          <button type="button" class="primary-button compact" data-export-subcontractor-invoice="${subcontractor.id}:${invoiceProject.projectId}">Exporter PDF</button>
        </article>
      `;
    })
    .join("");
}

function renderSubcontractorInvoices(reminders) {
  if (!reminders.length) {
    return `<div class="subcontractor-empty">Aucune échéance facture liée à ce sous-traitant.</div>`;
  }
  return reminders
    .slice(0, 6)
    .map((reminder) => {
      const color = projectColor(reminder.projectId);
      return `
        <article class="subcontractor-invoice-row ${reminder.tone}" style="--project-color: ${color.color}; --project-bg: ${color.bg};">
          <time>${formatShortDate(reminder.date)}</time>
          <div>
            <strong>${escapeHtml(reminder.label)} · ${reminder.percent}%</strong>
            <span>${escapeHtml(reminder.projectName)} · ${escapeHtml(reminder.lots.join(", "))}</span>
          </div>
          <small>${money(reminder.amount)}</small>
        </article>
      `;
    })
    .join("");
}

function renderSubcontractorPlanning(assignments) {
  if (!assignments.length) {
    return `<div class="subcontractor-empty">Aucun lot sous-traitant assigné.</div>`;
  }
  return assignments
    .map((assignment) => {
      const color = projectColor(assignment.projectId);
      return `
        <article class="subcontractor-planning-row" style="--project-color: ${color.color}; --project-bg: ${color.bg};">
          <i></i>
          <div>
            <strong>${escapeHtml(assignment.lotName)}</strong>
            <span>${escapeHtml(assignment.projectName)} · ${escapeHtml(assignment.client)}</span>
          </div>
          <time>${formatShortDate(assignment.startDate)} → ${formatShortDate(assignment.endDate)}</time>
          <small>${percentFormatter.format(assignment.progress)}%</small>
        </article>
      `;
    })
    .join("");
}

function exportSubcontractorInvoice(subcontractorId, projectId) {
  const subcontractor = state.subcontractors.find((item) => item.id === subcontractorId);
  const project = state.projects.find((item) => item.id === projectId);
  if (!subcontractor || !project) return;
  const invoiceProject = subcontractorInvoiceProjects(subcontractorId).find((item) => item.projectId === projectId);
  if (!invoiceProject || !invoiceProject.lots.length) {
    alert("Aucun lot sous-traitant à exporter sur ce chantier.");
    return;
  }
  const invoiceNumber = `ST-${project.id}-${subcontractor.id}`.toUpperCase().replace(/[^A-Z0-9]+/g, "-").slice(0, 48);
  const generatedAt = new Date().toLocaleDateString("fr-FR");
  const rows = invoiceProject.lots
    .map(
      (lot) => `
        <tr>
          <td>
            <strong>${escapeHtml(lot.name)}</strong>
            <span>${escapeHtml(lot.source || "Lot chantier")}</span>
          </td>
          <td>${percentFormatter.format(lot.progress)}%</td>
          <td>${money(lot.netHt)}</td>
        </tr>
      `
    )
    .join("");
  const html = `
    <!doctype html>
    <html lang="fr">
      <head>
        <meta charset="utf-8" />
        <title>${escapeHtml(invoiceNumber)} - ${escapeHtml(subcontractor.companyName)}</title>
        <style>
          * { box-sizing: border-box; }
          body {
            margin: 0;
            padding: 34px;
            color: #11131c;
            background: #eef2f7;
            font-family: -apple-system, BlinkMacSystemFont, "SF Pro Display", "Inter", "Segoe UI", sans-serif;
          }
          .page {
            max-width: 920px;
            min-height: 1180px;
            margin: 0 auto;
            padding: 44px;
            border-radius: 28px;
            background:
              radial-gradient(circle at 86% 8%, rgba(136, 124, 253, 0.2), transparent 26%),
              radial-gradient(circle at 14% 16%, rgba(28, 200, 199, 0.14), transparent 28%),
              #ffffff;
            box-shadow: 0 28px 70px rgba(34, 38, 72, 0.16);
          }
          header {
            display: flex;
            justify-content: space-between;
            gap: 28px;
            padding-bottom: 28px;
            border-bottom: 1px solid #e3e7f0;
          }
          .brand {
            display: flex;
            align-items: center;
            gap: 14px;
            color: #342a86;
            font-weight: 900;
            font-size: 26px;
          }
          .mark {
            width: 42px;
            height: 42px;
            border-radius: 14px;
            background: linear-gradient(135deg, #5347ce, #887cfd);
            box-shadow: 0 14px 30px rgba(83, 71, 206, 0.25);
          }
          h1 {
            max-width: 620px;
            margin: 30px 0 10px;
            font-size: 42px;
            line-height: 1;
            letter-spacing: 0;
          }
          .meta {
            display: grid;
            grid-template-columns: repeat(2, minmax(0, 1fr));
            gap: 14px;
            margin: 28px 0;
          }
          .box {
            padding: 16px;
            border: 1px solid #e2e6f0;
            border-radius: 18px;
            background: rgba(248, 250, 254, 0.84);
          }
          .box span, .summary span {
            display: block;
            color: #73788a;
            font-size: 11px;
            font-weight: 850;
            text-transform: uppercase;
          }
          .box strong {
            display: block;
            margin-top: 6px;
            font-size: 16px;
          }
          .summary {
            display: grid;
            grid-template-columns: repeat(2, minmax(0, 1fr));
            gap: 14px;
            margin: 26px 0;
          }
          .summary article {
            padding: 18px;
            border-radius: 20px;
            background: linear-gradient(180deg, #ffffff, #f7f8fd);
            border: 1px solid #e2e6f0;
          }
          .summary strong {
            display: block;
            margin-top: 8px;
            font-size: 24px;
          }
          .summary article:last-child {
            color: #ffffff;
            background: linear-gradient(135deg, #5347ce, #887cfd);
            border-color: transparent;
          }
          .summary article:last-child span { color: rgba(255,255,255,.78); }
          table {
            width: 100%;
            border-collapse: collapse;
            margin-top: 20px;
            overflow: hidden;
            border-radius: 18px;
          }
          th {
            padding: 14px;
            color: #73788a;
            background: #f3f5fa;
            font-size: 11px;
            text-align: right;
            text-transform: uppercase;
          }
          th:first-child, td:first-child { text-align: left; }
          td {
            padding: 16px 14px;
            border-bottom: 1px solid #e7eaf2;
            font-size: 14px;
            font-weight: 780;
            text-align: right;
            vertical-align: top;
          }
          td span {
            display: block;
            margin-top: 5px;
            color: #73788a;
            font-size: 12px;
            font-weight: 650;
          }
          footer {
            display: flex;
            justify-content: space-between;
            gap: 20px;
            margin-top: 34px;
            color: #73788a;
            font-size: 12px;
          }
          .actions {
            position: sticky;
            top: 0;
            display: flex;
            justify-content: center;
            gap: 10px;
            margin: -14px auto 20px;
          }
          button {
            height: 42px;
            padding: 0 18px;
            border: 0;
            border-radius: 999px;
            color: #ffffff;
            background: #5347ce;
            font-weight: 850;
            cursor: pointer;
          }
          @media print {
            body { padding: 0; background: #ffffff; }
            .page { max-width: none; min-height: auto; border-radius: 0; box-shadow: none; }
            .actions { display: none; }
          }
        </style>
      </head>
      <body>
        <div class="actions">
          <button onclick="window.print()">Exporter / enregistrer en PDF</button>
        </div>
        <main class="page">
          <header>
            <div class="brand"><i class="mark"></i>Nova+</div>
            <div>
              <strong>${escapeHtml(invoiceNumber)}</strong><br />
              <span>Généré le ${generatedAt}</span>
            </div>
          </header>
          <h1>Facture sous-traitant HT</h1>
          <section class="meta">
            <div class="box"><span>Chantier</span><strong>${escapeHtml(project.name)}</strong></div>
            <div class="box"><span>Client</span><strong>${escapeHtml(project.client || "Client non renseigné")}</strong></div>
            <div class="box"><span>Adresse</span><strong>${escapeHtml(project.address || "Adresse non renseignée")}</strong></div>
            <div class="box"><span>Sous-traitant</span><strong>${escapeHtml(subcontractor.companyName)}${subcontractor.trade ? ` · ${escapeHtml(subcontractor.trade)}` : ""}</strong></div>
          </section>
          <section class="summary">
            <article><span>Nombre de lots</span><strong>${invoiceProject.lots.length}</strong></article>
            <article><span>Total HT</span><strong>${money(invoiceProject.totalNetHt)}</strong></article>
          </section>
          <table>
            <thead>
              <tr>
                <th>Lot</th>
                <th>Avancement</th>
                <th>Montant HT</th>
              </tr>
            </thead>
            <tbody>${rows}</tbody>
          </table>
          <footer>
            <span>Document de préparation généré par Nova+.</span>
            <span>Total HT : ${money(invoiceProject.totalNetHt)}</span>
          </footer>
        </main>
        <script>setTimeout(() => window.print(), 450);</script>
      </body>
    </html>
  `;
  const printWindow = window.open("", "_blank");
  if (!printWindow) {
    alert("Le navigateur a bloqué l'ouverture de la facture. Autorisez les fenêtres pop-up pour Nova+.");
    return;
  }
  printWindow.document.open();
  printWindow.document.write(html);
  printWindow.document.close();
}

function formatShortDate(value) {
  if (!value) return "Date à renseigner";
  return new Date(`${value}T00:00:00`).toLocaleDateString("fr-FR", { day: "2-digit", month: "2-digit" });
}

function renderDocumentLink(label, document) {
  if (!document?.dataUrl) {
    return `<span class="document-pill missing">${label} manquant</span>`;
  }
  return `<a class="document-pill" href="${document.dataUrl}" download="${escapeHtml(document.name)}">${label} · ${escapeHtml(document.name)}</a>`;
}

function subcontractorOptions(selectedId = "") {
  if (!state.subcontractors.length) {
    return `<option value="">Aucun sous-traitant</option>`;
  }
  // Toute la liste (fiches du module Sous-traitants comprises), triée par nom : taper les premières
  // lettres dans la liste va directement au bon sous-traitant. Les métiers étant saisis librement,
  // un regroupement par métier éparpillerait la liste.
  const collator = new Intl.Collator("fr", { sensitivity: "base", numeric: true });
  return [
    `<option value="">Choisir (${state.subcontractors.length})</option>`,
    ...[...state.subcontractors]
      .sort((a, b) => collator.compare(normalizeSpaces(a.companyName || ""), normalizeSpaces(b.companyName || "")))
      .map(
        (subcontractor) =>
          `<option value="${escapeHtml(subcontractor.id)}"${subcontractor.id === selectedId ? " selected" : ""}>${escapeHtml(subcontractor.companyName)}${subcontractor.trade ? ` · ${escapeHtml(subcontractor.trade)}` : ""}</option>`
      ),
  ].join("");
}

function supplierOptions(selectedName = "") {
  const suppliers = state.suppliers || [];
  const selected = selectedName || "";
  const hasMatchingSupplier = suppliers.some((supplier) => supplierMatches(selected, supplier.companyName));
  return [
    `<option value="">Choisir</option>`,
    selected && !hasMatchingSupplier ? `<option value="${escapeHtml(selected)}" selected>${escapeHtml(selected)} · importé</option>` : "",
    ...suppliers.map(
      (supplier) =>
        `<option value="${escapeHtml(supplier.companyName)}"${supplierMatches(selected, supplier.companyName) ? " selected" : ""}>${escapeHtml(supplier.companyName)}${supplier.referent ? ` · ${escapeHtml(supplier.referent)}` : ""}</option>`
    ),
  ].join("");
}

function fileToStoredDocument(file) {
  if (!file || !file.name || file.size === 0) return Promise.resolve(null);
  if (SERVER_STORAGE_ENABLED) return uploadFileToServer(file);
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () =>
      resolve({
        name: file.name,
        type: file.type || "application/octet-stream",
        size: file.size,
        dataUrl: reader.result,
        uploadedAt: new Date().toISOString(),
      });
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
}

async function uploadFileToServer(file) {
  try {
    const dataUrl = await fileToDataUrl(file);
    const response = await fetch("/api/files", {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: file.name,
        type: file.type || "application/octet-stream",
        size: file.size,
        dataUrl,
      }),
    });
    if (!response.ok) throw new Error(`Upload impossible (${response.status})`);
    return response.json();
  } catch (error) {
    console.warn("Upload serveur indisponible, fallback navigateur.", error);
    return {
      name: file.name,
      type: file.type || "application/octet-stream",
      size: file.size,
      dataUrl: await fileToDataUrl(file),
      uploadedAt: new Date().toISOString(),
    };
  }
}

function fileToDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
}

function bindEvents() {
  bindClientFeedbackEvents();
  document.querySelectorAll("[data-view]").forEach((button) => {
    button.addEventListener("click", () => setView(button.dataset.view));
  });


  elements.targetMarginSetting.addEventListener("input", (event) => {
    state.settings.targetMargin = Math.max(0, Math.min(95, Number(event.target.value) || 0));
    saveState();
    renderAll();
  });

  elements.redThreshold.addEventListener("input", (event) => {
    state.settings.redThreshold = Number(event.target.value);
    saveState();
    renderAll();
  });

  elements.invoiceWarningDays.addEventListener("input", (event) => {
    state.settings.invoiceWarningDays = Number(event.target.value);
    saveState();
    renderAll();
  });

  elements.vatRate.addEventListener("input", (event) => {
    state.settings.vatRate = Number(event.target.value);
    saveState();
    renderAll();
  });

  elements.lotsTable.addEventListener("input", (event) => {
    if (!event.target.matches("input[data-lot-id]")) return;
    const lot = activeProject().lots.find((item) => item.id === event.target.dataset.lotId);
    const field = event.target.dataset.lotField || "real";
    if (field === "progress") {
      previewLotProgress(event.target.closest("tr"), Number(event.target.value));
      return;
    }
    lot[field] = Number(event.target.value);
    saveState();
    updateLotRow(event.target.closest("tr"), lot);
    renderSummary();
    renderRecommendations();
    renderProjects();
  });

  // Détail des lignes : reste ouvert après un déplacement ou une saisie.
  elements.lotsTable.addEventListener("toggle", (event) => {
    const details = event.target.closest?.("[data-lot-details]");
    if (!details) return;
    if (details.open) openLotDetails.add(details.dataset.lotDetails);
    else openLotDetails.delete(details.dataset.lotDetails);
  }, true);

  document.querySelector("#lineMoveApply")?.addEventListener("click", () => {
    const select = document.querySelector("#lineMoveTarget");
    const lotName = select.value === NEW_LOT_VALUE ? askLotName("Nom du nouveau lot (les lignes y seront déplacées)") : select.value;
    if (!lotName) {
      if (select.value !== NEW_LOT_VALUE) alert("Choisissez le lot où déplacer les lignes.");
      select.value = "";
      return;
    }
    const project = activeProject();
    const moved = moveDetailLines(project, selectedDetailRefs(), lotName);
    selectedDetailLines.clear();
    const target = findLotByName(project, lotName);
    if (target) openLotDetails.add(target.id);
    if (moved) saveState();
    renderAll();
  });

  document.querySelector("#lineMoveClear")?.addEventListener("click", () => {
    selectedDetailLines.clear();
    renderLots();
  });

  elements.lotsTable.addEventListener("change", (event) => {
    if (event.target.matches('input[data-lot-field="progress"]')) {
      saveLotProgressFromOffice(event.target);
      return;
    }
    if (!event.target.matches("select[data-lot-id]")) return;
    const lot = activeProject().lots.find((item) => item.id === event.target.dataset.lotId);
    if (!lot) return;
    const field = event.target.dataset.lotField;
    lot[field] = event.target.value;
    if (field === "laborType" && lot.laborType !== "subcontractor") {
      lot.subcontractorId = "";
    }
    if (field === "laborType" && lot.laborType === "subcontractor" && !lot.subcontractorId) {
      lot.subcontractorId = state.subcontractors[0]?.id || "";
    }
    saveState();
    renderLots();
    renderSummary();
    renderRecommendations();
    renderProjects();
  });

  document.body.addEventListener("click", (event) => {
    if (event.target.closest("[data-validate-import]")) {
      validatePendingImport();
      return;
    }

    if (event.target.closest("[data-cancel-import]")) {
      state.pendingImport = null;
      state.extractedLines = [];
      elements.pdfStatus.textContent = "Import annulé";
      saveState();
      renderAll();
      return;
    }

    const calendarMonthButton = event.target.closest("[data-calendar-month]");
    if (calendarMonthButton) {
      setCalendarMonth(Number(calendarMonthButton.dataset.calendarMonth));
      return;
    }

    if (event.target.closest("[data-calendar-today]")) {
      resetCalendarMonth();
      return;
    }

    const toggleProjectArchiveButton = event.target.closest("[data-toggle-project-archive]");
    if (toggleProjectArchiveButton) {
      const project = state.projects.find((item) => item.id === toggleProjectArchiveButton.dataset.toggleProjectArchive);
      if (!project) return;
      project.archived = !project.archived;
      project.archivedAt = project.archived ? new Date().toISOString() : "";
      if (project.archived && state.activeProjectId === project.id) {
        state.activeProjectId = state.projects.find((item) => !item.archived && item.id !== project.id)?.id || project.id;
      }
      state.activeView = "projects";
      saveState();
      renderAll();
      return;
    }

    const renameLotButton = event.target.closest("[data-rename-lot]");
    if (renameLotButton) {
      const project = activeProject();
      const lot = project.lots.find((item) => item.id === renameLotButton.dataset.renameLot);
      if (!lot) return;
      const name = askLotName(`Nouveau nom du lot « ${lot.name} »`, lot.name);
      if (!name) return;
      const existing = findLotByName(project, name, lot.id);
      if (existing) {
        if (!confirmAndMergeLots(project, lot, existing)) return;
      } else if (name !== lot.name) {
        renameProjectLot(project, lot, name);
      } else {
        return;
      }
      saveState();
      renderAll();
      return;
    }

    const mergeLotButton = event.target.closest("[data-merge-lot]");
    if (mergeLotButton) {
      const project = activeProject();
      const lot = project.lots.find((item) => item.id === mergeLotButton.dataset.mergeLot);
      const existing = lot ? findLotByName(project, lot.name, lot.id) : null;
      if (!existing || !confirmAndMergeLots(project, lot, existing)) return;
      openLotDetails.add(existing.id);
      saveState();
      renderAll();
      return;
    }

    const deleteLotButton = event.target.closest("[data-delete-lot]");
    if (deleteLotButton) {
      const project = activeProject();
      const lot = project.lots.find((item) => item.id === deleteLotButton.dataset.deleteLot);
      if (!lot) return;
      if (!confirm(`Supprimer le lot "${lot.name}" ?`)) return;
      project.lots = project.lots.filter((item) => item.id !== lot.id);
      saveState();
      renderAll();
      return;
    }

    const deleteProjectButton = event.target.closest("[data-delete-project]");
    if (deleteProjectButton) {
      const project = state.projects.find((item) => item.id === deleteProjectButton.dataset.deleteProject);
      if (!project) return;
      if (state.projects.length <= 1) {
        alert("Impossible de supprimer le dernier chantier.");
        return;
      }
      if (!canDeleteProject(project)) {
        alert("Ce chantier a déjà des données : seul l'administrateur peut le supprimer. Archivez-le plutôt : il reste consultable et restaurable.");
        return;
      }
      if (!confirm(`Supprimer le chantier "${project.name}" ?\n\nIl disparaît de la liste pour tout le monde. Une copie complète est gardée dans la corbeille et l'administrateur peut la restaurer.`)) return;
      state.projects = state.projects.filter((item) => item.id !== project.id);
      if (state.activeProjectId === project.id) {
        state.activeProjectId = state.projects[0]?.id || "";
      }
      state.activeView = "projects";
      saveState();
      renderAll();
      return;
    }

    const projectButton = event.target.closest("[data-select-project]");
    if (projectButton) {
      state.activeProjectId = projectButton.dataset.selectProject;
      state.activeView = "dashboard";
      saveState();
      renderAll();
    }

    const invoiceButton = event.target.closest("[data-toggle-invoice]");
    if (invoiceButton) {
      const [projectId, invoiceId] = invoiceButton.dataset.toggleInvoice.split(":");
      const project = state.projects.find((item) => item.id === projectId);
      const invoice = project.invoices.find((item) => item.id === invoiceId);
      invoice.status = invoice.status === "done" ? "pending" : "done";
      saveState();
      renderAll();
    }

    if (event.target.closest("[data-add-project-invoice]")) {
      const project = activeProject();
      project.invoices = Array.isArray(project.invoices) ? project.invoices : [];
      const due = new Date(`${project.startDate || localIsoDate(today)}T00:00:00`);
      due.setDate(due.getDate() + project.invoices.length * 30);
      const percent = project.invoices.length ? 20 : 30;
      project.invoices.push({
        id: `invoice-${Date.now()}`,
        label: project.invoices.length ? "Situation travaux" : "Acompte",
        action: `Facture ${percent}% à envoyer`,
        percent,
        date: localIsoDate(due),
        status: "pending",
      });
      saveState();
      renderProjectPaymentSchedule(project);
      renderTimeline();
      renderBilling();
      renderRecommendations();
      return;
    }

    const deleteProjectInvoiceButton = event.target.closest("[data-delete-project-invoice]");
    if (deleteProjectInvoiceButton) {
      const project = activeProject();
      project.invoices = (project.invoices || []).filter((invoice) => invoice.id !== deleteProjectInvoiceButton.dataset.deleteProjectInvoice);
      saveState();
      renderProjectPaymentSchedule(project);
      renderTimeline();
      renderBilling();
      renderRecommendations();
      return;
    }

    const deleteSubcontractorButton = event.target.closest("[data-delete-subcontractor]");
    if (deleteSubcontractorButton) {
      const subcontractor = state.subcontractors.find((item) => item.id === deleteSubcontractorButton.dataset.deleteSubcontractor);
      if (!subcontractor) return;
      if (!confirm(`Supprimer la fiche "${subcontractor.companyName}" ?`)) return;
      state.subcontractors = state.subcontractors.filter((item) => item.id !== subcontractor.id);
      state.projects.forEach((project) => {
        project.lots.forEach((lot) => {
          if (lot.subcontractorId === subcontractor.id) {
            lot.subcontractorId = "";
            lot.laborType = "employee";
          }
        });
      });
      saveState();
      renderAll();
    }

    const exportSubcontractorInvoiceButton = event.target.closest("[data-export-subcontractor-invoice]");
    if (exportSubcontractorInvoiceButton) {
      const [subcontractorId, projectId] = exportSubcontractorInvoiceButton.dataset.exportSubcontractorInvoice.split(":");
      exportSubcontractorInvoice(subcontractorId, projectId);
      return;
    }

    const removePendingDocumentButton = event.target.closest("[data-remove-pending-project-document]");
    if (removePendingDocumentButton) {
      removePendingProjectDocumentFile(Number(removePendingDocumentButton.dataset.removePendingProjectDocument));
      return;
    }

    const previewPendingDocumentButton = event.target.closest("[data-preview-pending-project-document]");
    if (previewPendingDocumentButton) {
      openPendingProjectDocumentPreview(Number(previewPendingDocumentButton.dataset.previewPendingProjectDocument));
      return;
    }

    if (event.target.closest("[data-close-document-preview]")) {
      closeDocumentPreview();
      return;
    }

    if (event.target === elements.documentPreviewModal) {
      closeDocumentPreview();
      return;
    }

    if (event.target.closest("[data-clear-pending-project-documents]")) {
      clearPendingProjectDocumentFiles();
      return;
    }

    const deleteProjectDocumentButton = event.target.closest("[data-delete-project-document]");
    if (deleteProjectDocumentButton) {
      const project = activeProject();
      const document = (project.documents || []).find((item) => item.id === deleteProjectDocumentButton.dataset.deleteProjectDocument);
      if (!document) return;
      if (!confirm(`Supprimer le document "${document.label}" ?`)) return;
      project.documents = (project.documents || []).filter((item) => item.id !== document.id);
      saveState();
      renderProjectDocuments();
      return;
    }

    const addSupplyLineButton = event.target.closest("[data-add-supply-line]");
    if (addSupplyLineButton) {
      const project = activeProject();
      project.supplyOrders = Array.isArray(project.supplyOrders) ? project.supplyOrders : [];
      project.supplyOrders.push(createSupplyOrderLine(addSupplyLineButton.dataset.addSupplyLine || "À classer"));
      saveState();
      renderOrders();
      return;
    }

    const acceptDeliveryButton = event.target.closest("[data-accept-site-delivery]");
    if (acceptDeliveryButton) {
      acceptSiteDelivery(acceptDeliveryButton);
      return;
    }

    const deleteSupplyLineButton = event.target.closest("[data-delete-supply-line]");
    if (deleteSupplyLineButton) {
      const project = activeProject();
      const line = (project.supplyOrders || []).find((item) => item.id === deleteSupplyLineButton.dataset.deleteSupplyLine);
      if (!line) return;
      if (!confirm(`Supprimer la ligne commande "${line.label || "Sans nom"}" ?`)) return;
      project.supplyOrders = (project.supplyOrders || []).filter((item) => item.id !== line.id);
      saveState();
      renderOrders();
      renderSuppliers();
      return;
    }

    const deleteSupplierButton = event.target.closest("[data-delete-supplier]");
    if (deleteSupplierButton) {
      const supplier = (state.suppliers || []).find((item) => item.id === deleteSupplierButton.dataset.deleteSupplier);
      if (!supplier) return;
      if (!confirm(`Supprimer le fournisseur "${supplier.companyName}" ?`)) return;
      state.suppliers = (state.suppliers || []).filter((item) => item.id !== supplier.id);
      saveState();
      renderSuppliers();
    }
  });

  document.body.addEventListener("input", (event) => {
    if (event.target.matches("[data-supplier-field]")) {
      updateSupplierField(event.target);
      return;
    }

    if (event.target.matches("[data-subcontractor-field]")) {
      updateSubcontractorField(event.target);
      return;
    }

    if (!event.target.matches("[data-supply-field]")) return;
    updateSupplyOrderLine(event.target);
    updateSupplyOrderMarginReadout(event.target);
    if (event.target.dataset.supplyField === "supplier") renderSupplierNameOptions();
  });

  document.body.addEventListener("change", (event) => {
    if (event.target.matches("[data-supplier-field]")) {
      updateSupplierField(event.target);
      renderSuppliers();
      return;
    }

    if (event.target.matches("[data-subcontractor-field]")) {
      updateSubcontractorField(event.target);
      renderLots();
      renderSubcontractors();
      return;
    }

    if (event.target.matches("[data-supply-field='status']")) {
      changeSupplyStatus(event.target);
      return;
    }

    if (event.target.matches("[data-supply-field]")) {
      updateSupplyOrderLine(event.target);
      saveState();
      if (["category", "status", "finalPrice", "purchasePrice", "salePrice", "deliveryPrice"].includes(event.target.dataset.supplyField)) {
        renderOrders();
      }
      if (event.target.dataset.supplyField === "supplier") renderSuppliers();
      return;
    }

    if (event.target.matches("[data-import-line-index]")) {
      const index = Number(event.target.dataset.importLineIndex);
      if (!state.pendingImport?.lines[index]) return;
      const lotName = event.target.value === NEW_LOT_VALUE ? askLotName("Nom du nouveau lot") : event.target.value;
      if (!lotName) {
        renderAll();
        return;
      }
      state.pendingImport.lines[index].lot = lotName;
      state.pendingImport.confirmedTotal = false;
      state.extractedLines = state.pendingImport.lines;
      saveState();
      renderAll();
      return;
    }

    if (event.target.matches("[data-select-line]")) {
      const key = detailSelectionKey(activeProject().id, event.target.dataset.selectLine, Number(event.target.dataset.lineIndex));
      if (event.target.checked) selectedDetailLines.add(key);
      else selectedDetailLines.delete(key);
      renderLineMoveBar();
      return;
    }

    if (event.target.matches("[data-detail-lot-id]")) {
      const lotName = event.target.value === NEW_LOT_VALUE ? askLotName("Nom du nouveau lot (la ligne y sera déplacée)") : event.target.value;
      if (!lotName) {
        renderAll();
        return;
      }
      selectedDetailLines.clear();
      reassignProjectDetailLine(event.target.dataset.detailLotId, Number(event.target.dataset.detailLineIndex), lotName);
      saveState();
      renderAll();
    }
  });

  elements.pdfInput.addEventListener("change", (event) => handlePdfChoice(event.target.files[0]));
  elements.pdfInputSecondary.addEventListener("change", (event) => handlePdfChoice(event.target.files[0]));
  elements.orderPdfInput.addEventListener("change", (event) => handleOrderPdfChoice(event.target.files[0]));
  elements.projectDocumentFilesInput.addEventListener("change", (event) => {
    addPendingProjectDocumentFiles(event.target.files);
    event.target.value = "";
  });


  elements.newProjectButton.addEventListener("click", () => {
    // Un chantier vide jamais renseigné existe déjà : on le rouvre au lieu d'en empiler un autre.
    const untouched = state.projects.find((project) => !project.archived && isBlankProject(project)
      && /^Nouveau chantier \d+$/.test(project.name || "") && project.client === PLACEHOLDER_CLIENT && project.address === PLACEHOLDER_ADDRESS);
    const newProject = untouched || createNewProject();
    if (!untouched) state.projects.push(newProject);
    state.activeProjectId = newProject.id;
    state.activeView = "dashboard";
    saveState();
    renderAll();
  });

  elements.globalSearch.addEventListener("input", renderAll);
  elements.calendarProjectFilter.addEventListener("change", renderCalendar);
  elements.calendarTypeFilter.addEventListener("change", renderCalendar);

  elements.projectForm.addEventListener("input", (event) => {
    if (event.target.matches("[data-payment-id]")) {
      updateProjectInvoiceField(event.target);
      return;
    }

    const field = event.target.name;
    if (!field) return;
    activeProject()[field] = event.target.value;
    saveState();
    renderProjectHeader();
    renderSummary();
    renderProjects();
  });

  elements.lotForm.addEventListener("submit", (event) => {
    event.preventDefault();
    const form = new FormData(elements.lotForm);
    activeProject().lots.push({
      id: `lot-${Date.now()}`,
      name: form.get("name").trim(),
      source: form.get("source").trim(),
      sale: Number(form.get("sale")) || 0,
      progress: Number(form.get("progress")) || 0,
      material: Number(form.get("material")) || 0,
      labor: Number(form.get("labor")) || 0,
      commercial: 0,
      commercialRate: Number(form.get("commercialRate")) || 0,
      other: 0,
      planned: Number(form.get("planned")) || 0,
      laborType: form.get("laborType") || "employee",
      subcontractorId: form.get("laborType") === "subcontractor" ? form.get("subcontractorId") || "" : "",
    });
    elements.lotForm.reset();
    elements.lotForm.elements.progress.value = 0;
    elements.lotForm.elements.material.value = 0;
    elements.lotForm.elements.labor.value = 0;
    elements.lotForm.elements.commercialRate.value = 0;
    elements.lotForm.elements.planned.value = 0;
    saveState();
    renderAll();
  });

  elements.subcontractorForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    const form = new FormData(elements.subcontractorForm);
    state.subcontractors.push({
      id: `sub-${Date.now()}`,
      companyName: form.get("companyName").trim(),
      trade: form.get("trade").trim(),
      maxProjects: Number(form.get("maxProjects")) || 1,
      documents: {
        kbis: await fileToStoredDocument(form.get("kbis")),
        insurance: await fileToStoredDocument(form.get("insurance")),
        idCard: await fileToStoredDocument(form.get("idCard")),
      },
      createdAt: new Date().toISOString(),
    });
    elements.subcontractorForm.reset();
    saveState();
    renderAll();
  });

  elements.supplierForm.addEventListener("submit", (event) => {
    event.preventDefault();
    const form = new FormData(elements.supplierForm);
    state.suppliers = Array.isArray(state.suppliers) ? state.suppliers : [];
    state.suppliers.unshift({
      id: `supplier-${Date.now()}`,
      companyName: form.get("companyName").trim(),
      referent: form.get("referent").trim(),
      phone: form.get("phone").trim(),
      email: form.get("email").trim(),
      createdAt: new Date().toISOString(),
    });
    elements.supplierForm.reset();
    saveState();
    renderSuppliers();
  });

  elements.projectDocumentForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    const project = activeProject();
    const form = new FormData(elements.projectDocumentForm);
    const selectedFiles = pendingProjectDocumentFiles.filter((file, index, files) => file?.name && files.findIndex((item) => item?.name === file.name && item?.size === file.size && item?.lastModified === file.lastModified) === index);
    elements.projectDocumentsStatus.textContent = selectedFiles.length ? `Lecture de ${selectedFiles.length} fichier(s)...` : "Aucun fichier sélectionné";
    if (!selectedFiles.length) return;
    const storedFiles = await Promise.all(selectedFiles.map((file) => fileToStoredDocument(file)));
    const files = storedFiles.filter(Boolean);
    if (!files.length) {
      elements.projectDocumentsStatus.textContent = "Aucun fichier lisible";
      return;
    }
    project.documents = Array.isArray(project.documents) ? project.documents : [];
    const nextDocument = {
      id: `doc-${Date.now()}`,
      label: form.get("label").trim(),
      category: form.get("category") || "Autre",
      files,
      uploadedAt: new Date().toISOString(),
    };
    project.documents.unshift(nextDocument);
    if (!trySaveState()) {
      project.documents = project.documents.filter((document) => document.id !== nextDocument.id);
      alert("Les fichiers sont trop lourds pour être stockés dans cette version locale. Essaie avec moins de fichiers ou des fichiers plus légers.");
      renderProjectDocuments();
      elements.projectDocumentsStatus.textContent = "Fichiers trop lourds pour le stockage local du navigateur";
      return;
    }
    elements.projectDocumentForm.reset();
    clearPendingProjectDocumentFiles();
    renderProjectDocuments();
  });

  elements.invoiceForm.addEventListener("submit", (event) => {
    event.preventDefault();
    const form = new FormData(elements.invoiceForm);
    activeProject().invoices.push({
      id: `invoice-${Date.now()}`,
      label: form.get("label").trim(),
      action: form.get("action").trim(),
      percent: Number(form.get("percent")) || 0,
      date: form.get("date"),
      status: "pending",
    });
    elements.invoiceForm.reset();
    saveState();
    renderAll();
  });

  elements.libraryForm.addEventListener("submit", (event) => {
    event.preventDefault();
    const form = new FormData(elements.libraryForm);
    state.library.push({
      name: form.get("name").trim(),
      keywords: form
        .get("keywords")
        .split(",")
        .map((keyword) => keyword.trim())
        .filter(Boolean),
    });
    elements.libraryForm.reset();
    saveState();
    renderAll();
  });

  elements.exportButton.addEventListener("click", exportActiveProjectCsv);
  elements.exportOrdersButton.addEventListener("click", exportSupplyOrdersCsv);
}

function updateProjectInvoiceField(input) {
  const project = activeProject();
  const invoice = (project.invoices || []).find((item) => item.id === input.dataset.paymentId);
  if (!invoice) return;
  const field = input.dataset.paymentField;
  invoice[field] = field === "percent" ? Math.max(0, Math.min(100, Number(input.value) || 0)) : input.value;
  saveState();
  renderTimeline();
  renderBilling();
  renderRecommendations();
}

function updateSupplierField(input) {
  const supplier = (state.suppliers || []).find((item) => item.id === input.dataset.supplierId);
  if (!supplier) return;
  const field = input.dataset.supplierField;
  supplier[field] = input.value;
  saveState();
}

function updateSubcontractorField(input) {
  const subcontractor = state.subcontractors.find((item) => item.id === input.dataset.subcontractorId);
  if (!subcontractor) return;
  const field = input.dataset.subcontractorField;
  subcontractor[field] = field === "maxProjects" ? Math.max(1, Number(input.value) || 1) : input.value;
  saveState();
}

function updateSupplyOrderLine(input) {
  const project = activeProject();
  const line = (project.supplyOrders || []).find((item) => item.id === input.dataset.supplyId);
  if (!line) return;
  const field = input.dataset.supplyField;
  line[field] = ["finalPrice", "purchasePrice", "salePrice", "deliveryPrice"].includes(field) ? Number(input.value) || 0 : input.value;
  saveState();
}

function updateSupplyOrderMarginReadout(input) {
  const field = input.dataset.supplyField;
  if (!["purchasePrice", "salePrice", "deliveryPrice"].includes(field)) return;
  const project = activeProject();
  const line = (project.supplyOrders || []).find((item) => item.id === input.dataset.supplyId);
  const readout = document.querySelector(`[data-supply-margin-id="${CSS.escape(input.dataset.supplyId)}"]`);
  if (!line || !readout) return;
  readout.classList.remove("empty", "positive", "negative");
  readout.classList.add(supplyMarginTone(line));
  readout.innerHTML = `<span>Marge réelle</span>${supplyMarginHtml(line)}`;
}

function exportActiveProjectCsv() {
  const project = activeProject();
  const rows = [
    ["Nova+ bilan chantier"],
    ["Chantier", project.name],
    ["Client", project.client],
    ["Adresse", project.address],
    [],
    ["Lot", "Avancement %", "Vente HT", "Materiaux", "Main d'oeuvre", "Type MO", "Sous-traitant", "Commercial %", "Commercial montant", "Autres frais", "Cout prevu", "Cout reel", "Marge reelle", "Benefice reel", "Prix cible"],
    ...project.lots.map((lot) => {
      const real = realCost(lot);
      return [
        lot.name,
        lotProgress(lot),
        lot.sale,
        lot.material,
        lot.labor,
        laborType(lot) === "subcontractor" ? "Sous-traitant" : "Salarie",
        laborType(lot) === "subcontractor" ? subcontractorName(lot.subcontractorId) : "",
        commercialRate(lot),
        commercialCost(lot),
        lot.other,
        plannedCost(lot),
        real,
        `${percentFormatter.format(marginRate(lot.sale, real))}%`,
        Number(lot.sale || 0) - real,
        Math.round(advisedPrice(real)),
      ];
    }),
  ];
  const csv = rows.map((row) => row.map(csvCell).join(";")).join("\n");
  const blob = new Blob([csv], { type: "text/csv;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = `${project.name.toLowerCase().replace(/[^a-z0-9]+/g, "-")}-bilan.csv`;
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}

function exportSupplyOrdersCsv() {
  const project = activeProject();
  const rows = [
    ["Nova+ suivi commande"],
    ["Chantier", project.name],
    ["Fichier", project.supplyOrderFile || ""],
    [],
    ["Categorie", "Ligne", "Fournisseur", "Reference colis", "Lieu livraison", "Reference article", "Quantite", "Unite", "Prix unitaire HT", "Total HT", "TTC", "Prix final", "Prix achat", "Prix vente", "Prix livraison", "Marge reelle", "Marge reelle %", "Statut", "Date commande", "Date reception", "Nouvelle livraison"],
    ...(project.supplyOrders || []).map((line) => [
      line.category,
      line.label,
      line.supplier || "",
      line.packageReference || "",
      line.deliveryLocation || "",
      line.reference || "",
      line.quantity || "",
      line.unit || "",
      line.unitHT || "",
      line.totalHT || "",
      line.ttc || "",
      line.finalPrice || "",
      supplyPurchasePrice(line),
      supplySalePrice(line) || "",
      line.deliveryPrice || "",
      supplySalePrice(line) ? supplyRealMargin(line) : "",
      supplySalePrice(line) ? `${percentFormatter.format(supplyMarginRate(line))}%` : "",
      orderStatus(line.status).label,
      line.orderDate || "",
      line.receivedDate || "",
      line.deliveryDate || "",
    ]),
  ];
  const csv = rows.map((row) => row.map(csvCell).join(";")).join("\n");
  const blob = new Blob([csv], { type: "text/csv;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = `${project.name.toLowerCase().replace(/[^a-z0-9]+/g, "-")}-suivi-commande.csv`;
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}

function csvCell(value) {
  const text = String(value ?? "");
  return `"${text.replaceAll('"', '""')}"`;
}

async function handlePdfChoice(file, mode = "new") {
  const current = activeProject();
  const targetProjectId = mode === "amendment" ? current.id : (isBlankProject(current) && !current.archived ? current.id : null);
  if (!file) return;
  if (!window.pdfjsLib) {
    elements.pdfStatus.textContent = "PDF.js indisponible. Vérifiez la connexion internet.";
    state.activeView = "pdf";
    saveState();
    renderAll();
    return;
  }

  elements.pdfStatus.textContent = `Lecture de ${file.name}...`;

  state.activeView = "pdf";
  renderAll();

  try {
    const analysis = await analyzePdfFile(file);
    state.extractedLines = analysis.lines;

    if (!analysis.text.trim()) {
      elements.pdfStatus.textContent = "Aucun texte détecté : devis probablement scanné, OCR requis.";
      saveState();
      renderAll();
      return;
    }

    if (!analysis.lines.length) {
      elements.pdfStatus.textContent = "Texte lu, mais aucune ligne avec montant exploitable détectée.";
      saveState();
      renderAll();
      return;
    }

    state.pendingImport = {
      fileName: file.name,
      lines: analysis.lines,
      rawText: analysis.text,
      detectedTotal: analysis.detectedTotal,
      totalVerified: true,
      mode,
      targetProjectId,
      document: await fileToStoredDocument(file),
      createdAt: new Date().toISOString(),
    };
    state.extractedLines = analysis.lines;
    state.activeView = "pdf";
    elements.pdfStatus.textContent = `${analysis.lines.length} ligne(s) détectée(s), validation requise`;
    saveState();
    renderAll();
  } catch (error) {
    console.error(error);
    elements.pdfStatus.textContent = "Impossible de lire ce PDF. Essayez un PDF texte ou exportez le devis en PDF non scanné.";
    state.activeView = "pdf";
    saveState();
    renderAll();
  } finally {
    elements.pdfInput.value = "";
    elements.pdfInputSecondary.value = "";
    document.querySelector("#amendmentPdfInput").value = "";
  }
}

async function handleOrderPdfChoice(file) {
  if (!file) return;
  const targetProjectId = activeProject().id;
  if (!window.pdfjsLib) {
    elements.orderStatus.textContent = "PDF.js indisponible. Vérifiez la connexion internet.";
    return;
  }

  elements.orderStatus.textContent = `Lecture de ${file.name}...`;
  state.activeView = "orders";
  renderAll();

  try {
    const analysis = await analyzeSupplyOrderPdfFile(file);
    const project = state.projects.find((item) => item.id === targetProjectId);
    if (!project) throw new Error("Le chantier cible n’existe plus.");
    if (!analysis.lines.length) { alert("Aucune ligne détectée. Les achats existants sont conservés."); return; }
    project.supplyOrderFile = file.name;
    project.supplyOrders = [...(project.supplyOrders || []), ...analysis.lines.map((line) => ({ ...line, id: crypto.randomUUID() }))];
    elements.orderStatus.textContent = `${analysis.lines.length} ligne(s) importée(s) sur ${project.name}`;
    saveState();
    renderAll();
  } catch (error) {
    console.error(error);
    elements.orderStatus.textContent = "Impossible de lire cette liste commande PDF.";
    renderAll();
  } finally {
    elements.orderPdfInput.value = "";
  }
}

function validatePendingImport() {
  const pending = state.pendingImport;
  if (!pending?.lines?.length) return;
  const problems = importProblems(pending);
  if (problems.length) {
    const list = problems.slice(0, 6).map((item) => `• ${importLineRef(item)} : ${item.problem}`).join("\n");
    alert(`${problems.length === 1 ? "Une ligne est" : `${problems.length} lignes sont`} à compléter avant de valider :\n${list}${problems.length > 6 ? `\n• et ${problems.length - 6} autre(s)` : ""}\n\nElle${problems.length > 1 ? "s sont encadrées" : " est encadrée"} en rouge ; recopiez la description depuis le PDF.`);
    if (!goToImportLine(problems[0].index) && searchTerm()) alert("La recherche en cours masque cette ligne : videz le champ de recherche.");
    return;
  }
  const total = roundCurrency(pending.lines.reduce((sum, line) => sum + Number(line.amount), 0));
  const detected = pending.totalVerified && pending.detectedTotal !== null && pending.detectedTotal !== undefined;
  if ((!detected || Math.abs(total - pending.detectedTotal) > 0.01) && !pending.confirmedTotal) {
    alert("Contrôlez le total HT dans le PDF puis cochez la confirmation avant de valider."); return;
  }
  let project;
  if (pending.mode === "amendment") {
    project = state.projects.find((item) => item.id === pending.targetProjectId);
    if (!project) { alert("Le chantier de cet avenant n’existe plus."); return; }
    const amendmentId = crypto.randomUUID();
    // Lots de l'avenant rangés dans les lots du chantier qui portent déjà ce nom (plus de « Remise
    // commerciale » ou de « Plomberie » en double) ; les lignes gardent la trace de leur avenant.
    buildLotsFromExtractedLines(pending.lines).forEach((lot) => {
      lot.extractedLines.forEach((line) => {
        line.amendmentId = amendmentId;
      });
      const existing = findLotByName(project, lot.name);
      if (existing) {
        const hadLines = Array.isArray(existing.extractedLines) && existing.extractedLines.length > 0;
        lot.extractedLines.forEach((line) => {
          line.lot = existing.name;
        });
        existing.extractedLines = [...(Array.isArray(existing.extractedLines) ? existing.extractedLines : []), ...lot.extractedLines];
        existing.sale = roundCurrency(Number(existing.sale || 0) + Number(lot.sale || 0));
        if (hadLines) existing.source = summarizeExtractedGroup(existing.extractedLines);
      } else {
        project.lots.push({ ...lot, amendmentId, source: `Avenant ${pending.fileName} · ${lot.source}` });
      }
    });
    project.amendments = [...(project.amendments || []), { id: amendmentId, fileName: pending.fileName, amount: total, createdAt: new Date().toISOString() }];
  } else {
    const imported = createProjectFromPdf(pending.fileName, pending.lines, pending.rawText);
    const blank = pending.targetProjectId ? state.projects.find((item) => item.id === pending.targetProjectId) : null;
    if (blank && isBlankProject(blank)) {
      // Le chantier vide créé juste avant reçoit le devis : on garde ce que l'utilisateur y a déjà saisi.
      const renamed = blank.name && !/^Nouveau chantier \d+$/.test(blank.name);
      Object.assign(blank, {
        ...imported,
        id: blank.id,
        createdAt: blank.createdAt || imported.createdAt,
        name: renamed ? blank.name : imported.name,
        client: blank.client && blank.client !== PLACEHOLDER_CLIENT ? blank.client : imported.client,
        address: blank.address && blank.address !== PLACEHOLDER_ADDRESS ? blank.address : imported.address,
        archived: false,
        archivedAt: "",
      });
      project = blank;
    } else {
      project = imported;
      state.projects.unshift(project);
    }
  }
  if (pending.document) {
    project.documents = [...(project.documents || []), { id: crypto.randomUUID(),
      label: `${pending.mode === "amendment" ? "Avenant" : "Devis initial"} · ${pending.fileName}`,
      category: pending.mode === "amendment" ? "Avenants" : "Devis", files: [pending.document], createdAt: new Date().toISOString() }];
  }
  state.activeProjectId = project.id;
  state.extractedLines = pending.lines;
  state.pendingImport = null;
  state.activeView = "dashboard";
  elements.pdfStatus.textContent = `${pending.fileName} intégré à ${project.name}`;
  saveState();
  renderAll();
}


function createNewProject() {
  const count = state.projects.length + 1;
  return {
    id: `chantier-${Date.now()}`,
    name: `Nouveau chantier ${count}`,
    client: PLACEHOLDER_CLIENT,
    address: PLACEHOLDER_ADDRESS,
    createdAt: new Date().toISOString(),
    startDate: localIsoDate(today),
    endDate: "",
    status: "Devis",
    archived: false,
    archivedAt: "",
    quoteFile: "",
    documents: [],
    lots: [],
    invoices: defaultInvoiceSchedule(localIsoDate(today), ""),
  };
}

async function analyzePdfFile(file) {
  const buffer = await file.arrayBuffer();
  const pdf = await pdfjsLib.getDocument({ data: buffer }).promise;
  const pageLines = [];

  for (let pageNumber = 1; pageNumber <= pdf.numPages; pageNumber += 1) {
    const page = await pdf.getPage(pageNumber);
    const textContent = await page.getTextContent();
    pageLines.push(...textItemsToLines(textContent.items, pageNumber));
  }

  const text = pageLines.map((line) => line.text).join("\n");
  return {
    text,
    lines: extractQuoteLines(pageLines),
    detectedTotal: window.NovaQuoteParser.detectQuoteTotal(pageLines),
  };
}

async function analyzeSupplyOrderPdfFile(file) {
  const buffer = await file.arrayBuffer();
  const pdf = await pdfjsLib.getDocument({ data: buffer }).promise;
  const pageLines = [];

  for (let pageNumber = 1; pageNumber <= pdf.numPages; pageNumber += 1) {
    const page = await pdf.getPage(pageNumber);
    const textContent = await page.getTextContent();
    pageLines.push(...textItemsToLines(textContent.items, pageNumber));
  }

  return {
    lines: extractSupplyOrderLines(pageLines, file.name),
  };
}

function textItemsToLines(items, pageNumber) {
  const buckets = new Map();

  items.forEach((item) => {
    const text = normalizeSpaces(item.str);
    if (!text) return;
    const y = Math.round(item.transform[5] / 3) * 3;
    if (!buckets.has(y)) buckets.set(y, []);
    buckets.get(y).push({ text, x: item.transform[4] });
  });

  return [...buckets.entries()]
    .sort((a, b) => b[0] - a[0])
    .map(([y, parts]) => {
      const sortedParts = parts.sort((a, b) => a.x - b.x);
      return {
        page: pageNumber,
        y,
        parts: sortedParts,
        text: normalizeSpaces(sortedParts.map((part) => part.text).join(" ")),
      };
    })
    .filter((line) => line.text.length > 2);
}

function extractQuoteLines(pageLines) {
  return window.NovaQuoteParser.extractQuoteRows(pageLines, classifyLot);
}

function extractSupplyOrderLines(pageLines, fileName = "") {
  const tableLines = extractSupplyOrderTableLines(pageLines, fileName);
  if (tableLines.length >= 5) return tableLines;

  const ignored = /\b(total achat|attention|prix final|validation client|liens|automatique|image type|ht tva ttc|oseraie_liste|sdb familiale)\b/i;
  let currentCategory = "À classer";
  const lines = [];

  pageLines.forEach((line) => {
    const text = normalizeSpaces(line.text);
    if (!text || ignored.test(text)) return;
    const amounts = extractAllAmounts(text);
    const category = supplyCategoryFromHeading(text);
    if (!amounts.length && category) {
      currentCategory = category;
      return;
    }
    if (amounts.length < 2) return;
    if (/\b(total|tva|attention)\b/i.test(text)) return;

    const label = cleanSupplyOrderLabel(text);
    if (label.length < 3) return;
    const supplier = detectSupplier(text);
    const categoryName = classifySupplyCategory(`${currentCategory} ${label}`);
    const quantity = detectSupplyQuantity(text);
    const unit = detectSupplyUnit(text);
    const unitHT = amounts[0] || 0;
    const totalHT = amounts[1] || unitHT;
    const ttc = amounts[2] || 0;

    lines.push({
      id: `supply-${Date.now()}-${lines.length}`,
      category: categoryName || currentCategory,
      label,
      supplier,
      reference: detectSupplyReference(text),
      quantity,
      unit,
      unitHT,
      totalHT,
      ttc,
      finalPrice: totalHT || ttc || unitHT,
      purchasePrice: totalHT || ttc || unitHT,
      salePrice: 0,
      status: "to_order",
      packageReference: "",
      deliveryLocation: "",
      deliveryPrice: 0,
      orderDate: "",
      receivedDate: "",
      deliveryDate: "",
      sourceFile: fileName,
      page: line.page,
      raw: text,
    });
  });

  return dedupeSupplyOrders(lines).slice(0, 180);
}

function extractSupplyOrderTableLines(pageLines, fileName = "") {
  let currentCategory = "À classer";
  const lines = [];

  pageLines.forEach((line) => {
    const text = normalizeSpaces(line.text);
    if (!text || /\b(image|dénomination produit|denomination produit|prix total ht|montant ttc|total achat|attention|liens substitue)\b/i.test(text)) return;

    const rowCategory = normalizeSupplyCategory(cellText(line, 46, 82) || cellText(line, 82, 166));
    const amountCells = [
      cellText(line, 405, 445),
      cellText(line, 442, 475),
      cellText(line, 472, 510),
      cellText(line, 670, 716),
    ];
    const hasPrice = amountCells.some((cell) => extractCellAmounts(cell).length);
    if (!hasPrice && rowCategory) {
      currentCategory = rowCategory;
      return;
    }

    const type = cleanSupplyCell(cellText(line, 82, 166));
    const product = cleanSupplyCell(cellText(line, 166, 250));
    const label = normalizeSpaces([type, product].filter(Boolean).join(" - "));
    const unit = cleanSupplyCell(cellText(line, 315, 345));
    const quantity = cleanSupplyCell(cellText(line, 342, 380));
    const unitPrices = extractCellAmounts(cellText(line, 405, 445));
    const totals = extractCellAmounts(cellText(line, 442, 475));
    const ttcs = extractCellAmounts(cellText(line, 472, 510));
    const finalPrices = extractCellAmounts(cellText(line, 670, 716));
    const totalHT = totals[0] ?? 0;

    if (!label || label.length < 3 || !unit || (!totalHT && !unitPrices.length && !ttcs.length)) return;
    if (/\b(ht|tva|ttc|total|achat|remarques|commandé|commande|liens)\b/i.test(label)) return;

    const supplier = cleanSupplyCell(cellText(line, 280, 316));
    const reference = cleanSupplyCell(cellText(line, 248, 281));
    const purchaseOwner = cleanSupplyCell(cellText(line, 544, 573));
    const packageReference = cleanSupplyCell(cellText(line, 573, 620));
    const orderedNote = cleanSupplyCell(cellText(line, 620, 670));
    const category = normalizeSupplyCategory(currentCategory) || classifySupplyCategory(`${currentCategory} ${label}`);

    lines.push({
      id: `supply-${Date.now()}-${lines.length}`,
      category,
      label,
      supplier,
      reference,
      quantity,
      unit,
      unitHT: unitPrices[0] ?? 0,
      totalHT,
      ttc: ttcs[0] ?? 0,
      finalPrice: totalHT || ttcs[0] || unitPrices[0] || 0,
      purchasePrice: totalHT || ttcs[0] || unitPrices[0] || 0,
      salePrice: 0,
      status: "to_order",
      packageReference,
      deliveryLocation: "",
      deliveryPrice: 0,
      orderDate: "",
      receivedDate: "",
      deliveryDate: "",
      sourceFile: fileName,
      page: line.page,
      raw: text,
      purchaseOwner,
      orderedNote: isDateLike(orderedNote) ? orderedNote : "",
    });
  });

  return dedupeSupplyOrders(lines).slice(0, 220);
}

function cellText(line, minX, maxX) {
  return normalizeSpaces(
    (line.parts || [])
      .filter((part) => part.x >= minX && part.x < maxX)
      .map((part) => part.text)
      .join(" ")
  );
}

function extractCellAmounts(value) {
  return [...String(value || "").matchAll(/(?:^|\s)(-?(?:\d{1,3}(?:[ .]\d{3})+|\d+)(?:[,.]\d{2}))\s*€/gi)]
    .map((match) => parseFrenchNumber(match[1]))
    .filter((amount) => Number.isFinite(amount) && amount >= 0);
}

function cleanSupplyCell(value) {
  return normalizeSpaces(String(value || "").replace(/https?:\/\/\S+/gi, " ").replace(/\s+/g, " ")).slice(0, 180);
}

function normalizeSupplyCategory(value) {
  const clean = cleanSupplyCell(value);
  if (!clean || clean.length > 60 || /^[a-z]$/i.test(clean)) return "";
  return supplyCategoryFromHeading(clean) || classifySupplyCategory(clean);
}

function isDateLike(value) {
  return /^\d{1,2}\/\d{1,2}$/.test(String(value || "").trim());
}

function supplyCategoryFromHeading(text) {
  const normalized = normalizeForMatch(text);
  const headings = [
    ["WC", ["wc", "toilette"]],
    ["Revêtements de sol", ["revetements de sol", "carrelage sol"]],
    ["Faïence", ["faience", "carrelage mural"]],
    ["Maçonnerie", ["maconnerie"]],
    ["Plomberie", ["plomberie", "equipements", "sanitaire"]],
    ["Meuble vasque", ["meuble vasque", "vasque"]],
    ["Menuiserie", ["menuiserie", "poignee", "placard", "claustra"]],
    ["Plan vasque", ["plan vasque", "plan de travail"]],
    ["Miroir / Rangement", ["miroir", "rangement", "armoire", "pharmacie"]],
    ["Éclairage", ["eclairage", "applique", "spot", "plafonnier"]],
    ["Accessoires", ["accessoires", "tringle", "rideau"]],
  ];
  if (text.length > 48) return null;
  const match = headings.find(([, aliases]) => aliases.some((alias) => normalized === normalizeForMatch(alias) || normalized.includes(normalizeForMatch(alias))));
  return match ? match[0] : null;
}

function classifySupplyCategory(value) {
  const normalized = normalizeForMatch(value);
  const rules = [
    ["WC", ["wc", "toilette", "geberit", "duofix"]],
    ["Douche", ["receveur", "douche", "paroi", "colonne"]],
    ["Baignoire", ["baignoire", "mitigeur bain"]],
    ["Revêtements", ["carrelage", "faience", "joint", "profile", "revetement"]],
    ["Plomberie", ["bonde", "mitigeur", "seche-serviette", "seche serviette", "radiateur", "vasque"]],
    ["Meuble vasque", ["metod", "maximera", "caisson", "panneau", "sinarp", "ikea"]],
    ["Plan vasque", ["plan de travail", "plan vasque", "compact", "stratifie"]],
    ["Menuiserie", ["poignee", "placard", "claustra", "mdf", "tablette"]],
    ["Éclairage", ["applique", "spot", "plafonnier", "luminaire"]],
    ["Accessoires", ["accessoire", "tringle", "rideau", "naissance"]],
  ];
  const match = rules.find(([, keywords]) => keywords.some((keyword) => normalized.includes(normalizeForMatch(keyword))));
  return match ? match[0] : supplyCategoryFromHeading(value) || "À classer";
}

function cleanSupplyOrderLabel(text) {
  const beforeAmount = text.split(/(?:\d{1,3}(?:[ .]\d{3})+|\d+),\d{2}\s*€/)[0] || text;
  return normalizeSpaces(
    beforeAmount
      .replace(/https?:\/\/\S+/gi, " ")
      .replace(/\b(U|Ens|m2|ml|cm|ok|client|HSM|OK)\b/gi, " ")
      .replace(/\b(La carotech|Leroy Merlin|Ikea|Tots|Create|Rea|Castorama|Plum|Miroiterie|Tiroco|Mexen|Agostini)\b/gi, " ")
      .replace(/\b\d{3,}[\d.]*\b/g, " ")
      .replace(/\s+/g, " ")
  ).slice(0, 150);
}

function detectSupplier(text) {
  const suppliers = ["La carotech", "Leroy Merlin", "Ikea", "Tots", "Create", "Rea", "Castorama", "Plum", "Miroiterie", "Tiroco", "Mexen", "Agostini"];
  return suppliers.find((supplier) => normalizeForMatch(text).includes(normalizeForMatch(supplier))) || "";
}

function detectSupplyUnit(text) {
  const match = text.match(/\b(m2|ml|U|Ens)\b/i);
  return match ? match[1] : "";
}

function detectSupplyQuantity(text) {
  const unitMatch = text.match(/\b(?:m2|ml|U|Ens)\s+(\d+(?:,\d+)?)\b/i);
  return unitMatch ? unitMatch[1] : "";
}

function detectSupplyReference(text) {
  const match = text.match(/\b(?:\d{3}\.\d{3}\.\d{2}|\d{6,}|[A-Z]\.\d{2}\s+[A-Z0-9]+)\b/);
  return match ? match[0] : "";
}

function extractAllAmounts(text) {
  return [...text.matchAll(/(?:^|\s)(-?(?:\d{1,3}(?:[ .]\d{3})+|\d+)(?:[,.]\d{2}))\s*€/gi)]
    .map((match) => parseFrenchNumber(match[1]))
    .filter((value) => Number.isFinite(value) && value >= 0);
}

function dedupeSupplyOrders(lines) {
  const seen = new Set();
  return lines.filter((line) => {
    const key = `${line.category}:${normalizeForMatch(line.label)}:${Math.round(Number(line.totalHT || 0) * 100)}:${line.page}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function extractStructuredQuoteLines(pageLines) {
  const headingPattern = /^(\d{1,2})\s+(.+)$/;
  const sectionTotalPattern = /^Sous-total\s+(.+?)\s+((?:\d{1,3}(?:[ .]\d{3})+|\d+),\d{2})$/i;
  const itemPattern = /^(\d{1,2}\.\d+)\s+(.+?)\s+(\d+(?:[,.]\d+)?)\s+(ens|u|m2|m²|m3|m³|ml|m|forfait|fft|h)\s+((?:\d{1,3}(?:[ .]\d{3})+|\d+),\d{2})\s+((?:\d{1,3}(?:[ .]\d{3})+|\d+),\d{2})(?:\s+(\d+(?:,\d+)?))?$/i;
  let currentSection = "";
  const sections = [];
  const itemLines = [];

  pageLines.forEach((line) => {
    const text = normalizeSpaces(line.text);
    if (!text || /\b(devis|validite|validité|désignation|designation|signature|siret|intracommunautaire|conditions generales|mode de reglement|total h\.?t|total t\.?t\.?c|dont main d'oeuvre|tva due)\b/i.test(text)) {
      return;
    }

    const sectionTotalMatch = text.match(sectionTotalPattern);
    if (sectionTotalMatch) {
      const amount = parseFrenchNumber(sectionTotalMatch[2]);
      if (amount && amount > 0) {
        const label = normalizeSpaces(sectionTotalMatch[1]);
        sections.push({
          code: "",
          label,
          section: label,
          lot: classifyLot(label),
          amount,
          confidence: 96,
          page: line.page,
          raw: text,
          level: "section",
        });
      }
      return;
    }

    const headingMatch = text.match(headingPattern);
    if (headingMatch && !headingMatch[1].includes(".") && !extractAllQuoteAmounts(text).length && text.length < 90) {
      currentSection = normalizeSpaces(headingMatch[2]);
      return;
    }

    const itemMatch = text.match(itemPattern);
    if (!itemMatch) return;

    const amount = parseFrenchNumber(itemMatch[6]);
    if (!amount || amount <= 0) return;

    const code = itemMatch[1];
    const label = normalizeSpaces(`${code} - ${itemMatch[2]}`);
    const context = normalizeSpaces(`${currentSection} ${label}`);
    const lot = classifyLot(context);

    itemLines.push({
      code,
      label,
      section: currentSection,
      lot,
      amount,
      confidence: lot === "À classer" ? 62 : 92,
      page: line.page,
      raw: text,
      level: "detail",
    });
  });

  const sectionTotal = sections.reduce((sum, line) => sum + line.amount, 0);
  const itemTotal = itemLines.reduce((sum, line) => sum + line.amount, 0);

  if (itemLines.length >= 3) {
    return dedupeQuoteLines(itemLines).slice(0, 180);
  }

  if (sections.length >= 3 && sectionTotal > 0) {
    const gapRate = Math.abs(sectionTotal - itemTotal) / sectionTotal;
    if (!itemLines.length || gapRate > 0.02) {
      return dedupeQuoteLines(sections);
    }
  }

  return dedupeQuoteLines(itemLines);
}

function extractAllQuoteAmounts(text) {
  return [...String(text || "").matchAll(/(?:^|\s)(-?(?:\d{1,3}(?:[ .]\d{3})+|\d+)(?:[,.]\d{2}))(?=\s|$)/gi)]
    .map((match) => parseFrenchNumber(match[1]))
    .filter((value) => Number.isFinite(value) && value >= 0);
}

function extractLastAmount(text) {
  const matches = [...text.matchAll(/(?:^|\s)(-?(?:\d{1,3}(?:[ .]\d{3})+|\d+)(?:[,.]\d{2})?)\s*(?:€|eur|ht|ttc)?(?=\s|$)/gi)];
  if (!matches.length) return null;

  for (let index = matches.length - 1; index >= 0; index -= 1) {
    const value = parseFrenchNumber(matches[index][1]);
    if (value && value > 0) return value;
  }
  return null;
}

function parseFrenchNumber(value) {
  const normalized = value.replace(/\s/g, "").replace(/\./g, "").replace(",", ".");
  const number = Number(normalized);
  return Number.isFinite(number) ? number : null;
}

function cleanLineLabel(text) {
  return normalizeSpaces(
    text
      .replace(/(?:^|\s)-?(?:\d{1,3}(?:[ .]\d{3})+|\d+)(?:[,.]\d{2})?\s*(?:€|eur|ht|ttc)?(?=\s|$)/gi, " ")
      .replace(/\b(qte|qté|quantite|quantité|pu|p\.u\.|total|montant|prix|unite|unité)\b/gi, " ")
  ).slice(0, 140);
}

function classifyLot(label) {
  const source = normalizeForMatch(label);
  const taxonomy = [
    { name: "Frais chantier", keywords: ["mise en chantier", "manutention", "approvisionnement", "echafaudage", "nettoyage", "decharge", "dechets", "benne"] },
    { name: "Gros oeuvre", keywords: ["demolition", "depose", "toiture", "charpente", "bac acier", "dalle", "fondation", "maconnerie", "mur exterieur", "gouttiere", "ep en pvc", "terrasse", "cave"] },
    { name: "Électricité", keywords: ["electricite", "tableau", "prise", "courant", "interrupteur", "point lumineux", "spot", "32a", "20a"] },
    { name: "Plomberie", keywords: ["plomberie", "ventilation", "eau froide", "eau chaude", "ballon", "vmc", "radiateur", "seche serviette", "yutampo"] },
    { name: "Salle de bain", keywords: ["salle de bain", "receveur", "douche", "paroi", "meuble vasque", "mitigeur", "wc", "faience"] },
    { name: "Placo isolation", keywords: ["platrerie", "isolation", "ba13", "doublage", "cloison", "laine", "rails", "calicot"] },
    { name: "Revêtements", keywords: ["revetements", "revêtement", "carrelage", "sol", "parquet", "plinthe", "ragreage"] },
    { name: "Menuiserie", keywords: ["menuiserie", "menuiseries", "fenetre", "porte", "chassis", "velux"] },
    { name: "Peinture", keywords: ["peinture", "enduit", "ratissage", "poncage", "impression", "finition"] },
  ];

  const userLots = state.library.map((lot) => ({
    name: lot.name,
    keywords: lot.keywords,
  }));

  const match = [...taxonomy, ...userLots]
    .map((lot) => ({
      name: lot.name,
      score: lot.keywords.reduce((score, keyword) => score + (source.includes(normalizeForMatch(keyword)) ? 1 : 0), 0),
    }))
    .sort((a, b) => b.score - a.score)[0];

  return match && match.score > 0 ? match.name : "À classer";
}

function dedupeQuoteLines(lines) {
  const seen = new Set();
  return lines.filter((line) => {
    const key = `${line.page}:${line.label.toLowerCase()}:${Math.round(line.amount * 100)}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function normalizeSpaces(value) {
  return String(value || "").replace(/\s+/g, " ").trim();
}

function normalizeForMatch(value) {
  return normalizeSpaces(value)
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "");
}

function createProjectFromPdf(fileName, extractedLines = state.extractedLines, rawText = "") {
  const cleanName = fileName.replace(/\.[^.]+$/, "").replace(/[-_]+/g, " ").trim();
  const title = cleanName ? titleCase(cleanName) : "Devis importé";
  const todayIso = localIsoDate(today);
  const end = new Date(today);
  end.setDate(end.getDate() + 60);
  const lots = buildLotsFromExtractedLines(extractedLines);

  return {
    id: `pdf-${Date.now()}`,
    name: `${title} - à qualifier`,
    client: PLACEHOLDER_CLIENT,
    address: PLACEHOLDER_ADDRESS,
    createdAt: new Date().toISOString(),
    startDate: todayIso,
    endDate: localIsoDate(end),
    status: "Devis importé",
    archived: false,
    archivedAt: "",
    quoteFile: fileName,
    documents: [],
    rawPdfText: rawText,
    lots,
    invoices: defaultInvoiceSchedule(todayIso, localIsoDate(end)),
  };
}

// Un lot par nom, sans tenir compte des majuscules ni des accents : « GROS OEUVRE » et « Gros oeuvre »
// d'un même devis forment un seul lot (le premier nom rencontré est gardé).
function buildLotsFromExtractedLines(lines) {
  const groups = new Map();
  lines.forEach((line) => {
    const key = lotKey(line.lot || "À classer");
    if (!groups.has(key)) groups.set(key, { name: line.lot || "À classer", lines: [] });
    const group = groups.get(key);
    line.lot = group.name;
    group.lines.push(line);
  });

  return [...groups.values()].map(({ name: lotName, lines: group }) => {
    const sale = group.reduce((sum, line) => sum + Number(line.amount || 0), 0);
    return {
      id: `pdf-lot-${crypto.randomUUID()}`,
      name: lotName,
      source: summarizeExtractedGroup(group),
      sale: roundCurrency(sale),
      material: 0,
      labor: 0,
      progress: 0,
      commercial: 0,
      commercialRate: 0,
      other: 0,
      planned: 0,
      laborType: "employee",
      subcontractorId: "",
      extractedLines: group,
    };
  });
}

function reassignProjectDetailLine(lotId, lineIndex, newLotName) {
  return moveDetailLines(activeProject(), [{ lotId, index: lineIndex }], newLotName);
}

// Déplace une ou plusieurs lignes de devis vers un lot. Le lot visé est cherché parmi TOUS les lots du
// chantier (devis initial et avenants), sans tenir compte des majuscules ni des accents : on ne crée un
// lot que si aucun ne porte déjà ce nom. Un lot vidé n'est retiré que s'il n'a plus rien (ni montant,
// ni coût, ni sous-traitant, ni avancement). Renvoie le nombre de lignes déplacées.
function moveDetailLines(project, refs, newLotName) {
  const name = normalizeSpaces(newLotName || "");
  if (!name) return 0;
  const existing = findLotByName(project, name);
  const bySource = new Map();
  refs.forEach(({ lotId, index }) => {
    const source = project.lots.find((lot) => lot.id === lotId);
    if (!source?.extractedLines?.[index] || source === existing) return;
    if (!bySource.has(source)) bySource.set(source, new Set());
    bySource.get(source).add(index);
  });
  const moved = [];
  bySource.forEach((indexes, source) => {
    // Retrait de la fin vers le début (les index restent justes), puis lignes remises dans l'ordre du devis.
    const taken = [...indexes].sort((a, b) => b - a).map((index) => {
      const [line] = source.extractedLines.splice(index, 1);
      source.sale = roundCurrency(Number(source.sale || 0) - Number(line.amount || 0));
      return { line, amendmentId: source.amendmentId || "" };
    });
    moved.push(...taken.reverse());
    source.source = source.extractedLines.length ? summarizeExtractedGroup(source.extractedLines) : "Coûts conservés après reclassement";
  });
  if (!moved.length) return 0;
  const lines = moved.map((item) => item.line);
  const total = roundCurrency(lines.reduce((sum, line) => sum + Number(line.amount || 0), 0));
  let target = existing;
  if (target) {
    const hadLines = Array.isArray(target.extractedLines) && target.extractedLines.length > 0;
    lines.forEach((line) => {
      line.lot = target.name;
    });
    target.extractedLines = [...(Array.isArray(target.extractedLines) ? target.extractedLines : []), ...lines];
    target.sale = roundCurrency(Number(target.sale || 0) + total);
    if (hadLines) target.source = summarizeExtractedGroup(target.extractedLines);
  } else {
    lines.forEach((line) => {
      line.lot = name;
    });
    target = buildLotsFromExtractedLines(lines)[0];
    const amendments = [...new Set(moved.map((item) => item.amendmentId))];
    if (amendments.length === 1 && amendments[0]) target.amendmentId = amendments[0];
    project.lots.push(target);
  }
  bySource.forEach((indexes, source) => {
    if (!source.extractedLines.length && !Number(source.sale) && !realCost(source) && !plannedCost(source) && !source.subcontractorId && !lotProgress(source)) {
      project.lots = project.lots.filter((lot) => lot.id !== source.id);
    }
  });
  state.extractedLines = project.lots.flatMap((lot) => lot.extractedLines || []);
  return moved.length;
}

function detailLineKey(line) {
  return `${line.code || ""}:${line.label}:${line.amount}:${line.page || ""}`;
}

function roundCurrency(value) {
  return Math.round((Number(value) || 0) * 100) / 100;
}

function summarizeExtractedGroup(group) {
  const sections = [...new Set(group.map((line) => line.section).filter(Boolean))];
  if (sections.length) {
    return sections.slice(0, 5).join(" | ");
  }
  return group.map((line) => line.label).slice(0, 4).join(" | ");
}

function escapeHtml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

function titleCase(value) {
  return value
    .split(" ")
    .filter(Boolean)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1).toLowerCase())
    .join(" ");
}

function localIsoDate(date) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

// Échéancier BTP courant ; chaque entreprise règle le sien dans Administration › Entreprise.
const STANDARD_INVOICE_SCHEDULE = [
  { label: "Acompte", percent: 30 }, { label: "Situation 1", percent: 30 },
  { label: "Situation 2", percent: 30 }, { label: "Solde réception", percent: 10 },
];

function companyInvoiceSchedule() {
  const steps = globalThis.NovaCompany?.billing?.invoiceSchedule;
  return Array.isArray(steps) && steps.length ? steps : STANDARD_INVOICE_SCHEDULE;
}

function defaultInvoiceSchedule(startDate, endDate, steps = companyInvoiceSchedule()) {
  const start = new Date(`${startDate || localIsoDate(today)}T12:00:00Z`);
  const suppliedEnd = new Date(`${endDate}T12:00:00Z`);
  const end = Number.isFinite(suppliedEnd.getTime()) && suppliedEnd >= start ? suppliedEnd : new Date(start.getTime() + 60 * 86400000);
  const spread = Math.max(steps.length - 1, 1);
  return steps.map(({ label, percent }, index) => ({
    id: crypto.randomUUID(), label,
    action: `Facture ${String(percent).replace(".", ",")}% à envoyer`, percent: Number(percent),
    date: new Date(start.getTime() + (end - start) * index / spread).toISOString().slice(0, 10), status: "pending",
  }));
}

function addQuoteAdjustment(project, { type, label, unit, amount }) {
  const value = Number(amount);
  if (!Number.isFinite(value) || value <= 0 || (unit === "percent" && value > 100)) throw new Error("Saisissez un montant positif ou un pourcentage entre 0 et 100.");
  const base = projectSale(project);
  if (unit === "percent" && base <= 0) throw new Error("Le total HT doit être positif pour appliquer un pourcentage.");
  const reduction = roundCurrency(unit === "percent" ? base * value / 100 : value);
  const name = type === "lesswork" ? "Moins-value" : "Remise commerciale";
  project.lots.push({ id: crypto.randomUUID(), name, source: `${label || name}${unit === "percent" ? ` · ${value}% de ${money(base)} HT` : ""}`,
    sale: -reduction, material: 0, labor: 0, commercial: 0, commercialRate: 0, other: 0, planned: 0, progress: 0,
    adjustmentType: type, adjustmentBase: base, adjustmentRate: unit === "percent" ? value : null,
    laborType: "employee", subcontractorId: "" });
}

function subcontractorPaymentSummary(project, subcontractorId, total) {
  const payments = (project.subcontractorPayments || []).filter((payment) => payment.subcontractorId === subcontractorId);
  const paid = roundCurrency(payments.reduce((sum, payment) => sum + Number(payment.amount || 0), 0));
  return { payments, paid, remaining: roundCurrency(total - paid), percent: total > 0 ? paid / total * 100 : 0 };
}

function renderSubcontractorPayments(subcontractor, invoiceProjects) {
  return invoiceProjects.map((invoiceProject) => {
    const project = state.projects.find((item) => item.id === invoiceProject.projectId);
    const summary = subcontractorPaymentSummary(project, subcontractor.id, invoiceProject.totalSubcontractor);
    return `<section class="subcontractor-payment-panel">
      <h4>Règlements · ${escapeHtml(project.name)}</h4>
      <p>Payé : <strong>${money(summary.paid)}</strong> / ${money(invoiceProject.totalSubcontractor)} HT · ${percentFormatter.format(summary.percent)} %</p>
      <p>${summary.remaining < 0 ? "Trop-perçu" : "Reste à payer"} : <strong>${money(Math.abs(summary.remaining))}</strong></p>
      ${summary.payments.map((payment) => `<div class="payment-history"><span>${escapeHtml(payment.date)} · ${escapeHtml(payment.label || "Règlement")} · ${money(payment.amount)}</span><button type="button" class="upload-button compact" data-delete-st-payment="${payment.id}" data-project-id="${project.id}">Retirer</button></div>`).join("")}
      <form class="st-payment-form" data-st-payment-form data-project-id="${project.id}" data-subcontractor-id="${subcontractor.id}">
        <label>Montant payé HT<input name="amount" type="number" min="0.01" step="0.01" required /></label>
        <label>Date<input name="date" type="date" value="${localIsoDate(today)}" required /></label>
        <label>Référence<input name="label" placeholder="Virement, facture…" /></label>
        <button class="primary-button compact" type="submit">Ajouter un règlement</button>
      </form>
    </section>`;
  }).join("");
}

function bindClientFeedbackEvents() {
  document.querySelector("#amendmentPdfInput").addEventListener("change", (event) => handlePdfChoice(event.target.files[0], "amendment"));
  document.querySelector("#supplySort").addEventListener("change", renderOrders);
  document.querySelector("#adjustmentForm").addEventListener("submit", (event) => {
    event.preventDefault();
    try {
      addQuoteAdjustment(activeProject(), Object.fromEntries(new FormData(event.target)));
      event.target.reset(); saveState(); renderAll();
    } catch (error) { alert(error.message); }
  });
  document.body.addEventListener("submit", (event) => {
    if (!event.target.matches("[data-st-payment-form]")) return;
    event.preventDefault();
    const form = event.target;
    const project = state.projects.find((item) => item.id === form.dataset.projectId);
    const data = new FormData(form);
    const amount = Number(data.get("amount"));
    if (!project || !Number.isFinite(amount) || amount <= 0 || !data.get("date")) return;
    project.subcontractorPayments = [...(project.subcontractorPayments || []), { id: crypto.randomUUID(),
      subcontractorId: form.dataset.subcontractorId, amount: roundCurrency(amount), date: data.get("date"), label: data.get("label") }];
    saveState(); renderSubcontractors();
  });
  document.body.addEventListener("change", (event) => {
    const input = event.target;
    if (input.matches("[data-payment-id]")) renderProjectPaymentSchedule();
    if (input.matches("[data-confirm-import-total]") && state.pendingImport) {
      state.pendingImport.confirmedTotal = input.checked; saveState();
    }
    if (input.matches("[data-import-edit]")) {
      const line = state.pendingImport?.lines[Number(input.dataset.importIndex)];
      if (!line) return;
      if (input.dataset.importEdit === "amount" && (!input.value.trim() || !Number.isFinite(Number(input.value)))) { alert("Montant invalide."); renderPdf(); return; }
      line[input.dataset.importEdit] = input.dataset.importEdit === "amount" ? Number(input.value) : input.value;
      state.pendingImport.confirmedTotal = false;
      const row = input.closest(".extract-row");
      const fixed = row?.classList.contains("needs-fix") && !importLineProblem(line);
      if (fixed) {
        row.classList.remove("needs-fix");
        row.querySelector(".import-fix-note")?.remove();
        row.querySelector('[aria-invalid="true"]')?.removeAttribute("aria-invalid");
      }
      saveState(); renderImportReview();
    }
  });
  document.body.addEventListener("click", (event) => {
    if (event.target.closest("[data-apply-client-schedule]")) {
      const project = activeProject();
      if ((project.invoices || []).some((invoice) => invoice.status === "done")) {
        alert("Des factures ont déjà été envoyées. Modifiez les échéances restantes individuellement pour conserver l’historique."); return;
      }
      project.invoiceScheduleHistory = [...(project.invoiceScheduleHistory || []), structuredClone(project.invoices || [])];
      project.invoices = defaultInvoiceSchedule(project.startDate, project.endDate);
      saveState(); renderAll(); return;
    }
    const paymentButton = event.target.closest("[data-delete-st-payment]");
    if (paymentButton) {
      const project = state.projects.find((item) => item.id === paymentButton.dataset.projectId);
      if (!project || !confirm("Retirer ce règlement du suivi ?")) return;
      project.subcontractorPayments = (project.subcontractorPayments || []).filter((payment) => payment.id !== paymentButton.dataset.deleteStPayment);
      saveState(); renderSubcontractors(); return;
    }
    const gotoLine = event.target.closest("[data-goto-import-line]");
    if (gotoLine) {
      if (!goToImportLine(Number(gotoLine.dataset.gotoImportLine)) && searchTerm()) alert("La recherche en cours masque cette ligne : videz le champ de recherche.");
      return;
    }
    if (event.target.closest("[data-add-import-line]") && state.pendingImport) {
      state.pendingImport.lines.push({ label: "Ligne à compléter", lot: "À classer", amount: 0 });
      state.pendingImport.confirmedTotal = false;
      saveState(); renderPdf(); return;
    }
    const remove = event.target.closest("[data-remove-import-line]");
    if (remove && state.pendingImport) {
      state.pendingImport.lines.splice(Number(remove.dataset.removeImportLine), 1);
      state.pendingImport.confirmedTotal = false;
      saveState(); renderPdf();
    }
  });
}

// Portefeuille (cahier des charges § 3.1 et § 3.2) : tous les chantiers en cours sur un écran, avec des
// statuts qui disent quoi faire. La conformité des sous-traitants vient de leur fiche unique (module ST).
let stCompliance = null;
async function loadStCompliance() {
  try {
    const response = await fetch("/api/st", { credentials: "same-origin", cache: "no-store" });
    if (!response.ok) return;
    const { subcontractors } = await response.json();
    stCompliance = new Map((subcontractors || []).filter((st) => st.legacyId).map((st) => [st.legacyId, st]));
    renderPortfolio();
  } catch {
    // Statuts sous-traitants facultatifs (hors ligne ou droit de lecture absent).
  }
}

// Contrats ST pas encore signés des deux côtés (module devis) : affichés sur la ligne du chantier.
let stContractsToSign = null;
async function loadStContracts() {
  try {
    const response = await fetch("/api/contracts/to-sign", { credentials: "same-origin", cache: "no-store" });
    if (!response.ok) return;
    const { contracts } = await response.json();
    stContractsToSign = new Map();
    (contracts || []).forEach((contract) => {
      if (!contract.projectId) return;
      if (!stContractsToSign.has(contract.projectId)) stContractsToSign.set(contract.projectId, []);
      stContractsToSign.get(contract.projectId).push(contract);
    });
    renderPortfolio();
  } catch {
    // Facultatif : module devis absent ou droit de lecture des contrats manquant.
  }
}

// Accueil (cahier Nova Prod : colonnes retard et prochaine facture) : lots en retard sur le planning et PV de
// réception signé, par chantier. Relu au plus une fois par minute ; absent sans le droit de lire le terrain.
const pilotage = { at: 0, pending: false, byProject: null };
function loadPilotage() {
  if (pilotage.pending || !SERVER_STORAGE_ENABLED) return;
  pilotage.pending = true;
  pilotage.at = Date.now();
  fetch("/api/planning/pilotage", { credentials: "same-origin", cache: "no-store" })
    .then((response) => (response.ok ? response.json() : null))
    .catch(() => null)
    .then((data) => {
      pilotage.pending = false;
      if (!data) return;
      pilotage.byProject = new Map((data.projects || []).map((row) => [row.projectId, row]));
      renderPortfolio();
    });
}

const shortDay = (iso) => (iso ? `${iso.slice(8, 10)}/${iso.slice(5, 7)}` : "");

// Échéancier du chantier lu avec la règle de Paiements (lib/billing-steps.js) : acompte à sa date,
// situations au palier d'avancement, solde au PV de réception signé. Rien à facturer sur un devis non signé.
function projectBilling(project) {
  const unsigned = project.status === "Devis" || projectSale(project) <= 0;
  if (unsigned || !window.NovaBilling) return { unsigned, steps: [] };
  const steps = window.NovaBilling.classify(project.invoices || [], {
    progress: projectProgress(project),
    receivedOn: pilotage.byProject?.get(project.id)?.receivedOn || null,
    today: localIsoDate(today),
    warningDays: Number(state.settings.invoiceWarningDays || 0),
  });
  return { unsigned, steps };
}

function billingReason(step, project) {
  if (step.trigger === "progress") return `palier ${percentFormatter.format(step.threshold)} % atteint`;
  if (step.trigger === "reception") {
    const receivedOn = pilotage.byProject?.get(project.id)?.receivedOn;
    return receivedOn ? `PV de réception signé le ${shortDay(receivedOn)}` : "PV de réception signé";
  }
  return "aujourd'hui";
}

function projectActions(project) {
  const actions = [];
  const { steps } = projectBilling(project);
  const name = (step) => `${step.label} (${percentFormatter.format(step.percent)} %)`;
  const late = steps.filter((step) => step.state === "late");
  const toSend = steps.filter((step) => step.state === "to_send");
  const soon = steps.filter((step) => step.state === "soon");
  if (late.length) actions.push({ tone: "red", label: late.length > 1 ? `${late.length} factures en retard` : "Facture en retard", detail: late.map((step) => `${name(step)} : ${step.daysLate} j de retard`).join(" · ") });
  if (toSend.length) actions.push({ tone: "red", label: toSend.length > 1 ? `${toSend.length} factures à envoyer` : "Facture à envoyer", detail: toSend.map((step) => `${name(step)} : ${billingReason(step, project)}`).join(" · ") });
  if (soon.length) actions.push({ tone: "yellow", label: soon.length > 1 ? `${soon.length} factures à préparer` : "Facture à préparer", detail: soon.map((step) => `${name(step)} : dans ${step.dueIn} j`).join(" · ") });
  // Date de l'échéance dépassée sans que le palier soit atteint : ce n'est pas un retard de facturation, mais
  // l'avancement (ou la réception) n'est sans doute pas à jour. C'est lui qui déclenche la facture.
  const next = window.NovaBilling?.nextStep(steps);
  if (next && next.state === "waiting" && next.overdueDays > 0) {
    if (next.trigger === "progress") actions.push({ tone: "yellow", label: "Avancement à vérifier", detail: `${name(next)} prévue le ${shortDay(next.date)} au palier ${percentFormatter.format(next.threshold)} % ; avancement saisi : ${percentFormatter.format(projectProgress(project))} %` });
    else if (next.trigger === "reception") actions.push({ tone: "yellow", label: "Réception à prévoir", detail: `${name(next)} prévu le ${shortDay(next.date)} ; PV de réception pas encore signé` });
  }
  const missingCosts = project.lots.filter((lot) => lotProgress(lot) > 0 && Number(lot.material || 0) + Number(lot.labor || 0) + Number(lot.other || 0) === 0);
  if (missingCosts.length) actions.push({ tone: "yellow", label: "Coûts à saisir", detail: missingCosts.map((lot) => lot.name).join(", ") });
  if (stCompliance) {
    const blocked = [...new Set(project.lots.map((lot) => lot.subcontractorId).filter(Boolean))]
      .map((id) => stCompliance.get(id))
      .filter((st) => st && st.compliance && !st.compliance.ok);
    if (blocked.length) {
      const expired = blocked.some((st) => (st.compliance.issues || []).some((issue) => issue.level === "expired"));
      actions.push({ tone: "red", label: expired ? "Docs ST expirés" : "Docs ST manquants", detail: blocked.map((st) => `${st.name} : ${(st.compliance.issues || []).map((issue) => issue.message).join(", ")}`).join(" · ") });
    }
  }
  const pendingContracts = stContractsToSign?.get(project.id) || [];
  if (pendingContracts.length) {
    const countersign = pendingContracts.some((contract) => contract.statusLabel === "à contresigner");
    actions.push({
      tone: "yellow",
      label: pendingContracts.length > 1 ? `${pendingContracts.length} contrats ST à signer` : countersign ? "Contrat ST à contresigner" : "Contrat ST à signer",
      detail: pendingContracts.map((contract) => `${contract.number} ${contract.subcontractorName} : ${contract.statusLabel}`).join(" · "),
    });
  }
  const sale = projectSale(project);
  const real = projectReal(project);
  if (sale > 0 && real > 0 && marginRate(sale, real) < Number(state.settings.redThreshold)) actions.push({ tone: "red", label: "Marge sous le seuil", detail: `${percentFormatter.format(marginRate(sale, real))} %` });
  return actions;
}

// Colonne « Prochaine facture » : première échéance pas encore envoyée, son montant HT et ce qui la déclenche.
function nextInvoiceCell(project) {
  const billing = projectBilling(project);
  if (billing.unsigned) return '<small>Devis non signé</small>';
  if (!billing.steps.length) return "<small>Pas d'échéancier</small>";
  const step = window.NovaBilling.nextStep(billing.steps);
  if (!step) return '<span class="todo-chip ok">Tout facturé</span>';
  const amount = money((projectSale(project) * step.percent) / 100);
  let tone = "";
  let when;
  if (step.state === "late") { tone = "red"; when = `en retard de ${step.daysLate} j`; }
  else if (step.state === "to_send") { tone = "red"; when = `à envoyer : ${billingReason(step, project)}`; }
  else if (step.state === "soon") { tone = "yellow"; when = step.dueIn === 0 ? "à envoyer aujourd'hui" : `à envoyer dans ${step.dueIn} j`; }
  else if (step.trigger === "progress") when = `au palier ${percentFormatter.format(step.threshold)} % (avancement ${percentFormatter.format(projectProgress(project))} %)`;
  else if (step.trigger === "reception") when = "à la réception (PV signé)";
  else when = step.date ? `le ${shortDay(step.date)}` : "date à fixer";
  // Date indicative dépassée sans que le palier soit atteint : rappelée, sans alerte.
  const overdue = step.overdueDays ? ` · prévue le ${shortDay(step.date)}` : "";
  return `<span class="next-invoice"><strong>${escapeHtml(step.label)} · ${amount}</strong><small class="${tone}">${escapeHtml(when + overdue)}</small></span>`;
}

// Colonne « Retard » : lots dont la fin prévue au planning est passée sans être terminés.
function delayCell(project, progress) {
  const info = pilotage.byProject?.get(project.id);
  if (info?.receivedOn) return `<span class="delay-cell"><span class="todo-chip ok">Réceptionné</span><small>PV du ${escapeHtml(shortDay(info.receivedOn))}</small></span>`;
  if (!info || !info.lots || progress >= 100) return '<small>—</small>';
  if (info.lateDays > 0) {
    const first = info.late[0];
    const more = info.late.length > 1 ? ` et ${info.late.length - 1} autre${info.late.length > 2 ? "s" : ""}` : "";
    const detail = info.late.map((lot) => `${lot.lotName} : fin prévue le ${shortDay(lot.endsOn)}, ${percentFormatter.format(lot.progress)} %${lot.subcontractor ? ` (${lot.subcontractor})` : ""}`).join(" · ");
    return `<span class="delay-cell" title="${escapeHtml(detail)}"><span class="todo-chip red">${info.lateDays} j</span><small>${escapeHtml(first.lotName + more)}</small></span>`;
  }
  if (!info.scheduled) return '<a class="delay-unplanned" href="/planning.html">Pas planifié</a>';
  const partial = info.scheduled < info.lots ? ` · ${info.scheduled}/${info.lots} lots` : "";
  return `<span class="delay-cell"><span class="todo-chip ok">À l'heure</span><small>fin ${escapeHtml(shortDay(info.plannedEnd) + partial)}</small></span>`;
}

function renderPortfolio() {
  const body = document.querySelector("#portfolioBody");
  if (!body) return;
  if (Date.now() - pilotage.at > 60000) loadPilotage();
  const rows = state.projects
    .filter((project) => !project.archived)
    .map((project) => ({ project, actions: projectActions(project), sale: projectSale(project), real: projectReal(project), progress: projectProgress(project) }))
    .sort((a, b) => b.actions.filter((x) => x.tone === "red").length - a.actions.filter((x) => x.tone === "red").length || b.actions.length - a.actions.length || String(a.project.name).localeCompare(String(b.project.name), "fr"));
  const totalSale = rows.reduce((sum, row) => sum + row.sale, 0);
  const todo = rows.filter((row) => row.actions.length).length;
  document.querySelector("#portfolioTotals").textContent = `${rows.length} chantier(s) en cours · ${money(totalSale)} HT · ${todo} avec une action à faire`;
  body.innerHTML = rows.length
    ? rows
        .map(({ project, actions, sale, real, progress }) => {
          const rate = sale > 0 && real > 0 ? marginRate(sale, real) : null;
          const tone = rate === null ? "neutral" : statusFromMargin(rate);
          return `<tr class="${project.id === state.activeProjectId ? "is-active" : ""}">
            <td><button type="button" class="portfolio-open" data-select-project="${escapeHtml(project.id)}"><strong>${escapeHtml(project.name)}</strong><small>${escapeHtml(project.client || "")}</small></button></td>
            <td><span class="portfolio-progress"><i style="--progress:${Math.round(progress)}%"></i></span><small>${percentFormatter.format(progress)} %</small></td>
            <td>${delayCell(project, progress)}</td>
            <td>${nextInvoiceCell(project)}</td>
            <td class="num">${money(sale)}</td>
            <td class="num"><span class="margin-chip ${tone}">${rate === null ? "À saisir" : `${percentFormatter.format(rate)} %`}</span></td>
            <td><div class="todo-chips">${actions.length ? actions.map((action) => `<span class="todo-chip ${action.tone}" title="${escapeHtml(action.detail)}">${escapeHtml(action.label)}</span>`).join("") : '<span class="todo-chip ok">À jour</span>'}</div></td>
          </tr>`;
        })
        .join("")
    : '<tr><td colspan="7" class="portfolio-empty">Aucun chantier en cours.</td></tr>';
}

// Accueil : carte « Terrain · Nova Prod » (ce qui attend le chargé de projet, activité de la semaine).
// Lue au plus une fois par minute ; cachée si la personne n'a pas accès au terrain.
const terrainSummary = { at: 0, data: null, pending: false };

function renderTerrainCard() {
  const box = document.querySelector("#terrainCard");
  if (!box || !SERVER_STORAGE_ENABLED || state.activeView !== "dashboard") return;
  if (Date.now() - terrainSummary.at > 60000 && !terrainSummary.pending) {
    terrainSummary.pending = true;
    fetch("/api/terrain/a-traiter", { credentials: "same-origin", cache: "no-store" })
      .then((response) => (response.ok ? response.json() : null))
      .catch(() => null)
      .then((data) => {
        Object.assign(terrainSummary, { at: Date.now(), data, pending: false });
        drawTerrainCard(box);
      });
  }
  drawTerrainCard(box);
}

function drawTerrainCard(box) {
  const data = terrainSummary.data;
  box.hidden = !data;
  if (!data) return;
  const plural = (n, one, many) => `${n} ${n > 1 ? many : one}`;
  const detail = (item) => [
    item.claims ? plural(item.claims, "avancement à valider", "avancements à valider") : "",
    item.declared ? plural(item.declared, "réserve levée à vérifier", "réserves levées à vérifier") : "",
    item.toQualify ? plural(item.toQualify, "désordre à qualifier", "désordres à qualifier") : "",
  ].filter(Boolean).join(" · ");
  const tabOf = (item) => (item.claims ? "" : "/reception");
  const todo = data.items.slice(0, 4).map((item) => `
    <a class="terrain-todo" href="/terrain.html#chantier/${encodeURIComponent(item.id)}${tabOf(item)}">
      <strong>${escapeHtml(item.name)}</strong><span>${escapeHtml(detail(item))}</span>
    </a>`).join("");
  const more = data.items.length > 4 ? `<p class="terrain-more">et ${plural(data.items.length - 4, "autre chantier", "autres chantiers")}</p>` : "";
  box.innerHTML = `
    <div class="terrain-card-head">
      <div>
        <p class="eyebrow">Terrain · Nova Prod</p>
        <h3 id="terrainCardTitle">Ce qui se passe sur les chantiers</h3>
        <p class="terrain-card-sub">Avancement, photos, visites, réception et accès ST et client, depuis le téléphone du chargé de projet.</p>
      </div>
      <a class="terrain-open" href="/terrain.html">Ouvrir le terrain</a>
    </div>
    <div class="terrain-stats">
      <p class="${data.total ? "is-hot" : ""}"><strong>${data.total}</strong><span>à traiter</span></p>
      <p><strong>${data.week.progress}</strong><span>avancement${data.week.progress > 1 ? "s" : ""} mis à jour · 7 jours</span></p>
      <p><strong>${data.week.photos}</strong><span>photo${data.week.photos > 1 ? "s" : ""} · 7 jours</span></p>
    </div>
    ${todo ? `<div class="terrain-todos">${todo}${more}</div>` : `<p class="terrain-calm">Rien n'attend de validation sur le terrain.</p>`}`;
}

function renderAll() {
  renderNavigation();
  renderTerrainCard();
  renderPortfolio();
  renderSettingsControls();
  renderProjectHeader();
  renderSummary();
  renderTimeline();
  renderRecommendations();
  renderLots();
  renderProjects();
  renderPdf();
  renderBilling();
  renderOrders();
  renderProjectDocuments();
  renderPendingProjectDocuments();
  renderCalendar();
  renderLibrary();
  renderSuppliers();
  renderSubcontractors();
}

async function initApp() {
  state = loadState();
  bindEvents();
  await window.NovaSession?.load();
  await hydrateStateFromServer();
  restoreLocalUi();
  renderAll();
  loadStCompliance();
  loadStContracts();
}

initApp();
