"use strict";

// Bibliothèque d'ouvrages (lots, import CSV, comparatif ST) ; sous-traitants, documents obligatoires
// et grilles de prix (brouillon → envoyée → signée, versions).

(() => {
  const { P, el, fill, api, can, money, pct, fr, dateFr, dateTimeFr, todayIso, addMonthsIso, options, toast, fail, debounce, busy, filePayload, statusBadge, setTitle, sheet, field, input, numberInput, libraryPicker, stat, views, view } = window.ND;

  // ---------- Bibliothèque ----------

  views.library = async () => {
    setTitle("Bibliothèque d'ouvrages", can("quotes.costs") ? "Prix de référence, unités, marges par lot" : "Prix de vente, unités et TVA par lot", "bibliotheque");
    const writable = can("library.write");
    const margins = can("library.margins");
    const blind = !can("quotes.costs"); // commerciale : prix de vente, jamais les coûts (cahier des charges § 3.2)
    let lots = [];
    let currentLot = "";
    const search = input({ type: "search", placeholder: "Code, libellé, fournisseur…", "aria-label": "Rechercher un ouvrage" });
    const lotNav = el("ul", { class: "lot-list" });
    const itemsBody = el("div");
    // Filtres du cahier des charges § 4 : statut Actif / Inactif et ouvrages « à vérifier ».
    const statusFilter = el("select", { "aria-label": "Statut des ouvrages" }, options([["active", "Actifs"], ["inactive", "Inactifs"], ["all", "Actifs et inactifs"]], "active"));
    const reviewFilter = el("input", { type: "checkbox" });

    const loadLots = async () => {
      ({ lots } = await api("/api/library/lots"));
      const total = lots.reduce((sum, lot) => sum + (lot.itemsCount || 0), 0);
      fill(lotNav, 
        el("li", {}, el("button", { type: "button", "aria-current": String(currentLot === ""), onclick: () => selectLot("") }, ["Tous les lots", el("small", { text: String(total) })])),
        ...lots.map((lot) => el("li", {}, el("button", { type: "button", "aria-current": String(currentLot === lot.id), onclick: () => selectLot(lot.id) }, [
          el("span", {}, [lot.name, el("small", { text: ` ${lot.code}${lot.laborMargin !== null && margins ? ` · ${fr(lot.laborMargin)} %` : ""}` })]),
          el("small", { text: String(lot.itemsCount || 0) }),
        ]))),
      );
    };
    const selectLot = async (lotId) => {
      currentLot = lotId;
      await loadLots();
      await loadItems();
    };
    const loadItems = async () => {
      const status = statusFilter.value;
      const { items: all } = await api(`/api/library/items?q=${encodeURIComponent(search.value)}&lot=${currentLot}${status === "active" ? "" : "&archived=1"}${reviewFilter.checked ? "&review=1" : ""}`);
      const items = status === "inactive" ? all.filter((item) => item.archived) : all;
      if (!items.length) {
        const filtered = search.value || currentLot || status !== "active" || reviewFilter.checked;
        fill(itemsBody, el("div", { class: "empty", text: filtered ? "Aucun ouvrage pour ces filtres." : "Bibliothèque vide. Importez votre fichier (CSV exporté d'Excel) ou créez les ouvrages un par un." }));
        return;
      }
      fill(itemsBody, el("div", { class: "table-wrap" }, el("table", { class: "table" }, [
        el("thead", {}, el("tr", {}, (blind ? ["Ouvrage", "Unité", "Prix de vente HT", null, null, "TVA", ""] : ["Ouvrage", "Unité", "Coût ST", "Fourniture pro / public", margins ? "Marges" : null, "TVA", ""]).filter((v) => v !== null).map((label, index) => el("th", { class: index === 2 || index === 3 ? "num" : "", text: label })))),
        el("tbody", {}, items.map((item) => el("tr", { class: item.archived ? "inactive" : "" }, [
          el("td", {}, [
            el("strong", { text: item.label }),
            item.archived ? el("span", { class: "badge", text: "Inactif" }) : null,
            item.toReview ? el("span", { class: "badge warn", title: item.reviewNote || "", text: "À vérifier" }) : null,
            el("span", { class: "code code-cut wide", title: item.code, text: item.code }),
            el("span", { class: "sub", text: [item.lotName, item.supplier, item.toReview && item.reviewNote ? `à vérifier : ${item.reviewNote}` : ""].filter(Boolean).join(" · ") }),
          ]),
          el("td", { text: item.unit }),
          blind ? el("td", { class: "num strong", text: money(item.salePrice) }) : el("td", { class: "num", text: money(item.laborCost) }),
          blind ? null : el("td", { class: "num", text: `${money(item.supplyProPrice)} / ${money(item.supplyPublicPrice)}` }),
          margins ? el("td", { class: "nowrap muted", text: `MO ${item.laborMargin !== null ? pct(item.laborMargin) : "lot"} · F ${item.supplyMargin !== null ? pct(item.supplyMargin) : "lot"}` }) : null,
          el("td", { class: "nowrap", title: item.vatRate !== null ? "" : "TVA par défaut de l'entreprise", text: item.vatRate !== null ? `${fr(item.vatRate)} %` : "—" }),
          el("td", { class: "actions nowrap" }, [
            blind ? null : el("button", { class: "secondary mini", type: "button", text: "Comparer", title: "Comparer les prix des sous-traitants", onclick: () => compareSheet(item) }),
            writable ? el("button", { class: "secondary mini", type: "button", text: "Modifier", onclick: async () => itemSheet((await api(`/api/library/items/${item.id}`).catch(() => null))?.item || item) }) : null,
          ]),
        ]))),
      ])));
    };

    function lotSheet(lot = null) {
      const l = lot || {};
      const name = input({ value: l.name || "", placeholder: "Carrelage" });
      const code = input({ value: l.code || "", placeholder: "CAR (automatique si vide)" });
      const position = input({ type: "number", value: l.position ?? lots.length + 1 });
      const laborMargin = numberInput(l.laborMargin, { placeholder: "Marge de l'entreprise" });
      const supplyMargin = numberInput(l.supplyMargin, { placeholder: "Marge de l'entreprise" });
      sheet({
        title: lot ? `Lot ${lot.name}` : "Nouveau lot",
        body: [
          el("div", { class: "fields-2" }, [field("Nom", name), field("Code", code)]),
          field("Ordre d'affichage", position),
          margins ? el("div", { class: "fields-2" }, [field("Marge prestation du lot (%)", laborMargin), field("Marge fourniture du lot (%)", supplyMargin)]) : el("p", { class: "muted small", text: "Les marges par lot sont réservées à l'administrateur." }),
        ],
        actions: [{ label: "Enregistrer", primary: true, onClick: async () => {
          await api("/api/library/lots", { method: "POST", body: { id: lot?.id, name: name.value, code: code.value, position: position.value, laborMargin: laborMargin.value, supplyMargin: supplyMargin.value } });
          await loadLots();
        } }],
      });
    }

    function itemSheet(item = null) {
      const i = item || {};
      const f = {
        code: input({ value: i.code || "", placeholder: "CAR-01" }),
        lotId: el("select", {}, options(lots.map((lot) => [lot.id, lot.name]), i.lotId || currentLot || lots[0]?.id)),
        label: input({ value: i.label || "", placeholder: "Pose carrelage sol" }),
        description: el("textarea", { rows: 3, value: i.description || "" }),
        unit: input({ value: i.unit || "m²", list: "unitList" }),
        laborCost: numberInput(i.laborCost),
        supplier: input({ value: i.supplier || "" }),
        supplierRef: input({ value: i.supplierRef || "" }),
        supplyProPrice: numberInput(i.supplyProPrice),
        supplyPublicPrice: numberInput(i.supplyPublicPrice),
        laborMargin: numberInput(i.laborMargin, { placeholder: "Celle du lot" }),
        supplyMargin: numberInput(i.supplyMargin, { placeholder: "Celle du lot" }),
        vatRate: el("select", {}, options([["", "TVA par défaut"], ...(window.ND.ctx.company.billing.vatRates || []).map((rate) => [rate, `${fr(rate)} %`])], i.vatRate ?? "")),
        active: el("input", { type: "checkbox", checked: !i.archived }),
        toReview: el("input", { type: "checkbox", checked: i.toReview }),
        reviewNote: input({ value: i.reviewNote || "", placeholder: "Doublon à prix différent, unité à confirmer…" }),
      };
      // Alerte à la saisie : un prix écrit dans le texte sortirait sur le devis du client.
      const priceAlert = el("div", { class: "alerts", role: "alert", hidden: true }, el("p", { class: "blocking", text: "Prix en € dans le libellé ou la description : il sortirait sur le devis. Retirez-le (le prix se saisit dans les champs de coût)." }));
      const checkPrice = () => (priceAlert.hidden = !/\d[\d\s.,]*\s*(€|euros?\b|eur\b)/i.test(`${f.label.value} ${f.description.value}`));
      f.label.addEventListener("input", checkPrice);
      f.description.addEventListener("input", checkPrice);
      checkPrice();
      const history = (i.priceHistory || []).length
        ? el("div", { class: "table-wrap" }, el("table", { class: "table" }, [
            el("thead", {}, el("tr", {}, ["Date", "Prix", "Ancien", "Nouveau", "Origine"].map((label) => el("th", { text: label })))),
            el("tbody", {}, i.priceHistory.map((h) => el("tr", {}, [
              el("td", { class: "nowrap", text: dateTimeFr(h.changedAt) }),
              el("td", { text: h.fieldLabel }),
              el("td", { class: "num", text: money(h.oldValue) }),
              el("td", { class: "num strong", text: money(h.newValue) }),
              el("td", { class: "muted small", text: [{ saisie: "Saisie", import: "Import CSV", saisie_creation: "Création", import_creation: "Import CSV" }[h.source] || h.source, h.changedBy].filter(Boolean).join(" · ") }),
            ]))),
          ]))
        : el("p", { class: "muted small", text: "Aucun changement de prix enregistré pour l'instant." });
      if (!lots.length) return toast("Créez d'abord un lot.", "error");
      sheet({
        title: item ? `Ouvrage ${item.code}` : "Nouvel ouvrage",
        large: true,
        body: [
          el("div", { class: "fields-2" }, [field("Code", f.code), field("Lot", f.lotId)]),
          field("Libellé", f.label),
          field("Description (reprise sur le devis)", f.description),
          priceAlert,
          el("div", { class: "fields-2" }, [field("Unité", f.unit), field("Coût ST de référence (HT / unité)", f.laborCost, "Le prix réel vient de la grille signée du ST choisi.")]),
          el("div", { class: "fields-2" }, [field("Fournisseur", f.supplier), field("Référence fournisseur", f.supplierRef)]),
          el("div", { class: "fields-2" }, [field("Prix fourniture pro (HT)", f.supplyProPrice), field("Prix public conseillé (HT)", f.supplyPublicPrice, "S'il existe, il sert de prix de vente de la fourniture.")]),
          margins ? el("div", { class: "fields-2" }, [field("Marge prestation (%)", f.laborMargin), field("Marge fourniture (%)", f.supplyMargin)]) : null,
          field("TVA", f.vatRate),
          el("label", { class: "check" }, [f.active, el("span", { text: "Actif (décochez pour le retirer des nouveaux devis, sans le supprimer)" })]),
          el("label", { class: "check" }, [f.toReview, el("span", { text: "À vérifier" })]),
          field("Point à vérifier", f.reviewNote),
          item ? el("div", {}, [el("h3", { class: "small-title", text: "Historique des prix" }), history]) : null,
          el("datalist", { id: "unitList" }, ["m²", "ml", "u", "forfait", "m³", "h", "jour", "kg", "lot"].map((unit) => el("option", { value: unit }))),
        ],
        actions: [{ label: "Enregistrer", primary: true, onClick: async () => {
          const { active, ...fields } = f;
          const body = Object.fromEntries(Object.entries(fields).map(([key, node]) => [key, node.type === "checkbox" ? node.checked : node.value]));
          body.archived = !active.checked;
          if (!margins) {
            delete body.laborMargin;
            delete body.supplyMargin;
          }
          await api("/api/library/items", { method: "POST", body: { ...body, id: item?.id } });
          await loadLots();
          await loadItems();
        } }],
      });
    }

    function importSheet() {
      const file = el("input", { type: "file", accept: ".csv,text/csv" });
      const report = el("div");
      let csv = "";
      const analyse = async () => {
        if (!file.files[0]) return toast("Choisissez un fichier CSV.", "error"), false;
        csv = await file.files[0].text();
        const { report: r } = await api("/api/library/import", { method: "POST", body: { csv, apply: false } });
        fill(report, 
          el("div", { class: "stats" }, [stat("Lignes lues", String(r.rows)), stat("Nouveaux", String(r.created)), stat("Mis à jour", String(r.updated)), stat("Inchangés", String(r.unchanged)), stat("Erreurs", String(r.errors.length), "", r.errors.length ? "bad" : "ok")]),
          r.lotsCreated.length ? el("p", { class: "muted small", text: `Lots créés : ${r.lotsCreated.join(", ")}` }) : null,
          r.ignoredColumns.length ? el("p", { class: "muted small", text: `Colonnes ignorées : ${r.ignoredColumns.join(", ")}` }) : null,
          r.errors.length ? el("div", { class: "alerts" }, r.errors.slice(0, 30).map((error) => el("p", { class: "blocking", text: `Ligne ${error.line} : ${error.message}` }))) : null,
        );
        return false;
      };
      sheet({
        title: "Importer la bibliothèque",
        large: true,
        intro: "CSV exporté d'Excel (séparateur ; ou ,). Colonnes reconnues : code, lot, libellé, description, unité, coût ST, fournisseur, réf. fournisseur, prix public, prix pro, marge MO, marge fourniture, TVA. Le code identifie l'ouvrage : une nouvelle importation met à jour sans doublon.",
        body: [
          field("Fichier", file),
          el("a", { class: "link small", href: "/api/library/export.csv", text: "Télécharger la bibliothèque actuelle comme modèle" }),
          report,
        ],
        actions: [
          { label: "Analyser", onClick: analyse },
          { label: "Importer", primary: true, onClick: async () => {
            if (!csv) await analyse();
            if (!csv) return false;
            const { report: r } = await api("/api/library/import", { method: "POST", body: { csv, apply: true } });
            toast(`Import terminé : ${r.created} créé(s), ${r.updated} mis à jour${r.errors.length ? `, ${r.errors.length} ligne(s) ignorée(s)` : ""}.`);
            await loadLots();
            await loadItems();
          } },
        ],
      });
    }

    search.addEventListener("input", debounce(() => loadItems().catch(fail), 250));
    statusFilter.addEventListener("change", () => loadItems().catch(fail));
    reviewFilter.addEventListener("change", () => loadItems().catch(fail));
    fill(view, 
      el("div", { class: "lib-layout" }, [
        el("section", { class: "card" }, [
          el("div", { class: "card-head row" }, [el("h2", { text: "Lots" }), writable ? el("button", { class: "link", type: "button", text: "+ Lot", onclick: () => lotSheet() }) : null]),
          lotNav,
          writable ? el("p", { class: "muted small" }, el("button", { class: "link", type: "button", text: "Modifier le lot sélectionné", onclick: () => { const lot = lots.find((l) => l.id === currentLot); lot ? lotSheet(lot) : toast("Sélectionnez un lot.", "error"); } })) : null,
        ]),
        el("section", { class: "card" }, [
          el("div", { class: "toolbar" }, [
            el("div", { class: "grow" }, search),
            statusFilter,
            el("label", { class: "check inline" }, [reviewFilter, el("span", { text: "À vérifier" })]),
            blind ? null : el("a", { class: "secondary", href: "/api/library/export.csv", text: "Exporter" }),
            writable ? el("button", { class: "secondary", type: "button", text: "Importer un CSV", onclick: importSheet }) : null,
            writable ? el("button", { class: "primary", type: "button", text: "Nouvel ouvrage", onclick: () => itemSheet() }) : null,
          ]),
          itemsBody,
        ]),
      ]),
    );
    await loadLots();
    await loadItems();
  };

  async function compareSheet(item) {
    const { prices } = await api(`/api/library/items/${item.id}/compare`).catch((error) => (fail(error), { prices: null }));
    if (!prices) return;
    sheet({
      title: `Comparatif ST · ${item.code}`,
      intro: item.label,
      large: true,
      body: [
        prices.length
          ? el("div", { class: "table-wrap" }, el("table", { class: "table" }, [
              el("thead", {}, el("tr", {}, ["Sous-traitant", "Prix signé", "Valable jusqu'au", "En négociation"].map((label, index) => el("th", { class: index === 1 ? "num" : "", text: label })))),
              el("tbody", {}, prices.map((entry) => el("tr", {}, [
                el("td", {}, [el("strong", { text: entry.name }), entry.best ? el("span", { class: "badge ok", style: "margin-left:8px", text: "Moins cher" }) : null]),
                el("td", { class: "num" }, entry.signed ? [money(entry.signed.laborPrice), el("span", { class: "sub", text: `V${entry.signed.version} · ${entry.signed.statusLabel}` })] : "—"),
                el("td", { text: entry.signed ? dateFr(entry.signed.endsOn) : "—" }),
                el("td", { text: entry.pending ? `${money(entry.pending.laborPrice)} (V${entry.pending.version} ${entry.pending.statusLabel.toLowerCase()})` : "—" }),
              ]))),
            ]))
          : el("div", { class: "empty", text: "Aucun sous-traitant n'a encore de prix pour cet ouvrage." }),
      ],
      actions: [],
    });
  }

  // ---------- Sous-traitants ----------

  const complianceBadge = (compliance) => {
    if (!compliance) return null;
    if (compliance.blocked) return el("span", { class: "badge bad", title: compliance.issues.map((issue) => issue.message).join(" · "), text: "Documents à jour requis" });
    if (compliance.issues.length) return el("span", { class: "badge warn", title: compliance.issues.map((issue) => issue.message).join(" · "), text: "Expire bientôt" });
    return el("span", { class: "badge ok", text: "Documents à jour" });
  };

  views.subcontractors = async () => {
    setTitle("Sous-traitants et grilles", "Prix signés, documents obligatoires", "sous-traitants");
    const showAll = el("input", { type: "checkbox" });
    const body = el("div");
    const load = async () => {
      const { subcontractors } = await api(`/api/st${showAll.checked ? "?all=1" : ""}`);
      fill(body, 
        subcontractors.length
          ? el("div", { class: "table-wrap" }, el("table", { class: "table" }, [
              el("thead", {}, el("tr", {}, ["Sous-traitant", "Lots", "Documents", "Grille en vigueur", "Contact"].map((label) => el("th", { text: label })))),
              el("tbody", {}, subcontractors.map((st) => el("tr", { class: `clickable${st.active ? "" : " inactive"}`, onclick: () => (window.location.hash = `#st/${st.id}`) }, [
                el("td", {}, [el("strong", { text: st.name }), el("span", { class: "sub", text: st.siret ? `SIRET ${st.siret}` : st.legacyId ? "Repris du suivi des chantiers" : "" })]),
                el("td", { text: st.lots.join(", ") || "—" }),
                el("td", {}, complianceBadge(st.compliance)),
                el("td", {}, st.activeGrid ? [`V${st.activeGrid.version} · ${st.activeGrid.linesCount} prix`, el("span", { class: "sub", text: `jusqu'au ${dateFr(st.activeGrid.endsOn)}` })] : el("span", { class: "muted", text: st.gridsCount ? "Aucune grille signée en vigueur" : "Aucune grille" })),
                el("td", { text: [st.contactName, st.phone].filter(Boolean).join(" · ") || "—" }),
              ]))),
            ]))
          : el("div", { class: "empty", text: "Aucun sous-traitant. Ceux du suivi des chantiers sont repris automatiquement." }),
      );
    };
    showAll.addEventListener("change", () => load().catch(fail));
    fill(view, el("section", { class: "card" }, [
      el("div", { class: "toolbar" }, [
        el("label", { class: "check grow" }, [showAll, el("span", { text: "Afficher les inactifs" })]),
        can("st.write") ? el("button", { class: "primary", type: "button", text: "Nouveau sous-traitant", onclick: () => stSheet() }) : null,
      ]),
      body,
    ]));
    await load();
  };

  // ---------- Conformité des sous-traitants (§ 10) ----------
  // Ce qui demande une action : document périmé (contrats et paiements bloqués), manquant sur un ST engagé,
  // ou qui expire sous 30 jours. Attestation de vigilance à redemander pour un engagement de 5 000 € HT ou plus.
  const LEVEL_BADGE = { expired: ["bad", "Périmé"], missing: ["bad", "Manquant"], expiring: ["warn", "Expire bientôt"] };
  const KIND_SHORT = { decennale: "Décennale", kbis: "Kbis", urssaf: "Vigilance URSSAF", rc_pro: "RC pro" };

  function requestMail(alert) {
    const docs = alert.issues.map((issue) => `- ${issue.message.replace(/ (manquante|expirée le .*|expire le .*)$/, "")}`);
    const lines = [
      `Bonjour${alert.contactName ? ` ${alert.contactName}` : ""},`,
      "",
      "Pour poursuivre nos chantiers en cours et régler vos situations, merci de nous transmettre les documents à jour suivants :",
      ...docs,
      "",
      alert.urssafToRequest ? "L'attestation de vigilance URSSAF doit dater de moins de six mois (article D. 8222-5 du Code du travail)." : "",
      "",
      "Merci d'avance,",
    ].filter((line, index, all) => line !== "" || all[index - 1] !== "");
    return `mailto:${encodeURIComponent(alert.email)}?subject=${encodeURIComponent("Documents à mettre à jour")}&body=${encodeURIComponent(lines.join("\n"))}`;
  }

  // Demande de documents : envoi direct (Brevo) si configuré, sinon e-mail préparé dans la messagerie.
  function requestCell(alert, canSend) {
    if (!alert.email) return el("a", { class: "secondary mini", href: `#st/${alert.subcontractorId}`, title: "Pas d'e-mail sur la fiche", text: "Ouvrir la fiche" });
    const when = el("small", { class: "muted request-when", text: alert.lastRequestedAt ? `Demandé le ${dateFr(alert.lastRequestedAt)}` : "" });
    if (!canSend) return [el("a", { class: "secondary mini", href: requestMail(alert), text: "Redemander" }), when];
    const button = el("button", { class: "secondary mini", type: "button", text: alert.lastRequestedAt ? "Relancer" : "Envoyer la demande", onclick: () => busy(button, async () => {
      const result = await api(`/api/st/${alert.subcontractorId}/request-documents`, { method: "POST", body: {} });
      when.textContent = `Demandé le ${dateFr(result.sentAt)}`;
      button.textContent = "Relancer";
      toast(result.simulated ? "Demande enregistrée (mode test : aucun e-mail réel)." : `Demande envoyée à ${alert.email}.`);
    }).catch(fail) });
    return [button, when];
  }

  views.compliance = async () => {
    setTitle("Conformité des sous-traitants", "Documents à jour avant contrat et paiement", "conformite");
    const { alerts, messaging } = await api("/api/compliance/st");
    const canSend = can("st.write") && messaging && messaging.mode !== "off";
    const blocked = alerts.filter((alert) => alert.blocked).length;
    const expiring = alerts.filter((alert) => !alert.blocked).length;
    const vigilance = alerts.filter((alert) => alert.urssafToRequest && alert.vigilanceRequired).length;
    fill(view, el("section", { class: "card" }, [
      el("div", { class: "stats compact-stats" }, [
        stat("Bloqués", String(blocked), "contrat et paiement suspendus", blocked ? "bad" : "ok"),
        stat("Expirent sous 30 jours", String(expiring), "à redemander maintenant", expiring ? "warn" : "ok"),
        stat("Vigilance à redemander", String(vigilance), "engagements de 5 000 € HT ou plus", vigilance ? "warn" : "ok"),
      ]),
      alerts.length
        ? el("div", { class: "table-wrap" }, el("table", { class: "table compliance" }, [
            el("thead", {}, el("tr", {}, ["Sous-traitant", "À mettre à jour", "Engagement en cours", ""].map((label) => el("th", { text: label })))),
            el("tbody", {}, alerts.map((alert) => el("tr", {}, [
              el("td", {}, [el("a", { class: "strong-link", href: `#st/${alert.subcontractorId}`, text: alert.name }), el("span", { class: "sub", text: alert.blocked ? "Bloqué : pas de contrat ni de paiement" : "À jour, mais pas pour longtemps" })]),
              el("td", {}, el("ul", { class: "issue-list" }, alert.issues.map((issue) => el("li", {}, [
                el("span", { class: `badge ${LEVEL_BADGE[issue.level][0]}`, text: LEVEL_BADGE[issue.level][1] }),
                el("span", { text: ` ${KIND_SHORT[issue.kind] || issue.kind}` }),
                issue.expiresOn ? el("small", { text: ` · ${issue.level === "expired" ? "depuis le" : "le"} ${dateFr(issue.expiresOn)}` }) : null,
              ])))),
              el("td", {}, alert.activeContracts
                ? [`${alert.activeContracts} contrat${alert.activeContracts > 1 ? "s" : ""} · ${money(alert.activeAmount)} HT`, alert.vigilanceRequired ? el("span", { class: "sub", text: "Vigilance obligatoire tous les 6 mois" }) : null]
                : el("span", { class: "muted", text: "Aucun contrat en cours" })),
              el("td", { class: "actions" }, requestCell(alert, canSend)),
            ]))),
          ]))
        : el("div", { class: "empty", text: "Tous les sous-traitants engagés ont leurs documents à jour. Rien n'expire dans les 30 prochains jours." }),
      el("p", { class: "muted small", text: canSend
        ? `Le bouton envoie au sous-traitant un e-mail avec la liste des documents${messaging.live ? "" : " (mode test : aucun envoi réel)"}. Une fois reçus, déposez-les dans sa fiche : l'alerte disparaît d'elle-même.`
        : "« Redemander » prépare un e-mail dans votre messagerie avec la liste des documents. Une fois reçus, déposez-les dans la fiche du sous-traitant : l'alerte disparaît d'elle-même." }),
    ]));
  };

  function stSheet(st = null) {
    const s = st || {};
    const f = {
      name: input({ value: s.name || "", placeholder: "SARL Carrelage Nord" }),
      siret: input({ value: s.siret || "", inputmode: "numeric" }),
      legalForm: input({ value: s.legalForm || "", placeholder: "SARL, SAS, EURL…" }),
      representative: input({ value: s.representative || "", placeholder: "Paul Martin, gérant" }),
      address: input({ value: s.address || "" }),
      lots: input({ value: (s.lots || []).join(", "), placeholder: "Carrelage, Faïence" }),
      contactName: input({ value: s.contactName || "" }),
      phone: input({ value: s.phone || "", type: "tel" }),
      email: input({ value: s.email || "", type: "email" }),
      notes: el("textarea", { rows: 2, value: s.notes || "" }),
      active: el("input", { type: "checkbox", checked: st ? st.active : true }),
    };
    // SIRET saisi → raison sociale, forme, adresse et dirigeant depuis l'annuaire des entreprises (§ 7).
    const lookupStatus = el("small", { class: "muted" });
    const lookup = el("button", { class: "secondary", type: "button", text: "Compléter", title: "Remplir depuis l'annuaire des entreprises", onclick: async (event) => {
      const siret = f.siret.value.replace(/\s/g, "");
      if (!/^\d{14}$/.test(siret)) return toast("Le SIRET contient 14 chiffres.", "error");
      await busy(event.currentTarget, async () => {
        const { company: found } = await api(`/api/st/siret/${siret}`);
        if (!f.name.value.trim()) f.name.value = found.name;
        if (found.legalForm) f.legalForm.value = found.legalForm;
        if (found.address) f.address.value = found.address;
        if (found.representative && !f.representative.value.trim()) f.representative.value = found.representative;
        lookupStatus.textContent = found.active ? `Trouvé : ${found.name}` : `${found.name} : établissement fermé`;
        lookupStatus.className = found.active ? "ok-text" : "error-text";
      }).catch(fail);
    } });
    sheet({
      title: st ? st.name : "Nouveau sous-traitant",
      body: [
        el("div", { class: "fields-2" }, [field("Raison sociale", f.name), el("label", {}, [el("span", { text: "SIRET" }), el("div", { class: "siret-row" }, [f.siret, lookup]), lookupStatus])]),
        el("div", { class: "fields-2" }, [field("Forme juridique", f.legalForm), field("Représentant (nom, qualité)", f.representative)]),
        field("Adresse du siège", f.address),
        field("Lots réalisés", f.lots, "Séparés par des virgules."),
        el("div", { class: "fields-2" }, [field("Contact", f.contactName), field("Téléphone", f.phone)]),
        field("E-mail", f.email),
        field("Notes", f.notes),
        el("label", { class: "check" }, [f.active, el("span", { text: "Actif" })]),
      ],
      actions: [{ label: "Enregistrer", primary: true, onClick: async () => {
        const body = Object.fromEntries(Object.entries(f).map(([key, node]) => [key, node.type === "checkbox" ? node.checked : node.value]));
        const { subcontractor } = await api("/api/st", { method: "POST", body: { ...body, id: st?.id } });
        if (st) await views.subcontractor(st.id);
        else window.location.hash = `#st/${subcontractor.id}`;
      } }],
    });
  }

  const DOC_KINDS = [["decennale", "Attestation décennale"], ["kbis", "Extrait Kbis"], ["urssaf", "Attestation de vigilance URSSAF"], ["rc_pro", "Attestation RC pro"], ["autre", "Autre document"]];

  views.subcontractor = async (id) => {
    const [{ subcontractor: st }, contractsList] = await Promise.all([api(`/api/st/${id}`), can("st.assign") || can("orders.read") ? api(`/api/st/${id}/contracts`).then((r) => r.contracts).catch(() => []) : Promise.resolve([])]);
    setTitle(st.name, "Sous-traitant", "sous-traitants");
    const writable = can("st.write");

    const docs = st.documents.length
      ? el("ul", { class: "list" }, st.documents.map((doc) => {
          const expired = doc.expiresOn && doc.expiresOn < todayIso();
          return el("li", {}, [
            el("span", { class: "name" }, [doc.kindLabel, el("small", { text: [doc.label !== doc.kindLabel ? doc.label : null, doc.insurer, doc.policyNumber && `police n° ${doc.policyNumber}`, doc.issuedOn && `délivrée le ${dateFr(doc.issuedOn)}`, doc.expiresOn ? `valable jusqu'au ${dateFr(doc.expiresOn)}` : "sans échéance"].filter(Boolean).join(" · ") })]),
            el("span", { class: "actions" }, [
              expired ? statusBadge("expired", "Expiré") : null,
              doc.url ? el("a", { class: "secondary mini", href: doc.url, target: "_blank", rel: "noopener", text: "Voir" }) : null,
              writable ? el("button", { class: "secondary mini", type: "button", text: "Retirer", onclick: async () => {
                if (!window.confirm(`Retirer « ${doc.kindLabel} » ?`)) return;
                await api(`/api/st/documents/${doc.id}`, { method: "DELETE" }).catch(fail);
                await views.subcontractor(id);
              } }) : null,
            ]),
          ]);
        }))
      : el("p", { class: "muted", text: "Aucun document." });

    const grids = st.grids.length
      ? el("div", { class: "table-wrap" }, el("table", { class: "table" }, [
          el("thead", {}, el("tr", {}, ["Version", "Période", "Statut", "Prix", ""].map((label) => el("th", { text: label })))),
          el("tbody", {}, st.grids.map((grid) => el("tr", { class: "clickable", onclick: () => (window.location.hash = `#grille/${grid.id}`) }, [
            el("td", { class: "strong", text: `V${grid.version}` }),
            el("td", { class: "nowrap", text: `${dateFr(grid.startsOn)} → ${dateFr(grid.endsOn)}` }),
            el("td", {}, statusBadge(grid.displayStatus, grid.statusLabel)),
            el("td", { text: String(grid.linesCount ?? "") }),
            el("td", { class: "muted small", text: grid.signedAt ? `signée le ${dateFr(grid.signedAt)}` : grid.sentAt ? `envoyée le ${dateFr(grid.sentAt)}` : "" }),
          ]))),
        ]))
      : el("p", { class: "muted", text: "Aucune grille : sans grille signée, ses lignes de devis restent bloquées." });

    const chantiers = (st.chantiers || []).length
      ? el("div", { class: "table-wrap" }, el("table", { class: "table" }, [
          el("thead", {}, el("tr", {}, ["Chantier", "Client", "Dates", "Lots confiés", "Main-d'œuvre"].map((label) => el("th", { text: label })))),
          el("tbody", {}, st.chantiers.map((chantier) => el("tr", {}, [
            el("td", { class: "strong" }, [chantier.name, chantier.archived ? el("span", { class: "sub", text: "Archivé" }) : null]),
            el("td", { text: chantier.client || "—" }),
            el("td", { class: "nowrap", text: chantier.startDate ? `${dateFr(chantier.startDate)} → ${dateFr(chantier.endDate)}` : "—" }),
            el("td", { text: chantier.lots.map((lot) => `${lot.name} (${Math.round(lot.progress)} %)`).join(", ") }),
            el("td", { class: "num", text: money(chantier.lots.reduce((total, lot) => total + lot.labor, 0)) }),
          ]))),
        ]))
      : el("p", { class: "muted", text: "Affecté à aucun lot de chantier pour l'instant. Il est proposé dans la liste des sous-traitants de chaque lot." });

    fill(view, 
      el("section", { class: "card" }, [
        el("div", { class: "card-head row" }, [
          el("div", {}, [el("h2", { text: "Fiche" }), el("p", { class: "muted small" }, [el("a", { class: "link", href: "#sous-traitants", text: "← Tous les sous-traitants" })])]),
          el("div", { class: "actions" }, [complianceBadge(st.compliance), writable ? el("button", { class: "secondary", type: "button", text: "Modifier", onclick: () => stSheet(st) }) : null]),
        ]),
        el("dl", { class: "facts" }, [
          fact("SIRET", [st.siret, st.legalForm].filter(Boolean).join(" · ") || "—"),
          fact("Représentant", st.representative || "—"),
          fact("Lots", st.lots.join(", ") || "—"),
          fact("Contact", [st.contactName, st.phone, st.email].filter(Boolean).join(" · ") || "—"),
          fact("Adresse", st.address || "—"),
        ]),
        st.compliance.issues.length ? el("div", { class: "alerts" }, st.compliance.issues.map((issue) => el("p", { class: issue.level === "expiring" ? "warning" : "blocking", text: `${issue.message}${issue.level !== "expiring" ? " : bons de commande bloqués" : ""}` }))) : null,
      ]),
      el("section", { class: "card" }, [
        el("div", { class: "card-head row" }, [
          el("div", {}, [el("h2", { text: "Documents obligatoires" }), el("p", { class: "muted small", text: "Décennale, Kbis (moins de 3 mois) et vigilance URSSAF (6 mois) à jour, sinon le bon de commande est bloqué." })]),
          writable ? el("button", { class: "secondary", type: "button", text: "Ajouter un document", onclick: () => documentSheet(st) }) : null,
        ]),
        docs,
      ]),
      el("section", { class: "card" }, [
        el("div", { class: "card-head row" }, [
          el("div", {}, [el("h2", { text: "Grilles de prix" }), el("p", { class: "muted small", text: "Une grille signée n'est plus modifiable : un changement de prix crée une nouvelle version." })]),
          writable ? el("button", { class: "primary", type: "button", text: "Nouvelle grille", onclick: (event) => newGrid(event.currentTarget, st) }) : null,
        ]),
        grids,
      ]),
      contractsList.length ? el("section", { class: "card" }, [
        el("div", { class: "card-head" }, [el("h2", { text: "Contrats de sous-traitance" }), el("p", { class: "muted small", text: "Générés à l'attribution des lots ; rangés aussi sur le devis signé." })]),
        el("div", { class: "table-wrap" }, el("table", { class: "table orders" }, [
          el("thead", {}, el("tr", {}, ["N°", "Chantier", "Statut", "Prix HT", ""].map((label, index) => el("th", { class: index === 3 ? "num" : "", text: label })))),
          el("tbody", {}, contractsList.map((item) => el("tr", {}, [
            el("td", { class: "nowrap strong", text: item.number }),
            el("td", {}, [item.clientName || "—", el("span", { class: "sub", text: [item.quoteNumber && `devis ${item.quoteNumber}`, item.startsOn && `${dateFr(item.startsOn)} → ${item.endsOn ? dateFr(item.endsOn) : "?"}`].filter(Boolean).join(" · ") })]),
            el("td", {}, statusBadge(item.status === "signed" ? "signed" : item.status === "sent" ? "sent" : item.status === "cancelled" ? "refused" : "draft", item.statusLabel)),
            el("td", { class: "num", text: money(item.price) }),
            el("td", { class: "actions" }, [
              el("a", { class: "secondary mini", href: `/api/contracts/${item.id}/pdf`, target: "_blank", rel: "noopener", text: "PDF" }),
              item.status !== "cancelled" ? el("a", { class: "secondary mini", href: `#devis/${item.quoteId}`, text: "Devis" }) : null,
            ]),
          ]))),
        ])),
      ]) : null,
      el("section", { class: "card" }, [
        el("div", { class: "card-head" }, [el("h2", { text: "Chantiers et planning" }), el("p", { class: "muted small", text: "Lots de chantier confiés à ce sous-traitant." })]),
        chantiers,
      ]),
    );
  };

  function fact(label, value) {
    return el("div", {}, [el("dt", { text: label }), el("dd", { text: value })]);
  }

  function documentSheet(st) {
    const kind = el("select", {}, options(DOC_KINDS, "decennale"));
    const expires = input({ type: "date" });
    const label = input({ placeholder: "Facultatif" });
    const insurer = input({ placeholder: "SMABTP, AXA…" });
    const policy = input({ placeholder: "N° de police" });
    const issued = input({ type: "date" });
    const file = el("input", { type: "file", accept: "application/pdf,image/*" });
    const hint = el("small");
    // Assureur et police pour les assurances, date de délivrance pour URSSAF et Kbis : repris dans les contrats.
    const insuranceFields = el("div", { class: "fields-2" }, [field("Assureur", insurer), field("N° de police", policy)]);
    const issuedField = field("Délivrée le", issued);
    const refreshHint = () => {
      hint.textContent = { urssaf: "Vide : 6 mois à partir d'aujourd'hui.", kbis: "Vide : 3 mois à partir d'aujourd'hui.", autre: "Facultatif." }[kind.value] || "Obligatoire : date de fin indiquée sur l'attestation.";
      insuranceFields.hidden = !["decennale", "rc_pro"].includes(kind.value);
      issuedField.hidden = !["urssaf", "kbis"].includes(kind.value);
    };
    kind.addEventListener("change", refreshHint);
    refreshHint();
    sheet({
      title: `Document · ${st.name}`,
      body: [field("Type", kind), insuranceFields, issuedField, el("label", {}, [el("span", { text: "Valable jusqu'au" }), expires, hint]), field("Précision", label), field("Fichier", file)],
      actions: [{ label: "Ajouter", primary: true, onClick: async () => {
        await api(`/api/st/${st.id}/documents`, { method: "POST", body: { kind: kind.value, expiresOn: expires.value || null, issuedOn: issued.value || null, insurer: insurer.value, policyNumber: policy.value, label: label.value, file: await filePayload(file.files[0]) } });
        await views.subcontractor(st.id);
      } }],
    });
  }

  async function newGrid(button, st) {
    await busy(button, async () => {
      const start = todayIso();
      const end = addMonthsIso(start, 12);
      const { grid } = await api("/api/grids", { method: "POST", body: { subcontractorId: st.id, startsOn: start, endsOn: end, lines: [] } });
      window.location.hash = `#grille/${grid.id}`;
    }).catch(fail);
  }

  // ---------- Grille de prix ----------

  views.grid = async (id) => {
    const { grid } = await api(`/api/grids/${id}`);
    setTitle(`Grille V${grid.version} · ${grid.subcontractorName}`, "Grille de prix sous-traitant", "sous-traitants");
    const editable = can("st.write") && ["draft", "sent"].includes(grid.status);
    let lines = grid.lines.map((line) => ({ ...line }));
    const startsOn = input({ type: "date", value: grid.startsOn, disabled: !editable });
    const endsOn = input({ type: "date", value: grid.endsOn, disabled: !editable });
    const notes = el("textarea", { rows: 2, value: grid.notes || "", disabled: !editable });
    const table = el("div");
    const state = el("p", { class: "save-state" });
    let changed = false;
    const markChanged = () => {
      changed = true;
      state.textContent = grid.status === "sent" ? "Modifications non enregistrées : la grille repassera en brouillon." : "Modifications non enregistrées.";
    };
    [startsOn, endsOn, notes].forEach((node) => node.addEventListener("input", markChanged));

    const renderTable = () => {
      if (!lines.length) {
        fill(table, el("div", { class: "empty", text: editable ? "Ajoutez les ouvrages que ce sous-traitant réalise, avec son prix." : "Grille vide." }));
        return;
      }
      fill(table, el("div", { class: "table-wrap" }, el("table", { class: "table" }, [
        el("thead", {}, el("tr", {}, ["Code", "Ouvrage", "Unité", "Prix MO HT", "Fourniture incluse", "Prix fourniture HT", ""].map((label, index) => el("th", { class: index === 3 || index === 5 ? "num" : "", text: label })))),
        el("tbody", {}, lines.map((line, index) => {
          const labor = numberInput(line.laborPrice, { class: "n wide", disabled: !editable, style: "width:100px;text-align:right", "aria-label": `Prix ${line.code}` });
          const included = el("input", { type: "checkbox", checked: line.supplyIncluded, disabled: !editable, "aria-label": "Fourniture incluse" });
          const supply = numberInput(line.supplyPrice, { disabled: !editable || !line.supplyIncluded, style: "width:100px;text-align:right", "aria-label": "Prix fourniture" });
          labor.addEventListener("input", () => { line.laborPrice = P.num(labor.value); markChanged(); });
          supply.addEventListener("input", () => { line.supplyPrice = P.num(supply.value); markChanged(); });
          included.addEventListener("change", () => { line.supplyIncluded = included.checked; if (!included.checked) line.supplyPrice = null; markChanged(); renderTable(); });
          return el("tr", {}, [
            el("td", { class: "code" }, el("span", { class: "code-cut", title: line.code, text: line.code })),
            el("td", {}, [el("strong", { text: line.label }), el("span", { class: "sub", text: line.lotName })]),
            el("td", { text: line.unit }),
            el("td", { class: "num" }, editable ? labor : money(line.laborPrice)),
            el("td", {}, included),
            el("td", { class: "num" }, editable ? supply : line.supplyIncluded ? money(line.supplyPrice) : "—"),
            el("td", {}, editable ? el("button", { class: "icon-btn", type: "button", "aria-label": "Retirer", text: "×", onclick: () => { lines.splice(index, 1); markChanged(); renderTable(); } }) : null),
          ]);
        })),
      ])));
    };

    const save = async () => {
      if (lines.some((line) => line.laborPrice === null || line.laborPrice === undefined)) throw new Error("Indiquez un prix de main-d'œuvre sur chaque ligne (0 si inclus ailleurs).");
      await api(`/api/grids/${id}`, { method: "PUT", body: { startsOn: startsOn.value, endsOn: endsOn.value, notes: notes.value, lines } });
      changed = false;
    };
    window.ND.setLeaveHook(async () => {
      if (changed && window.confirm("Enregistrer les modifications de la grille avant de quitter ?")) await save();
    });

    const addItems = async () => {
      const choice = await libraryPicker({ title: "Ouvrages de la grille", confirmLabel: "Ajouter à la grille" });
      if (!choice) return;
      const present = new Set(lines.map((line) => line.itemId));
      choice.items.filter((item) => !present.has(item.id)).forEach((item) => lines.push({ itemId: item.id, code: item.code, label: item.label, unit: item.unit, lotName: item.lotName, laborPrice: item.laborCost ?? null, supplyIncluded: false, supplyPrice: null }));
      markChanged();
      renderTable();
    };

    const actions = [el("a", { class: "secondary", href: `/api/grids/${id}/pdf`, target: "_blank", rel: "noopener", text: editable ? "PDF à signer" : "PDF de la grille" })];
    if (grid.signedUrl) actions.push(el("a", { class: "secondary", href: grid.signedUrl, target: "_blank", rel: "noopener", text: "Grille signée" }));
    if (can("st.write")) {
      if (editable) {
        actions.push(el("button", { class: "secondary", type: "button", text: "Ajouter des ouvrages", onclick: addItems }));
        actions.push(el("button", { class: "primary", type: "button", text: "Enregistrer", onclick: (event) => busy(event.currentTarget, async () => { await save(); toast("Grille enregistrée."); await views.grid(id); }).catch(fail) }));
        actions.push(el("button", { class: "secondary", type: "button", text: grid.status === "sent" ? "Renvoyer" : "Marquer envoyée", onclick: (event) => busy(event.currentTarget, async () => {
          if (changed) await save();
          await api(`/api/grids/${id}/send`, { method: "POST", body: {} });
          toast("Grille marquée envoyée. Transmettez le PDF au sous-traitant pour signature.");
          await views.grid(id);
        }).catch(fail) }));
        actions.push(el("button", { class: "primary", type: "button", text: "Déposer la grille signée", onclick: () => signedSheet() }));
      } else {
        actions.push(el("button", { class: "secondary", type: "button", text: "Nouvelle version", onclick: (event) => busy(event.currentTarget, async () => {
          const { grid: next } = await api(`/api/grids/${id}/new-version`, { method: "POST", body: {} });
          window.location.hash = `#grille/${next.id}`;
        }).catch(fail) }));
      }
    }

    function signedSheet() {
      const file = el("input", { type: "file", accept: "application/pdf,image/*" });
      sheet({
        title: "Grille signée par le sous-traitant",
        intro: "Après dépôt, les prix ne sont plus modifiables et alimentent les devis. Une version signée plus ancienne sur la même période est remplacée.",
        body: [field("Document signé", file)],
        actions: [{ label: "Valider", primary: true, onClick: async () => {
          if (!file.files[0]) return toast("Joignez la grille signée.", "error"), false;
          if (changed) await save();
          await api(`/api/grids/${id}/signed`, { method: "POST", body: { file: await filePayload(file.files[0]) } });
          toast("Grille signée : ses prix sont utilisés dans les devis.");
          await views.grid(id);
        } }],
      });
    }

    const EVENTS = { sent: "Marquée envoyée", signed: "Signée", uploaded: "Document signé déposé", generated: "PDF généré" };
    fill(view, 
      el("section", { class: "card" }, [
        el("div", { class: "card-head row" }, [
          el("div", {}, [
            el("div", { class: "chips" }, [statusBadge(grid.displayStatus, grid.statusLabel)]),
            el("p", { class: "muted small" }, el("a", { class: "link", href: `#st/${grid.subcontractorId}`, text: `← ${grid.subcontractorName}` })),
          ]),
          el("div", { class: "actions" }, actions),
        ]),
        el("div", { class: "meta-grid" }, [
          el("label", {}, [el("span", { text: "Début" }), startsOn]),
          el("label", {}, [el("span", { text: "Fin" }), endsOn]),
          el("label", { class: "span-2" }, [el("span", { text: "Notes" }), notes]),
        ]),
        state,
      ]),
      el("section", { class: "card" }, [el("div", { class: "card-head" }, [el("h2", { text: `Prix (${lines.length})` })]), table]),
      grid.events.length
        ? el("section", { class: "card" }, [
            el("h2", { text: "Historique" }),
            el("ul", { class: "list" }, grid.events.map((event) => el("li", {}, [el("span", { class: "name", text: EVENTS[event.event] || event.event }), el("span", { class: "meta", text: dateTimeFr(event.at) })]))),
          ])
        : null,
    );
    renderTable();
  };
})();
