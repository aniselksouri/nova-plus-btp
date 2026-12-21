"use strict";

// Nova Prod — planning des sous-traitants : chaque ST sur une ligne, tous ses chantiers sur la semaine
// ou le mois. Alertes en tête (ST au-delà de sa capacité, matériel, rétractation, retard), lots encore
// sans dates en bas. Retours HSM du 17/12 (Otar) : le chargé de projet et le patron modifient les dates ici même
// (une barre ou un lot à planifier ouvre la saisie) ; les autres ouvrent le planning du chantier sur le terrain.
// Sur ordinateur et tablette, une barre se glisse (déplacer le lot) ou s'étire par sa poignée droite (changer la
// fin) : au relâcher, la même saisie s'ouvre avec les nouvelles dates, à confirmer. Sur téléphone : la saisie seule.
// Interface construite avec textContent (jamais de HTML venu des données).

(() => {
  const root = document.querySelector("#planning");
  const DAY_MS = 86400000;
  const VIEWS = { week: { label: "Semaine", days: 7 }, month: { label: "Mois", days: 35 } };

  function h(tag, attrs = {}, children = []) {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(attrs || {})) {
      if (value === null || value === undefined || value === false) continue;
      if (key === "text") node.textContent = value;
      else if (key === "class") node.className = value;
      else if (key.startsWith("on") && typeof value === "function") node.addEventListener(key.slice(2), value);
      else if (key === "style" && typeof value === "object") for (const [prop, val] of Object.entries(value)) prop.startsWith("--") ? node.style.setProperty(prop, val) : (node.style[prop] = val);
      else node.setAttribute(key, value === true ? "" : value);
    }
    for (const child of [children].flat(5)) {
      if (child === null || child === undefined || child === false) continue;
      node.append(child instanceof Node ? child : document.createTextNode(String(child)));
    }
    return node;
  }
  const fill = (node, ...children) => (node.replaceChildren(), children.flat(5).forEach((child) => child && node.append(child)), node);
  const utc = (iso) => new Date(`${iso}T12:00:00Z`);
  const isoAdd = (iso, days) => new Date(utc(iso).getTime() + days * DAY_MS).toISOString().slice(0, 10);
  const isoDiff = (from, to) => Math.round((utc(to) - utc(from)) / DAY_MS);
  const fmt = (iso, options) => utc(iso).toLocaleDateString("fr-FR", { ...options, timeZone: "UTC" });
  const mondayOf = (iso) => isoAdd(iso, -((utc(iso).getUTCDay() + 6) % 7));
  const parisToday = () => new Date().toLocaleDateString("sv-SE", { timeZone: "Europe/Paris" });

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
    if (!response.ok) throw new Error(data.error || "Planning indisponible pour le moment.");
    return data;
  }

  let toastTimer = null;
  function toast(message, tone = "ok") {
    let node = document.querySelector(".tr-toast");
    if (!node) {
      node = h("div", { class: "tr-toast", role: "status" });
      document.body.append(node);
    }
    node.textContent = message;
    node.dataset.tone = tone;
    node.classList.add("show");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => node.classList.remove("show"), 3200);
  }

  // Feuille de saisie (mêmes styles que le terrain).
  function sheet({ title, intro, body, submitLabel, onSubmit }) {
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
    const form = h("form", { class: "tr-sheet", role: "dialog", "aria-modal": "true", "aria-label": title }, [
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
    form.querySelector("input, select, textarea, button")?.focus({ preventScroll: true });
    return { close };
  }

  const terrainLink = (projectId) => `/terrain.html#chantier/${encodeURIComponent(projectId)}/planning`;
  let canWrite = false;
  let notice = null; // retour du dernier enregistrement (ST à prévenir, lots décalés, contrats)
  const phone = window.matchMedia("(max-width: 700px)");
  let justDragged = false; // le clic qui suit un glisser n'ouvre pas une seconde fois la saisie

  // Glisser une barre : déplacer le lot (corps) ou changer sa fin (poignée droite), au jour près.
  function dragStart(event, item) {
    if (event.button !== 0 || phone.matches) return;
    const bar = event.currentTarget;
    const mode = event.target.closest(".pl-grip") ? "resize" : "move";
    const dayWidth = bar.closest(".pl-grid")?.querySelector(".pl-head .pl-day")?.getBoundingClientRect().width || 0;
    if (!dayWidth) return;
    const x0 = event.clientX;
    const span = isoDiff(item.startsOn, item.endsOn);
    const margin = parseFloat(getComputedStyle(bar).marginRight) || 0;
    const label = h("em", { class: "pl-drag-label" });
    let active = false;
    let delta = 0;
    const dates = () => (mode === "move"
      ? { startsOn: isoAdd(item.startsOn, delta), endsOn: isoAdd(item.endsOn, delta) }
      : { startsOn: item.startsOn, endsOn: isoAdd(item.endsOn, delta) });
    const reset = () => {
      bar.classList.remove("dragging", "move", "resize");
      bar.style.transform = "";
      bar.style.marginRight = "";
      label.remove();
    };
    const onMove = (moveEvent) => {
      const dx = moveEvent.clientX - x0;
      if (!active && Math.abs(dx) < 6) return;
      if (!active) {
        active = true;
        try { bar.setPointerCapture(event.pointerId); } catch { /* pointeur déjà relâché */ }
        bar.classList.add("dragging", mode);
        bar.append(label);
      }
      moveEvent.preventDefault();
      delta = Math.round(dx / dayWidth);
      if (mode === "resize") delta = Math.max(-span, delta); // la fin ne passe jamais avant le début
      if (mode === "move") bar.style.transform = `translateX(${delta * dayWidth}px)`;
      else bar.style.marginRight = `${margin - delta * dayWidth}px`;
      const next = dates();
      const days = isoDiff(next.startsOn, next.endsOn) + 1;
      label.textContent = `${fmt(next.startsOn, { day: "numeric", month: "short" })} → ${fmt(next.endsOn, { day: "numeric", month: "short" })} · ${days} j${delta ? ` (${delta > 0 ? "+" : ""}${delta})` : ""}`;
    };
    const finish = (endEvent) => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", finish);
      window.removeEventListener("pointercancel", finish);
      const moved = active && delta !== 0 && endEvent.type === "pointerup";
      reset();
      if (!active) return;
      justDragged = true;
      setTimeout(() => { justDragged = false; }, 0);
      if (moved) editLot(item, { ...dates(), gesture: mode === "move" ? `Lot glissé de ${delta > 0 ? "+" : ""}${delta} jour${Math.abs(delta) > 1 ? "s" : ""}` : `Fin ${delta > 0 ? "allongée" : "raccourcie"} de ${Math.abs(delta)} jour${Math.abs(delta) > 1 ? "s" : ""}` });
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", finish);
    window.addEventListener("pointercancel", finish);
  }

  // État dans l'adresse : #semaine/2026-12-07 ou #mois/2026-12-07.
  function readHash() {
    const match = location.hash.match(/^#(semaine|mois)(?:\/(\d{4}-\d{2}-\d{2}))?$/);
    const view = match?.[1] === "mois" ? "month" : match ? "week" : window.matchMedia("(max-width: 700px)").matches ? "week" : "month";
    return { view, from: mondayOf(match?.[2] || parisToday()) };
  }
  const hashFor = (view, from) => `#${view === "month" ? "mois" : "semaine"}/${from}`;

  // Barres d'un ST réparties sur des lignes sans chevauchement visuel.
  function lanes(items, today) {
    const ends = [];
    return items.map((item) => {
      const shownEnd = item.phase === "late" && today > item.endsOn ? today : item.endsOn;
      let lane = ends.findIndex((end) => end < item.startsOn);
      if (lane === -1) lane = ends.length;
      ends[lane] = shownEnd;
      return { item, lane };
    });
  }

  async function render() {
    const { view, from } = readHash();
    const days = VIEWS[view].days;
    const to = isoAdd(from, days - 1);
    const data = await api(`/api/planning?from=${from}&to=${to}`);
    canWrite = Boolean(data.canWrite);
    document.title = "Planning · Nova+";
    const conflicts = new Set(data.alerts.filter((alert) => alert.type === "overlap").flatMap((alert) => alert.lots.map((lot) => `${lot.projectId}\u0000${lot.lotId}`)));
    const step = view === "month" ? 28 : 7;
    const period = view === "month"
      ? `${fmt(from, { day: "numeric", month: "short" })} → ${fmt(to, { day: "numeric", month: "short", year: "numeric" })}`
      : `Semaine du ${fmt(from, { day: "numeric", month: "long" })}`;

    fill(root,
      h("header", { class: "tr-hero pl-hero" }, [
        h("div", {}, [
          h("p", { class: "tr-eyebrow", text: "Nova Prod · planning" }),
          h("h1", { class: "tr-title" }, ["Planning", h("br"), "sous-traitants"]),
        ]),
        h("div", { class: "pl-controls" }, [
          h("div", { class: "pl-switch", role: "group", "aria-label": "Période affichée" }, Object.entries(VIEWS).map(([key, value]) =>
            h("a", { href: hashFor(key, from), class: key === view ? "active" : "", "aria-current": key === view ? "true" : null, text: value.label }))),
          h("div", { class: "pl-nav" }, [
            h("a", { href: hashFor(view, isoAdd(from, -step)), class: "pl-arrow", "aria-label": "Période précédente", text: "‹" }),
            h("a", { href: hashFor(view, mondayOf(data.today)), class: "pl-today", text: "Aujourd'hui" }),
            h("a", { href: hashFor(view, isoAdd(from, step)), class: "pl-arrow", "aria-label": "Période suivante", text: "›" }),
          ]),
          h("p", { class: "pl-period", text: period }),
        ]),
      ]),
      notice ? noticeBlock(notice) : null,
      alertsBlock(data.alerts),
      board(data, { from, days, view, conflicts }),
      unscheduledBlock(data.unscheduled),
    );
  }

  function alertsBlock(alerts) {
    if (!alerts.length) return h("p", { class: "pl-clear", text: "Aucune alerte : pas de ST surchargé, matériel et délais en ordre." });
    const list = (items) => h("ul", { class: "tr-alerts" }, items.map((alert) => h("li", { class: `tr-alert ${alert.level}` }, [
      alert.message,
      alert.lots?.[0] ? [" ", h("a", { class: "pl-alert-link", href: `/terrain.html#chantier/${encodeURIComponent(alert.lots[0].projectId)}/planning`, text: "Ouvrir" })] : null,
    ])));
    if (alerts.length <= 3) return list(alerts);
    return h("details", { class: "pl-more" }, [
      h("summary", { text: `${alerts.length} alertes · ${alerts.filter((alert) => alert.level === "danger").length} urgentes` }),
      list(alerts),
    ]);
  }

  function board(data, { from, days, view, conflicts }) {
    const columns = Array.from({ length: days }, (_, index) => isoAdd(from, index));
    const todayIndex = columns.indexOf(data.today);
    const grid = { "--days": String(days) };
    const head = h("div", { class: "pl-row pl-head", style: grid }, [
      h("div", { class: "pl-name", text: "Sous-traitant" }),
      ...columns.map((iso, index) => {
        const weekday = utc(iso).getUTCDay();
        const label = view === "month"
          ? [weekday === 1 ? h("small", { text: fmt(iso, { month: "short" }) }) : null, fmt(iso, { day: "numeric" })]
          : [h("small", { text: fmt(iso, { weekday: "short" }) }), fmt(iso, { day: "numeric", month: "short" })];
        return h("div", { class: `pl-day ${weekday === 0 || weekday === 6 ? "weekend" : ""} ${index === todayIndex ? "today" : ""} ${weekday === 1 ? "monday" : ""}`, style: { gridColumn: `${index + 2}` } }, label);
      }),
    ]);
    if (!data.subcontractors.length) {
      return h("section", { class: `pl-board ${view}` }, [head, h("p", { class: "tr-empty pl-empty", text: canWrite ? "Aucun lot planifié sur cette période. Posez les dates des lots « À planifier » ci-dessous." : "Aucun lot planifié sur cette période. Les dates se posent dans le planning de chaque chantier." })]);
    }
    const rows = data.subcontractors.map((group) => {
      const placed = lanes(group.items, data.today);
      const laneCount = Math.max(1, ...placed.map((entry) => entry.lane + 1));
      const projects = new Set(group.items.map((item) => item.projectId)).size;
      return h("div", { class: `pl-row ${group.key === "none" ? "team" : ""}`, style: { ...grid, "--lanes": String(laneCount) } }, [
        h("div", { class: "pl-name", style: { gridRow: `1 / span ${laneCount}` } }, [
          h("strong", { text: group.name }),
          h("span", { text: [group.capacity ? `${group.capacity === 1 ? "1 chantier" : `${group.capacity} chantiers`} à la fois` : null, `${projects} chantier${projects > 1 ? "s" : ""} sur la période`].filter(Boolean).join(" · ") }),
          group.phone ? h("a", { href: `tel:${group.phone.replace(/[^\d+]/g, "")}`, text: group.phone }) : null,
        ]),
        ...columns.map((iso, index) => {
          const weekday = utc(iso).getUTCDay();
          return h("i", { class: `pl-cell ${weekday === 0 || weekday === 6 ? "weekend" : ""} ${index === todayIndex ? "today" : ""} ${weekday === 1 ? "monday" : ""}`, style: { gridColumn: `${index + 2}`, gridRow: `1 / span ${laneCount}` }, "aria-hidden": "true" });
        }),
        ...placed.map(({ item, lane }) => {
          const start = Math.max(0, isoDiff(from, item.startsOn));
          // Un lot en retard s'étire jusqu'à aujourd'hui : il occupe toujours le ST.
          const shownEnd = item.phase === "late" && data.today > item.endsOn ? data.today : item.endsOn;
          const end = Math.min(days - 1, isoDiff(from, shownEnd));
          const cut = `${isoDiff(from, item.startsOn) < 0 ? "cut-start" : ""} ${isoDiff(from, shownEnd) > days - 1 ? "cut-end" : ""}`;
          const conflict = conflicts.has(`${item.projectId}\u0000${item.lotId}`);
          const editable = canWrite && item.phase !== "done";
          const label = `${item.projectName} · ${item.lotName} — ${fmt(item.startsOn, { day: "numeric", month: "short" })} → ${fmt(item.endsOn, { day: "numeric", month: "short" })} · ${item.phaseLabel}`;
          return h(editable ? "button" : "a", {
            class: `pl-bar ${item.phase} ${cut} ${conflict ? "conflict" : ""}`,
            ...(editable ? {
              type: "button",
              onclick: () => { if (!justDragged) editLot(item); },
              onpointerdown: (event) => dragStart(event, item),
              "aria-label": `Modifier les dates : ${label}`,
              "data-draggable": "true",
            } : { href: terrainLink(item.projectId) }),
            style: { gridColumn: `${start + 2} / ${Math.max(start, end) + 3}`, gridRow: `${lane + 1}` },
            title: editable && !phone.matches ? `${label}\nGlisser pour déplacer, tirer le bord droit pour changer la fin.` : label,
          }, [
            h("strong", { text: item.projectName }),
            h("span", { text: `${item.lotName} · ${item.phaseLabel}` }),
            editable && !cut.includes("cut-end") ? h("i", { class: "pl-grip", "aria-hidden": "true" }) : null,
          ]);
        }),
      ]);
    });
    return h("section", { class: `pl-board ${view}`, "aria-label": "Planning par sous-traitant" }, h("div", { class: "pl-grid", style: grid }, [head, ...rows]));
  }

  function unscheduledBlock(items) {
    if (!items.length) return null;
    const byProject = new Map();
    for (const item of items) {
      if (!byProject.has(item.projectId)) byProject.set(item.projectId, { name: item.projectName, lots: [] });
      byProject.get(item.projectId).lots.push(item);
    }
    const title = h("h2", { class: "tr-section-title", text: `À planifier · ${items.length} lot${items.length > 1 ? "s" : ""}` });
    if (!canWrite) {
      return h("section", { class: "pl-todo" }, [
        title,
        h("ul", {}, [...byProject].map(([projectId, project]) => h("li", {}, h("a", { href: terrainLink(projectId) }, [
          h("strong", { text: project.name }),
          h("span", { text: project.lots.map((lot) => (lot.subcontractor ? `${lot.lotName} (${lot.subcontractor.name})` : lot.lotName)).join(" · ") }),
        ])))),
      ]);
    }
    // Chaque lot se planifie d'un geste, sans quitter la page.
    return h("section", { class: "pl-todo" }, [
      title,
      h("ul", {}, [...byProject].map(([projectId, project]) => h("li", { class: "pl-todo-project" }, [
        h("a", { class: "pl-todo-name", href: terrainLink(projectId) }, h("strong", { text: project.name })),
        h("div", { class: "pl-todo-lots" }, project.lots.map((lot) => h("button", {
          type: "button", class: "pl-todo-lot", onclick: () => editLot(lot), "aria-label": `Poser les dates : ${project.name} · ${lot.lotName}`,
        }, [h("strong", { text: lot.lotName }), h("span", { text: lot.subcontractor ? lot.subcontractor.name : "Équipe HSM" }), h("em", { text: "Poser les dates" })]))),
      ]))),
    ]);
  }

  // Retour d'un enregistrement : ST à prévenir des nouvelles dates, lots décalés, contrats ST.
  function noticeBlock(result) {
    const short = (iso) => fmt(iso, { day: "numeric", month: "short" });
    return h("section", { class: "tr-notice pl-notice", role: "status" }, [
      h("button", { type: "button", class: "tr-notice-close", "aria-label": "Masquer", text: "×", onclick: () => ((notice = null), route()) }),
      h("strong", { text: result.shifted.length ? `Enregistré · ${result.shifted.length} lot${result.shifted.length > 1 ? "s" : ""} décalé${result.shifted.length > 1 ? "s" : ""}` : "Planning enregistré" }),
      result.notify.length ? h("p", { text: "À prévenir des nouvelles dates :" }) : null,
      result.notify.length ? h("ul", {}, result.notify.map((item) => h("li", {}, [
        h("strong", { text: item.subcontractor }),
        item.phone ? [" · ", h("a", { href: `tel:${item.phone.replace(/[^\d+]/g, "")}`, text: item.phone })] : null,
        h("span", { text: item.lots.map((lot) => `${lot.name} : ${short(lot.startsOn)} → ${short(lot.endsOn)}`).join(" · ") }),
      ]))) : null,
      ...result.contracts.updated.map((item) => h("p", { class: "ok", text: `Contrat ${item.number} (${item.subcontractor}) mis à jour : ${short(item.startsOn)} → ${short(item.endsOn)}.` })),
      ...result.contracts.mismatches.map((item) => h("p", { class: "warn", text: `Contrat ${item.number} (${item.subcontractor}) déjà ${item.status === "signed" ? "signé" : "envoyé"} : ses dates ne suivent plus, prévoir l'accord du ST ou un avenant.` })),
    ]);
  }

  // Saisie des dates d'un lot (même règle que sur le terrain : de nouvelles dates repassent en « proposé »
  // jusqu'à l'accord du ST, sauf si elles sont déjà confirmées ; option pour décaler les lots suivants).
  async function editLot(item, preset = null) {
    let plan;
    try {
      plan = await api(`/api/terrain/chantiers/${encodeURIComponent(item.projectId)}/planning`);
    } catch (failure) {
      return toast(failure.message, "error");
    }
    const lot = plan.lots.find((entry) => entry.lotId === item.lotId) || item;
    const lastEnd = plan.lots.filter((entry) => entry.endsOn && entry.lotId !== lot.lotId).map((entry) => entry.endsOn).sort().at(-1);
    const today = plan.today || parisToday();
    const suggested = preset?.startsOn || lot.startsOn || (lastEnd && lastEnd >= today ? isoAdd(lastEnd, 1) : today);
    const start = h("input", { type: "date", required: true, value: suggested });
    const end = h("input", { type: "date", required: true, value: preset?.endsOn || lot.endsOn || isoAdd(suggested, 4) });
    const span = h("span", { class: "tr-field-hint" });
    const following = lot.startsOn ? plan.lots.filter((entry) => entry.lotId !== lot.lotId && entry.startsOn && entry.startsOn > lot.startsOn && entry.phase !== "done") : [];
    const shift = h("input", { type: "checkbox", checked: following.length > 0 });
    const shiftText = h("span");
    const confirmed = h("input", { type: "checkbox", checked: lot.status === "confirmed" });
    const reason = h("input", { type: "text", maxlength: 300, placeholder: "Facultatif : retard livraison, demande du client…" });
    const update = () => {
      const days = start.value && end.value ? isoDiff(start.value, end.value) + 1 : 0;
      span.textContent = days > 0 ? `${days} jour${days > 1 ? "s" : ""} calendaires` : "La fin doit suivre le début.";
      const delta = lot.startsOn && start.value ? isoDiff(lot.startsOn, start.value) : 0;
      const others = following.length === 1 ? "le lot suivant" : `les ${following.length} lots suivants`;
      shiftText.textContent = delta
        ? `Décaler aussi ${others} de ${delta > 0 ? "+" : ""}${delta} jour${Math.abs(delta) > 1 ? "s" : ""}`
        : `Décaler aussi ${others} si le début bouge`;
    };
    start.addEventListener("change", () => {
      if (lot.startsOn && lot.endsOn && start.value) end.value = isoAdd(start.value, isoDiff(lot.startsOn, lot.endsOn));
      else if (start.value && end.value < start.value) end.value = start.value;
      update();
    });
    end.addEventListener("change", update);
    update();
    const st = lot.subcontractor;
    sheet({
      title: `${item.projectName} · ${lot.lotName}`,
      intro: st ? `ST : ${st.name}. De nouvelles dates repassent en « proposé » jusqu'à son accord.` : "Lot réalisé par l'équipe HSM.",
      body: [
        preset?.gesture ? h("p", { class: "pl-gesture", text: `${preset.gesture} : vérifiez puis enregistrez.` }) : null,
        h("div", { class: "tr-dates-grid" }, [
          h("label", { class: "tr-field" }, [h("span", { text: "Début" }), start]),
          h("label", { class: "tr-field" }, [h("span", { text: "Fin" }), end]),
        ]),
        span,
        following.length ? h("label", { class: "tr-check" }, [shift, shiftText]) : null,
        st ? h("label", { class: "tr-check" }, [confirmed, h("span", { text: "Dates confirmées par le ST" })]) : null,
        h("label", { class: "tr-field" }, [h("span", { text: "Motif" }), reason]),
        h("a", { class: "pl-sheet-link", href: terrainLink(item.projectId), text: "Ouvrir le planning du chantier ›" }),
      ],
      submitLabel: "Enregistrer",
      onSubmit: async () => {
        if (!start.value || !end.value) throw new Error("Indiquez le début et la fin.");
        if (end.value < start.value) throw new Error("La fin doit suivre le début.");
        const datesChanged = start.value !== lot.startsOn || end.value !== lot.endsOn;
        const status = st ? (confirmed.checked ? "confirmed" : "proposed") : undefined;
        if (!datesChanged && (!st || status === lot.status)) return; // rien à enregistrer
        const result = await api(`/api/terrain/chantiers/${encodeURIComponent(item.projectId)}/lots/${encodeURIComponent(lot.lotId)}/planning`, {
          method: "PUT",
          body: { startsOn: start.value, endsOn: end.value, reason: reason.value, shiftFollowing: following.length > 0 && shift.checked, ...(status ? { status } : {}) },
        });
        notice = result.notify.length || result.shifted.length || result.contracts.updated.length || result.contracts.mismatches.length ? result : null;
        toast(result.shifted.length ? `${lot.lotName} déplacé, ${result.shifted.length} lot${result.shifted.length > 1 ? "s" : ""} suivant${result.shifted.length > 1 ? "s" : ""} aussi.` : `${lot.lotName} : dates enregistrées.`);
        await route();
      },
    });
  }

  async function route() {
    try {
      await render();
    } catch (failure) {
      fill(root, h("div", { class: "tr-empty-block" }, [h("strong", { text: "Impossible d'afficher le planning" }), h("p", { text: failure.message })]));
    }
  }
  window.addEventListener("hashchange", route);
  route();
})();
