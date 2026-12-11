"use strict";

// Nova Prod — planning des sous-traitants : chaque ST sur une ligne, tous ses chantiers sur la semaine
// ou le mois. Alertes en tête (ST au-delà de sa capacité, matériel, rétractation, retard), lots encore
// sans dates en bas. Une barre ouvre le planning du chantier sur le terrain, où se modifient les dates.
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

  async function api(path) {
    const response = await fetch(path, { credentials: "same-origin", cache: "no-store" });
    if (response.status === 401) {
      window.location.replace("/login.html");
      throw new Error("Session expirée.");
    }
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || "Planning indisponible pour le moment.");
    return data;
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
      return h("section", { class: `pl-board ${view}` }, [head, h("p", { class: "tr-empty pl-empty", text: "Aucun lot planifié sur cette période. Les dates se posent dans le planning de chaque chantier." })]);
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
          return h("a", {
            class: `pl-bar ${item.phase} ${cut} ${conflict ? "conflict" : ""}`,
            href: `/terrain.html#chantier/${encodeURIComponent(item.projectId)}/planning`,
            style: { gridColumn: `${start + 2} / ${Math.max(start, end) + 3}`, gridRow: `${lane + 1}` },
            title: `${item.projectName} · ${item.lotName} — ${fmt(item.startsOn, { day: "numeric", month: "short" })} → ${fmt(item.endsOn, { day: "numeric", month: "short" })} · ${item.phaseLabel}`,
          }, [h("strong", { text: item.projectName }), h("span", { text: `${item.lotName} · ${item.phaseLabel}` })]);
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
    return h("section", { class: "pl-todo" }, [
      h("h2", { class: "tr-section-title", text: `À planifier · ${items.length} lot${items.length > 1 ? "s" : ""}` }),
      h("ul", {}, [...byProject].map(([projectId, project]) => h("li", {}, h("a", { href: `/terrain.html#chantier/${encodeURIComponent(projectId)}/planning` }, [
        h("strong", { text: project.name }),
        h("span", { text: project.lots.map((lot) => (lot.subcontractor ? `${lot.lotName} (${lot.subcontractor.name})` : lot.lotName)).join(" · ") }),
      ])))),
    ]);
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
