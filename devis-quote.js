"use strict";

// Éditeur de devis et d'avenant : lignes par lot, coûts ST de la grille, marges, TVA par ligne,
// totaux et alertes en direct, envoi, signature sur place ou dépôt, bons de commande ST.

(() => {
  const { P, el, fill, api, can, money, pct, fr, dateFr, dateTimeFr, options, toast, fail, busy, filePayload, statusBadge, setTitle, sheet, field, input, numberInput, signaturePad, libraryPicker, stat, views, view } = window.ND;

  const MODE_LABELS = { both: "MO + fourn.", labor: "MO seule", supply: "Fourn. seule" };
  const SCOPE_LABELS = { labor: "ST : main-d'œuvre", both: "ST : MO + fourniture", supply: "ST : fourniture", none: "MO interne" };
  const EVENT_LABELS = { generated: "Document généré", sent: "Marqué envoyé", opened: "Ouvert", signed: "Signé", refused: "Refusé", reminder: "Relance", uploaded: "Document déposé" };
  const RERENDER = ["laborCost", "laborPriceOverride", "supplyPriceOverride", "supplyPublicPrice", "laborMargin", "supplyMargin"];
  const NUMERIC = ["unitPrice", "quantity", "laborCost", "laborMargin", "supplyProCost", "supplyMargin", "supplyPublicPrice", "laborPriceOverride", "supplyPriceOverride"];

  let keySeq = 0;
  const withKey = (line) => ({ ...line, _k: line._k || `k${++keySeq}` });

  views.quote = async (id) => {
    const ctx = window.ND.ctx;
    const [{ quote: initial }, stList] = await Promise.all([api(`/api/quotes/${id}`), api("/api/st").catch(() => ({ subcontractors: [] }))]);
    let quote = initial;
    const subcontractors = stList.subcontractors || [];
    const stById = new Map(subcontractors.map((st) => [st.id, st]));
    const editable = quote.status === "draft" && can("quotes.write");
    const costs = quote.canSeeCosts;
    const vatRates = ctx.company.billing.vatRates || [20, 10, 5.5];
    const minimumNet = ctx.company.margins.minimumNet;
    // Budget ST par lot : patron uniquement (le serveur ne l'envoie qu'à lui).
    const seesBudget = can("quotes.st_budget") && costs;
    const targetMargin = seesBudget ? (ctx.company.margins.target ?? ctx.company.margins.labor) : null;
    let budgetMode = "lot"; // « lot » ou « group » (tout à une entreprise)
    let budgetPick = null; // lots cochés en mode entreprise (null = tous)

    // ---------- État et sauvegarde ----------
    let lines = quote.lines.map(withKey);
    let meta = { title: quote.title || "", commercialId: quote.commercialId || "", validDays: quote.validDays, workStartOn: quote.workStartOn || "", executionDelay: quote.executionDelay || "", schedule: (quote.schedule || []).map((s) => ({ ...s })), scheduleMode: quote.scheduleMode, notes: quote.notes || "" };
    const selected = new Set();
    const openDetails = new Set();
    let dirty = false;
    let saving = null;
    let saveTimer = null;
    let saveError = null;
    let saveStateNode = null;

    const payload = () => ({
      ...meta,
      validDays: P.num(meta.validDays),
      lines: lines.map(({ _k, subcontractorName, ...line }) => line),
    });

    async function save() {
      clearTimeout(saveTimer);
      if (saving) {
        await saving;
        if (!dirty) return;
      }
      if (!dirty || !editable) return;
      dirty = false;
      const keys = lines.map((line) => line._k);
      renderSaveState("saving");
      saving = api(`/api/quotes/${id}`, { method: "PUT", body: payload() })
        .then(({ quote: fresh }) => {
          saveError = null;
          quote = fresh;
          if (!dirty) {
            // Aucune saisie pendant l'enregistrement : on reprend les lignes du serveur (prix de grille à jour).
            const before = JSON.stringify(lines.map(stripVolatile));
            lines = fresh.lines.map((line, index) => ({ ...line, _k: keys[index] || `k${++keySeq}` }));
            if (JSON.stringify(lines.map(stripVolatile)) !== before) renderLines();
            else updateComputed();
          } else {
            // Saisie en cours : on récupère seulement les identifiants des nouvelles lignes.
            fresh.lines.forEach((line, index) => {
              const local = lines.find((candidate) => candidate._k === keys[index]);
              if (local && !local.id) local.id = line.id;
            });
          }
          renderSaveState();
        })
        .catch((error) => {
          saveError = error.message;
          dirty = true;
          renderSaveState();
          fail(error);
        })
        .finally(() => (saving = null));
      await saving;
      if (dirty && !saveError) await save();
    }
    const scheduleSave = (delay = 700) => {
      if (!editable) return;
      dirty = true;
      renderSaveState("pending");
      clearTimeout(saveTimer);
      saveTimer = setTimeout(() => save(), delay);
    };
    const flush = async () => {
      if (dirty || saving) await save();
      if (saveError) throw new Error(`Enregistrement impossible : ${saveError}`);
    };
    window.ND.setLeaveHook(flush);
    const beforeUnload = (event) => {
      if (dirty || saving) {
        save();
        event.preventDefault();
        event.returnValue = "";
      }
    };
    window.addEventListener("beforeunload", beforeUnload);
    window.addEventListener("hashchange", () => window.removeEventListener("beforeunload", beforeUnload), { once: true });

    function stripVolatile(line) {
      const { _k, subcontractorName, ...rest } = line;
      return rest;
    }

    function computed() {
      if (!costs && editable) {
        // Pas de coûts côté navigateur : totaux de ligne recalculés localement, le reste vient du serveur.
        const server = quote.computed || {};
        return { ...server, lines: lines.map((line, index) => {
          const r = server.lines?.[index] || {};
          const unitPrice = P.num(line.unitPrice) ?? r.unitPrice ?? 0;
          return { ...r, unitPrice, sale: P.round2(unitPrice * (P.num(line.quantity) || 0)) };
        }) };
      }
      if (!costs || !editable) return quote.computed;
      const enriched = lines.map((line) => ({ ...line, subcontractorBlocked: line.subcontractorId ? Boolean(stById.get(line.subcontractorId)?.compliance?.blocked) : false }));
      const result = P.computeQuote({ lines: enriched, commissionRate: quote.commissionRate }, { minimumNetMargin: minimumNet, targetMargin, frozen: quote.status === "signed" });
      if (!quote.canSeeCommission) Object.assign(result, { commission: null, net: null, netRate: null, commissionRate: null });
      return result;
    }

    // ---------- Structure de la page ----------
    setTitle(`${quote.displayNumber} · ${quote.versionLabel}`, quote.dossier.clientName, "dossiers");
    const head = el("section", { class: "card" });
    const metaCard = el("section", { class: "card" });
    const linesCard = el("section", { class: "card" });
    const after = el("div", { class: "panel" });
    const summary = el("aside", { class: "summary" });
    fill(view, head, el("div", { class: "editor" }, [el("div", { class: "panel" }, [metaCard, linesCard, after]), summary]));

    renderHead();
    renderMeta();
    renderLines();
    renderAfter();

    // ---------- En-tête : statut et actions ----------
    function renderHead() {
      const actions = [];
      const pdfLink = el("a", { class: "secondary", href: `/api/quotes/${id}/pdf`, target: "_blank", rel: "noopener", text: quote.status === "signed" ? "PDF du devis" : "Aperçu PDF" });
      pdfLink.addEventListener("click", async (event) => {
        if (!dirty && !saving) return;
        event.preventDefault();
        await flush().then(() => window.open(pdfLink.href, "_blank", "noopener")).catch(fail);
      });
      actions.push(pdfLink);
      if (quote.signedUrl) actions.push(el("a", { class: "secondary", href: quote.signedUrl, target: "_blank", rel: "noopener", text: "Document signé" }));
      if (can("quotes.write")) {
        if (["draft", "sent"].includes(quote.status)) {
          actions.push(el("button", { class: "secondary", type: "button", text: quote.status === "sent" ? "Renvoyer" : "Marquer envoyé", onclick: (event) => markSent(event.currentTarget) }));
          actions.push(el("button", { class: "secondary", type: "button", text: "Refusé", onclick: refuseSheet }));
        }
        if (["sent", "refused"].includes(quote.status)) actions.push(el("button", { class: "secondary", type: "button", text: "Nouvelle version", onclick: (event) => newVersion(event.currentTarget) }));
        if (["draft", "sent"].includes(quote.status)) {
          actions.push(el("button", { class: "secondary", type: "button", text: "Signer sur place", title: "Signature sur la tablette, ou dépôt du devis signé", onclick: signSheet }));
          actions.push(el("button", { class: "primary", type: "button", text: quote.signatureRequest?.status === "pending" ? "Renvoyer le lien" : "Envoyer pour signature", onclick: esignSheet }));
        }
        if (quote.status === "signed" && quote.amendmentNo === 0) actions.push(el("button", { class: "primary", type: "button", text: "Ajouter un avenant", onclick: amendmentSheet }));
      }
      const info = [];
      if (quote.status === "sent") info.push(`Envoyé le ${dateFr(quote.sentAt)} : il ne se modifie plus, créez une nouvelle version pour changer un prix.`);
      if (quote.status === "signed") info.push(`Signé le ${dateFr(quote.signedAt)}${quote.signature?.signerName ? ` par ${quote.signature.signerName}` : ""} : coûts, marges et commission sont figés.${quote.amendmentNo === 0 ? " Toute modification passe par un avenant." : ""}`);
      if (quote.withdrawalUntil) info.push(`Délai de rétractation jusqu'au ${dateFr(quote.withdrawalUntil)}${quote.earlyStartRequested ? " (démarrage anticipé demandé par le client)" : ""}.`);
      const request = quote.signatureRequest;
      if (request && ["draft", "sent"].includes(quote.status)) {
        if (request.status === "pending") info.push(`Signature électronique : lien envoyé le ${dateFr(request.sentAt)} à ${request.email}${request.viewedAt ? `, ouvert le ${dateFr(request.viewedAt)}` : ", pas encore ouvert"} · code ${request.channel === "sms" ? `par SMS au ${request.phoneMasked}` : "par e-mail"} · valable jusqu'au ${dateFr(request.expiresAt)}.`);
        else if (["expired", "locked"].includes(request.status)) warnings.push(`Signature électronique : ${request.statusLabel.toLowerCase()}. Renvoyez un lien au client.`);
        else if (request.status === "cancelled" && request.cancelReason === "Envoi impossible") warnings.push("Signature électronique : l'e-mail n'a pas pu partir. Vérifiez l'adresse du client et réessayez.");
      }
      if (quote.status === "refused") info.push(`Refusé le ${dateFr(quote.refusedAt)}${quote.refusalReason ? ` : ${quote.refusalReason}` : ""}.`);
      if (quote.status === "superseded") info.push("Remplacé par une version plus récente.");
      const approval = quote.marginApproval;
      if (approval?.status === "approved" && quote.status === "signed") info.push(`Marge sous le minimum validée par ${approval.decidedByName || "le patron"}${approval.reason ? ` · motif : ${approval.reason}` : ""}.`);
      const warnings = [];
      if (quote.forced) warnings.push("Signature forcée par l'administrateur malgré une alerte bloquante.");
      if (["draft", "sent"].includes(quote.status) && ctx.company.hasInsurance === false) warnings.push("Assurance décennale non renseignée (Administration › Entreprise) : cette mention obligatoire manque sur le PDF.");
      if (["draft", "sent"].includes(quote.status) && !quote.workStartOn && !quote.executionDelay) warnings.push("À renseigner avant l'envoi : délai d'exécution ou date de début des travaux (mention obligatoire du devis).");
      if (quote.status === "signed" && quote.signature?.reducedVat?.certified) info.push(`TVA à taux réduit (${quote.signature.reducedVat.rates.map((rate) => `${fr(rate)} %`).join(", ")}) : attestation du client signée avec le devis.`);
      const siblings = quote.siblings.filter((s) => s.amendmentNo === quote.amendmentNo);
      fill(head, 
        el("div", { class: "card-head row" }, [
          el("div", {}, [
            el("div", { class: "chips" }, [
              statusBadge(quote.status, quote.statusLabel),
              ...siblings.map((s) => el("a", { class: `chip${s.id === id ? " current" : ""}`, href: `#devis/${s.id}`, text: `V${s.version} · ${s.statusLabel}` })),
            ]),
            el("p", { class: "muted small" }, [el("a", { class: "link", href: `#dossier/${quote.dossierId}`, text: `← Dossier ${quote.dossier.clientName}` }), quote.dossier.offPremises ? " · contrat hors établissement" : ""]),
          ]),
          el("div", { class: "actions" }, actions),
        ]),
        info.length || warnings.length ? el("div", { class: "alerts" }, [
          ...info.map((message) => el("p", { class: quote.status === "refused" ? "warning" : "fine", text: message })),
          ...warnings.map((message) => el("p", { class: "warning", text: message })),
        ]) : null,
      );
    }

    // Signature électronique à distance : lien par e-mail, code par SMS, preuves et PDF signé automatiques.
    function esignSheet() {
      const request = quote.signatureRequest;
      const name = input({ value: request?.signerName || quote.dossier.clientName || "" });
      const email = input({ type: "email", value: request?.email || quote.dossier.clientEmail || "", placeholder: "client@exemple.fr", autocomplete: "off" });
      const phone = input({ type: "tel", value: quote.dossier.clientPhone || "", placeholder: "06 12 34 56 78", autocomplete: "off" });
      const total = quote.computed?.total;
      sheet({
        title: quote.amendmentNo ? "Envoyer l'avenant pour signature" : "Envoyer le devis pour signature",
        intro: `${quote.amendmentNo ? `Avenant ${quote.amendmentNo} · ` : ""}Devis ${quote.number}${total !== undefined ? ` · ${money(total)} TTC` : ""}`,
        body: [
          el("ol", { class: "esign-steps" }, [
            el("li", { text: "Le client reçoit un lien personnel par e-mail." }),
            el("li", { text: "Il lit le devis, donne son accord et signe au doigt sur son téléphone." }),
            el("li", { text: "Un code par SMS confirme que c'est bien lui." }),
            el("li", { text: "Le devis passe en « Signé », le chantier est créé et le client reçoit son exemplaire avec le certificat." }),
          ]),
          field("Signataire", name),
          el("div", { class: "fields-2" }, [field("E-mail du client", email), field("Mobile du client", phone, "Sans mobile, le code part par e-mail (preuve plus faible).")]),
          request?.status === "pending" ? el("p", { class: "warning small", text: "Le lien envoyé précédemment sera annulé : seul le nouveau lien fonctionnera." }) : null,
          quote.status === "draft" ? el("p", { class: "muted small", text: "L'envoi fige les prix de cette version, comme « Marquer envoyé »." }) : null,
        ],
        actions: [{ label: "Envoyer le lien", primary: true, onClick: async () => {
          if (!email.value.trim()) return toast("Indiquez l'e-mail du client.", "error"), false;
          await flush();
          const result = await api(`/api/quotes/${id}/esign`, { method: "POST", body: { signerName: name.value, email: email.value, phone: phone.value } });
          toast(`Lien de signature envoyé à ${result.request.email}.`);
          await views.quote(id);
        } }],
      });
    }

    async function markSent(button) {
      await busy(button, async () => {
        await flush();
        ({ quote } = await api(`/api/quotes/${id}/send`, { method: "POST", body: {} }));
        toast("Devis marqué envoyé : les prix sont figés pour cette version. Envoyez le PDF au client.");
        await views.quote(id);
      }).catch(fail);
    }

    function refuseSheet() {
      const reason = input({ placeholder: "Trop cher, délai, concurrent…" });
      sheet({
        title: "Devis refusé",
        body: [field("Motif (facultatif)", reason, "Sert au suivi commercial ; une nouvelle version reste possible.")],
        actions: [{ label: "Marquer refusé", danger: true, onClick: async () => {
          await flush();
          await api(`/api/quotes/${id}/refuse`, { method: "POST", body: { reason: reason.value } });
          await views.quote(id);
        } }],
      });
    }

    async function newVersion(button) {
      await busy(button, async () => {
        const { quote: fresh } = await api(`/api/quotes/${id}/new-version`, { method: "POST", body: {} });
        toast(`Version ${fresh.version} créée : l'ancienne est conservée.`);
        window.location.hash = `#devis/${fresh.id}`;
      }).catch(fail);
    }

    function amendmentSheet() {
      const title = input({ placeholder: "Travaux supplémentaires" });
      const mode = el("select", {}, options([["separate", "Payé à part (50 % signature, 50 % fin)"], ["merge", "Ajouté aux échéances restantes"]], "separate"));
      sheet({
        title: `Avenant au devis ${quote.number}`,
        intro: "Mêmes ouvrages, ST et marges. Quantités négatives possibles pour une moins-value.",
        body: [field("Objet", title), field("Échéancier", mode)],
        actions: [{ label: "Créer l'avenant", primary: true, onClick: async () => {
          const { quote: fresh } = await api(`/api/quotes/${id}/amendment`, { method: "POST", body: { title: title.value, scheduleMode: mode.value } });
          window.location.hash = `#devis/${fresh.id}`;
        } }],
      });
    }

    // ---------- Conditions du devis ----------
    function renderMeta() {
      const disabled = !editable;
      const commercial = el("select", { disabled: disabled || ctx.user.role === "commercial" }, options([["", "—"], ...ctx.commercials.map((c) => [c.id, c.displayName])], meta.commercialId));
      commercial.addEventListener("change", () => {
        meta.commercialId = commercial.value;
        scheduleSave(0);
      });
      const bind = (node, key, transform = (v) => v) => {
        node.addEventListener("input", () => (meta[key] = transform(node.value)));
        node.addEventListener("change", () => scheduleSave(200));
        return node;
      };
      const title = bind(input({ value: meta.title, disabled, placeholder: quote.amendmentNo ? "Objet de l'avenant" : "Rénovation salle de bain" }), "title");
      const validDays = bind(input({ type: "number", min: 1, max: 365, value: meta.validDays, disabled }), "validDays");
      const workStart = bind(input({ type: "date", value: meta.workStartOn, disabled }), "workStartOn");
      const executionDelay = bind(input({ value: meta.executionDelay, disabled, maxlength: 120, placeholder: "3 semaines à compter du démarrage" }), "executionDelay");
      const notes = bind(el("textarea", { rows: 2, value: meta.notes, disabled, placeholder: "Conditions particulières imprimées sur le devis" }), "notes");

      const scheduleRows = el("div", { class: "schedule-edit" });
      const scheduleTotal = el("small");
      const renderSchedule = () => {
        const total = P.round2(meta.schedule.reduce((sum, step) => sum + (P.num(step.percent) || 0), 0));
        scheduleTotal.textContent = total === 100 ? "Total 100 %" : `Total ${fr(total)} % : l'échéancier doit faire 100 %`;
        scheduleTotal.className = total === 100 ? "muted" : "error-text";
        fill(scheduleRows, 
          ...meta.schedule.map((step, index) => {
            const label = input({ value: step.label, disabled, "aria-label": `Échéance ${index + 1}` });
            const percent = numberInput(step.percent, { disabled, "aria-label": `Pourcentage échéance ${index + 1}` });
            label.addEventListener("input", () => (step.label = label.value));
            percent.addEventListener("input", () => {
              step.percent = P.num(percent.value) ?? 0;
              const t = P.round2(meta.schedule.reduce((sum, s) => sum + (P.num(s.percent) || 0), 0));
              scheduleTotal.textContent = t === 100 ? "Total 100 %" : `Total ${fr(t)} % : l'échéancier doit faire 100 %`;
              scheduleTotal.className = t === 100 ? "muted" : "error-text";
            });
            const commit = () => {
              const t = P.round2(meta.schedule.reduce((sum, s) => sum + (P.num(s.percent) || 0), 0));
              if (t === 100) scheduleSave(200);
            };
            label.addEventListener("change", commit);
            percent.addEventListener("change", commit);
            return el("div", { class: "row" }, [label, percent, editable && meta.schedule.length > 1 ? el("button", { class: "icon-btn", type: "button", title: "Retirer", "aria-label": "Retirer l'échéance", text: "×", onclick: () => { meta.schedule.splice(index, 1); renderSchedule(); } }) : el("span")]);
          }),
          editable ? el("button", { class: "link", type: "button", text: "+ Ajouter une échéance", onclick: () => { meta.schedule.push({ label: "Échéance", percent: 0 }); renderSchedule(); } }) : null,
        );
      };
      renderSchedule();

      const scheduleMode = quote.amendmentNo
        ? el("select", { disabled }, options([["separate", "Payé à part"], ["merge", "Ajouté aux échéances du devis"]], meta.scheduleMode))
        : null;
      scheduleMode?.addEventListener("change", () => {
        meta.scheduleMode = scheduleMode.value;
        scheduleSave(0);
      });

      fill(metaCard, 
        el("div", { class: "card-head" }, [el("h2", { text: quote.amendmentNo ? "Avenant" : "Conditions" })]),
        el("div", { class: "meta-grid" }, [
          el("label", { class: "span-2" }, [el("span", { text: "Objet" }), title]),
          el("label", {}, [el("span", { text: "Commercial" }), commercial]),
          el("label", {}, [el("span", { text: "Validité (jours)" }), validDays]),
          el("label", {}, [el("span", { text: "Début des travaux prévu" }), workStart]),
          el("label", {}, [el("span", { text: "Délai d'exécution" }), executionDelay]),
          scheduleMode ? el("label", {}, [el("span", { text: "Paiement de l'avenant" }), scheduleMode]) : null,
          el("div", { class: "field span-2" }, [el("span", { text: "Échéancier de paiement" }), scheduleRows, scheduleTotal]),
          el("label", { class: "span-2" }, [el("span", { text: "Conditions particulières" }), notes]),
        ]),
      );
    }

    // ---------- Lignes ----------
    function lotOrder() {
      const order = [];
      lines.forEach((line) => {
        const lot = line.lotName || "Divers";
        if (!order.includes(lot)) order.push(lot);
      });
      return order;
    }

    function costTag(line, result) {
      if (!P.includesLabor(line)) return null;
      if (line.stScope === "none") return el("span", { class: "cost-tag", text: "MO interne" });
      const grid = P.num(line.gridLaborCost);
      if (grid === null) return line.forced ? el("span", { class: "cost-tag warn", text: "Forcé (admin)" }) : el("span", { class: "cost-tag bad", text: line.subcontractorId ? "Aucun prix ST signé" : "ST à choisir" });
      const exception = result.exceptions.find((item) => item.kind === "cost");
      if (exception) return el("span", { class: "cost-tag warn", text: `Hors grille ${exception.diff > 0 ? "+" : ""}${money(exception.diff)} (${exception.diffRate > 0 ? "+" : ""}${fr(exception.diffRate)} %)` });
      return el("span", { class: "cost-tag ok", text: `Grille ${money(grid)}` });
    }

    function bindLine(node, line, key, { numeric = NUMERIC.includes(key), structural = false } = {}) {
      node.dataset.k = `${line._k}:${key}`;
      const read = () => (node.type === "checkbox" ? node.checked : numeric ? P.num(node.value) : node.value);
      if (node.tagName === "SELECT" || node.type === "checkbox") {
        node.addEventListener("change", () => {
          line[key] = read();
          if (key === "subcontractorId" || key === "stScope") line.laborCostSource = "grid";
          structural ? renderLines() : updateComputed();
          scheduleSave(structural ? 0 : 500);
        });
      } else {
        node.addEventListener("input", () => {
          line[key] = read();
          if (key === "laborCost") line.laborCostSource = "manual";
          updateComputed();
        });
        node.addEventListener("change", () => {
          // Après la sortie du champ (le focus est déjà sur le suivant) : badges grille / hors grille et motif.
          if (structural || RERENDER.includes(key)) setTimeout(renderLines, 0);
          scheduleSave(structural ? 0 : 700);
        });
      }
      return node;
    }

    function renderLines() {
      const active = document.activeElement?.dataset?.k;
      const caret = active && document.activeElement.selectionStart !== undefined ? [document.activeElement.selectionStart, document.activeElement.selectionEnd] : null;
      const result = computed();
      const byLine = new Map(lines.map((line, index) => [line._k, result.lines[index]]));
      const lotStats = new Map((result.lots || []).map((lot) => [lot.name, lot]));
      const columns = costs
        ? ["", "Ouvrage", "Qté", "Unité", "Prestation", "Sous-traitant", "Coût MO", "Marge MO", "Fourn. pro", "Marge F.", "TVA", "PU HT", "Total HT", ""]
        : ["Ouvrage", "Qté", "Unité", "TVA", "PU HT", "Total HT", ""];
      const rows = [];
      for (const lot of lotOrder()) {
        const stats = lotStats.get(lot);
        const lotLines = lines.filter((line) => (line.lotName || "Divers") === lot);
        rows.push(el("tr", { class: "group" }, el("td", { colspan: columns.length }, [
          lot,
          el("span", { class: "lot-stats", dataset: { outLot: lot }, text: lotStatsText(stats) }),
          editable && costs ? el("button", { class: "link small", type: "button", style: "margin-left:12px", text: "Marge du lot", onclick: () => marginSheet(lotLines, `lot ${lot}`) }) : null,
        ])));
        lotLines.forEach((line) => rows.push(...lineRows(line, byLine.get(line._k), columns.length)));
      }
      const table = lines.length
        ? el("div", { class: "lines-wrap" }, el("table", { class: "lines", style: costs ? "" : "min-width:640px" }, [
            el("thead", {}, el("tr", {}, columns.map((label, index) => el("th", { class: (costs ? index >= 11 && index <= 12 : index >= 4) ? "num" : "", text: label })))),
            el("tbody", {}, rows),
          ]))
        : el("div", { class: "empty", text: editable ? "Devis vide. Ajoutez des ouvrages depuis la bibliothèque : prix ST de la grille signée et marges sont repris automatiquement." : "Aucune ligne." });

      fill(linesCard, 
        el("div", { class: "card-head row" }, [
          el("div", {}, [el("h2", { text: "Ouvrages" }), costs ? el("p", { class: "muted small", text: "Vente = coût ÷ (1 − marge). Le prix ST vient de la grille signée du sous-traitant ; tout écart exige un motif." }) : editable ? el("p", { class: "muted small", text: "Prix de la bibliothèque. Une remise se fait sur le prix unitaire, avec un motif ; la jauge indique si la marge reste suffisante." }) : null]),
          editable ? el("div", { class: "actions" }, [
            el("button", { class: "secondary", type: "button", text: "Ligne libre", onclick: addFreeLine }),
            costs ? el("button", { class: "secondary", type: "button", text: "Marge du devis", onclick: () => marginSheet(lines, "devis entier") }) : null,
            el("button", { class: "primary", type: "button", text: "Ajouter depuis la bibliothèque", onclick: addFromLibrary }),
          ]) : null,
        ]),
        editable && selected.size ? bulkBar() : null,
        table,
      );
      updateComputed(result);
      if (active) {
        const node = linesCard.querySelector(`[data-k="${CSS.escape(active)}"]`);
        if (node) {
          node.focus();
          if (caret && node.setSelectionRange) try { node.setSelectionRange(...caret); } catch {}
        }
      }
    }

    function lotStatsText(stats) {
      if (!stats) return "";
      return `  ·  ${money(stats.sale)} HT${costs && stats.marginRate !== undefined ? `  ·  marge ${pct(stats.marginRate)}` : ""}`;
    }

    function lineRows(line, result, span) {
      if (!costs) {
        // Vue commerciale (cahier des charges § 3.2) : quantités, TVA et prix de vente ; jamais les coûts.
        if (!editable) {
          return [el("tr", {}, [
            el("td", { class: "label-cell" }, [el("strong", { text: line.label }), line.description ? el("span", { class: "sub muted small", text: line.description }) : null]),
            el("td", { class: "computed", text: fr(line.quantity) }),
            el("td", { text: line.unit }),
            el("td", { text: `${fr(line.vatRate)} %` }),
            el("td", { class: "computed", text: money(result?.unitPrice) }),
            el("td", { class: "computed strong", text: money(result?.sale) }),
            el("td", {}),
          ])];
        }
        const price = bindLine(numberInput(line.unitPrice ?? result?.unitPrice, { class: "n wide", "aria-label": "Prix unitaire HT" }), line, "unitPrice");
        const reason = result?.needsReason
          ? el("label", { class: `reason-inline${line.exceptionReason ? " filled" : ""}` }, [el("span", { text: line.exceptionReason ? "Motif du prix" : "Motif du prix (obligatoire)" }), bindLine(input({ value: line.exceptionReason || "", placeholder: "Ex. remise client fidèle", "aria-label": "Motif du prix" }), line, "exceptionReason")])
          : null;
        return [el("tr", {}, [
          el("td", { class: "label-cell" }, [bindLine(input({ value: line.label, "aria-label": "Libellé" }), line, "label"), line.code ? el("span", { class: "code code-cut wide", title: line.code, text: line.code }) : null, reason]),
          el("td", {}, bindLine(numberInput(line.quantity, { class: "n", "aria-label": "Quantité" }), line, "quantity")),
          el("td", {}, bindLine(input({ value: line.unit, style: "width:62px", "aria-label": "Unité" }), line, "unit")),
          el("td", {}, bindLine(el("select", { "aria-label": "TVA" }, options(vatRates.map((rate) => [rate, `${fr(rate)} %`]), line.vatRate)), line, "vatRate", { numeric: true })),
          el("td", {}, price),
          el("td", { class: "computed strong", dataset: { out: `${line._k}:total` } }),
          el("td", { class: "nowrap" }, el("button", { class: "icon-btn", type: "button", title: "Supprimer", "aria-label": "Supprimer la ligne", text: "×", onclick: () => removeLines([line._k]) })),
        ])];
      }
      const d = !editable;
      const isSelected = selected.has(line._k);
      const withLabor = P.includesLabor(line);
      const withSupply = P.includesSupply(line);
      const check = el("input", { type: "checkbox", checked: isSelected, disabled: d, "aria-label": `Sélectionner ${line.label}` });
      check.addEventListener("change", () => {
        check.checked ? selected.add(line._k) : selected.delete(line._k);
        renderLines();
      });
      const stSelect = bindLine(el("select", { disabled: d || line.stScope === "none", "aria-label": "Sous-traitant" }, options([["", "— à choisir —"], ...subcontractors.map((st) => [st.id, `${st.name}${st.compliance?.blocked ? " ⚠" : ""}`])], line.subcontractorId)), line, "subcontractorId", { structural: true });
      const scope = bindLine(el("select", { disabled: d, "aria-label": "Portée ST" }, options(Object.entries(SCOPE_LABELS), line.stScope)), line, "stScope", { structural: true });
      const expanded = openDetails.has(line._k);
      const exceptionNeeded = result.exceptions.length > 0;
      const row = el("tr", { class: isSelected ? "selected" : "" }, [
        el("td", {}, check),
        el("td", { class: "label-cell" }, [bindLine(input({ value: line.label, disabled: d, "aria-label": "Libellé" }), line, "label"), el("span", { class: "code code-cut wide", title: line.code || "", text: [line.code, line.subcontractorName && !line.subcontractorId ? line.subcontractorName : ""].filter(Boolean).join(" · ") })]),
        el("td", {}, bindLine(numberInput(line.quantity, { class: "n", disabled: d, "aria-label": "Quantité" }), line, "quantity")),
        el("td", {}, bindLine(input({ value: line.unit, disabled: d, style: "width:62px", "aria-label": "Unité" }), line, "unit")),
        el("td", {}, bindLine(el("select", { disabled: d, "aria-label": "Prestation" }, options(Object.entries(MODE_LABELS), line.mode)), line, "mode", { structural: true })),
        el("td", {}, el("div", { class: "st-cell" }, [stSelect, scope])),
        el("td", {}, withLabor ? [bindLine(numberInput(line.laborCost, { class: "n wide", disabled: d, "aria-label": "Coût main-d'œuvre unitaire" }), line, "laborCost"), costTag(line, result)] : el("span", { class: "muted", text: "—" })),
        el("td", {}, withLabor ? [bindLine(numberInput(line.laborMargin, { class: "n", disabled: d, "aria-label": "Marge prestation %" }), line, "laborMargin"), el("span", { class: "cost-tag", text: `→ ${money(result.laborUnit)}` })] : el("span", { class: "muted", text: "—" })),
        el("td", {}, withSupply ? bindLine(numberInput(line.supplyProCost, { class: "n wide", disabled: d, "aria-label": "Coût fourniture pro" }), line, "supplyProCost") : el("span", { class: "muted", text: "—" })),
        el("td", {}, withSupply ? [bindLine(numberInput(line.supplyMargin, { class: "n", disabled: d || supplyUsesPublic(line), "aria-label": "Marge fourniture %" }), line, "supplyMargin"), el("span", { class: "cost-tag", text: supplyUsesPublic(line) ? "prix public" : `→ ${money(result.supplyUnit)}` })] : el("span", { class: "muted", text: "—" })),
        el("td", {}, bindLine(el("select", { disabled: d, "aria-label": "TVA" }, options(vatRates.map((rate) => [rate, `${fr(rate)} %`]), line.vatRate)), line, "vatRate", { numeric: true })),
        el("td", { class: "computed", dataset: { out: `${line._k}:unit` } }),
        el("td", { class: "computed strong", dataset: { out: `${line._k}:total` } }),
        el("td", { class: "nowrap" }, [
          el("button", { class: "icon-btn", type: "button", title: "Détails", "aria-label": "Détails de la ligne", "aria-expanded": String(expanded), text: exceptionNeeded && !line.exceptionReason ? "!" : "⋯", onclick: () => { expanded ? openDetails.delete(line._k) : openDetails.add(line._k); renderLines(); } }),
          editable ? el("button", { class: "icon-btn", type: "button", title: "Supprimer", "aria-label": "Supprimer la ligne", text: "×", style: "margin-left:4px", onclick: () => removeLines([line._k]) }) : null,
        ]),
      ]);
      const out = [row];
      if (exceptionNeeded && !String(line.exceptionReason || "").trim() && editable) openDetails.add(line._k);
      if (openDetails.has(line._k)) out.push(detailsRow(line, result, span));
      return out;
    }

    function supplyUsesPublic(line) {
      const publicPrice = P.num(line.supplyPublicPrice);
      return line.supplyPricing === "public" || (line.supplyPricing !== "margin" && publicPrice !== null && publicPrice > 0);
    }

    function detailsRow(line, result, span) {
      const d = !editable;
      const exceptionNeeded = result.exceptions.length > 0;
      const reason = bindLine(input({ value: line.exceptionReason || "", disabled: d, placeholder: "Ex. accès difficile, urgence, négociation client" }), line, "exceptionReason");
      const fields = [
        el("label", { class: "span-2" }, [el("span", { text: "Description (imprimée sur le devis)" }), bindLine(el("textarea", { rows: 2, value: line.description || "", disabled: d }), line, "description")]),
        el("label", {}, [el("span", { text: "Lot" }), bindLine(input({ value: line.lotName || "", disabled: d, list: "lotNames" }), line, "lotName", { structural: true })]),
        el("label", {}, [el("span", { text: "Code" }), bindLine(input({ value: line.code || "", disabled: d }), line, "code")]),
      ];
      if (P.includesSupply(line)) {
        fields.push(
          el("label", {}, [el("span", { text: "Prix public fourniture" }), bindLine(numberInput(line.supplyPublicPrice, { disabled: d }), line, "supplyPublicPrice", { structural: true })]),
          el("label", {}, [el("span", { text: "Vente fourniture" }), bindLine(el("select", { disabled: d }, options([["auto", "Prix public s'il existe"], ["public", "Prix public"], ["margin", "Coût pro + marge"]], line.supplyPricing)), line, "supplyPricing", { structural: true })]),
          el("label", {}, [el("span", { text: "Fournisseur" }), bindLine(input({ value: line.supplier || "", disabled: d }), line, "supplier")]),
          el("label", {}, [el("span", { text: "PU fourniture forcé" }), bindLine(numberInput(line.supplyPriceOverride, { disabled: d, placeholder: money(result.supplyUnit) }), line, "supplyPriceOverride")]),
        );
      }
      if (P.includesLabor(line)) {
        fields.push(el("label", {}, [el("span", { text: "PU prestation forcé" }), bindLine(numberInput(line.laborPriceOverride, { disabled: d, placeholder: money(P.saleFromMargin(line.laborCost, line.laborMargin)) }), line, "laborPriceOverride")]));
      }
      if (exceptionNeeded || line.exceptionReason) {
        fields.push(el("label", { class: "span-2" }, [el("span", { text: exceptionNeeded ? "Motif de l'exception (obligatoire)" : "Motif" }), reason, el("small", { text: result.exceptions.map((item) => `${item.label} : ${money(item.reference)} → ${money(item.actual)} (${item.diffTotal > 0 ? "+" : ""}${money(item.diffTotal)} sur la ligne)`).join(" · ") })]));
      }
      const actions = [];
      if (editable && line.laborCostSource === "manual" && P.num(line.gridLaborCost) !== null) {
        actions.push(el("button", { class: "secondary mini", type: "button", text: `Revenir au prix de la grille (${money(line.gridLaborCost)})`, onclick: () => {
          line.laborCost = line.gridLaborCost;
          line.laborCostSource = "grid";
          renderLines();
          scheduleSave(0);
        } }));
      }
      if (line.gridEndsOn) actions.push(el("span", { class: "muted small", text: `Grille valable jusqu'au ${dateFr(line.gridEndsOn)}` }));
      if (can("quotes.force") && P.includesLabor(line) && line.stScope !== "none" && P.num(line.gridLaborCost) === null) {
        const forced = bindLine(el("input", { type: "checkbox", checked: line.forced, disabled: d }), line, "forced", { structural: true });
        actions.push(el("label", { class: "check" }, [forced, el("span", { text: "Forcer sans prix ST validé (administrateur, tracé)" })]));
      }
      return el("tr", { class: "details" }, el("td", { colspan: span }, [
        el("div", { class: "detail-grid" }, fields),
        actions.length ? el("div", { class: "actions", style: "margin-top:10px;justify-content:flex-start" }, actions) : null,
      ]));
    }

    function bulkBar() {
      const st = el("select", { "aria-label": "Sous-traitant des lignes sélectionnées" }, options([["", "Attribuer un sous-traitant…"], ...subcontractors.map((s) => [s.id, s.name])], ""));
      st.addEventListener("change", () => {
        if (!st.value) return;
        lines.filter((line) => selected.has(line._k)).forEach((line) => {
          line.subcontractorId = st.value;
          if (line.stScope === "none") line.stScope = "labor";
          line.laborCostSource = "grid";
        });
        renderLines();
        scheduleSave(0);
      });
      const scope = el("select", { "aria-label": "Portée ST des lignes sélectionnées" }, options([["", "Portée ST…"], ...Object.entries(SCOPE_LABELS)], ""));
      scope.addEventListener("change", () => {
        if (!scope.value) return;
        lines.filter((line) => selected.has(line._k)).forEach((line) => {
          line.stScope = scope.value;
          line.laborCostSource = "grid";
        });
        renderLines();
        scheduleSave(0);
      });
      return el("div", { class: "bulk" }, [
        `${selected.size} ligne(s)`,
        st,
        scope,
        el("button", { class: "secondary mini", type: "button", text: "Marge…", onclick: () => marginSheet(lines.filter((line) => selected.has(line._k)), `${selected.size} ligne(s)`) }),
        el("button", { class: "secondary mini", type: "button", text: "Supprimer", onclick: () => removeLines([...selected]) }),
        el("button", { class: "link", type: "button", text: "Désélectionner", onclick: () => { selected.clear(); renderLines(); } }),
      ]);
    }

    function removeLines(keys) {
      const set = new Set(keys);
      const count = lines.filter((line) => set.has(line._k)).length;
      if (count > 1 && !window.confirm(`Supprimer ${count} lignes du devis ?`)) return;
      lines = lines.filter((line) => !set.has(line._k));
      keys.forEach((key) => {
        selected.delete(key);
        openDetails.delete(key);
      });
      renderLines();
      scheduleSave(0);
    }

    function marginSheet(target, scopeLabel) {
      const labor = numberInput("", { placeholder: fr(ctx.company.margins.labor) });
      const supply = numberInput("", { placeholder: fr(ctx.company.margins.supply) });
      sheet({
        title: `Appliquer une marge · ${scopeLabel}`,
        intro: "Taux sur le prix de vente. Laisser vide pour ne pas changer. Les prix forcés de ces lignes sont retirés ; la fourniture passe en « coût pro + marge ».",
        body: [el("div", { class: "fields-2" }, [field("Marge prestation (%)", labor), field("Marge fourniture (%)", supply)])],
        actions: [{ label: "Appliquer", primary: true, onClick: () => {
          const keys = new Set(target.map((line) => line._k));
          const values = { labor: P.num(labor.value), supply: P.num(supply.value) };
          if (values.labor === null && values.supply === null) return toast("Indiquez au moins un taux.", "error"), false;
          if ([values.labor, values.supply].some((v) => v !== null && (v < 0 || v >= 95))) return toast("Le taux doit être compris entre 0 et 95 %.", "error"), false;
          const updated = P.applyMargin(lines.filter((line) => keys.has(line._k)), values);
          const byKey = new Map(updated.map((line) => [line._k, line]));
          lines = lines.map((line) => byKey.get(line._k) || line);
          renderLines();
          scheduleSave(0);
        } }],
      });
    }

    function addFreeLine() {
      const line = withKey({ id: null, itemId: null, code: "", lotName: lotOrder().slice(-1)[0] || "Divers", label: "Nouvelle ligne", description: "", unit: "u", quantity: 1, mode: "both", subcontractorId: null, stScope: "labor", laborCost: null, laborCostSource: "manual", laborMargin: ctx.company.margins.labor, supplyProCost: null, supplyPublicPrice: null, supplyPricing: "auto", supplyMargin: ctx.company.margins.supply, vatRate: ctx.company.billing.defaultVatRate ?? 20, exceptionReason: "", forced: false });
      lines.push(line);
      openDetails.add(line._k);
      renderLines();
      linesCard.querySelector(`[data-k="${line._k}:label"]`)?.select();
      scheduleSave();
    }

    async function addFromLibrary() {
      const choice = await libraryPicker({ withSubcontractor: costs, subcontractors });
      if (!choice) return;
      try {
        await flush();
        const keys = lines.map((line) => line._k);
        ({ quote } = await api(`/api/quotes/${id}/lines-from-library`, { method: "POST", body: { itemIds: choice.items.map((item) => item.id), subcontractorId: choice.subcontractorId } }));
        lines = quote.lines.map((line, index) => ({ ...line, _k: keys[index] || `k${++keySeq}` }));
        renderLines();
        toast(`${choice.items.length} ouvrage(s) ajouté(s).`);
      } catch (error) {
        fail(error);
      }
    }

    // ---------- Totaux en direct ----------
    function updateComputed(result = computed()) {
      lines.forEach((line, index) => {
        const r = result.lines[index];
        const unit = linesCard.querySelector(`[data-out="${line._k}:unit"]`);
        const total = linesCard.querySelector(`[data-out="${line._k}:total"]`);
        if (unit) unit.textContent = money(r?.unitPrice);
        if (total) fill(total, money(r?.sale), costs && r ? el("small", { text: `marge ${pct(r.marginRate)}` }) : "");
      });
      const lots = new Map((result.lots || []).map((lot) => [lot.name, lot]));
      linesCard.querySelectorAll("[data-out-lot]").forEach((node) => (node.textContent = lotStatsText(lots.get(node.dataset.outLot))));
      renderSummary(result);
    }

    function renderSaveState(state) {
      if (!saveStateNode) return;
      if (!editable) saveStateNode.textContent = quote.status === "draft" ? "Lecture seule" : "Version figée";
      else if (saveError) {
        saveStateNode.textContent = `Non enregistré : ${saveError}`;
        saveStateNode.className = "save-state error";
        return;
      } else saveStateNode.textContent = state === "saving" ? "Enregistrement…" : state === "pending" || dirty ? "Modifications en cours…" : "Enregistré";
      saveStateNode.className = "save-state";
    }

    function renderSummary(result) {
      const rows = [
        ["Total HT", money(result.sale)],
        ...(result.vatLines || []).map((entry) => [`TVA ${fr(entry.rate)} % sur ${money(entry.base)}`, money(entry.vat)]),
      ];
      const totals = el("dl", { class: "totals" }, [
        ...rows.map(([label, value]) => el("div", {}, [el("dt", { text: label }), el("dd", { text: value })])),
        el("div", { class: "big" }, [el("dt", { text: "Total TTC" }), el("dd", { text: money(result.total) })]),
      ]);
      const blocks = [el("section", { class: "card" }, [el("h3", { text: "Montants client" }), totals])];
      if (costs && result.cost !== undefined) {
        const good = (rate) => (rate >= minimumNet ? "margin-good" : "margin-bad");
        const margins = el("dl", { class: "totals" }, [
          el("div", {}, [el("dt", { text: "Coût ST + fournitures" }), el("dd", { text: money(result.cost) })]),
          el("div", {}, [el("dt", { text: "Marge brute" }), el("dd", { text: `${money(result.margin)} · ${pct(result.marginRate)}` })]),
          el("div", {}, [el("dt", { text: "Main-d'œuvre" }), el("dd", { text: result.laborSale ? pct(((result.laborSale - result.laborCost) / result.laborSale) * 100) : "—" })]),
          el("div", {}, [el("dt", { text: "Fournitures" }), el("dd", { text: result.supplySale ? pct(((result.supplySale - result.supplyCost) / result.supplySale) * 100) : "—" })]),
          result.commission !== null && result.commission !== undefined ? el("div", {}, [el("dt", { text: `Commission ${fr(result.commissionRate)} %` }), el("dd", { text: `− ${money(result.commission)}` })]) : null,
          result.net !== null && result.net !== undefined ? el("div", { class: `big ${good(result.netRate)}` }, [el("dt", { text: "Marge nette" }), el("dd", { text: `${money(result.net)} · ${pct(result.netRate)}` })]) : null,
        ]);
        blocks.push(el("section", { class: "card" }, [el("h3", { text: "Rentabilité (interne)" }), margins, el("p", { class: "muted small", text: `Minimum fixé : ${fr(minimumNet)} % de marge nette.` })]));
      }
      if (!costs && result.gauge && quote.status !== "signed") blocks.push(gaugeCard(result.gauge));
      if (seesBudget && result.lots?.some((lot) => lot.budget)) blocks.push(budgetCard(result));
      // Décision à prendre : la carte du plancher de marge passe en tête du récapitulatif.
      const floor = floorCard(result);
      if (floor) blocks.unshift(floor);
      // Lot confié à un ST au prix convenu (validé) : l'absence de grille signée n'est plus un sujet.
      const settled = new Set((quote.stAssignments || []).filter((item) => item.status === "validated").flatMap((item) => item.lots));
      const alerts = (result.alerts || []).filter((alert) => !(alert.code === "no_st_price" && settled.has((quote.lines || [])[alert.lineIndex]?.lotName || "Divers")));
      if (costs) {
        blocks.push(el("section", { class: "card" }, [
          el("h3", { text: alerts.length ? `Alertes (${alerts.length})` : "Contrôles" }),
          el("div", { class: "alerts" }, alerts.length ? alerts.map((alert) => el("p", { class: alert.level, text: alert.message })) : [el("p", { class: "fine", text: "Prix ST validés, marges au-dessus du minimum." })]),
          result.blocking?.length && editable ? el("p", { class: "muted small", text: "Les alertes rouges bloquent la signature." }) : null,
        ]));
      } else if (result.blocking?.length && ["draft", "sent"].includes(quote.status)) {
        // Commerciale : ce qui bloque la signature, sans montant.
        blocks.push(el("section", { class: "card" }, [
          el("h3", { text: `À régler avant signature (${result.blocking.length})` }),
          el("div", { class: "alerts" }, result.blocking.map((alert) => el("p", { class: "blocking", text: alert.message }))),
          el("p", { class: "muted small", text: alert0(result.blocking) }),
        ]));
      }
      saveStateNode = el("p", { class: "save-state", role: "status" });
      blocks.push(saveStateNode);
      fill(summary, ...blocks);
      renderSaveState();
    }

    // ---------- Jauge de marge (cahier des charges § 3.2 : commerciale et assistante) ----------
    // Déclarations hoistées : appelées par renderSummary(), défini plus haut.
    function gaugeCard(gauge) {
      const GAUGE = {
        ok: { label: "Marge visée atteinte", hint: "Le devis peut partir." },
        warn: { label: "Marge correcte, sous l'objectif", hint: "Évitez une remise supplémentaire." },
        bad: { label: "Marge sous le minimum", hint: "Le devis ne part pas sans la validation du patron." },
      };
      // Sous le minimum mais validé par le patron (validation toujours couverte) : le devis peut partir.
      const approved = gauge.level === "bad" && quote.marginApproval?.status === "approved" && quote.marginApprovalHolds === true;
      const info = approved ? { label: GAUGE.bad.label, hint: "Validée par le patron : le devis peut partir." } : GAUGE[gauge.level] || GAUGE.warn;
      return el("section", { class: `card gauge-card ${gauge.level}` }, [
        el("h3", { text: "Marge du devis" }),
        el("div", { class: "gauge-bar", role: "img", "aria-label": info.label }, ["bad", "warn", "ok"].map((level) => el("span", { class: level === gauge.level ? `on ${level}` : level }))),
        el("p", { class: "gauge-label", text: info.label }),
        el("p", { class: "muted small", text: info.hint }),
      ]);
    }
    function alert0(blocking) {
      return blocking.some((alert) => alert.code === "reason_missing")
        ? "Indiquez le motif sous la ligne concernée. Les prix sous-traitant sont réglés par le patron ou l'assistante."
        : "Les prix sous-traitant sont réglés par le patron ou l'assistante avant la signature.";
    }

    // ---------- Budget sous-traitant par lot (cahier des charges § 6) ----------
    function budgetCard(result) {
      // Après attribution d'un lot seul, le prix convenu avec le ST remplace le coût de référence.
      const agreed = new Map((quote.stAssignments || [])
        .filter((item) => ["pending", "validated"].includes(item.status) && item.lots.length === 1)
        .map((item) => [item.lots[0], item]));
      const lots = result.lots.filter((lot) => lot.budget).map((lot) => {
        const deal = agreed.get(lot.name);
        if (!deal) return lot;
        const max = deal.budget !== null && deal.budget !== undefined ? Number(deal.budget) : lot.budget.max;
        const remaining = Math.round((max - Number(deal.price)) * 100) / 100;
        return { ...lot, agreed: deal, budget: { ...lot.budget, max, stCost: Number(deal.price), remaining, status: remaining > -1 ? "ok" : "over" } };
      });
      const signed = (value) => (Math.abs(value) < 1 ? "≈ 0 €" : `${value > 0 ? "+" : ""}${money(value)}`);
      const toggle = el("div", { class: "segmented", role: "group", "aria-label": "Mode de calcul" }, [
        ["lot", "Par lot"],
        ["group", "Tout à une entreprise"],
      ].map(([mode, label]) => el("button", { type: "button", "aria-pressed": String(budgetMode === mode), text: label, onclick: () => { budgetMode = mode; updateComputed(); } })));
      const picked = (lot) => !budgetPick || budgetPick.includes(lot.name);
      const row = (name, b, { check = null, total = false, off = false, deal = null } = {}) => el("li", { class: `budget-row${total ? " total" : ""}${off ? " off" : ""}` }, [
        el("div", { class: "budget-top" }, [
          el("span", { class: "budget-name" }, [check, name]),
          el("span", { class: `budget-rest ${b.status}`, text: signed(b.remaining) }),
        ]),
        el("div", { class: "budget-figs" }, [
          el("span", {}, ["Budget max ", el("strong", { text: money(b.max) })]),
          el("span", {}, [deal ? "Prix convenu " : "Prix ST ", el("strong", { text: money(b.stCost) })]),
        ]),
        !total && b.ownCost ? el("small", { class: "muted", text: `Vente ${money(b.sale)} · matériaux fournis ${money(b.ownCost)}` }) : !total ? el("small", { class: "muted", text: `Vente ${money(b.sale)}` }) : null,
      ]);
      const items = lots.map((lot) => {
        const check = budgetMode === "group" ? el("input", { type: "checkbox", checked: picked(lot), "aria-label": `Inclure ${lot.name}`, onchange: (event) => {
          const current = new Set(budgetPick || lots.map((item) => item.name));
          event.target.checked ? current.add(lot.name) : current.delete(lot.name);
          budgetPick = [...current];
          updateComputed();
        } }) : null;
        return row(lot.name, lot.budget, { check, off: budgetMode === "group" && !picked(lot), deal: lot.agreed });
      });
      if (budgetMode === "group") {
        const group = P.groupBudget(lots, budgetPick);
        items.push(row(`Une seule entreprise · ${group.lots.length} lot${group.lots.length > 1 ? "s" : ""}`, group, { total: true }));
      }
      return el("section", { class: "card budget-st" }, [
        el("h3", { text: "Budget sous-traitant" }),
        toggle,
        el("ul", { class: "budget-list" }, items),
        el("p", { class: "muted small", text: `Budget max = vente HT − marge visée ${fr(result.targetMargin)} % − matériaux fournis − commission. Prix ST : prix convenu à l'attribution, sinon grille du sous-traitant choisi, sinon coût de référence. Visible par le patron uniquement.` }),
      ]);
    }

    // ---------- Plancher de marge : validation du patron ----------
    function floorCard(result) {
      const below = (result.alerts || []).some((alert) => alert.code === "net_margin") || result.gauge?.level === "bad";
      if (!["draft", "sent"].includes(quote.status) || !below) return null;
      const approval = quote.marginApproval;
      const known = result.netRate !== null && result.netRate !== undefined;
      // Sans les montants (commerciale), le serveur indique si la validation couvre encore la marge actuelle.
      const still = approval?.status === "approved" && (known ? result.netRate >= Number(approval.netRate) - 0.01 : quote.marginApprovalHolds === true);
      // Commerciale : la jauge dit déjà « Marge sous le minimum » ; cette carte porte l'action.
      const parts = [el("h3", { text: known ? "Marge sous le minimum" : "Validation du patron" })];
      if (result.netRate !== null && result.netRate !== undefined) {
        const missing = P.round2(((minimumNet - result.netRate) * result.sale) / 100);
        parts.push(el("p", { class: "floor-figs" }, [
          el("span", {}, ["Marge nette ", el("strong", { class: "bad", text: pct(result.netRate) })]),
          el("span", {}, ["Minimum ", el("strong", { text: pct(minimumNet) })]),
          missing > 0 ? el("span", {}, ["Manque ", el("strong", { text: money(missing) })]) : null,
        ]));
      }
      if (still) {
        parts.push(el("p", { class: "fine", text: `Validé par ${approval.decidedByName || "le patron"}${approval.reason ? ` · motif : ${approval.reason}` : ""}.` }));
      } else if (approval?.status === "requested") {
        parts.push(el("p", { class: "warning", text: `Validation demandée par ${approval.requestedByName || "le commercial"} : ${approval.reason}` }));
        if (can("quotes.margin_approve")) {
          const note = input({ placeholder: "Commentaire (facultatif)" });
          parts.push(note, el("div", { class: "actions" }, [
            el("button", { class: "primary", type: "button", text: "Valider", onclick: (event) => decide(event.currentTarget, true, note.value) }),
            el("button", { class: "secondary", type: "button", text: "Refuser", onclick: (event) => decide(event.currentTarget, false, note.value) }),
          ]));
        } else parts.push(el("p", { class: "muted small", text: "Le devis ne peut pas partir avant la réponse du patron." }));
      } else {
        if (approval?.status === "refused") parts.push(el("p", { class: "blocking", text: `Refusé par ${approval.decidedByName || "le patron"}${approval.note ? ` : ${approval.note}` : ""}. Remontez la marge ou redemandez.` }));
        else if (approval?.status === "approved") parts.push(el("p", { class: "warning", text: approval.netRate !== null && approval.netRate !== undefined ? `La marge a baissé depuis la validation (${fr(approval.netRate)} %).` : "Le prix a baissé depuis la validation : il faut la redemander." }));
        if (can("quotes.margin_approve")) parts.push(el("p", { class: "muted small", text: "Vous êtes administrateur : l'envoi ou la signature vaut validation et part dans les exceptions." }));
        else if (can("quotes.write")) parts.push(
          el("p", { class: "muted small", text: "Sous le minimum, le devis ne part pas sans la validation du patron. Le motif apparaît dans les exceptions." }),
          el("button", { class: "secondary", type: "button", text: "Demander la validation", onclick: requestSheet }),
        );
      }
      return el("section", { class: `card floor${still ? " cleared" : ""}` }, parts);
    }

    function requestSheet() {
      const reason = el("textarea", { rows: 3, placeholder: "Client fidèle, chantier vitrine, alignement concurrent…" });
      sheet({
        title: "Demander la validation du patron",
        body: [field("Motif (obligatoire)", reason, "Il apparaîtra dans le rapport des exceptions.")],
        actions: [{ label: "Envoyer la demande", onClick: async () => {
          await flush();
          ({ quote } = await api(`/api/quotes/${id}/margin-approval`, { method: "POST", body: { reason: reason.value } }));
          toast("Demande envoyée au patron.");
          updateComputed();
        } }],
      });
    }

    async function decide(button, approve, note) {
      await busy(button, async () => {
        ({ quote } = await api(`/api/quotes/${id}/margin-approval/decide`, { method: "POST", body: { approve, note } }));
        toast(approve ? "Marge validée : le devis peut partir." : "Demande refusée.");
        window.dispatchEvent(new Event("nova:approvals"));
        updateComputed();
      }).catch(fail);
    }

    // ---------- Après signature : bons de commande et historique ----------
    function renderAfter() {
      const parts = [];
      const assignCard = assignmentsCard();
      if (assignCard) parts.push(assignCard);
      if (quote.purchaseOrders?.length) {
        parts.push(el("section", { class: "card" }, [
          el("div", { class: "card-head" }, [el("h2", { text: "Bons de commande sous-traitants" }), el("p", { class: "muted small", text: "Au coût ST figé à la signature, sans le prix client. Un ST sans décennale, Kbis ou URSSAF à jour reste bloqué." })]),
          el("div", { class: "table-wrap" }, el("table", { class: "table orders" }, [
            el("thead", {}, el("tr", {}, ["N°", "Sous-traitant", "Statut", "Total HT", ""].map((label, index) => el("th", { class: index === 3 ? "num" : "", text: label })))),
            el("tbody", {}, quote.purchaseOrders.map((order) => el("tr", {}, [
              el("td", { class: "nowrap", text: order.number }),
              el("td", {}, [order.subcontractorName, order.blockedReason ? el("span", { class: "sub error-text", text: order.blockedReason }) : null]),
              el("td", {}, statusBadge(order.status, order.statusLabel)),
              el("td", { class: "num", text: money(order.total) }),
              el("td", { class: "actions" }, [
                order.status !== "blocked" ? el("a", { class: "secondary mini", href: `/api/orders/${order.id}/pdf`, target: "_blank", rel: "noopener", text: "PDF" }) : null,
                order.status === "blocked" ? el("button", { class: "secondary mini", type: "button", text: "Revérifier les documents", onclick: async (event) => {
                  await busy(event.currentTarget, async () => {
                    await api(`/api/orders/${order.id}/recheck`, { method: "POST", body: {} });
                    toast("Documents à jour : bon de commande débloqué.");
                    await views.quote(id);
                  }).catch(fail);
                } }) : null,
              ]),
            ]))),
          ])),
        ]));
      }
      if (quote.events?.length) {
        parts.push(el("section", { class: "card" }, [
          el("div", { class: "card-head" }, [el("h2", { text: "Historique du document" })]),
          el("ul", { class: "list" }, quote.events.map((event) => el("li", {}, [
            el("span", { class: "name" }, [EVENT_LABELS[event.event] || event.event, el("small", { text: [event.recipient, event.method === "onsite" ? "sur place" : event.method === "upload" ? "document déposé" : null, event.details?.reason].filter(Boolean).join(" · ") })]),
            el("span", { class: "meta", title: event.document_sha256 ? `Empreinte SHA-256 ${event.document_sha256}` : "", text: dateTimeFr(event.at) }),
          ]))),
        ]));
      }
      fill(after, ...parts);
    }

    // ---------- Attribution des lots aux sous-traitants (cahier des charges § 6) ----------
    // L'assistante prépare (lots, ST, nature, prix convenu) ; le patron valide et le bon de commande est créé.
    function assignmentsCard() {
      if (quote.status !== "signed" || !quote.stAssignments) return null;
      const canPrepare = can("st.assign");
      const canValidate = can("st.assign_validate");
      const seesBudgetHere = can("quotes.st_budget");
      const assignments = quote.stAssignments;
      const active = assignments.filter((item) => ["pending", "validated"].includes(item.status));
      const lotNames = (quote.computed?.lots || quote.totals?.lots || []).map((lot) => lot.name);
      const owner = new Map(active.flatMap((item) => item.lots.map((name) => [name, item])));
      const free = lotNames.filter((name) => !owner.has(name));
      const head = el("div", { class: "card-head" }, [
        el("h2", { text: "Attribution des lots aux sous-traitants" }),
        el("p", { class: "muted small", text: canValidate
          ? "Prix convenu avec le ST. La validation crée le bon de commande (30 % démarrage · 30 % à 50 % · 30 % achèvement · 10 % après PV)."
          : "Préparez l'attribution au prix convenu avec le ST : le patron la valide, puis le bon de commande est créé." }),
      ]);
      const rows = assignments.filter((item) => item.status !== "cancelled").map((item) => el("tr", { class: item.status === "refused" ? "dim" : "" }, [
        el("td", {}, [el("strong", { text: item.lots.join(", ") }), el("span", { class: "sub", text: item.scopeLabel })]),
        el("td", {}, [item.subcontractorName, item.purchaseOrderNumber ? el("span", { class: "sub", text: item.purchaseOrderNumber }) : null, item.contractNumber ? el("span", { class: `sub contract-state ${item.completionStatus === "reserves" ? "reserves" : item.contractStatus}`, text: `${item.contractNumber} · ${item.contractStatusLabel}` }) : null]),
        el("td", { class: "num" }, [money(item.price), seesBudgetHere && item.budget !== null ? el("span", { class: `sub ${item.over ? "error-text" : "ok-text"}`, text: `budget ${money(item.budget)} · ${item.overrun > 0 ? `dépassement ${money(item.overrun)}` : `reste ${money(-item.overrun)}`}` }) : item.over ? el("span", { class: "sub error-text", text: "au-dessus du budget" }) : null]),
        el("td", {}, [statusBadge(item.status === "validated" ? "signed" : item.status === "pending" ? "sent" : "refused", item.statusLabel), item.reason ? el("span", { class: "sub", text: `motif : ${item.reason}` }) : null, item.status === "refused" && item.decisionNote ? el("span", { class: "sub", text: `refus : ${item.decisionNote}` }) : null]),
        el("td", { class: "actions" }, [
          item.status === "pending" && canValidate ? el("button", { class: "primary mini", type: "button", text: "Valider", onclick: (event) => decideAssignment(event.currentTarget, item, true) }) : null,
          item.status === "pending" && canValidate ? el("button", { class: "secondary mini", type: "button", text: "Refuser", onclick: (event) => decideAssignment(event.currentTarget, item, false) }) : null,
          item.status === "pending" && !canValidate ? el("span", { class: "muted small", text: "En attente du patron" }) : null,
          item.status === "validated" && item.contractId ? el("button", { class: item.contractStatus === "draft" ? "primary mini" : "secondary mini", type: "button", text: "Contrat", onclick: (event) => contractSheet(event.currentTarget, item.contractId) }) : null,
          item.status === "validated" && item.purchaseOrderId && item.purchaseOrderStatus !== "blocked" ? el("a", { class: "secondary mini", href: `/api/orders/${item.purchaseOrderId}/pdf`, target: "_blank", rel: "noopener", text: "Bon de commande" }) : null,
          item.status === "validated" && canValidate && !["sent", "signed"].includes(item.purchaseOrderStatus) ? el("button", { class: "secondary mini", type: "button", text: "Annuler", onclick: (event) => cancelAssignment(event.currentTarget, item) }) : null,
        ]),
      ]));
      const table = rows.length
        ? el("div", { class: "table-wrap" }, el("table", { class: "table assignments" }, [
            el("thead", {}, el("tr", {}, ["Lots", "Sous-traitant", "Prix convenu HT", "Statut", ""].map((label, index) => el("th", { class: index === 2 ? "num" : "", text: label })))),
            el("tbody", {}, rows),
          ]))
        : null;
      // Avenant client sur un lot déjà confié : avenant ST proposé au même sous-traitant (§ 7).
      const proposals = (quote.stAmendmentProposals || []).length ? el("div", { class: "proposals" }, quote.stAmendmentProposals.map((proposal) => el("div", { class: "proposal" }, [
        el("div", {}, [
          el("strong", { text: `Avenant ST à préparer · ${proposal.lots.join(", ")}` }),
          el("span", { class: "sub", text: `Lot confié à ${proposal.subcontractorName} (contrat ${proposal.parentNumber}). Cet avenant client ${proposal.minus ? "retire" : "ajoute"} des travaux : faites le même avenant au sous-traitant.` }),
          proposal.suggestedPrice !== null ? el("span", { class: "sub", text: `Coût ST des lignes de l'avenant : ${money(proposal.suggestedPrice)} HT` }) : null,
        ]),
        canPrepare ? el("button", { class: "primary mini", type: "button", text: "Préparer l'avenant ST", onclick: () => stAmendmentSheet(proposal, { canValidate }) }) : null,
      ]))) : null;
      // Un lot déjà confié sur le devis initial passe par l'avenant ST proposé, pas par un nouveau contrat.
      const proposalLots = new Set((quote.stAmendmentProposals || []).flatMap((proposal) => proposal.lots));
      const formLots = free.filter((name) => !proposalLots.has(name));
      const form = canPrepare && formLots.length ? assignmentForm(formLots, { canValidate, seesBudgetHere }) : null;
      const waiting = active.filter((item) => item.status === "pending").length;
      const done = !free.length && lotNames.length
        ? el("p", { class: waiting ? "waiting" : "fine", text: waiting ? `Tous les lots sont confiés · ${waiting} attribution${waiting > 1 ? "s" : ""} en attente de validation du patron.` : "Tous les lots sont attribués : bons de commande créés." })
        : null;
      return el("section", { class: "card assign-card" }, [head, proposals, table, form, done]);
    }

    function stAmendmentSheet(proposal, { canValidate }) {
      const price = input({ inputmode: "decimal", value: proposal.suggestedPrice !== null ? fr(proposal.suggestedPrice) : "", placeholder: proposal.minus ? "Ex. -500" : "Ex. 1 000" });
      const reason = input({ placeholder: "Obligatoire si le montant dépasse le budget" });
      sheet({
        title: `Avenant au contrat ${proposal.parentNumber}`,
        intro: `${proposal.subcontractorName} · ${proposal.lots.join(", ")} · ${proposal.scopeLabel}`,
        body: [
          el("p", { class: "muted small", text: `Montant HT convenu avec le sous-traitant pour les travaux de cet avenant${proposal.minus ? " : négatif pour une moins-value (déduite des dernières échéances de son contrat)" : " : il est payé en 30 / 30 / 30 / 10, le solde avec celui du contrat initial"}.` }),
          el("div", { class: "fields-2" }, [field("Montant de l'avenant HT", price), field("Motif", reason)]),
          el("p", { class: "muted small", text: canValidate ? "Validation immédiate : l'avenant ST est créé, à envoyer au sous-traitant pour signature." : "Le patron valide, puis l'avenant ST est créé." }),
        ],
        actions: [{ label: canValidate ? "Créer l'avenant ST" : "Préparer pour validation", primary: true, onClick: async () => {
          ({ quote } = await api(`/api/quotes/${id}/assignments`, { method: "POST", body: { lots: proposal.lots, subcontractorId: proposal.subcontractorId, scope: proposal.scope, price: price.value, reason: reason.value, parentContractId: proposal.parentContractId } }));
          toast(canValidate ? "Avenant ST créé : ouvrez-le pour l'envoyer en signature." : "Avenant ST envoyé au patron pour validation.");
          window.dispatchEvent(new Event("nova:approvals"));
          await views.quote(id);
        } }],
      });
    }

    function assignmentForm(free, { canValidate, seesBudgetHere }) {
      const checks = free.map((name) => {
        const box = el("input", { type: "checkbox", value: name });
        return { name, box, node: el("label", { class: "chip-check" }, [box, el("span", { text: name })]) };
      });
      const specialists = (name) => subcontractors.filter((st) => (st.lots || []).some((lot) => String(lot).toLowerCase() === name.toLowerCase()));
      const stSelect = el("select", { "aria-label": "Sous-traitant" });
      const fillSt = () => {
        const chosen = checks.filter((item) => item.box.checked).map((item) => item.name);
        const matching = new Set(chosen.flatMap((name) => specialists(name).map((st) => st.id)));
        const list = subcontractors.filter((st) => st.active !== false).sort((a, b) => Number(matching.has(b.id)) - Number(matching.has(a.id)) || a.name.localeCompare(b.name, "fr"));
        const current = stSelect.value;
        const option = (st) => el("option", { value: st.id, text: st.name });
        const experts = list.filter((st) => matching.has(st.id));
        const others = list.filter((st) => !matching.has(st.id));
        fill(stSelect, el("option", { value: "", text: "— Sous-traitant —" }),
          ...(experts.length ? [el("optgroup", { label: "Spécialistes de ce lot" }, experts.map(option)), el("optgroup", { label: "Autres sous-traitants" }, others.map(option))] : others.map(option)));
        stSelect.value = list.some((st) => st.id === current) ? current : "";
      };
      const scope = el("select", { "aria-label": "Nature de la prestation" }, [el("option", { value: "labor", text: "Pose seule (fourniture par nous)" }), el("option", { value: "both", text: "Fourniture et pose par le ST" })]);
      const price = input({ inputmode: "decimal", placeholder: "Ex. 2 600", "aria-label": "Prix convenu HT" });
      const reason = input({ placeholder: "Obligatoire si le prix dépasse le budget", "aria-label": "Motif" });
      const status = el("p", { class: "assign-status muted small", role: "status" });
      const submit = el("button", { class: "primary", type: "button", text: canValidate ? "Attribuer et créer le bon de commande" : "Préparer pour validation" });
      const values = () => ({ lots: checks.filter((item) => item.box.checked).map((item) => item.name), subcontractorId: stSelect.value, scope: scope.value, price: price.value, reason: reason.value });
      let seq = 0;
      const preview = window.ND.debounce(async () => {
        const body = values();
        const mine = ++seq;
        if (!body.lots.length) return fill(status, "Cochez le ou les lots à confier.");
        const { preview: result } = await api(`/api/quotes/${id}/assignments/preview`, { method: "POST", body });
        if (mine !== seq) return;
        status.className = `assign-status small ${result.over ? "error-text" : "muted"}`;
        if (seesBudgetHere && result.budget !== null) {
          const hasPrice = Number(String(body.price).replace(",", ".")) > 0;
          fill(status, `Budget ST max ${money(result.budget)}${hasPrice ? ` · ${result.remaining >= 0 ? "reste" : "dépassement"} ${money(Math.abs(result.remaining))}` : ""}${result.over ? " : motif obligatoire" : ""}`);
        } else fill(status, result.over ? "Au-dessus du budget prévu : indiquez le motif, le patron décidera." : Number(String(body.price).replace(",", ".")) > 0 ? "Dans le budget prévu." : "Indiquez le prix convenu HT.");
      }, 250);
      checks.forEach((item) => item.box.addEventListener("change", () => { fillSt(); preview(); }));
      [scope, price].forEach((node) => node.addEventListener("input", preview));
      scope.addEventListener("change", preview);
      fillSt();
      fill(status, "Cochez le ou les lots à confier.");
      submit.addEventListener("click", async () => {
        await busy(submit, async () => {
          ({ quote } = await api(`/api/quotes/${id}/assignments`, { method: "POST", body: values() }));
          toast(canValidate ? "Lots attribués : bon de commande créé." : "Attribution envoyée au patron pour validation.");
          window.dispatchEvent(new Event("nova:approvals"));
          renderAfter();
        }).catch(fail);
      });
      return el("div", { class: "assign-form" }, [
        el("h3", { text: "Confier des lots" }),
        el("div", { class: "chip-checks" }, checks.map((item) => item.node)),
        el("div", { class: "fields-4" }, [field("Sous-traitant", stSelect), field("Nature", scope), field("Prix convenu HT", price), field("Motif", reason)]),
        el("div", { class: "assign-foot" }, [status, submit]),
      ]);
    }

    // ---------- Contrat de sous-traitance (cahier des charges § 7) ----------
    // Fiche A à E remplie par Nova+ ; envoi au ST, dépôt du contrat signé, puis de l'acceptation du client (annexe 1).
    async function contractSheet(button, contractId) {
      const { contract } = await busy(button, () => api(`/api/contracts/${contractId}`)).catch((error) => (fail(error), {}));
      if (!contract) return;
      const f = contract.fiche;
      const draft = contract.status === "draft";
      const start = input({ type: "date", value: contract.startsOn || "", disabled: !draft });
      const end = input({ type: "date", value: contract.endsOn || "", disabled: !draft });
      const saveDates = async () => {
        await api(`/api/contracts/${contractId}`, { method: "PUT", body: { startsOn: start.value || null, endsOn: end.value || null } }).catch(fail);
      };
      start.addEventListener("change", saveDates);
      end.addEventListener("change", saveDates);
      const fileInput = el("input", { type: "file", accept: "application/pdf,image/*" });
      const blocking = contract.compliance.issues.filter((issue) => issue.level !== "expiring");
      const row = (label, value) => el("div", {}, [el("dt", { text: label }), el("dd", { text: value || "—" })]);
      const amendment = contract.isAmendment;
      const request = contract.signatureRequest;
      const acceptance = contract.acceptanceRequest;
      const requestDetail = (req, who) => (req?.status === "pending" ? `lien envoyé le ${dateFr(req.sentAt)} à ${req.email}${req.viewedAt ? `, ouvert le ${dateFr(req.viewedAt)}` : ", pas encore ouvert"}` : req && ["expired", "locked"].includes(req.status) ? `${req.statusLabel.toLowerCase()} : renvoyez un lien ${who}` : "");
      const stSigned = contract.stSignature;
      const steps = [
        { done: !draft, label: amendment ? "Avenant complet et envoyé au sous-traitant" : "Fiche complète et envoyée au sous-traitant", detail: contract.sentAt ? `le ${dateFr(contract.sentAt)}` : "" },
        { done: Boolean(stSigned) || contract.status === "signed", label: "Signé par le sous-traitant", detail: stSigned ? `${stSigned.signerName}, le ${dateFr(stSigned.signedAt)} (signature électronique)` : contract.status === "signed" ? "contrat papier déposé" : requestDetail(request, "au ST") },
        { done: contract.status === "signed", label: "Contresigné par le patron", detail: contract.companySignature ? `le ${dateFr(contract.companySignature.signedAt)}` : contract.signedAt ? `déposé le ${dateFr(contract.signedAt)}` : stSigned ? "à faire maintenant" : "" },
        ...(amendment ? [] : [
          { done: Boolean(contract.clientAcceptedAt), label: "Annexe 1 signée par le client (acceptation du sous-traitant)", detail: contract.clientAcceptedAt ? `le ${dateFr(contract.clientAcceptedAt)}` : requestDetail(acceptance, "au client") },
          { done: contract.completionStatus !== "none", label: "PV de fin de chantier signé (annexe 2)", detail: contract.completion ? `visite du ${dateFr(contract.completion.visitOn)}${contract.completion.reserves.length ? ` · ${contract.completion.reserves.length} réserve${contract.completion.reserves.length > 1 ? "s" : ""}` : " · sans réserve"}` : "" },
          { done: contract.completionStatus === "clear", label: "Solde de 10 % débloqué", detail: contract.completion?.liftedOn ? `réserves levées le ${dateFr(contract.completion.liftedOn)}` : contract.balanceUnlockedAt ? `le ${dateFr(contract.balanceUnlockedAt)}` : "" },
        ]),
      ];
      const reserves = contract.completion?.reserves || [];
      const actions = [];
      const sendEsign = async () => {
        if (draft) await saveDates();
        const result = await api(`/api/contracts/${contractId}/esign`, { method: "POST", body: {} });
        toast(`Lien de signature envoyé à ${result.contract.signatureRequest?.email || "au sous-traitant"}.`);
        await views.quote(id);
      };
      const paperFile = !draft && !(contract.status === "signed" && (contract.clientAcceptedAt || amendment)) && !(contract.status === "sent" && stSigned);
      if (draft) {
        actions.push({ label: "Marquer envoyé (papier)", onClick: async () => {
          await saveDates();
          await api(`/api/contracts/${contractId}/sent`, { method: "POST", body: {} });
          toast("Contrat envoyé : fiche figée.");
          await views.quote(id);
        } });
        actions.push({ label: "Envoyer au ST pour signature", primary: true, onClick: sendEsign });
      }
      if (contract.status === "sent" && !stSigned) {
        actions.push({ label: "Déposer le contrat signé", onClick: async () => {
          if (!fileInput.files[0]) return toast("Joignez le contrat signé.", "error"), false;
          await api(`/api/contracts/${contractId}/signed`, { method: "POST", body: { file: await filePayload(fileInput.files[0]) } });
          toast("Contrat signé enregistré.");
          await views.quote(id);
        } });
        actions.push({ label: request?.status === "pending" ? "Renvoyer le lien au ST" : "Envoyer au ST pour signature", primary: true, onClick: sendEsign });
      }
      if (contract.status === "sent" && stSigned && can("st.assign_validate")) actions.push({ label: "Contresigner", primary: true, onClick: ({ close }) => { close(); countersignSheet(contract); } });
      if (contract.status === "signed" && !contract.clientAcceptedAt && !amendment) {
        actions.push({ label: "Déposer l'annexe 1 signée", onClick: async () => {
          if (!fileInput.files[0]) return toast("Joignez l'annexe 1 signée par le client.", "error"), false;
          await api(`/api/contracts/${contractId}/client-acceptance`, { method: "POST", body: { file: await filePayload(fileInput.files[0]) } });
          toast("Acceptation du client enregistrée.");
          await views.quote(id);
        } });
        actions.push({ label: acceptance?.status === "pending" ? "Renvoyer l'annexe 1 au client" : "Envoyer l'annexe 1 au client", primary: !contract.clientAcceptedAt, onClick: async () => {
          const result = await api(`/api/contracts/${contractId}/acceptance-esign`, { method: "POST", body: {} });
          toast(`Annexe 1 envoyée à ${result.contract.acceptanceRequest?.email || "au client"} pour signature.`);
          await views.quote(id);
        } });
      }
      if (contract.status === "signed" && contract.completionStatus === "none" && !amendment) actions.push({ label: "Enregistrer le PV de fin de chantier", primary: Boolean(contract.clientAcceptedAt), onClick: ({ close }) => { close(); completionSheet(contract); } });
      if (contract.completionStatus === "reserves") actions.push({ label: "Constater la levée des réserves", primary: true, onClick: ({ close }) => { close(); liftSheet(contract); } });
      sheet({
        title: amendment ? `Avenant ${contract.number}` : `Contrat ${contract.number}`,
        intro: amendment
          ? `${f.B.name} · ${f.D.lots} · ${Number(f.D.price) < 0 ? "moins-value" : "plus-value"} de ${money(f.D.price)} HT · contrat initial ${contract.parentNumber} (${money(contract.parentPrice)} HT → ${money(Number(contract.parentPrice) + Number(f.D.price))} HT)`
          : `${f.B.name} · ${f.D.lots} · ${f.D.scopeLabel} · ${money(f.D.price)} HT`,
        large: true,
        cancelLabel: "Fermer",
        body: [
          el("div", { class: "contract-top" }, [
            statusBadge(contract.status === "signed" ? "signed" : contract.status === "sent" ? "sent" : "draft", contract.statusLabel),
            el("a", { class: "secondary mini", href: `/api/contracts/${contractId}/pdf`, target: "_blank", rel: "noopener", text: amendment ? (draft ? "Aperçu de l'avenant (PDF)" : "Avenant (PDF)") : draft ? "Aperçu du contrat (PDF)" : "Contrat (PDF)" }),
            contract.signedUrl ? el("a", { class: "secondary mini", href: contract.signedUrl, target: "_blank", rel: "noopener", text: "Contrat signé" }) : null,
            contract.clientAcceptanceUrl ? el("a", { class: "secondary mini", href: contract.clientAcceptanceUrl, target: "_blank", rel: "noopener", text: "Annexe 1 signée" }) : null,
            ["sent", "signed"].includes(contract.status) && !amendment ? el("a", { class: "secondary mini", href: `/api/contracts/${contractId}/completion-pdf`, target: "_blank", rel: "noopener", text: contract.completion ? "PV rempli (PDF)" : "PV à imprimer (PDF)" }) : null,
            contract.completion?.signedUrl ? el("a", { class: "secondary mini", href: contract.completion.signedUrl, target: "_blank", rel: "noopener", text: "PV signé" }) : null,
            contract.completion?.liftedUrl ? el("a", { class: "secondary mini", href: contract.completion.liftedUrl, target: "_blank", rel: "noopener", text: "Levée des réserves" }) : null,
          ]),
          contract.status === "sent" && stSigned && !can("st.assign_validate") ? el("div", { class: "alerts" }, [el("p", { class: "fine", text: `Signé par ${stSigned.signerName} le ${dateFr(stSigned.signedAt)} : en attente de la contre-signature du patron.` })]) : null,
          contract.amendments?.length ? el("div", { class: "alerts" }, [el("p", { class: "fine" }, [el("strong", { text: "Avenants : " }), contract.amendments.map((item) => `${item.number} (${money(item.price)} HT, ${item.statusLabel.toLowerCase()})`).join(" · ")])]) : null,
          contract.completionStatus === "clear" ? el("div", { class: "alerts" }, [el("p", { class: "fine" }, [el("strong", { text: "Solde de 10 % débloqué : " }), `${money(f.E[f.E.length - 1]?.amount || 0)} HT facturable par le sous-traitant.`])]) : null,
          reserves.length ? el("div", { class: "reserve-list" }, [
            el("h4", { text: contract.completionStatus === "reserves" ? "Réserves à lever" : "Réserves levées" }),
            el("ul", {}, reserves.map((item) => el("li", {}, [el("strong", { text: item.item || "Ouvrage" }), ` · ${item.reserve}`, el("small", { text: ` · avant le ${dateFr(item.dueOn)}` })]))),
          ]) : null,
          blocking.length ? el("div", { class: "alerts" }, [el("p", { class: "blocking" }, [el("strong", { text: "Envoi bloqué : " }), blocking.map((issue) => issue.message).join(" · "), el("br"), el("small", { text: "À mettre à jour dans les documents de la fiche du sous-traitant." })])]) : null,
          contract.missing.length ? el("div", { class: "alerts" }, [el("p", { class: "warning" }, [el("strong", { text: "À compléter avant l'envoi : " }), contract.missing.join(" · "), el("br"), el("small", { text: "Entreprise : Administration › Entreprise. Sous-traitant : sa fiche (bouton Compléter depuis le SIRET) et ses documents." })])]) : null,
          el("ol", { class: "contract-steps" }, steps.map((step) => el("li", { class: step.done ? "done" : "" }, [el("span", { class: "dot", "aria-hidden": "true", text: step.done ? "✓" : "" }), el("span", {}, [step.label, step.detail ? el("small", { text: ` · ${step.detail}` }) : null])]))),
          amendment ? null : el("div", { class: "fields-2 contract-dates" }, [field("Début des travaux", start), field("Fin des travaux", end)]),
          el("dl", { class: "facts contract-facts" }, [
            row("A · Entreprise", [f.A.name, f.A.representative].filter(Boolean).join(" · ")),
            row("B · Sous-traitant", [f.B.name, f.B.legalForm, f.B.siret && `SIRET ${f.B.siret}`].filter(Boolean).join(" · ")),
            row("Décennale", f.B.decennale),
            row("C · Chantier", [f.C.siteAddress, f.C.quote].filter(Boolean).join(" · ")),
            row("E · Échéancier", f.E.length ? f.E.map((step) => `${step.percent} % ${money(step.amount)}`).join(" · ") : "Moins-value déduite des dernières échéances du contrat initial"),
          ]),
          paperFile
            ? field(contract.status === "sent" ? "Ou : contrat signé sur papier (PDF ou photo)" : "Ou : annexe 1 signée sur papier (PDF ou photo)", fileInput, contract.status === "sent" ? "Si le sous-traitant a signé un exemplaire papier : il remplace la signature électronique." : "Loi de 1975 : le client accepte le sous-traitant et ses conditions de paiement.")
            : null,
        ],
        actions,
      });
    }

    // Contre-signature du patron, après la signature électronique du sous-traitant.
    function countersignSheet(contract) {
      const pad = signaturePad();
      sheet({
        title: `Contresigner ${contract.isAmendment ? "l'avenant" : "le contrat"} ${contract.number}`,
        intro: `${contract.fiche.B.name} a signé le ${dateFr(contract.stSignature.signedAt)} · ${money(contract.fiche.D.price)} HT`,
        body: [
          el("p", { class: "muted small" }, [
            "Relisez ",
            el("a", { class: "link", href: `/api/contracts/${contract.id}/pdf`, target: "_blank", rel: "noopener", text: contract.isAmendment ? "l'avenant (PDF)" : "le contrat (PDF)" }),
            `, puis signez pour ${contract.fiche.A.name || "l'entreprise"}${contract.fiche.A.representative ? ` (${contract.fiche.A.representative})` : ""}. Le sous-traitant reçoit aussitôt son exemplaire signé par e-mail.`,
          ]),
          pad.node,
        ],
        actions: [{ label: "Signer et envoyer au ST", primary: true, onClick: async () => {
          if (pad.isEmpty()) return toast("Signez dans le cadre.", "error"), false;
          await api(`/api/contracts/${contract.id}/countersign`, { method: "POST", body: { signatureImage: pad.toDataUrl() } });
          toast("Contrat signé par les deux parties : exemplaire envoyé au sous-traitant.");
          await views.quote(id);
        } }],
      });
    }

    // PV de fin de chantier (annexe 2) : rempli sur place, signé des deux côtés, puis déposé ici.
    function completionSheet(contract) {
      const visit = input({ type: "date", value: new Date().toISOString().slice(0, 10), max: new Date().toISOString().slice(0, 10) });
      const file = el("input", { type: "file", accept: "application/pdf,image/*" });
      const clear = el("input", { type: "radio", name: "pv-result", checked: true });
      const withReserves = el("input", { type: "radio", name: "pv-result" });
      const rows = el("div", { class: "reserve-rows" });
      const addRow = () => {
        const item = input({ placeholder: "Lot / ouvrage" });
        const reserve = input({ placeholder: "Réserve constatée" });
        const due = input({ type: "date", "aria-label": "À lever avant le" });
        const line = el("div", { class: "reserve-row" }, [item, reserve, due]);
        line.read = () => ({ item: item.value, reserve: reserve.value, dueOn: due.value || null });
        rows.append(line);
        item.focus();
      };
      const reservesBlock = el("div", { class: "reserves-block", hidden: true }, [
        rows,
        el("button", { class: "link", type: "button", text: "+ Ajouter une réserve", onclick: addRow }),
        el("small", { class: "hint", text: "Sans date, la réserve est à lever sous 15 jours (article 9.2)." }),
      ]);
      const toggle = () => {
        reservesBlock.hidden = !withReserves.checked;
        if (withReserves.checked && !rows.children.length) addRow();
      };
      clear.addEventListener("change", toggle);
      withReserves.addEventListener("change", toggle);
      sheet({
        title: "PV de fin de chantier",
        intro: `Contrat ${contract.number} · ${contract.fiche.B.name} · ${contract.fiche.D.lots}`,
        body: [
          field("Date de la visite commune", visit),
          el("fieldset", { class: "choice" }, [
            el("legend", { text: "Constat" }),
            el("label", { class: "check" }, [clear, el("span", { text: "Travaux terminés sans réserve : le solde de 10 % est débloqué." })]),
            el("label", { class: "check" }, [withReserves, el("span", { text: "Travaux terminés avec réserves : le solde attend leur levée." })]),
          ]),
          reservesBlock,
          field("PV signé des deux côtés (PDF ou photo)", file, "Le PV à imprimer est dans la fiche du contrat."),
        ],
        actions: [{ label: "Enregistrer le PV", primary: true, onClick: async () => {
          if (!file.files[0]) return toast("Joignez le PV signé.", "error"), false;
          const reserves = withReserves.checked ? [...rows.children].map((line) => line.read()).filter((item) => item.reserve.trim()) : [];
          if (withReserves.checked && !reserves.length) return toast("Décrivez au moins une réserve, ou choisissez « sans réserve ».", "error"), false;
          await api(`/api/contracts/${contract.id}/completion`, { method: "POST", body: { visitOn: visit.value, reserves, file: await filePayload(file.files[0]) } });
          toast(reserves.length ? "PV enregistré : solde bloqué jusqu'à la levée des réserves." : "PV enregistré : solde de 10 % débloqué.");
          await views.quote(id);
        } }],
      });
    }

    function liftSheet(contract) {
      const today = new Date().toISOString().slice(0, 10);
      const lifted = input({ type: "date", value: today, max: today });
      const file = el("input", { type: "file", accept: "application/pdf,image/*" });
      sheet({
        title: "Levée des réserves",
        intro: `Contrat ${contract.number} · ${contract.completion.reserves.length} réserve${contract.completion.reserves.length > 1 ? "s" : ""} constatée${contract.completion.reserves.length > 1 ? "s" : ""} le ${dateFr(contract.completion.visitOn)}`,
        body: [
          el("ul", { class: "reserve-list plain" }, contract.completion.reserves.map((item) => el("li", {}, [el("strong", { text: item.item || "Ouvrage" }), ` · ${item.reserve}`]))),
          field("Levée constatée le", lifted),
          field("Constat écrit de la levée (PDF ou photo)", file, "Le PV complété ou un écrit signé des deux parties (article 9.2)."),
        ],
        actions: [{ label: "Débloquer le solde", primary: true, onClick: async () => {
          if (!file.files[0]) return toast("Joignez le constat de levée.", "error"), false;
          await api(`/api/contracts/${contract.id}/reserves-lifted`, { method: "POST", body: { liftedOn: lifted.value, file: await filePayload(file.files[0]) } });
          toast("Réserves levées : solde de 10 % débloqué.");
          await views.quote(id);
        } }],
      });
    }

    async function decideAssignment(button, item, approve) {
      const send = async (note) => {
        ({ quote } = await api(`/api/assignments/${item.id}/decide`, { method: "POST", body: { approve, note } }));
        toast(approve ? "Attribution validée : bon de commande créé." : "Attribution refusée.");
        window.dispatchEvent(new Event("nova:approvals"));
        renderAfter();
      };
      if (approve) return busy(button, () => send("")).catch(fail);
      const note = el("textarea", { rows: 3, placeholder: "Prix trop haut, autre ST à consulter…" });
      sheet({
        title: `Refuser l'attribution à ${item.subcontractorName}`,
        body: [field("Motif du refus", note, "Visible par la personne qui a préparé l'attribution.")],
        actions: [{ label: "Refuser", danger: true, onClick: () => send(note.value) }],
      });
    }

    function cancelAssignment(button, item) {
      sheet({
        title: "Annuler l'attribution",
        intro: `${item.lots.join(", ")} → ${item.subcontractorName}.${item.purchaseOrderNumber ? ` Le bon de commande ${item.purchaseOrderNumber} sera annulé.` : ""} Les lots redeviennent libres.`,
        actions: [{ label: "Annuler l'attribution", danger: true, onClick: async () => {
          ({ quote } = await api(`/api/assignments/${item.id}/cancel`, { method: "POST", body: {} }));
          toast("Attribution annulée.");
          window.dispatchEvent(new Event("nova:approvals"));
          renderAfter();
        } }],
        cancelLabel: "Garder",
      });
    }

    // ---------- Signature ----------
    async function signSheet() {
      try {
        await flush();
      } catch (error) {
        return fail(error);
      }
      const result = computed();
      const blocking = result.blocking || [];
      if (blocking.length && !can("quotes.force")) {
        sheet({ title: "Signature impossible", body: [el("div", { class: "alerts" }, blocking.map((alert) => el("p", { class: "blocking", text: alert.message })))], actions: [] });
        return;
      }
      let method = "onsite";
      const pad = signaturePad();
      const signer = input({ value: quote.dossier.clientName });
      const accepted = el("input", { type: "checkbox" });
      const early = el("input", { type: "checkbox" });
      const file = el("input", { type: "file", accept: "application/pdf,image/*" });
      const force = el("input", { type: "checkbox" });
      const reducedRates = (result.vatLines || []).filter((entry) => entry.rate < 20 && entry.base !== 0).map((entry) => entry.rate);
      const vatOnsite = el("input", { type: "checkbox" });
      const vatUpload = el("input", { type: "checkbox" });
      const vatText = `TVA à ${reducedRates.map((rate) => `${fr(rate)} %`).join(" et ")}`;
      const onsite = el("div", { class: "panel" }, [
        field("Nom du signataire", signer),
        pad.node,
        el("button", { class: "link", type: "button", text: "Effacer la signature", onclick: () => pad.clear() }),
        el("label", { class: "check" }, [accepted, el("span", { text: `Bon pour accord : j'accepte ${quote.amendmentNo ? "l'avenant" : "le devis"} n° ${quote.number} d'un montant de ${money(result.total)} TTC et ses conditions.` })]),
        quote.dossier.offPremises ? el("label", { class: "check" }, [early, el("span", { text: "Je demande expressément que les travaux commencent avant la fin du délai de rétractation de 14 jours." })]) : null,
        reducedRates.length ? el("label", { class: "check" }, [vatOnsite, el("span", { text: `${vatText} : je certifie que les travaux portent sur un logement achevé depuis plus de deux ans${reducedRates.includes(5.5) ? " et, pour le taux de 5,5 %, sur l'amélioration de sa qualité énergétique" : ""}, conformément à l'attestation imprimée sur le devis.` })]) : null,
      ]);
      const upload = el("div", { class: "panel", hidden: true }, [
        field("Devis signé (PDF ou photo)", file, "Signature papier ou via un prestataire de signature électronique."),
        reducedRates.length ? el("label", { class: "check" }, [vatUpload, el("span", { text: `${vatText} : le devis signé porte l'attestation du client (bloc « Attestation du client » du PDF).` })]) : null,
      ]);
      const tabs = el("div", { class: "segmented", role: "group", "aria-label": "Mode de signature" });
      const setMethod = (value) => {
        method = value;
        onsite.hidden = value !== "onsite";
        upload.hidden = value !== "upload";
        tabs.querySelectorAll("button").forEach((button) => button.setAttribute("aria-pressed", String(button.dataset.value === value)));
      };
      tabs.append(
        el("button", { type: "button", dataset: { value: "onsite" }, "aria-pressed": "true", text: "Signature sur place", onclick: () => setMethod("onsite") }),
        el("button", { type: "button", dataset: { value: "upload" }, "aria-pressed": "false", text: "Déposer le devis signé", onclick: () => setMethod("upload") }),
      );
      sheet({
        title: `Signature · ${quote.displayNumber}`,
        intro: `${money(result.sale)} HT · ${money(result.total)} TTC. La signature fige le devis, crée les bons de commande ST et le chantier.`,
        body: [
          tabs,
          onsite,
          upload,
          quote.dossier.offPremises ? el("p", { class: "muted small", text: "Contrat hors établissement : le formulaire de rétractation est joint au PDF, aucun paiement n'est demandé avant 7 jours." }) : null,
          blocking.length ? el("div", { class: "alerts" }, [...blocking.map((alert) => el("p", { class: "blocking", text: alert.message })), el("label", { class: "check" }, [force, el("span", { text: "Forcer la signature malgré ces alertes (administrateur, tracé dans le journal)" })])]) : null,
        ],
        actions: [{ label: "Valider la signature", primary: true, onClick: async () => {
          const body = { method, signerName: signer.value, force: force.checked };
          if (method === "onsite") {
            if (pad.isEmpty()) return toast("Le client doit signer dans le cadre.", "error"), false;
            if (!accepted.checked) return toast("Le client doit cocher « Bon pour accord ».", "error"), false;
            if (reducedRates.length && !vatOnsite.checked) return toast("Le client doit cocher l'attestation de TVA à taux réduit.", "error"), false;
            Object.assign(body, { signatureImage: pad.toDataUrl(), accepted: true, earlyStartRequested: early.checked, reducedVatCertified: vatOnsite.checked });
          } else {
            if (!file.files[0]) return toast("Joignez le devis signé.", "error"), false;
            if (reducedRates.length && !vatUpload.checked) return toast("Confirmez que le devis signé porte l'attestation de TVA réduite.", "error"), false;
            body.reducedVatCertified = vatUpload.checked;
            body.file = await filePayload(file.files[0]);
          }
          const outcome = await api(`/api/quotes/${id}/sign`, { method: "POST", body });
          await views.quote(id);
          signedSheet(outcome);
        } }],
      });
    }

    function signedSheet({ orders = [], chantier }) {
      const blocked = orders.filter((order) => order.status === "blocked");
      sheet({
        title: "Devis signé",
        body: [
          el("div", { class: "alerts" }, [
            el("p", { class: "fine", text: chantier?.created ? "Chantier créé dans le suivi des chantiers avec ses lots, son échéancier et le devis signé." : chantier?.projectId ? "Chantier du suivi mis à jour." : "Signature enregistrée." }),
            orders.length ? el("p", { class: blocked.length ? "warning" : "fine", text: `${orders.length} bon(s) de commande ST créé(s)${blocked.length ? `, dont ${blocked.length} bloqué(s) : documents du ST à mettre à jour` : ""}.` }) : null,
          ]),
        ],
        cancelLabel: "Fermer",
        actions: [{ label: "Voir le dossier", primary: true, onClick: () => (window.location.hash = `#dossier/${quote.dossierId}`) }],
      });
    }

    // Liste des lots existants pour la saisie libre.
    const lotList = el("datalist", { id: "lotNames" });
    api("/api/library/lots").then(({ lots }) => fill(lotList, ...lots.map((lot) => el("option", { value: lot.name })))).catch(() => {});
    view.appendChild(lotList);
  };
})();
