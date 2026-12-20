"use strict";

// Devis et factures des sous-traitants (retour HSM du 17/12, Hans). Deux écrans :
//   - tous les chantiers : ce qui attend le bon à payer du patron, ce qui reste à payer, puis la liste des chantiers ;
//   - un chantier : onglet « Devis ST » (devis de chaque ST comparé au Prix ST max, échéancier) et onglet
//     « Factures ST » (factures et demandes de paiement au fur et à mesure, écart avec l'échéance prévue).
// Interface construite avec textContent (jamais de HTML venu des données).

(() => {
  const root = document.querySelector("#facturesSt");
  const MAX_FILE = 25 * 1024 * 1024;

  function h(tag, attrs = {}, children = []) {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(attrs || {})) {
      if (value === null || value === undefined || value === false) continue;
      if (key === "text") node.textContent = value;
      else if (key === "class") node.className = value;
      else if (key.startsWith("on") && typeof value === "function") node.addEventListener(key.slice(2), value);
      else node.setAttribute(key, value === true ? "" : value);
    }
    for (const child of [children].flat(5)) {
      if (child === null || child === undefined || child === false) continue;
      node.append(child instanceof Node ? child : document.createTextNode(String(child)));
    }
    return node;
  }
  const fill = (node, ...children) => (node.replaceChildren(), children.flat(5).forEach((child) => child && node.append(child)), node);
  const money = (value) => new Intl.NumberFormat("fr-FR", { style: "currency", currency: "EUR" }).format(Number(value) || 0);
  const signed = (value) => `${value > 0 ? "+" : value < 0 ? "−" : ""}${money(Math.abs(value))}`;
  const pct = (value) => `${String(value).replace(".", ",")} %`;
  const frDate = (iso) => (iso ? new Date(`${iso}T12:00:00Z`).toLocaleDateString("fr-FR", { day: "2-digit", month: "2-digit", year: "numeric", timeZone: "UTC" }) : "—");
  const parisToday = () => new Date().toLocaleDateString("sv-SE", { timeZone: "Europe/Paris" });
  const parseAmount = (value) => Number(String(value || "").replace(/[\s  €]/g, "").replace(",", "."));

  async function api(path, { method = "GET", body } = {}) {
    const response = await fetch(path, {
      method, credentials: "same-origin", cache: "no-store",
      headers: body ? { "Content-Type": "application/json" } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    });
    if (response.status === 401) {
      window.location.replace("/login.html");
      throw new Error("Session expirée.");
    }
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || "Service indisponible pour le moment.");
    return data;
  }

  let toastTimer = null;
  function toast(message, tone = "ok") {
    const node = document.querySelector(".tr-toast");
    node.textContent = message;
    node.dataset.tone = tone;
    node.classList.add("show");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => node.classList.remove("show"), 3600);
  }

  // Feuille de saisie (mêmes styles que le terrain).
  function sheet({ title, intro, body, submitLabel, onSubmit, wide = false }) {
    const previous = document.activeElement;
    const error = h("p", { class: "tr-sheet-error", role: "alert" });
    const submit = h("button", { class: "tr-btn primary", type: "submit", text: submitLabel });
    const close = () => {
      overlay.classList.remove("open");
      setTimeout(() => overlay.remove(), 220);
      document.removeEventListener("keydown", onKey);
      previous?.focus?.();
    };
    const onKey = (event) => event.key === "Escape" && close();
    const form = h("form", { class: `tr-sheet fs-sheet ${wide ? "wide" : ""}`, role: "dialog", "aria-modal": "true", "aria-label": title, novalidate: true }, [
      h("div", { class: "tr-sheet-grip", "aria-hidden": "true" }),
      h("h2", { text: title }),
      intro ? h("p", { class: "tr-sheet-intro", text: intro }) : null,
      body,
      error,
      h("div", { class: "tr-sheet-actions" }, [h("button", { class: "tr-btn ghost", type: "button", text: "Annuler", onclick: close }), submit]),
    ]);
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      error.textContent = "";
      submit.disabled = true;
      const label = submit.textContent;
      submit.textContent = "Enregistrement…";
      try {
        await onSubmit();
        close();
      } catch (failure) {
        error.textContent = failure.message;
      } finally {
        submit.disabled = false;
        submit.textContent = label;
      }
    });
    const overlay = h("div", { class: "tr-overlay", onclick: (event) => event.target === overlay && close() }, form);
    document.body.append(overlay);
    document.addEventListener("keydown", onKey);
    void overlay.offsetHeight;
    overlay.classList.add("open");
    form.querySelector("input, select, textarea")?.focus({ preventScroll: true });
    return { close };
  }

  const field = (label, control, hint) => h("label", { class: "tr-field" }, [label, control, hint ? h("span", { class: "tr-field-hint", text: hint }) : null]);

  // Pièce jointe (PDF ou photo de la facture) lue en data URL.
  function fileField(label) {
    const input = h("input", { type: "file", accept: "application/pdf,image/*" });
    return {
      node: field(label, input, "PDF ou photo, 25 Mo au plus."),
      async read() {
        const file = input.files?.[0];
        if (!file) return null;
        if (file.size > MAX_FILE) throw new Error("Fichier trop lourd (25 Mo au plus).");
        const dataUrl = await new Promise((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(reader.result);
          reader.onerror = () => reject(new Error("Lecture du fichier impossible."));
          reader.readAsDataURL(file);
        });
        return { name: file.name, type: file.type, dataUrl };
      },
    };
  }

  function amountInput(value = "") {
    return h("input", { type: "text", inputmode: "decimal", autocomplete: "off", placeholder: "0,00", value: value === "" ? "" : String(value).replace(".", ",") });
  }

  // ---------- Adresse ----------
  function readHash() {
    const match = location.hash.match(/^#chantier\/([^/]+)(?:\/(devis|factures))?$/);
    return match ? { projectId: decodeURIComponent(match[1]), tab: match[2] || "devis" } : { projectId: null };
  }
  const chantierHash = (id, tab = "devis") => `#chantier/${encodeURIComponent(id)}${tab === "factures" ? "/factures" : ""}`;

  let current = null; // vue du chantier affiché

  async function route() {
    const { projectId, tab } = readHash();
    try {
      if (projectId) {
        current = await api(`/api/factures-st/chantiers/${encodeURIComponent(projectId)}`);
        renderProject(current, tab);
      } else {
        current = null;
        renderOverview(await api("/api/factures-st"));
      }
    } catch (error) {
      fill(root, h("p", { class: "tr-empty", text: error.message }), projectId ? h("a", { class: "tr-back", href: "#", text: "‹ Tous les chantiers" }) : null);
    }
  }

  // ---------- Statuts ----------
  const STATUS = {
    received: { label: "À valider", tone: "wait" },
    approved: { label: "Bon à payer", tone: "go" },
    paid: { label: "Payée", tone: "done" },
    cancelled: { label: "Annulée", tone: "off" },
  };
  const statusChip = (invoice) => h("span", { class: `fs-status ${STATUS[invoice.status].tone} ${invoice.late ? "late" : ""}`, text: invoice.late ? `${STATUS[invoice.status].label} · en retard` : STATUS[invoice.status].label });

  function invoiceActions(invoice, rights, projectId) {
    if (invoice.status === "cancelled" || invoice.status === "paid") return [];
    const actions = [];
    if (rights.canApprove && invoice.status === "received") {
      actions.push(h("button", { class: "fs-act primary", type: "button", text: "Bon à payer", onclick: (event) => act(event.currentTarget, `/api/factures-st/factures/${invoice.id}/valider`, {}, "Bon à payer donné.") }));
    }
    if (rights.canPay && (invoice.status === "approved" || rights.canApprove)) {
      actions.push(h("button", { class: "fs-act", type: "button", text: "Noter payée", onclick: () => paySheet(invoice) }));
    }
    if (rights.canWrite && projectId) actions.push(h("button", { class: "fs-act quiet", type: "button", text: "Annuler", onclick: () => cancelSheet(invoice) }));
    return actions;
  }

  async function act(button, path, body, message) {
    button.disabled = true;
    try {
      await api(path, { method: "POST", body });
      toast(message);
      await route();
    } catch (error) {
      toast(error.message, "error");
      button.disabled = false;
    }
  }

  // ---------- Tous les chantiers ----------
  function figure(label, value, note, tone = "") {
    return h("div", { class: `fs-figure ${tone}` }, [h("span", { text: label }), h("strong", { text: value }), note ? h("small", { text: note }) : null]);
  }

  function renderOverview(data) {
    const search = h("input", { class: "tr-search fs-search", type: "search", placeholder: "Rechercher un chantier…", "aria-label": "Rechercher un chantier" });
    const list = h("div", { class: "fs-projects" });
    const drawList = () => {
      const query = search.value.trim().toLowerCase();
      const items = data.projects.filter((project) => !query || `${project.name} ${project.client} ${project.address}`.toLowerCase().includes(query));
      fill(list, items.length ? items.map(projectCard) : h("p", { class: "tr-empty", text: "Aucun chantier ne correspond." }));
    };
    search.addEventListener("input", drawList);
    drawList();
    fill(root,
      h("header", { class: "tr-hero fs-hero" }, [
        h("p", { class: "tr-eyebrow", text: "Sous-traitants" }),
        h("h1", { class: "tr-title" }, ["Devis et", h("br"), "factures ST"]),
        h("p", { class: "tr-hero-sub", text: "Le devis de chaque sous-traitant, ses factures au fur et à mesure, ce qui est payé et ce qui reste à payer. Montants HT." }),
      ]),
      h("section", { class: "fs-figures", "aria-label": "Totaux" }, [
        figure("À valider par le patron", String(data.totals.awaiting), data.totals.awaiting ? "facture(s) en attente du bon à payer" : "rien en attente", data.totals.awaiting ? "wait" : ""),
        figure("Bon à payer, pas encore payé", money(data.totals.approved), data.totals.late ? `${data.totals.late} en retard` : "", data.totals.late ? "late" : ""),
        figure("Facturé par les ST", money(data.totals.invoiced), `sur ${money(data.totals.quoted)} de devis`),
        figure("Déjà payé", money(data.totals.paid), `reste ${money(data.totals.toPay)}`),
      ]),
      queueBlock(data),
      h("h2", { class: "fs-h2", text: "Chantiers" }),
      search,
      list,
    );
  }

  function queueBlock(data) {
    if (!data.queue.length) return h("p", { class: "fs-clear", text: data.totals.invoiced > 0 ? "Aucune facture de sous-traitant en attente : tout ce qui a été saisi est payé." : "Aucune facture de sous-traitant saisie pour l'instant." });
    return h("section", { class: "fs-queue" }, [
      h("h2", { class: "fs-h2", text: `À traiter (${data.queue.length})` }),
      h("ul", { class: "fs-rows" }, data.queue.map((invoice) => h("li", { class: "fs-row" }, [
        h("div", { class: "fs-row-main" }, [
          h("strong", { text: invoice.subcontractorName }),
          h("span", {}, [h("a", { href: chantierHash(invoice.projectId, "factures"), text: invoice.projectName }), ` · ${invoice.kindLabel}${invoice.ref ? ` n° ${invoice.ref}` : ""} du ${frDate(invoice.invoiceOn)} · à payer avant le ${frDate(invoice.dueOn)}`]),
        ]),
        h("strong", { class: "fs-row-amount", text: money(invoice.amount) }),
        statusChip(invoice),
        h("div", { class: "fs-row-actions" }, [
          invoice.fileUrl ? h("a", { class: "fs-act quiet", href: invoice.fileUrl, target: "_blank", rel: "noopener", text: "PDF" }) : null,
          ...invoiceActions(invoice, data, null),
        ]),
      ]))),
    ]);
  }

  function projectCard(project) {
    const t = project.totals;
    const started = t.quotes + t.invoices > 0;
    return h("a", { class: "tr-card fs-card", href: chantierHash(project.id, t.awaiting ? "factures" : "devis") }, [
      h("div", { class: "tr-card-top" }, [
        h("div", { class: "tr-card-names" }, [h("strong", { text: project.name }), h("span", { text: [project.client, project.address].filter(Boolean).join(" · ") || "—" })]),
        t.awaiting ? h("span", { class: "fs-status wait", text: `${t.awaiting} à valider` }) : null,
        project.archived ? h("span", { class: "tr-chip", text: "Archivé" }) : null,
      ]),
      started
        ? h("div", { class: "fs-card-figures" }, [
          h("span", {}, ["Devis ST ", h("b", { text: money(t.quoted) })]),
          h("span", {}, ["Facturé ", h("b", { text: money(t.invoiced) })]),
          h("span", {}, ["Payé ", h("b", { text: money(t.paid) })]),
          h("span", { class: t.toPay > 0 ? "due" : "" }, ["Reste à payer ", h("b", { text: money(t.toPay) })]),
        ])
        : h("p", { class: "fs-card-empty", text: project.stOnLots ? `${project.stOnLots} sous-traitant${project.stOnLots > 1 ? "s" : ""} sur les lots · aucun devis saisi` : "Aucun devis ni facture de sous-traitant" }),
    ]);
  }

  // ---------- Un chantier ----------
  function renderProject(data, tab) {
    const t = data.totals;
    const tabs = h("nav", { class: "tr-tabs fs-tabs", "aria-label": "Devis ou factures" }, [
      h("a", { href: chantierHash(data.project.id, "devis"), class: tab === "devis" ? "active" : "", "aria-current": tab === "devis" ? "page" : null }, ["Devis ST", h("span", { text: String(t.quotes) })]),
      h("a", { href: chantierHash(data.project.id, "factures"), class: tab === "factures" ? "active" : "", "aria-current": tab === "factures" ? "page" : null }, ["Factures ST", h("span", { text: String(t.invoices) })]),
    ]);
    fill(root,
      h("header", { class: "fs-head" }, [
        h("a", { class: "tr-back", href: "#", text: "‹ Tous les chantiers" }),
        h("p", { class: "tr-eyebrow", text: "Devis et factures ST" }),
        h("h1", { class: "tr-title small", text: data.project.name }),
        h("p", { class: "tr-hero-sub", text: [data.project.client, data.project.address].filter(Boolean).join(" · ") }),
      ]),
      h("section", { class: "fs-figures", "aria-label": "Totaux du chantier" }, [
        figure("Devis des ST", money(t.quoted), `${t.quotes} devis`),
        figure("Facturé", money(t.invoiced), `reste à facturer ${money(t.toInvoice)}`),
        figure("Payé", money(t.paid), ""),
        figure("Reste à payer", money(t.toPay), t.awaiting ? `${t.awaiting} à valider par le patron` : t.late ? `${t.late} en retard` : "", t.awaiting ? "wait" : t.late ? "late" : ""),
      ]),
      tabs,
      h("div", { class: "tr-content" }, tab === "factures" ? invoicesTab(data) : quotesTab(data)),
    );
  }

  // Onglet Devis : un bloc par sous-traitant.
  function quotesTab(data) {
    const groups = data.groups;
    return [
      data.canWrite ? h("div", { class: "fs-toolbar" }, [h("button", { class: "tr-btn primary", type: "button", text: "＋ Ajouter un devis de sous-traitant", onclick: () => quoteSheet(data) })]) : null,
      groups.length ? groups.map((group) => stBlock(data, group)) : h("div", { class: "tr-empty-block" }, [h("p", { text: "Aucun sous-traitant sur ce chantier pour l'instant. Ajoutez le devis d'un ST : il sera rattaché aux lots qu'il couvre." })]),
    ];
  }

  function stBlock(data, group) {
    const live = group.quotes.filter((quote) => !quote.removed);
    const removed = group.quotes.filter((quote) => quote.removed);
    const t = group.totals;
    return h("section", { class: "fs-st" }, [
      h("header", { class: "fs-st-head" }, [
        h("div", {}, [
          h("h2", { text: group.subcontractorName }),
          group.lots.length ? h("p", { text: `Lots du suivi : ${group.lots.map((lot) => lot.name).join(", ")}` }) : null,
        ]),
        h("dl", { class: "fs-st-figures" }, [
          h("div", {}, [h("dt", { text: "Devis" }), h("dd", { text: money(t.quoted) })]),
          t.budget !== null ? h("div", {}, [h("dt", { text: "Prix ST max" }), h("dd", { class: t.quoted > t.budget + 0.005 ? "over" : "", text: money(t.budget) })])
            : t.lotsBudget !== null ? h("div", {}, [h("dt", { text: "Prix ST max (ses lots)" }), h("dd", { text: money(t.lotsBudget) })]) : null,
          h("div", {}, [h("dt", { text: "Facturé" }), h("dd", { text: money(t.invoiced) })]),
          h("div", {}, [h("dt", { text: "Payé" }), h("dd", { text: money(t.paid) })]),
          h("div", {}, [h("dt", { text: "Reste à payer" }), h("dd", { class: t.toPay > 0 ? "due" : "", text: money(t.toPay) })]),
        ]),
      ]),
      live.length ? live.map((quote) => quoteCard(data, quote)) : h("div", { class: "fs-missing" }, [
        h("span", { text: "Aucun devis saisi pour ce sous-traitant." }),
        data.canWrite ? h("button", { class: "fs-act primary", type: "button", text: "Ajouter son devis", onclick: () => quoteSheet(data, { subcontractorId: group.subcontractorId }) }) : null,
      ]),
      removed.length ? h("details", { class: "fs-removed" }, [
        h("summary", { text: `Devis retirés (${removed.length})` }),
        h("ul", {}, removed.map((quote) => h("li", { text: `${quote.ref || "Sans numéro"} · ${money(quote.amount)} · retiré : ${quote.removeReason}` }))),
      ]) : null,
    ]);
  }

  function quoteCard(data, quote) {
    const over = quote.budget !== null ? quote.amount - quote.budget : null;
    return h("article", { class: "fs-quote" }, [
      h("div", { class: "fs-quote-top" }, [
        h("div", { class: "fs-quote-names" }, [
          h("strong", { text: quote.ref ? `Devis n° ${quote.ref}` : "Devis sans numéro" }),
          h("span", { text: [quote.quoteOn ? `du ${frDate(quote.quoteOn)}` : null, quote.lots.length ? `Lots : ${quote.lots.map((lot) => lot.name).join(", ")}` : "Aucun lot rattaché", quote.progress !== null ? `avancement ${pct(quote.progress)}` : null].filter(Boolean).join(" · ") }),
        ]),
        h("div", { class: "fs-quote-amount" }, [
          h("strong", { text: money(quote.amount) }),
          over !== null ? h("span", { class: over > 0.005 ? "over" : "ok", text: over > 0.005 ? `${signed(over)} au-dessus du Prix ST max` : `${money(-over)} sous le Prix ST max` }) : null,
        ]),
      ]),
      // Le dépassement du Prix ST max s'affiche déjà sous le montant.
      quote.alerts.filter((alert) => !/Prix ST max/.test(alert.message)).length ? h("ul", { class: "tr-alerts compact" }, quote.alerts.filter((alert) => !/Prix ST max/.test(alert.message)).map((alert) => h("li", { class: `tr-alert ${alert.level === "info" ? "warning" : alert.level}`, text: alert.message }))) : null,
      h("div", { class: "fs-table-wrap" }, h("table", { class: "fs-table fs-steps" }, [
        h("thead", {}, h("tr", {}, ["Échéance", "Prévu", "Facturé", "Payé", ""].map((label) => h("th", { scope: "col", text: label })))),
        h("tbody", {}, quote.tranches.map((step) => h("tr", { class: step.state }, [
          h("td", {}, [h("b", { text: step.label }), ` · ${pct(step.percent)}`]),
          h("td", { text: money(step.expected) }),
          h("td", { text: step.invoiced ? money(step.invoiced) : "—" }),
          h("td", { text: step.paid ? money(step.paid) : "—" }),
          h("td", {}, step.state === "paid" ? h("span", { class: "fs-status done", text: "Payée" })
            : step.state === "invoiced" ? h("span", { class: "fs-status wait", text: "Facturée" })
              : data.canWrite ? h("button", { class: "fs-act quiet", type: "button", text: "Saisir la facture", onclick: () => invoiceSheet(data, { subcontractorId: quote.subcontractorId, quoteId: quote.id, stepIndex: step.index }) }) : null),
        ]))),
        h("tfoot", {}, h("tr", {}, [h("th", { scope: "row", text: "Total" }), h("td", { text: money(quote.amount) }), h("td", { text: money(quote.invoiced) }), h("td", { text: money(quote.paid) }), h("td", { text: pct(quote.invoicedRate) + " facturé" })])),
      ])),
      h("div", { class: "fs-quote-foot" }, [
        quote.fileUrl ? h("a", { class: "fs-act quiet", href: quote.fileUrl, target: "_blank", rel: "noopener", text: "Voir le devis (PDF)" }) : h("span", { class: "fs-muted", text: "Pas de PDF joint" }),
        quote.note ? h("span", { class: "fs-muted", text: quote.note }) : null,
        data.canWrite ? h("button", { class: "fs-act quiet", type: "button", text: "Modifier", onclick: () => quoteSheet(data, quote) }) : null,
        data.canWrite ? h("button", { class: "fs-act quiet danger", type: "button", text: "Retirer", onclick: () => removeSheet(quote) }) : null,
      ]),
    ]);
  }

  // Onglet Factures : tout le chantier, de la plus récente à la plus ancienne.
  function invoicesTab(data) {
    const live = data.invoices.filter((invoice) => invoice.status !== "cancelled").reverse();
    const cancelled = data.invoices.filter((invoice) => invoice.status === "cancelled");
    return [
      data.canWrite ? h("div", { class: "fs-toolbar" }, [
        h("button", { class: "tr-btn primary", type: "button", text: "＋ Ajouter une facture ou une demande de paiement", onclick: () => invoiceSheet(data) }),
        h("span", { class: "fs-muted", text: "Le patron est prévenu par e-mail à chaque saisie." }),
      ]) : null,
      live.length ? h("div", { class: "fs-table-wrap" }, h("table", { class: "fs-table fs-invoices" }, [
        h("thead", {}, h("tr", {}, ["Date", "Sous-traitant", "Pièce", "Échéance du devis", "Montant HT", "Écart", "Statut", "À payer avant", ""].map((label) => h("th", { scope: "col", text: label })))),
        h("tbody", {}, live.map((invoice) => h("tr", { class: invoice.late ? "late" : "" }, [
          h("td", { "data-label": "Date", text: frDate(invoice.invoiceOn) }),
          h("td", { "data-label": "Sous-traitant" }, h("b", { text: invoice.subcontractorName })),
          h("td", { "data-label": "Pièce" }, [
            `${invoice.kindLabel}${invoice.ref ? ` n° ${invoice.ref}` : ""}`,
            invoice.fileUrl ? [" · ", h("a", { href: invoice.fileUrl, target: "_blank", rel: "noopener", text: "PDF" })] : null,
            invoice.note ? h("small", { class: "fs-muted block", text: invoice.note }) : null,
          ]),
          h("td", { "data-label": "Échéance du devis", text: invoice.stepLabel || (invoice.quoteRef ? `${invoice.quoteRef} · hors échéancier` : "Sans devis") }),
          h("td", { "data-label": "Montant HT", class: "num" }, h("b", { text: money(invoice.amount) })),
          h("td", { "data-label": "Écart", class: `num ${invoice.gap > 0.005 ? "over" : ""}`, text: invoice.gap === null ? "—" : Math.abs(invoice.gap) < 0.01 ? "Conforme" : signed(invoice.gap) }),
          h("td", { "data-label": "Statut" }, [statusChip(invoice), invoice.status === "paid" ? h("small", { class: "fs-muted block", text: `le ${frDate(invoice.paidOn)}${invoice.paidByName ? ` par ${invoice.paidByName}` : ""}` }) : invoice.status === "approved" && invoice.approvedByName ? h("small", { class: "fs-muted block", text: `par ${invoice.approvedByName}` }) : null]),
          h("td", { "data-label": "À payer avant", text: invoice.status === "paid" ? "—" : frDate(invoice.dueOn) }),
          h("td", { class: "fs-cell-actions" }, invoiceActions(invoice, data, data.project.id)),
        ]))),
      ])) : h("div", { class: "tr-empty-block" }, [h("p", { text: "Aucune facture de sous-traitant pour l'instant." })]),
      cancelled.length ? h("details", { class: "fs-removed" }, [
        h("summary", { text: `Factures annulées (${cancelled.length})` }),
        h("ul", {}, cancelled.map((invoice) => h("li", { text: `${frDate(invoice.invoiceOn)} · ${invoice.subcontractorName} · ${invoice.kindLabel}${invoice.ref ? ` n° ${invoice.ref}` : ""} · ${money(invoice.amount)} · annulée par ${invoice.cancelledByName || "—"} : ${invoice.cancelReason}` }))),
      ]) : null,
    ];
  }

  // ---------- Saisies ----------
  // Liste des ST : d'abord ceux des lots du chantier, puis tous les autres.
  function stSelect(data, selected) {
    const onSite = new Set(data.lots.map((lot) => lot.subcontractorId).filter(Boolean));
    const first = data.subcontractors.filter((st) => onSite.has(st.id) || data.groups.some((group) => group.subcontractorId === st.id && (group.quotes.length || group.invoices.length)));
    const others = data.subcontractors.filter((st) => !first.includes(st));
    const option = (st) => h("option", { value: st.id, selected: st.id === selected, text: st.name });
    return h("select", { required: true }, [
      h("option", { value: "", text: "Choisir le sous-traitant…" }),
      first.length ? h("optgroup", { label: "Sur ce chantier" }, first.map(option)) : null,
      h("optgroup", { label: `Tous les sous-traitants (${others.length})` }, others.map(option)),
    ]);
  }

  function quoteSheet(data, quote = {}) {
    const editing = Boolean(quote.id);
    const st = stSelect(data, quote.subcontractorId || "");
    if (editing) st.disabled = true;
    const chosen = new Set((quote.lots || []).map((lot) => lot.id));
    const boxes = data.lots.map((lot) => {
      const input = h("input", { type: "checkbox", value: lot.id, checked: chosen.has(lot.id) });
      return { lot, input, node: h("label", { class: "tr-check fs-lot" }, [input, lot.name]) };
    });
    const preselect = () => {
      if (editing) return;
      boxes.forEach((box) => { box.input.checked = Boolean(st.value) && box.lot.subcontractorId === st.value; });
      drawPreview();
    };
    st.addEventListener("change", preselect);
    const ref = h("input", { type: "text", maxlength: "60", value: quote.ref || "", placeholder: "D-2026-045" });
    const date = h("input", { type: "date", max: parisToday(), value: quote.quoteOn || "" });
    const amount = amountInput(quote.amount ?? "");
    const preview = h("p", { class: "fs-preview" });
    const schedule = editing ? quote.tranches.map((step) => ({ label: step.label, percent: step.percent })) : data.schedule;
    const drawPreview = () => {
      const value = parseAmount(amount.value);
      preview.textContent = `Échéancier : ${schedule.map((step) => `${step.label} ${pct(step.percent)}${value > 0 ? ` = ${money((value * step.percent) / 100)}` : ""}`).join(" · ")}`;
    };
    amount.addEventListener("input", drawPreview);
    drawPreview();
    if (!editing && st.value) preselect(); // ST déjà choisi : ses lots du suivi sont cochés
    const file = fileField(editing && quote.fileUrl ? "Remplacer le PDF du devis" : "PDF du devis");
    const note = h("textarea", { rows: "2", maxlength: "500", text: quote.note || "" });
    sheet({
      title: editing ? "Modifier le devis" : "Devis d'un sous-traitant",
      intro: editing ? `${quote.subcontractorName} · l'ancienne version reste dans le journal.` : "Montant HT du devis signé avec le ST. Il est comparé au Prix ST max des lots cochés.",
      wide: true,
      body: [
        field("Sous-traitant", st),
        h("fieldset", { class: "fs-lots" }, [h("legend", { text: "Lots couverts par ce devis" }), boxes.length ? boxes.map((box) => box.node) : h("p", { class: "fs-muted", text: "Aucun lot sur ce chantier." })]),
        h("div", { class: "tr-dates-grid" }, [field("N° du devis", ref), field("Date du devis", date)]),
        field("Montant HT", amount),
        preview,
        file.node,
        field("Remarque (facultatif)", note),
      ],
      submitLabel: editing ? "Enregistrer" : "Ajouter le devis",
      async onSubmit() {
        if (!st.value) throw new Error("Choisissez le sous-traitant.");
        if (!(parseAmount(amount.value) > 0)) throw new Error("Indiquez le montant HT du devis.");
        const body = { lotIds: boxes.filter((box) => box.input.checked).map((box) => box.lot.id), ref: ref.value, quoteOn: date.value || null, amount: amount.value, note: note.value };
        const attached = await file.read();
        if (attached) body.file = attached;
        if (editing) {
          await api(`/api/factures-st/devis/${quote.id}/modifier`, { method: "POST", body });
          toast("Devis modifié.");
        } else {
          await api(`/api/factures-st/chantiers/${encodeURIComponent(data.project.id)}/devis`, { method: "POST", body: { ...body, subcontractorId: st.value } });
          toast("Devis ajouté.");
        }
        await route();
      },
    });
  }

  function invoiceSheet(data, preset = {}) {
    const kinds = [["invoice", "Facture"], ["request", "Demande de paiement"]].map(([value, label], index) => {
      const input = h("input", { type: "radio", name: "fsKind", value, checked: index === 0 });
      return { input, node: h("label", { class: "fs-pill" }, [input, label]) };
    });
    const st = stSelect(data, preset.subcontractorId || "");
    const quoteSelect = h("select");
    const stepSelect = h("select");
    const ref = h("input", { type: "text", maxlength: "60", placeholder: "N° indiqué sur la facture" });
    const date = h("input", { type: "date", max: parisToday(), value: parisToday() });
    const amount = amountInput();
    const hint = h("p", { class: "fs-preview" });
    const quotesOf = (id) => data.groups.find((group) => group.subcontractorId === id)?.quotes.filter((quote) => !quote.removed) || [];
    const selectedQuote = () => quotesOf(st.value).find((quote) => String(quote.id) === quoteSelect.value) || null;
    let touched = false;
    amount.addEventListener("input", () => { touched = true; drawHint(); });
    const drawSteps = (stepIndex) => {
      const quote = selectedQuote();
      fill(stepSelect, quote
        ? [...quote.tranches.map((step) => h("option", { value: String(step.index), selected: step.index === stepIndex, text: `${step.label} · ${pct(step.percent)} · prévu ${money(step.expected)}${step.state === "todo" ? "" : step.state === "paid" ? " (payée)" : " (déjà facturée)"}` })), h("option", { value: "", selected: stepIndex === null, text: "Hors échéancier (travaux en plus…)" })]
        : [h("option", { value: "", text: "—" })]);
      stepSelect.disabled = !quote;
      const step = quote?.tranches[Number(stepSelect.value)];
      if (step && !touched) amount.value = step.expected.toFixed(2).replace(".", ",");
      drawHint();
    };
    const drawQuotes = (quoteId, stepIndex) => {
      const quotes = quotesOf(st.value);
      fill(quoteSelect, [
        ...quotes.map((quote) => h("option", { value: String(quote.id), selected: quote.id === quoteId, text: `${quote.ref ? `Devis n° ${quote.ref}` : "Devis sans numéro"} · ${money(quote.amount)} · facturé ${money(quote.invoiced)}` })),
        h("option", { value: "", selected: !quotes.length, text: quotes.length ? "Sans devis rattaché" : "Aucun devis saisi pour ce ST" }),
      ]);
      const quote = selectedQuote();
      drawSteps(stepIndex !== undefined ? stepIndex : quote ? quote.nextStep : null);
    };
    const drawHint = () => {
      const quote = selectedQuote();
      const step = quote?.tranches[Number(stepSelect.value)];
      const value = parseAmount(amount.value);
      if (!quote) { hint.textContent = "Sans devis rattaché, aucune comparaison n'est possible."; return; }
      const after = quote.invoiced + (value > 0 ? value : 0);
      hint.textContent = [
        step && value > 0 ? (Math.abs(value - step.expected) < 0.01 ? "Conforme à l'échéance prévue." : `Écart avec l'échéance : ${signed(value - step.expected)}.`) : null,
        `Après cette saisie : ${money(after)} facturés sur ${money(quote.amount)} (${pct(Math.round((after / quote.amount) * 1000) / 10)}).`,
      ].filter(Boolean).join(" ");
      hint.classList.toggle("over", after > quote.amount + 0.005);
    };
    st.addEventListener("change", () => { touched = false; drawQuotes(null); });
    quoteSelect.addEventListener("change", () => { touched = false; const quote = selectedQuote(); drawSteps(quote ? quote.nextStep : null); });
    stepSelect.addEventListener("change", () => { touched = false; drawSteps(stepSelect.value === "" ? null : Number(stepSelect.value)); });
    drawQuotes(preset.quoteId ?? null, preset.stepIndex);
    const file = fileField("PDF de la facture");
    const note = h("textarea", { rows: "2", maxlength: "500" });
    sheet({
      title: "Facture d'un sous-traitant",
      intro: "Montant HT (autoliquidation). Le patron reçoit un e-mail et donne le bon à payer ici.",
      wide: true,
      body: [
        h("div", { class: "fs-pills", role: "radiogroup", "aria-label": "Type de pièce" }, kinds.map((kind) => kind.node)),
        field("Sous-traitant", st),
        h("div", { class: "tr-dates-grid" }, [field("Devis", quoteSelect), field("Échéance", stepSelect)]),
        h("div", { class: "tr-dates-grid" }, [field("N° de la pièce", ref), field("Date", date)]),
        field("Montant HT", amount),
        hint,
        file.node,
        field("Remarque (facultatif)", note),
      ],
      submitLabel: "Enregistrer et prévenir le patron",
      async onSubmit() {
        if (!st.value) throw new Error("Choisissez le sous-traitant.");
        const kind = kinds.find((item) => item.input.checked).input.value;
        if (kind === "invoice" && !ref.value.trim()) throw new Error("Indiquez le numéro de la facture.");
        if (!(parseAmount(amount.value) > 0)) throw new Error("Indiquez le montant HT.");
        const body = { subcontractorId: st.value, kind, ref: ref.value, invoiceOn: date.value, amount: amount.value, note: note.value, quoteId: quoteSelect.value || null, stepIndex: stepSelect.disabled || stepSelect.value === "" ? null : Number(stepSelect.value) };
        const attached = await file.read();
        if (attached) body.file = attached;
        const result = await api(`/api/factures-st/chantiers/${encodeURIComponent(data.project.id)}/factures`, { method: "POST", body });
        toast(result.notified ? "Enregistrée. Le patron est prévenu par e-mail." : "Enregistrée.");
        if (readHash().tab !== "factures") location.hash = chantierHash(data.project.id, "factures");
        else await route();
      },
    });
  }

  function paySheet(invoice) {
    const date = h("input", { type: "date", max: parisToday(), value: parisToday() });
    sheet({
      title: "Noter le paiement",
      intro: `${invoice.subcontractorName} · ${invoice.kindLabel}${invoice.ref ? ` n° ${invoice.ref}` : ""} · ${money(invoice.amount)} HT`,
      body: [field("Payée le", date)],
      submitLabel: "Noter payée",
      async onSubmit() {
        await api(`/api/factures-st/factures/${invoice.id}/payer`, { method: "POST", body: { paidOn: date.value } });
        toast("Paiement noté.");
        await route();
      },
    });
  }

  function reasonSheet({ title, intro, label, submitLabel, path, done }) {
    const reason = h("textarea", { rows: "3", maxlength: "300", required: true });
    sheet({
      title, intro, body: [field(label, reason)], submitLabel,
      async onSubmit() {
        if (!reason.value.trim()) throw new Error("Le motif est obligatoire.");
        await api(path, { method: "POST", body: { reason: reason.value } });
        toast(done);
        await route();
      },
    });
  }
  const cancelSheet = (invoice) => reasonSheet({
    title: "Annuler cette pièce",
    intro: `${invoice.subcontractorName} · ${invoice.kindLabel}${invoice.ref ? ` n° ${invoice.ref}` : ""} · ${money(invoice.amount)}. Elle reste visible dans « Factures annulées ».`,
    label: "Motif", submitLabel: "Annuler la pièce", path: `/api/factures-st/factures/${invoice.id}/annuler`, done: "Pièce annulée.",
  });
  const removeSheet = (quote) => reasonSheet({
    title: "Retirer ce devis",
    intro: `${quote.subcontractorName} · ${money(quote.amount)}. Il reste visible dans « Devis retirés ».`,
    label: "Motif", submitLabel: "Retirer le devis", path: `/api/factures-st/devis/${quote.id}/retirer`, done: "Devis retiré.",
  });

  window.addEventListener("hashchange", () => { route(); window.scrollTo({ top: 0 }); });
  route();
})();
