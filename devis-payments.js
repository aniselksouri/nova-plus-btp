"use strict";

// Paiements et trésorerie (cahier des charges § 8) et vue patron (§ 11).
(() => {
  const { el, fill, api, can, money, pct, dateFr, dateTimeFr, todayIso, options, toast, fail, busy, filePayload, setTitle, sheet, field, input, stat, views, view } = window.ND;

  const TABS = [
    ["week", "Cette semaine"],
    ["client", "À encaisser"],
    ["st", "Sous-traitants"],
    ["supplier", "Matériaux"],
    ["commission", "Commissions"],
    ["ipaidthat", "iPaidThat"],
  ];
  let tab = "week";
  let dossierFilter = "";

  const badge = (tone, label, title) => el("span", { class: `badge ${tone}`, text: label, title: title || null });
  const table = (headers, rows, className = "") =>
    el("div", { class: "table-wrap" }, el("table", { class: `table pay-table ${className}` }, [
      el("thead", {}, el("tr", {}, headers.map((label, index) => el("th", { class: typeof label === "object" ? label.class : "", text: typeof label === "object" ? label.text : label })))),
      el("tbody", {}, rows),
    ]));
  const site = (d) => [el("strong", { text: d.clientName }), el("span", { class: "sub", text: d.quoteNumber ? `Devis ${d.quoteNumber}` : "" })];
  const empty = (message) => el("div", { class: "empty", text: message });

  function cancelSheet(paymentId, label, reload) {
    const reason = el("textarea", { rows: 2, placeholder: "Saisie en double, mauvais chantier…" });
    sheet({
      title: "Annuler la saisie",
      intro: `${label}. La saisie reste dans l'historique, marquée annulée.`,
      body: [field("Motif", reason)],
      actions: [{ label: "Annuler la saisie", danger: true, onClick: async () => {
        if (!reason.value.trim()) return toast("Indiquez le motif.", "error"), false;
        await api(`/api/payments/${paymentId}/cancel`, { method: "POST", body: { reason: reason.value } });
        toast("Saisie annulée.");
        await reload();
      } }],
      cancelLabel: "Garder",
    });
  }

  // ---------- iPaidThat (lecture seule) ----------
  const IPT_FILTERS = [
    ["topay", "À payer"],
    ["tocollect", "À encaisser"],
    ["unlinked", "À rattacher"],
    ["gaps", "Écarts"],
    ["all", "Toutes"],
  ];
  const IPT_SUMMARIES = [
    ["chantiers", "Par chantier"],
    ["fournisseurs", "Par fournisseur"],
  ];
  let iptFilter = "topay";
  let iptYear = "";

  function iptChantierSheet(doc, data, reload) {
    const preset = doc.link || doc.suggestion || {};
    const project = el("select", {}, options([["", "Choisir un chantier"], ...data.projects.map((p) => [p.id, p.client ? `${p.name} · ${p.client}` : p.name])], preset.projectId || ""));
    const lot = el("select", {});
    const invoice = el("select", {});
    const order = el("select", {});
    const step = el("select", {});
    const lotField = field("Lot", lot, "Pour suivre le coût réel lot par lot.");
    const invoiceField = field("Facture ST correspondante", invoice, "Payée dans iPaidThat, elle passera en payée dans Nova.");
    const orderField = field("Commande de matériel", order, "Le prix facturé est comparé au prix prévu.");
    const stepField = field("Échéance client réglée", step, "Réglée dans iPaidThat, l'échéance passera en encaissée (commissions et ST débloqués).");
    const refresh = () => {
      const p = data.projects.find((x) => x.id === project.value);
      fill(lot, options([["", "Aucun lot précis"], ...(p?.lots || []).map((l) => [l.id, l.name])], preset.lotId || ""));
      lotField.hidden = !p || !p.lots.length;
      const invoices = data.stInvoices.filter((inv) => inv.projectId === project.value && (!inv.taken || inv.id === preset.stInvoiceId));
      fill(invoice, options([["", "Aucune"], ...invoices.map((inv) => [inv.id, `${inv.st} · n° ${inv.ref || "—"} · ${money(inv.amount)} HT${inv.paid ? " · payée" : ""}`])], preset.stInvoiceId || ""));
      invoiceField.hidden = doc.kind !== "achat" || !invoices.length;
      fill(order, options([["", "Aucune"], ...(p?.orders || []).map((o) => [o.id, `${o.label || "Commande"}${o.supplier ? ` · ${o.supplier}` : ""}${o.price ? ` · ${money(o.price)} HT` : ""}`])], preset.orderId || ""));
      orderField.hidden = doc.kind !== "achat" || !(p?.orders || []).length;
      const steps = data.clientSteps.filter((st) => st.projectId === project.value && (st.status !== "paid" || st.key === preset.stepKey) && (!st.taken || st.key === preset.stepKey));
      fill(step, options([["", "Aucune"], ...steps.map((st) => [`${st.dossierId}|${st.key}`, `${st.label} · ${money(st.amount)} TTC · devis ${st.quoteNumber}`])], preset.stepKey ? `${preset.dossierId}|${preset.stepKey}` : ""));
      stepField.hidden = doc.kind !== "vente" || !steps.length;
    };
    project.addEventListener("change", () => { Object.keys(preset).forEach((k) => { if (k !== "projectId") delete preset[k]; }); refresh(); });
    refresh();
    sheet({
      title: doc.link ? "Modifier le rattachement" : "Rattacher à un chantier",
      intro: `${doc.provider || "Tiers inconnu"}${doc.invoiceNumber ? ` · n° ${doc.invoiceNumber}` : ""} · ${money(doc.total)} TTC. Rien n'est modifié dans iPaidThat.`,
      body: [field("Chantier", project), lotField, invoiceField, orderField, stepField],
      actions: [{ label: doc.link ? "Enregistrer" : "Rattacher", primary: true, onClick: async () => {
        if (!project.value) return toast("Choisissez un chantier.", "error"), false;
        const [dossierId, stepKey] = !stepField.hidden && step.value ? step.value.split("|") : [null, null];
        const result = await api(`/api/ipaidthat/factures/${doc.id}/chantier`, { method: "POST", body: {
          projectId: project.value, lotId: lotField.hidden ? null : lot.value || null, stInvoiceId: invoiceField.hidden ? null : invoice.value || null,
          orderId: orderField.hidden ? null : order.value || null, dossierId, stepKey,
        } });
        toast(iptAppliedText(result.applied) || "Facture rattachée.");
        await reload();
      } }],
    });
  }

  const iptAppliedText = (applied) => [applied?.stInvoices ? "Facture ST passée en payée (réglée dans iPaidThat)." : "", applied?.clientSteps ? "Échéance encaissée (réglée dans iPaidThat)." : ""].filter(Boolean).join(" ");

  function iptUnlinkSheet(doc, reload) {
    const reason = el("textarea", { rows: 2, placeholder: "Mauvais chantier, facture générale…" });
    sheet({
      title: "Détacher du chantier",
      intro: `${doc.provider || "Tiers"} · ${doc.link.projectName}. Le rattachement reste dans l'historique.`,
      body: [field("Motif", reason)],
      actions: [{ label: "Détacher", danger: true, onClick: async () => {
        if (!reason.value.trim()) return toast("Indiquez le motif.", "error"), false;
        await api(`/api/ipaidthat/factures/${doc.id}/detacher`, { method: "POST", body: { reason: reason.value } });
        toast("Facture détachée.");
        await reload();
      } }],
      cancelLabel: "Garder",
    });
  }

  function ipaidthatView() {
    const box = el("div", { class: "ipt" }, el("div", { class: "empty", text: "Chargement d'iPaidThat…" }));
    const load = async () => {
      const data = await api(`/api/ipaidthat${iptYear ? `?annee=${iptYear}` : ""}`);
      fill(box, iptContent(data, load));
    };
    load().catch((error) => { fill(box, empty("iPaidThat est indisponible pour le moment.")); fail(error); });
    return box;
  }

  function iptContent(data, reload) {
    const t = data.totals;
    const head = [];
    if (!data.configured) {
      return [el("div", { class: "empty ipt-off" }, [
        el("strong", { text: "iPaidThat n'est pas branché." }),
        el("p", { class: "muted small", text: "La clé d'organisation iPaidThat n'est pas posée sur le serveur. Une fois posée, les factures d'achat et de vente arrivent ici toutes les 30 minutes, en lecture seule." }),
      ])];
    }
    const sync = data.lastSync;
    const syncText = !sync ? "Première synchronisation dans quelques minutes."
      : sync.running ? "Synchronisation en cours…"
      : sync.ok ? `Synchronisé le ${dateTimeFr(sync.at)} · ${t.purchases} facture(s) d'achat, ${t.sales} de vente`
      : `Dernière synchronisation en échec (${dateTimeFr(sync.at)}) : ${sync.error || "erreur inconnue"}${data.lastOkAt ? `. Données du ${dateTimeFr(data.lastOkAt)}.` : ""}`;
    head.push(el("div", { class: `ipt-sync${sync && sync.ok === false ? " bad" : ""}` }, [
      el("span", { class: "ipt-dot", "aria-hidden": "true" }),
      el("span", { class: "grow", text: syncText }),
      data.canSync ? el("button", { type: "button", class: "secondary", text: "Synchroniser", onclick: async (event) => {
        try {
          await busy(event.currentTarget, () => api("/api/ipaidthat/synchroniser", { method: "POST", body: {} }));
          toast("iPaidThat synchronisé.");
          await reload();
        } catch (error) { fail(error); }
      } }) : null,
    ]));
    if (data.documents.length && !t.bankLinked) {
      head.push(el("div", { class: "ipt-notice" }, [
        el("strong", { text: "Aucune banque rapprochée dans iPaidThat." }),
        el("span", { text: " Tant que le compte bancaire n'y est pas relié, Nova ne voit pas les règlements : l'encaissé reste à zéro. À faire dans iPaidThat, rubrique Banques." }),
      ]));
    }
    // Les 4 chiffres clés mènent directement à la liste correspondante.
    const shortcut = (node, key) => {
      node.classList.add("ipt-shortcut");
      node.setAttribute("role", "button");
      node.setAttribute("tabindex", "0");
      node.title = "Voir la liste";
      const go = () => { iptFilter = key; fill(navBox, nav()); fill(listBox, iptTable(data, reload)); listBox.scrollIntoView({ behavior: "smooth", block: "start" }); };
      node.addEventListener("click", go);
      node.addEventListener("keydown", (event) => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); go(); } });
      return node;
    };
    head.push(el("div", { class: "stats compact-stats pay-stats" }, [
      shortcut(stat("À payer", money(t.toPay), t.toPayLate ? `dont ${money(t.toPayLate)} en retard` : `${t.toPayCount} facture(s), aucun retard`, t.toPayLate ? "bad" : ""), "topay"),
      shortcut(stat("À encaisser", money(t.toCollect), t.toCollectLate ? `dont ${money(t.toCollectLate)} en retard` : `${t.toCollectCount} facture(s), aucun retard`, t.toCollectLate ? "bad" : ""), "tocollect"),
      shortcut(stat("Encaissé ce mois", money(t.collectedMonth), t.bankLinked ? "TTC, vu dans iPaidThat" : "banque non reliée", t.collectedMonth ? "ok" : ""), "chantiers"),
      shortcut(stat(t.gaps ? "À vérifier" : "À rattacher", t.gaps ? String(t.gaps) : String(t.unlinked), t.gaps ? `écart(s) avec Nova · ${t.unlinked} sans chantier` : "facture(s) sans chantier", t.gaps ? "bad" : t.unlinked ? "warn" : "ok"), t.gaps ? "gaps" : "unlinked"),
    ]));
    const counts = { topay: t.toPayCount, tocollect: t.toCollectCount, unlinked: t.unlinked, gaps: t.gaps };
    const group = (title, items) => el("div", { class: "ipt-group" }, [
      el("span", { class: "ipt-group-title", text: title }),
      el("div", { class: "segmented ipt-filters", role: "tablist" }, items.map(([key, label]) => el("button", {
        type: "button", role: "tab", "aria-pressed": String(iptFilter === key), "aria-selected": String(iptFilter === key),
        onclick: () => { iptFilter = key; fill(navBox, nav()); fill(listBox, iptTable(data, reload)); },
      }, [label, counts[key] ? el("span", { class: `ipt-count${key === "gaps" ? " bad" : ""}`, text: String(counts[key]) }) : null]))),
    ]);
    const nav = () => [group("Factures", IPT_FILTERS), group("Bilans", IPT_SUMMARIES)];
    const navBox = el("div", { class: "ipt-nav" }, nav());
    const listBox = el("div", { class: "ipt-list" }, iptTable(data, reload));
    return [...head, navBox, listBox];
  }

  // Année + export, uniquement dans les bilans (pour l'expert-comptable).
  function iptSummaryTools(data, type, reload) {
    const year = el("select", { "aria-label": "Année" }, options([["", "Toutes les années"], ...data.years.map((y) => [y, y])], iptYear));
    year.addEventListener("change", () => { iptYear = year.value; reload().catch(fail); });
    const href = (kind) => `/api/ipaidthat/export?type=${kind}${iptYear ? `&annee=${iptYear}` : ""}`;
    return el("div", { class: "ipt-tools" }, [
      year,
      el("span", { class: "grow" }),
      el("a", { class: "button", href: href(type), download: "", text: "Exporter ce bilan (Excel)" }),
      el("a", { class: "button", href: href("factures"), download: "", text: "Toutes les factures (Excel)" }),
    ]);
  }

  function iptTable(data, reload) {
    const keep = {
      topay: (d) => d.kind === "achat" && d.toPay > 0 && !d.voided && !d.gone,
      tocollect: (d) => d.kind === "vente" && d.toPay > 0 && !d.voided && !d.gone,
      unlinked: (d) => !d.link && !d.voided && !d.gone,
      gaps: (d) => (d.gaps || []).length > 0,
      all: () => true,
    }[iptFilter];
    if (iptFilter === "chantiers") return iptChantiers(data, reload);
    if (iptFilter === "fournisseurs") return iptFournisseurs(data, reload);
    const docs = data.documents.filter(keep).sort((a, b) => (iptFilter === "topay" || iptFilter === "tocollect" ? String(a.dueDate || "9999").localeCompare(String(b.dueDate || "9999")) : 0));
    if (!docs.length) return empty({ topay: "Aucune facture d'achat à payer.", tocollect: "Aucune facture de vente à encaisser.", unlinked: "Toutes les factures sont rattachées à un chantier.", gaps: "Aucun écart entre iPaidThat et Nova.", all: "Aucune facture dans iPaidThat." }[iptFilter]);
    const rows = docs.map((d) => {
      const due = d.toPay > 0 && d.dueDate
        ? (d.late ? [badge("bad", "En retard"), el("span", { class: "sub", text: `dû le ${dateFr(d.dueDate)}` })] : dateFr(d.dueDate))
        : d.paid ? badge("ok", d.paidOn ? `Réglée le ${dateFr(d.paidOn)}` : "Réglée", d.bank ? "Rapprochée de la banque dans iPaidThat" : d.paidWithoutBank ? "Marquée payée sans banque dans iPaidThat" : null) : "—";
      let chantierCell;
      if (d.link) {
        const details = [d.link.lotName ? `Lot ${d.link.lotName}` : "", d.link.stInvoiceId ? `Facture ST n° ${d.link.stInvoiceRef || "—"}${d.link.stInvoicePaidByIpaidthat ? " · payée via iPaidThat" : ""}` : "", d.link.orderLabel ? `Commande ${d.link.orderLabel}` : "", d.link.stepLabel ? `Échéance ${d.link.stepLabel}${d.link.stepPaid ? " · encaissée" : ""}` : ""].filter(Boolean);
        chantierCell = [el("strong", { text: d.link.projectName }), el("span", { class: "sub", text: details.join(" · ") || `par ${d.link.by || "—"}` }),
          ...(d.gaps || []).map((g) => el("span", { class: "ipt-gap" }, [badge("bad", "Écart"), el("span", { text: ` ${g.text}` })])),
          data.canLink ? el("span", { class: "ipt-actions" }, [
            el("button", { type: "button", class: "link", text: "Modifier", onclick: () => iptChantierSheet(d, data, reload) }),
            el("button", { type: "button", class: "link", text: "Détacher", onclick: () => iptUnlinkSheet(d, reload) }),
          ]) : null];
      } else if (d.voided || d.gone) {
        chantierCell = el("span", { class: "muted", text: "—" });
      } else if (d.suggestion && data.canLink) {
        chantierCell = [el("span", { class: "sub", text: d.suggestion.reason }), el("span", { class: "ipt-actions" }, [
          el("button", { type: "button", class: "secondary small", text: `Rattacher à ${d.suggestion.projectName}${d.suggestion.stepLabel ? ` · ${d.suggestion.stepLabel}` : ""}`, onclick: async (event) => {
            let result = null;
            try {
              await busy(event.currentTarget, () => api(`/api/ipaidthat/factures/${d.id}/chantier`, { method: "POST", body: { projectId: d.suggestion.projectId, stInvoiceId: d.suggestion.stInvoiceId || null, lotId: d.suggestion.lotId || null, dossierId: d.suggestion.dossierId || null, stepKey: d.suggestion.stepKey || null, source: "suggestion" } })).then((r) => (result = r));
              toast(iptAppliedText(result?.applied) || "Facture rattachée.");
              await reload();
            } catch (error) { fail(error); }
          } }),
          el("button", { type: "button", class: "link", text: "Autre…", onclick: () => iptChantierSheet(d, data, reload) }),
        ])];
      } else {
        chantierCell = data.canLink ? el("button", { type: "button", class: "secondary small", text: "Choisir le chantier", onclick: () => iptChantierSheet(d, data, reload) }) : el("span", { class: "muted", text: "Non rattachée" });
      }
      return el("tr", { class: d.voided || d.gone ? "muted" : "" }, [
        el("td", { class: "nowrap" }, dateFr(d.date)),
        el("td", {}, [el("strong", { text: d.provider || "Tiers inconnu" }), el("span", { class: "sub", text: [d.invoiceNumber ? `n° ${d.invoiceNumber}` : "", d.label && d.label !== d.provider ? d.label : "", d.gone ? "retirée d'iPaidThat" : ""].filter(Boolean).join(" · ") })]),
        el("td", {}, badge(d.kind === "vente" ? "ok" : "", d.kind === "vente" ? "Vente" : d.kind === "achat" ? "Achat" : d.kind)),
        el("td", { class: "num" }, money(d.total)),
        el("td", { class: "num" }, d.toPay > 0 ? el("strong", { text: money(d.toPay) }) : "—"),
        el("td", { class: "nowrap" }, due),
        el("td", {}, el("span", { class: "sub", text: d.status || "—" })),
        el("td", { class: "ipt-chantier" }, chantierCell),
      ]);
    });
    return table(["Date", "Tiers", "Type", { text: "TTC", class: "num" }, { text: "Reste dû", class: "num" }, "Échéance", "Statut iPaidThat", "Chantier"], rows, "ipt-table");
  }

  function iptChantiers(data, reload) {
    const line = (label, value, tone = "") => el("div", { class: `ipt-line ${tone}` }, [el("span", { text: label }), el("strong", { text: value })]);
    const cards = data.chantiers.map((c) => el("article", { class: "ipt-site" }, [
      el("header", {}, [
        el("div", {}, [el("h3", { text: c.name }), el("span", { class: "sub", text: [c.client, `${c.documents} facture(s)`].filter(Boolean).join(" · ") })]),
        el("div", { class: `ipt-margin${!c.purchasesHt ? " none" : c.marginHt < 0 ? " neg" : ""}` }, [
          el("span", { text: "Marge réelle" }),
          el("strong", { text: c.purchasesHt ? money(c.marginHt) : "—" }),
          el("small", { text: !c.purchasesHt ? "aucune dépense rattachée" : c.marginRate === null ? "HT" : `HT · ${pct(c.marginRate)}` }),
        ]),
      ]),
      el("div", { class: "ipt-cols" }, [
        el("div", {}, [el("h4", { text: "Ventes" }),
          line("Facturé HT", money(c.salesHt)),
          line("Encaissé TTC", money(c.collected), c.collected ? "ok" : ""),
          line("Reste à encaisser TTC", money(c.toCollect), c.toCollect ? "warn" : ""),
          c.saleHt ? line("Vendu HT (suivi chantier)", money(c.saleHt), "muted") : null]),
        el("div", {}, [el("h4", { text: "Dépenses" }),
          line("Achats et ST HT", money(c.purchasesHt)),
          line("Payé TTC", money(c.paid)),
          line("Reste à payer TTC", money(c.toPay), c.toPay ? "warn" : "")]),
      ]),
      c.lots.length || c.gaps ? el("footer", {}, [
        c.lots.length ? el("span", { class: "ipt-chip-title", text: "Dépenses par lot" }) : null,
        ...c.lots.map((l) => el("span", { class: "ipt-chip", text: `${l.name} ${money(l.ht)}` })),
        c.gaps ? el("button", { type: "button", class: "ipt-chip bad", text: `${c.gaps} écart(s) à vérifier`, onclick: () => { iptFilter = "gaps"; reload().catch(fail); } }) : null,
      ]) : null,
    ]));
    return [
      iptSummaryTools(data, "chantiers", reload),
      el("p", { class: "muted small ipt-help", text: "Uniquement les factures rattachées au chantier. Marge réelle = facturé HT − achats et ST HT." }),
      cards.length ? el("div", { class: "ipt-sites" }, cards) : empty("Aucune facture rattachée à un chantier pour l'instant. Rattachez-les depuis « À rattacher »."),
    ];
  }

  function iptFournisseurs(data, reload) {
    const rows = data.fournisseurs.map((f) => el("div", { class: "ipt-sup" }, [
      el("div", { class: "who" }, [el("strong", { text: f.name }), el("span", { class: "sub", text: `${f.documents} facture(s)${f.chantiers ? ` · ${f.chantiers} chantier(s)` : ""}` })]),
      el("div", { class: "amount" }, [el("strong", { text: money(f.ht) }), el("span", { class: "sub", text: "facturé HT" })]),
      el("div", { class: `left ${f.late ? "bad" : f.toPay ? "warn" : "ok"}` }, f.toPay
        ? [el("strong", { text: money(f.toPay) }), el("span", { class: "sub", text: !f.late ? "reste à payer TTC" : f.late >= f.toPay ? "TTC, en retard" : `TTC, dont ${money(f.late)} en retard` })]
        : [el("strong", { text: "Tout payé" }), el("span", { class: "sub", text: `${money(f.paid)} TTC` })]),
    ]));
    return [
      iptSummaryTools(data, "fournisseurs", reload),
      el("p", { class: "muted small ipt-help", text: "Factures d'achat par fournisseur et sous-traitant, du plus gros au plus petit : utile pour négocier les remises de fin d'année." }),
      rows.length ? el("div", { class: "ipt-sups" }, rows) : empty("Aucune facture d'achat."),
    ];
  }

  views.payments = async () => {
    setTitle("Paiements", "Pas d'encaissement, pas de sortie", "paiements");
    const body = el("div", { class: "pay-body" });
    const tabsBar = el("div", { class: "segmented pay-tabs", role: "tablist" });
    const chantier = el("select", { "aria-label": "Chantier" });
    const statsBox = el("div", { class: "stats compact-stats pay-stats" });
    let state = null;

    const reload = async () => {
      state = await api(`/api/payments${dossierFilter ? `?dossier=${dossierFilter}` : ""}`);
      if (!dossierFilter) fill(chantier, options([["", "Tous les chantiers"], ...state.dossiers.map((d) => [d.dossierId, d.clientName])], dossierFilter));
      render();
      window.dispatchEvent(new Event("nova:approvals"));
    };

    const recordClient = (d, step) => {
      const date = input({ type: "date", value: todayIso(), max: todayIso() });
      sheet({
        title: "Encaissement reçu",
        intro: `${d.clientName} · ${step.label} · ${money(step.amount)} TTC`,
        body: [field("Reçu le", date, "En attendant le rapprochement bancaire automatique (iPaidThat).")],
        actions: [{ label: "Marquer encaissé", primary: true, onClick: async () => {
          await api("/api/payments/client", { method: "POST", body: { dossierId: d.dossierId, stepKey: step.key, paidOn: date.value } });
          toast("Encaissement enregistré.");
          await reload();
        } }],
      });
    };

    const recordStInvoice = (d, step) => {
      const ref = input({ placeholder: "FA-2027-014" });
      const date = input({ type: "date", value: todayIso(), max: todayIso() });
      const file = el("input", { type: "file", accept: "application/pdf,image/*" });
      sheet({
        title: "Facture du sous-traitant",
        intro: `${step.subcontractorName} · ${step.contractNumber} · ${step.label} (${step.percent} %) · ${money(step.amount)} HT`,
        body: [
          el("div", { class: "fields-2" }, [field("N° de facture", ref), field("Date de la facture", date)]),
          field("Facture (PDF ou photo)", file, "Payable à 30 jours date de facture. Hors taxes, mention « Autoliquidation »."),
        ],
        actions: [{ label: "Enregistrer la facture", primary: true, onClick: async () => {
          if (!ref.value.trim()) return toast("Indiquez le numéro de facture.", "error"), false;
          await api("/api/payments/st-invoice", { method: "POST", body: { contractId: step.contractId, stepIndex: Number(step.key), invoiceRef: ref.value, invoiceOn: date.value, file: file.files[0] ? await filePayload(file.files[0]) : null } });
          toast("Facture enregistrée.");
          await reload();
        } }],
      });
    };

    const recordSupplier = () => {
      const dossiers = state.dossiers;
      if (!dossiers.length) return toast("Aucun chantier signé.", "error");
      const target = el("select", {}, options(dossiers.map((d) => [d.dossierId, `${d.clientName} · ${d.quoteNumber}`]), dossierFilter || dossiers[0].dossierId));
      const lot = input({ placeholder: "Plâtrerie" });
      const supplier = input({ placeholder: "Négoce" });
      const ref = input();
      const date = input({ type: "date", value: todayIso(), max: todayIso() });
      const due = input({ type: "date" });
      const amount = input({ inputmode: "decimal", placeholder: "0,00" });
      const vat = el("select", {}, options([["20", "20 %"], ["10", "10 %"], ["5.5", "5,5 %"], ["0", "0 %"]], "20"));
      const file = el("input", { type: "file", accept: "application/pdf,image/*" });
      sheet({
        title: "Facture matériaux",
        intro: "Rattachée au chantier et au lot : elle met à jour le coût réel du chantier.",
        body: [
          field("Chantier", target),
          el("div", { class: "fields-2" }, [field("Fournisseur", supplier), field("Lot", lot)]),
          el("div", { class: "fields-2" }, [field("N° de facture", ref), field("Date de la facture", date)]),
          el("div", { class: "fields-2" }, [field("Montant HT", amount), field("TVA", vat)]),
          field("Échéance", due, "Vide : 30 jours après la date de facture."),
          field("Facture (PDF ou photo)", file),
        ],
        actions: [{ label: "Enregistrer", primary: true, onClick: async () => {
          await api("/api/payments/supplier", { method: "POST", body: { dossierId: target.value, lotName: lot.value, supplier: supplier.value, invoiceRef: ref.value, invoiceOn: date.value, dueOn: due.value || null, amount: amount.value, vatRate: Number(vat.value), file: file.files[0] ? await filePayload(file.files[0]) : null } });
          toast("Facture matériaux enregistrée.");
          await reload();
        } }],
      });
    };

    const weekView = () => {
      const selected = new Set(state.week.map((item) => `${item.type}:${item.id}`));
      const totalLabel = el("strong");
      const validateButton = el("button", { class: "primary", type: "button" });
      const refresh = () => {
        const chosen = state.week.filter((item) => selected.has(`${item.type}:${item.id}`));
        totalLabel.textContent = money(chosen.reduce((sum, item) => sum + item.amount, 0));
        validateButton.textContent = chosen.length ? `Valider ${chosen.length} paiement${chosen.length > 1 ? "s" : ""}` : "Rien de sélectionné";
        validateButton.disabled = !chosen.length;
      };
      validateButton.addEventListener("click", (event) => busy(event.currentTarget, async () => {
        const items = state.week.filter((item) => selected.has(`${item.type}:${item.id}`)).map(({ type, id }) => ({ type, id }));
        const result = await api("/api/payments/validate", { method: "POST", body: { items } });
        toast(`${result.validated} paiement${result.validated > 1 ? "s" : ""} validé${result.validated > 1 ? "s" : ""} · ${money(result.total)}.`);
        await reload();
      }).catch(fail));
      const TYPE = { st: "Sous-traitant", supplier: "Matériaux", commission: "Commission" };
      const rows = state.week.map((item) => {
        const key = `${item.type}:${item.id}`;
        const box = el("input", { type: "checkbox", checked: true, "aria-label": `Sélectionner ${item.who}`, onchange: (event) => (event.target.checked ? selected.add(key) : selected.delete(key), refresh()) });
        return el("tr", {}, [
          state.canValidate ? el("td", { class: "check-cell" }, box) : null,
          el("td", {}, [el("strong", { text: item.who }), el("span", { class: "sub", text: TYPE[item.type] })]),
          el("td", {}, [item.what, el("span", { class: "sub", text: [item.clientName, item.ref && `facture ${item.ref}`].filter(Boolean).join(" · ") })]),
          el("td", { class: "nowrap" }, item.dueOn < state.today ? [badge("bad", "En retard"), el("span", { class: "sub", text: `dû le ${dateFr(item.dueOn)}` })] : dateFr(item.dueOn)),
          el("td", { class: "num" }, [money(item.amount), item.amountLabel ? el("span", { class: "sub", text: item.amountLabel }) : null]),
        ]);
      });
      refresh();
      const blocked = state.blocked;
      // Nova Prod : un palier d'avancement atteint sur le terrain rend l'acompte suivant facturable.
      const toInvoice = state.toInvoice || [];
      const invoiceBlock = toInvoice.length
        ? el("section", { class: "pay-to-invoice" }, [
            el("h3", { text: `${toInvoice.length} facture${toInvoice.length > 1 ? "s" : ""} à envoyer` }),
            el("p", { class: "muted small", text: "Palier d'avancement atteint ou PV de réception signé sur le chantier. Vérifiez les photos, puis envoyez la facture." }),
            table(["Chantier", "Échéance", "Avancement", { text: "Montant TTC", class: "num" }, ""], toInvoice.map((step) => el("tr", {}, [
              el("td", {}, [el("strong", { text: step.clientName }), el("span", { class: "sub", text: step.quoteNumber ? `Devis ${step.quoteNumber}` : "" })]),
              el("td", {}, [step.label, el("span", { class: "sub", text: `${step.percent} % du devis` })]),
              el("td", {}, step.reception
                ? [badge("warn", `PV signé le ${dateFr(step.reception.receivedOn)}`), el("span", { class: "sub", text: step.reception.openReserves ? `${step.reception.openReserves} réserve(s) à lever` : "sans réserve en cours" })]
                : [badge("warn", `${pct(step.siteProgress)} réalisé`), el("span", { class: "sub", text: `palier ${step.progressAt} %` })]),
              el("td", { class: "num", text: money(step.amount) }),
              el("td", { class: "actions" }, [
                step.projectId ? el("a", { class: "secondary mini", href: `/terrain.html#chantier/${encodeURIComponent(step.projectId)}`, text: "Voir les photos" }) : null,
                el("a", { class: "link", href: "/#facturation", text: "Facturer" }),
              ]),
            ])), "to-invoice"),
          ])
        : null;
      return [
        invoiceBlock,
        state.week.length
          ? [
              table([state.canValidate ? "" : null, "Bénéficiaire", "Objet", "Échéance", { text: "Montant", class: "num" }].filter((h) => h !== null), rows, "week"),
              state.canValidate
                ? el("div", { class: "pay-validate" }, [el("span", { class: "muted", text: "Total sélectionné" }), totalLabel, validateButton])
                : el("p", { class: "muted small", text: "Le patron valide cette liste chaque lundi." }),
            ]
          : empty(`Rien à payer d'ici le ${dateFr(state.weekEnd)}.`),
        blocked.length
          ? el("details", { class: "pay-blocked" }, [
              el("summary", { text: `${blocked.length} échéance${blocked.length > 1 ? "s" : ""} sous-traitant bloquée${blocked.length > 1 ? "s" : ""}` }),
              table(["Sous-traitant", "Échéance", { text: "Montant HT", class: "num" }, "Pourquoi"], blocked.map((step) => el("tr", {}, [
                el("td", {}, [el("strong", { text: step.subcontractorName }), el("span", { class: "sub", text: step.clientName })]),
                el("td", { text: `${step.label} (${step.percent} %)` }),
                el("td", { class: "num", text: money(step.amount) }),
                el("td", {}, el("ul", { class: "reason-list" }, step.blocked.map((reason) => el("li", { text: reason })))),
              ]))),
            ])
          : null,
      ];
    };

    const clientView = () => {
      const rows = state.dossiers.flatMap((d) => d.client.map((step) => el("tr", {}, [
        el("td", {}, site(d)),
        el("td", {}, [step.label, el("span", { class: "sub", text: `${step.percent} % · ${step.source}${step.invoiced ? " · facture envoyée" : ""}` })]),
        el("td", { class: "nowrap", text: step.dueOn ? dateFr(step.dueOn) : "À fixer" }),
        el("td", { class: "num", text: money(step.amount) }),
        el("td", {}, step.status === "paid" ? badge("ok", `Encaissée le ${dateFr(step.paidOn)}${step.paidVia === "ipaidthat" ? " · iPaidThat" : ""}`, step.paidVia === "ipaidthat" ? "Règlement vu dans iPaidThat (rapprochement bancaire)" : null)
          : step.toInvoice ? badge("warn", step.reception ? "À facturer · PV de réception signé" : `À facturer · palier ${step.progressAt} % atteint`)
          : step.status === "late" ? badge("bad", `En retard · ${step.lateDays} j`) : badge("info", "À encaisser")),
        el("td", { class: "actions" }, step.status === "paid"
          ? state.canRecord ? el("button", { class: "link", type: "button", text: "Annuler", onclick: () => cancelSheet(step.paymentId, `Encaissement ${step.label} · ${d.clientName}`, reload) }) : null
          : state.canRecord ? el("button", { class: "secondary mini", type: "button", text: "Encaissé", onclick: () => recordClient(d, step) }) : null),
      ])));
      return rows.length ? table(["Chantier", "Échéance", "Date", { text: "Montant TTC", class: "num" }, "Statut", ""], rows, "client") : empty("Aucun devis signé.");
    };

    const stView = () => {
      const rows = state.dossiers.flatMap((d) => d.st.map((step) => el("tr", {}, [
        el("td", {}, [el("strong", { text: step.subcontractorName }), el("span", { class: "sub", text: `${d.clientName} · ${step.contractNumber}` })]),
        el("td", {}, [step.label, el("span", { class: "sub", text: `${step.percent} %` })]),
        el("td", { class: "num", text: money(step.amount) }),
        el("td", {}, step.invoiceRef ? [step.invoiceUrl ? el("a", { href: step.invoiceUrl, target: "_blank", rel: "noopener", text: step.invoiceRef }) : step.invoiceRef, el("span", { class: "sub", text: `du ${dateFr(step.invoiceOn)} · due le ${dateFr(step.dueOn)}` })] : el("span", { class: "muted", text: "Pas reçue" })),
        el("td", {}, step.status === "paid" ? badge("ok", `Payée le ${dateFr(step.paidOn)}`)
          : step.status === "blocked" ? [badge("bad", "Bloquée"), el("ul", { class: "reason-list" }, step.blocked.map((reason) => el("li", { text: reason })))]
          : step.status === "this_week" ? badge("warn", "À payer cette semaine")
          : badge("info", `À payer le ${dateFr(step.dueOn)}`)),
        el("td", { class: "actions" }, !step.paymentId && state.canRecord
          ? el("button", { class: "secondary mini", type: "button", text: "Facture reçue", onclick: () => recordStInvoice(d, step) })
          : step.paymentId && !step.paidOn && state.canRecord ? el("button", { class: "link", type: "button", text: "Annuler", onclick: () => cancelSheet(step.paymentId, `Facture ${step.invoiceRef} · ${step.subcontractorName}`, reload) }) : null),
      ])));
      return rows.length ? table(["Sous-traitant", "Échéance", { text: "Montant HT", class: "num" }, "Facture", "Statut", ""], rows, "st") : empty("Aucun contrat de sous-traitance envoyé.");
    };

    const supplierView = () => {
      const rows = state.dossiers.flatMap((d) => d.suppliers.map((item) => el("tr", {}, [
        el("td", {}, [el("strong", { text: item.supplier }), el("span", { class: "sub", text: [d.clientName, item.lotName].filter(Boolean).join(" · ") })]),
        el("td", {}, [item.invoiceUrl ? el("a", { href: item.invoiceUrl, target: "_blank", rel: "noopener", text: item.invoiceRef || "Facture" }) : item.invoiceRef || "—", el("span", { class: "sub", text: `du ${dateFr(item.invoiceOn)}` })]),
        el("td", { class: "num" }, [money(item.amount), el("span", { class: "sub", text: `${money(item.amountTtc)} TTC` })]),
        el("td", {}, item.status === "paid" ? badge("ok", `Payée le ${dateFr(item.paidOn)}`) : item.status === "this_week" ? badge("warn", "À payer cette semaine") : badge("info", `À payer le ${dateFr(item.dueOn)}`)),
        el("td", { class: "actions" }, !item.paidOn && state.canRecord ? el("button", { class: "link", type: "button", text: "Annuler", onclick: () => cancelSheet(item.paymentId, `Facture ${item.supplier}`, reload) }) : null),
      ])));
      return [
        state.canRecord ? el("div", { class: "toolbar" }, [el("p", { class: "muted small grow", text: "Factures fournisseurs rattachées au chantier et au lot. Elles alimentent la marge réelle." }), el("button", { class: "primary", type: "button", text: "Ajouter une facture", onclick: recordSupplier })]) : null,
        rows.length ? table(["Fournisseur", "Facture", { text: "Montant HT", class: "num" }, "Statut", ""], rows, "supplier") : empty("Aucune facture matériaux enregistrée."),
      ];
    };

    const commissionView = () => {
      const rows = state.dossiers.filter((d) => d.commission.total > 0).map((d) => el("tr", {}, [
        el("td", {}, [el("strong", { text: d.commission.commercialName }), el("span", { class: "sub", text: `${pct(d.commission.rate)} du HT` })]),
        el("td", {}, site(d)),
        el("td", { class: "num" }, money(d.commission.total)),
        el("td", { class: "num" }, [money(d.commission.earned), el("span", { class: "sub", text: `${pct(d.collectedRate)} encaissé` })]),
        el("td", { class: "num", text: money(d.commission.paid) }),
        el("td", { class: "num" }, d.commission.due > 0 ? el("strong", { text: money(d.commission.due) }) : "—"),
      ]));
      return rows.length
        ? [table(["Commercial", "Chantier", { text: "Totale", class: "num" }, { text: "Acquise", class: "num" }, { text: "Versée", class: "num" }, { text: "À verser", class: "num" }], rows, "commission"), el("p", { class: "muted small", text: "Acquise au prorata de ce qui est encaissé sur le chantier. Ce qui est à verser rejoint la liste de la semaine." })]
        : empty("Aucune commission sur les chantiers signés.");
    };

    const render = () => {
      const t = state.totals;
      fill(statsBox,
        stat("À encaisser", money(t.toCollect), t.late ? `dont ${money(t.late)} en retard` : "aucun retard", t.late ? "bad" : ""),
        stat("À payer cette semaine", money(t.thisWeek), `d'ici le ${dateFr(state.weekEnd)}`, t.thisWeek ? "warn" : "ok"),
        t.toInvoice ? stat("Factures à envoyer", String(t.toInvoice), "palier d'avancement atteint", "warn") : null,
        stat("Paiements ST bloqués", String(t.blocked), "contrat, documents, PV ou encaissement", t.blocked ? "bad" : "ok"),
        state.canSeeCommissions ? stat("Commissions à verser", money(t.commissionsDue), "au prorata de l'encaissé") : null,
      );
      fill(tabsBar, TABS.filter(([key]) => key !== "commission" || state.canSeeCommissions).map(([key, label]) => el("button", { type: "button", role: "tab", "aria-pressed": String(tab === key), "aria-selected": String(tab === key), text: label, onclick: () => ((tab = key), render()) })));
      statsBox.hidden = tab === "ipaidthat";
      chantierField.hidden = tab === "ipaidthat";
      fill(body, [{ week: weekView, client: clientView, st: stView, supplier: supplierView, commission: commissionView, ipaidthat: ipaidthatView }[tab]()].flat(4));
    };

    const chantierField = field("Chantier", chantier);
    chantier.addEventListener("change", () => ((dossierFilter = chantier.value), reload().catch(fail)));
    fill(view, el("section", { class: "card pay-card" }, [
      statsBox,
      el("div", { class: "toolbar pay-toolbar" }, [tabsBar, chantierField, el("button", { class: "secondary", type: "button", text: "Relances", onclick: () => remindersSheet().catch(fail) })]),
      body,
      el("p", { class: "muted small", text: "Rien n'est jamais écrit dans iPaidThat : Nova lit ses factures et règlements. Une facture ST ou une échéance client rattachée passe en payée quand iPaidThat la voit réglée (mention « iPaidThat ») ; le reste se saisit ici." }),
    ]));
    await reload();
  };

  // ---------- Relances automatiques (Brevo) ----------
  const REMINDER_KIND = { client_payment: "Client", st_document: "Sous-traitant", st_site: "Chantier" };
  const REMINDER_SETTING = { client_payment: "clientPayments", st_document: "stDocuments", st_site: "stSite" };
  const MESSAGE_STATUS = { sent: ["ok", "Envoyé"], simulated: ["", "Test"], failed: ["bad", "Échec"] };

  async function remindersSheet() {
    const data = await api("/api/reminders");
    const m = data.messaging;
    const toggle = (key, label, hint) => {
      const box = el("input", { type: "checkbox", checked: data.settings[key], disabled: !data.canEdit });
      box.addEventListener("change", async () => {
        try {
          await api("/api/admin/company", { method: "PUT", body: { reminders: { ...data.settings, [key]: box.checked } } });
          data.settings[key] = box.checked;
          toast(box.checked ? "Relance activée." : "Relance désactivée.");
        } catch (error) {
          box.checked = !box.checked;
          fail(error);
        }
      });
      return el("label", { class: "check reminder-toggle" }, [box, el("span", {}, [el("strong", { text: label }), el("small", { class: "muted", text: hint })])]);
    };
    const journal = el("div");
    const loadJournal = async () => {
      const { messages } = await api("/api/messages");
      fill(journal, messages.length
        ? el("div", { class: "table-wrap" }, el("table", { class: "table" }, [
            el("thead", {}, el("tr", {}, ["Date", "Canal", "Destinataire", "Objet", "État"].map((label) => el("th", { text: label })))),
            el("tbody", {}, messages.map((msg) => el("tr", {}, [
              el("td", { text: new Date(msg.createdAt || msg.created_at).toLocaleString("fr-FR", { dateStyle: "short", timeStyle: "short" }) }),
              el("td", { text: msg.channel === "sms" ? "SMS" : "E-mail" }),
              el("td", { text: msg.recipientName || msg.recipient_name || msg.recipient }),
              el("td", { text: msg.subject || (msg.channel === "sms" ? "Code de signature" : "") }),
              el("td", {}, el("span", { class: `badge ${(MESSAGE_STATUS[msg.status] || MESSAGE_STATUS.sent)[0]}`, text: (MESSAGE_STATUS[msg.status] || MESSAGE_STATUS.sent)[1], title: msg.error || "" })),
            ]))),
          ]))
        : el("p", { class: "muted small", text: "Aucun envoi pour l'instant." }));
    };
    sheet({
      title: "Relances automatiques",
      cancelLabel: "Fermer",
      intro: "Envoyées par e-mail chaque jour ouvré à partir de 9 h. Jamais deux fois la même relance.",
      large: true,
      body: [
        el("p", { class: `messaging-status ${m.mode}` }, [el("strong", { text: m.label }), m.senderEmail ? ` · expéditeur ${m.senderEmail}` : ""]),
        toggle("clientPayments", "Factures clients en retard", "Rappel à 3 jours de retard, relance à 10 jours, dernier rappel à 20 jours."),
        toggle("stDocuments", "Documents des sous-traitants", "Kbis, décennale, RC pro, vigilance URSSAF : à l'approche de l'échéance, puis chaque semaine s'ils restent périmés ou manquants (4 fois au plus)."),
        toggle("stSite", "Retards des sous-traitants sur les chantiers", "Réserve ou désordre non levé à la date prévue : relance le lendemain, puis chaque semaine (3 fois au plus). Dates du planning pas encore confirmées : rappel 7 jours puis 2 jours avant le début."),
        data.canEdit ? null : el("p", { class: "muted small", text: "Seul l'administrateur peut activer ou couper les relances." }),
        el("h3", { text: `Prochaines relances${data.pending.length ? ` (${data.pending.length})` : ""}` }),
        data.pending.length
          ? el("ul", { class: "reminder-list" }, data.pending.map((item) => el("li", {}, [
              el("span", { class: "badge", text: REMINDER_KIND[item.kind] || item.kind }),
              el("span", {}, [el("strong", { text: item.to }), el("small", { class: "muted", text: ` · ${item.stage} · ${item.detail}` }), item.blocked ? el("small", { class: "reminder-blocked", text: ` · ${item.blocked}` }) : data.settings[REMINDER_SETTING[item.kind]] ? null : el("small", { class: "muted", text: " · relance coupée" })]),
            ])))
          : el("p", { class: "muted small", text: "Rien à relancer aujourd'hui." }),
        el("h3", { text: "Dernières relances" }),
        data.history.length
          ? el("ul", { class: "reminder-list" }, data.history.slice(0, 15).map((item) => el("li", {}, [
              el("span", { class: "muted", text: new Date(item.sentAt).toLocaleDateString("fr-FR") }),
              el("span", {}, [el("strong", { text: item.recipient }), el("small", { class: "muted", text: ` · ${item.subject || item.stage}` })]),
            ])))
          : el("p", { class: "muted small", text: "Aucune relance envoyée pour l'instant." }),
        data.canEdit ? el("details", { class: "journal", ontoggle: (event) => event.currentTarget.open && loadJournal().catch(fail) }, [el("summary", { text: "Journal des e-mails et SMS" }), journal]) : null,
      ],
      actions: data.canEdit && m.mode !== "off" ? [{
        label: "Envoyer les relances maintenant",
        primary: true,
        onClick: async () => {
          const result = await api("/api/reminders/run", { method: "POST", body: {} });
          toast(result.sent ? `${result.sent} relance${result.sent > 1 ? "s" : ""} ${m.live ? "envoyée" : "simulée"}${result.sent > 1 ? "s" : ""}.` : "Aucune relance à envoyer.");
          if (result.failed) toast(`${result.failed} envoi${result.failed > 1 ? "s" : ""} en échec : voir le journal.`, "error");
        },
      }] : [],
    });
  }

  // ---------- Vue patron ----------
  views.boss = async () => {
    setTitle("Vue patron", "Ce qui demande une décision", "patron");
    const { overview: o } = await api("/api/payments/overview");
    const f = o.figures;
    const alertTone = { bad: "blocking", warn: "warning" };
    const flows = o.treasury.horizons;
    fill(view, el("div", { class: "boss" }, [
      el("section", { class: "card" }, [
        el("h3", { text: o.alerts.length ? `À décider (${o.alerts.length})` : "À décider" }),
        o.alerts.length
          ? el("div", { class: "alerts" }, o.alerts.map((alert) => el("p", { class: alertTone[alert.level] || "warning" }, [
              alert.message,
              alert.kind === "week" ? el("a", { class: "inline-link", href: "#paiements", text: " Valider" }) : alert.dossierId ? el("a", { class: "inline-link", href: `#dossier/${alert.dossierId}`, text: " Ouvrir" }) : alert.subcontractorId ? el("a", { class: "inline-link", href: `#st/${alert.subcontractorId}`, text: " Ouvrir" }) : null,
            ])))
          : el("div", { class: "alerts" }, el("p", { class: "fine", text: "Rien ne demande de décision aujourd'hui." })),
      ]),
      el("section", { class: "card" }, [
        el("div", { class: "stats boss-stats" }, [
          stat("CA signé", money(f.signedSale), "HT, chantiers signés"),
          stat("Encaissé", money(f.collected), "TTC", "ok"),
          stat("Reste à encaisser", money(f.remainingToCollect), f.late ? `dont ${money(f.late)} en retard` : "TTC, aucun retard", f.late ? "bad" : ""),
          stat("Reste à payer", money(f.remainingSt + f.remainingMaterials + f.remainingCommissions), `ST ${money(f.remainingSt)} · matériaux ${money(f.remainingMaterials)} · commissions ${money(f.remainingCommissions)}`),
        ]),
      ]),
      el("section", { class: "card" }, [
        el("h3", { text: "Trésorerie à venir" }),
        el("div", { class: "treasury" }, flows.map((h) => el("div", { class: "flow" }, [
          el("span", { class: "flow-head", text: `${h.days} jours` }),
          el("dl", {}, [
            el("div", {}, [el("dt", { text: "Entrées" }), el("dd", { class: "in", text: `+ ${money(h.in)}` })]),
            el("div", {}, [el("dt", { text: "Sorties" }), el("dd", { class: "out", text: `− ${money(h.out)}` })]),
            el("div", { class: "net" }, [el("dt", { text: "Solde des flux" }), el("dd", { class: h.net < 0 ? "out" : "in", text: money(h.net) })]),
          ]),
        ]))),
        el("p", { class: "muted small", text: `Flux prévus d'ici ${flows[2].days} jours, retards compris, hors solde bancaire (iPaidThat non branché). Échéances ST sans facture estimées depuis les dates du contrat.${o.treasury.undated ? ` ${money(o.treasury.undated)} d'échéances client sans date ne sont pas comptées.` : ""}` }),
      ]),
      el("section", { class: "card" }, [
        el("h3", { text: "Marge par chantier" }),
        o.sites.length
          ? el("div", { class: "table-wrap" }, el("table", { class: "table pay-table sites" }, [
              el("thead", {}, el("tr", {}, ["Chantier", { t: "Vendu HT", n: 1 }, { t: "Encaissé", n: 1 }, { t: "Marge prévue", n: 1 }, { t: "Marge réelle", n: 1 }, "Coûts réels"].map((h) => el("th", { class: h.n ? "num" : "", text: h.t || h })))),
              el("tbody", {}, o.sites.map((s) => el("tr", { class: "clickable", onclick: () => (window.location.hash = `#dossier/${s.dossierId}`) }, [
                el("td", {}, [el("strong", { text: s.clientName }), el("span", { class: "sub", text: `Devis ${s.quoteNumber}` })]),
                el("td", { class: "num", "data-label": "Vendu HT", text: money(s.sale) }),
                el("td", { class: "num", "data-label": "Encaissé", text: pct(s.collectedRate) }),
                el("td", { class: "num", "data-label": "Marge prévue" }, [money(s.plannedNet), el("span", { class: "sub", text: pct(s.plannedRate) })]),
                el("td", { class: "num", "data-label": "Marge réelle" }, [el("strong", { class: s.belowMinimum ? "bad-text" : "", text: money(s.realNet) }), el("span", { class: `sub${s.belowMinimum ? " bad-text" : ""}`, text: `${pct(s.realRate)}${s.belowMinimum ? ` · mini ${pct(s.minimumNet)}` : ""}` })]),
                el("td", { "data-label": "Coûts réels" }, [`ST ${money(s.realSt)}`, el("span", { class: "sub", text: `prévu ${money(s.plannedSt)} · matériaux ${s.invoicedMaterials ? `${money(s.invoicedMaterials)} facturés` : `${money(s.plannedMaterials)} prévus`}` })]),
              ]))),
            ]))
          : el("div", { class: "empty", text: "Aucun chantier signé." }),
        el("p", { class: "muted small", text: "Marge réelle = vendu − prix ST convenus − matériaux (factures, ou le prévu tant qu'elles ne l'atteignent pas) − commission." }),
      ]),
    ]));
  };
})();
