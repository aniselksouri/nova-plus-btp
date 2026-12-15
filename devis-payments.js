"use strict";

// Paiements et trésorerie (cahier des charges § 8) et vue patron (§ 11).
(() => {
  const { el, fill, api, can, money, pct, dateFr, todayIso, options, toast, fail, busy, filePayload, setTitle, sheet, field, input, stat, views, view } = window.ND;

  const TABS = [
    ["week", "Cette semaine"],
    ["client", "À encaisser"],
    ["st", "Sous-traitants"],
    ["supplier", "Matériaux"],
    ["commission", "Commissions"],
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
        el("td", {}, step.status === "paid" ? badge("ok", `Encaissée le ${dateFr(step.paidOn)}`)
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
      fill(body, [{ week: weekView, client: clientView, st: stView, supplier: supplierView, commission: commissionView }[tab]()].flat(4));
    };

    chantier.addEventListener("change", () => ((dossierFilter = chantier.value), reload().catch(fail)));
    fill(view, el("section", { class: "card pay-card" }, [
      statsBox,
      el("div", { class: "toolbar pay-toolbar" }, [tabsBar, field("Chantier", chantier), el("button", { class: "secondary", type: "button", text: "Relances", onclick: () => remindersSheet().catch(fail) })]),
      body,
      el("p", { class: "muted small", text: "Saisie manuelle en attendant iPaidThat : encaissements, factures reçues et paiements passeront en automatique une fois la banque branchée." }),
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
