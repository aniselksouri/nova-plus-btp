"use strict";

// Nova Prod — le chantier sur le terrain (téléphone d'abord).
// « Mes chantiers » → fiche chantier : Avancement (paliers de 25 %, photo obligatoire), Planning des lots
// et des ST (dates, confirmation, décalage de la suite, alertes), Photos, Documents.
// L'interface est construite avec textContent (jamais de HTML venu des données).

(() => {
  const root = document.querySelector("#terrain");
  const toastBox = document.querySelector("#trToast");
  const STEPS = [0, 25, 50, 75, 100];
  const MAX_SIDE = 2048; // photo réduite avant envoi : ~0,4 Mo au lieu de 4 à 8 Mo

  // ---------- Outils ----------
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
  const pct = (value) => `${String(Math.round(Number(value) * 10) / 10).replace(".", ",")} %`;
  const dateFr = (value, withTime = false) => {
    if (!value) return "";
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return String(value);
    return date.toLocaleDateString("fr-FR", withTime ? { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" } : { day: "numeric", month: "short", year: "numeric" });
  };
  const dayKey = (value) => new Date(value).toLocaleDateString("fr-FR", { weekday: "long", day: "numeric", month: "long" });

  let toastTimer = null;
  function toast(message, tone = "ok") {
    toastBox.textContent = message;
    toastBox.dataset.tone = tone;
    toastBox.classList.add("show");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toastBox.classList.remove("show"), 3200);
  }

  async function api(path, { method = "GET", body } = {}) {
    const response = await fetch(path, {
      method,
      credentials: "same-origin",
      cache: "no-store",
      headers: body ? { "Content-Type": "application/json" } : {},
      body: body ? JSON.stringify(body) : undefined,
    });
    if (response.status === 401) {
      window.location.replace("/login.html");
      throw new Error("Session expirée.");
    }
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || "Action impossible pour le moment.");
    return data;
  }

  // Photo réduite à 2 048 px (JPEG) : envoi rapide même avec peu de réseau.
  function readPhoto(file) {
    return new Promise((resolve, reject) => {
      if (!file || !/^image\//.test(file.type || "image/")) return reject(new Error("Choisissez une photo."));
      const url = URL.createObjectURL(file);
      const image = new Image();
      image.onload = () => {
        const scale = Math.min(1, MAX_SIDE / Math.max(image.naturalWidth, image.naturalHeight));
        const canvas = document.createElement("canvas");
        canvas.width = Math.round(image.naturalWidth * scale);
        canvas.height = Math.round(image.naturalHeight * scale);
        canvas.getContext("2d").drawImage(image, 0, 0, canvas.width, canvas.height);
        URL.revokeObjectURL(url);
        resolve({ name: "photo.jpg", type: "image/jpeg", dataUrl: canvas.toDataURL("image/jpeg", 0.82) });
      };
      image.onerror = () => (URL.revokeObjectURL(url), reject(new Error("Photo illisible. Réessayez avec l'appareil photo.")));
      image.src = url;
    });
  }

  // ---------- Feuille du bas (actions) ----------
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
      submit.textContent = "Envoi…";
      try {
        const keep = await onSubmit();
        if (keep !== false) close();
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
    void overlay.offsetHeight; // position de départ appliquée, puis ouverture animée
    overlay.classList.add("open");
    form.querySelector("input, select, textarea, button")?.focus({ preventScroll: true });
    return { close };
  }

  // Champ photo : appareil photo du téléphone, aperçu immédiat.
  function photoField(label, { required = true } = {}) {
    let photo = null;
    const preview = h("div", { class: "tr-photo-preview", "aria-hidden": "true" });
    const status = h("span", { class: "tr-photo-status", text: required ? "Obligatoire" : "Facultative" });
    const input = h("input", { type: "file", accept: "image/*", capture: "environment", class: "tr-visually-hidden" });
    const pick = h("label", { class: "tr-photo-pick" }, [
      input,
      preview,
      h("span", { class: "tr-photo-text" }, [h("strong", { text: label }), status]),
    ]);
    input.addEventListener("change", async () => {
      const file = input.files[0];
      if (!file) return;
      status.textContent = "Préparation…";
      try {
        photo = await readPhoto(file);
        preview.style.backgroundImage = `url("${photo.dataUrl}")`;
        pick.classList.add("has-photo");
        status.textContent = "Photo prête · toucher pour reprendre";
      } catch (failure) {
        photo = null;
        status.textContent = failure.message;
      }
    });
    return { node: pick, get value() { return photo; } };
  }

  // ---------- Liste « Mes chantiers » ----------
  async function renderList() {
    document.title = "Terrain · Nova+";
    fill(root, h("p", { class: "tr-loading", text: "Chargement des chantiers…" }));
    const { chantiers } = await api("/api/terrain/chantiers");
    const search = h("input", { type: "search", class: "tr-search", placeholder: "Chercher un chantier, un client…", "aria-label": "Chercher un chantier" });
    const listBox = h("div", { class: "tr-list" });
    const draw = () => {
      const query = search.value.trim().toLowerCase();
      const shown = chantiers.filter((c) => !query || `${c.name} ${c.client} ${c.address}`.toLowerCase().includes(query));
      fill(listBox, shown.length ? shown.map(card) : h("p", { class: "tr-empty", text: query ? "Aucun chantier ne correspond." : "Aucun chantier en cours." }));
    };
    search.addEventListener("input", draw);
    fill(root,
      h("header", { class: "tr-hero" }, [
        h("p", { class: "tr-eyebrow", text: "Nova Prod · terrain" }),
        h("h1", { class: "tr-title" }, ["Mes", h("br"), "chantiers"]),
        h("p", { class: "tr-hero-sub", text: `${chantiers.length} chantier${chantiers.length > 1 ? "s" : ""} · avancement et photos` }),
      ]),
      search,
      listBox,
    );
    draw();
  }

  function card(c) {
    return h("a", { class: "tr-card", href: `#chantier/${encodeURIComponent(c.id)}` }, [
      h("div", { class: "tr-card-top" }, [
        h("div", { class: "tr-card-names" }, [h("strong", { text: c.name }), h("span", { text: [c.client, c.address].filter(Boolean).join(" · ") })]),
        ring(c.progress),
      ]),
      h("div", { class: "tr-card-meta" }, [
        c.status ? h("span", { class: `tr-chip ${c.status === "En cours" ? "live" : ""}`, text: c.status }) : null,
        h("span", { text: `${c.lots} lot${c.lots > 1 ? "s" : ""}` }),
        h("span", { text: c.photos ? `${c.photos} photo${c.photos > 1 ? "s" : ""}` : "Aucune photo" }),
      ]),
    ]);
  }

  function ring(value) {
    const safe = Math.max(0, Math.min(100, Number(value) || 0));
    return h("div", { class: "tr-ring", style: { "--p": `${safe}` }, role: "img", "aria-label": `Avancement ${pct(safe)}` }, h("span", { text: `${Math.round(safe)}%` }));
  }

  // ---------- Fiche chantier ----------
  let current = null;

  async function renderDetail(projectId, tab) {
    fill(root, h("p", { class: "tr-loading", text: "Chargement du chantier…" }));
    current = await api(`/api/terrain/chantiers/${encodeURIComponent(projectId)}`);
    drawDetail(tab);
  }

  function drawDetail(tab = "avancement") {
    const d = current;
    document.title = `${d.project.name} · Terrain`;
    const tabs = [
      ["avancement", "Avancement", 0],
      ["planning", "Planning", 0],
      ["photos", "Photos", d.photos.length],
      ["documents", "Docs", d.documents.length],
    ];
    const base = `#chantier/${encodeURIComponent(d.project.id)}`;
    const content = { avancement: lotsView, planning: planningView, photos: photosView, documents: documentsView }[tab] || lotsView;
    fill(root,
      h("header", { class: "tr-head" }, [
        h("a", { class: "tr-back", href: "#", "aria-label": "Retour à mes chantiers" }, "‹ Chantiers"),
        h("div", { class: "tr-head-main" }, [
          h("div", { class: "tr-head-names" }, [
            h("h1", { class: "tr-title small", text: d.project.name }),
            h("p", { class: "tr-hero-sub", text: [d.project.client, d.project.address].filter(Boolean).join(" · ") }),
          ]),
          ring(d.progress),
        ]),
        h("div", { class: "tr-bar", role: "img", "aria-label": `Avancement global ${pct(d.progress)}` }, h("span", { style: { width: `${Math.min(100, d.progress)}%` } })),
        h("p", { class: "tr-bar-note", text: `Avancement global ${pct(d.progress)} · pondéré par le montant des lots` }),
      ]),
      // Seuls les onglets restent fixés en haut : sur téléphone, l'écran reste au contenu.
      h("nav", { class: "tr-tabs", "aria-label": "Rubriques du chantier" }, tabs.map(([key, label, count]) =>
        h("a", { href: key === "avancement" ? base : `${base}/${key}`, class: key === tab ? "active" : "", "aria-current": key === tab ? "page" : null }, [label, count ? h("span", { text: String(count) }) : null]))),
      h("section", { class: "tr-content" }, content(d)),
      d.canWrite && tab !== "planning" ? h("button", { class: "tr-fab", type: "button", "aria-label": "Ajouter une photo", onclick: () => photoSheet() }, [h("span", { "aria-hidden": "true", text: "+" }), "Photo"]) : null,
    );
  }

  function lotsView(d) {
    if (!d.lots.length) return h("p", { class: "tr-empty", text: "Aucun lot sur ce chantier. Les lots arrivent avec le devis signé." });
    return h("ol", { class: "tr-lots" }, d.lots.map((lot) => {
      const last = lot.history[0];
      return h("li", { class: "tr-lot" }, [
        h("div", { class: "tr-lot-head" }, [
          h("div", {}, [h("strong", { text: lot.name }), h("span", { class: "tr-lot-sub", text: lot.subcontractor ? `ST : ${lot.subcontractor}` : lot.detail })]),
          h("span", { class: `tr-lot-value ${lot.progress >= 100 ? "done" : ""}`, text: `${Math.round(lot.progress)}%` }),
        ]),
        h("div", { class: "tr-steps", role: "group", "aria-label": `Avancement ${lot.name}` }, STEPS.map((step) =>
          h("button", {
            type: "button",
            class: `tr-step ${lot.progress >= step && step > 0 ? "reached" : ""} ${Math.round(lot.progress) === step ? "current" : ""}`,
            "aria-pressed": String(Math.round(lot.progress) === step),
            disabled: !d.canWrite || Math.round(lot.progress) === step,
            text: `${step}`,
            onclick: () => progressSheet(lot, step),
          }))),
        last
          ? h("button", { type: "button", class: "tr-last", onclick: () => viewer({ url: last.photoUrl, caption: `${lot.name} : ${last.previous ?? 0} % → ${last.percent} %`, by: last.by, at: last.at, note: last.note }) }, [
              h("span", { class: "tr-thumb", style: { backgroundImage: `url("${last.photoUrl}")` }, "aria-hidden": "true" }),
              h("span", {}, [h("strong", { text: `${last.percent} % le ${dateFr(last.at, true)}` }), h("span", { text: [last.by, last.note].filter(Boolean).join(" · ") || "Photo à l'appui" })]),
            ])
          : h("p", { class: "tr-lot-hint", text: lot.progress > 0 ? "Valeur reprise du bureau, pas encore de photo terrain." : "Pas encore commencé." }),
      ]);
    }));
  }

  function photosView(d) {
    if (!d.photos.length) {
      return h("div", { class: "tr-empty-block" }, [
        h("strong", { text: "Aucune photo pour l'instant" }),
        h("p", { text: d.canWrite ? "Touchez « Photo » pour commencer le reportage. Chaque mise à jour d'avancement ajoute aussi sa photo ici." : "Les photos prises sur le chantier apparaîtront ici." }),
      ]);
    }
    const groups = new Map();
    for (const photo of d.photos) {
      const key = dayKey(photo.at);
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(photo);
    }
    return [...groups].map(([day, photos]) => h("section", { class: "tr-day" }, [
      h("h2", { text: day }),
      h("div", { class: "tr-grid" }, photos.map((photo) => h("button", {
        type: "button",
        class: "tr-tile",
        style: { backgroundImage: `url("${photo.url}")` },
        "aria-label": `${photo.lotName || "Photo"} · ${photo.caption || ""}`,
        onclick: () => viewer(photo),
      }, [photo.kind === "progress" ? h("span", { class: "tr-tile-tag", text: "Avancement" }) : null, photo.internal ? h("span", { class: "tr-tile-tag internal", text: "Interne" }) : null]))),
    ]));
  }

  function documentsView(d) {
    if (!d.documents.length) return h("p", { class: "tr-empty", text: "Aucun document rangé sur ce chantier. Le bureau les ajoute depuis Documents chantier." });
    return h("ul", { class: "tr-docs" }, d.documents.flatMap((doc) => doc.files.map((file) =>
      h("li", {}, h("a", { href: file.url, target: "_blank", rel: "noopener", class: "tr-doc" }, [
        h("span", { class: "tr-doc-icon", "aria-hidden": "true", text: /pdf/i.test(file.type || file.name) ? "PDF" : "DOC" }),
        h("span", {}, [h("strong", { text: doc.label || file.name }), h("span", { text: [doc.category, doc.uploadedAt && dateFr(doc.uploadedAt)].filter(Boolean).join(" · ") })]),
      ])))));
  }

  // ---------- Planning du chantier ----------
  const PHASE_LABELS = { unscheduled: "À planifier", proposed: "Proposé", confirmed: "Confirmé", in_progress: "En cours", late: "En retard", done: "Terminé" };
  const isoAdd = (iso, days) => {
    const date = new Date(`${iso}T12:00:00Z`);
    date.setUTCDate(date.getUTCDate() + days);
    return date.toISOString().slice(0, 10);
  };
  const isoDiff = (from, to) => Math.round((Date.parse(`${to}T12:00:00Z`) - Date.parse(`${from}T12:00:00Z`)) / 86400000);
  const shortDate = (iso) => (iso ? new Date(`${iso}T12:00:00Z`).toLocaleDateString("fr-FR", { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" }) : "");
  const tickLabel = (iso) => new Date(`${iso}T12:00:00Z`).toLocaleDateString("fr-FR", { day: "numeric", month: "short", timeZone: "UTC" });
  const duration = (lot) => {
    const days = isoDiff(lot.startsOn, lot.endsOn) + 1;
    return `${days} jour${days > 1 ? "s" : ""}`;
  };
  let plan = null;
  let planBox = null;
  let planNotice = null;

  function planningView(d) {
    planBox = h("div", { class: "tr-plan" }, h("p", { class: "tr-loading", text: "Chargement du planning…" }));
    api(`/api/terrain/chantiers/${encodeURIComponent(d.project.id)}/planning`)
      .then((data) => ((plan = data), drawPlanning()))
      .catch((failure) => fill(planBox, h("p", { class: "tr-empty", text: failure.message })));
    return planBox;
  }

  function drawPlanning() {
    const p = plan;
    const general = p.alerts.filter((alert) => !alert.lots?.length || alert.type === "overlap" || alert.type === "contract");
    fill(planBox,
      planNotice ? noticeBlock(planNotice) : null,
      general.length ? h("ul", { class: "tr-alerts", "aria-label": "Alertes du planning" }, general.map((alert) => h("li", { class: `tr-alert ${alert.level}`, text: alert.message }))) : null,
      frise(p),
      h("h2", { class: "tr-section-title", text: "Lots dans l'ordre du chantier" }),
      p.lots.length ? h("ol", { class: "tr-lots" }, p.lots.map((lot) => planLot(lot, p))) : h("p", { class: "tr-empty", text: "Aucun lot sur ce chantier." }),
      p.contracts.length ? contractsBlock(p.contracts) : null,
    );
  }

  // Frise type Gantt : une ligne par lot, repères hebdomadaires, trait du jour.
  function frise(p) {
    const dated = p.lots.filter((lot) => lot.startsOn);
    if (!dated.length) {
      return h("div", { class: "tr-empty-block" }, [
        h("strong", { text: "Aucune date posée" }),
        h("p", { text: p.canWrite ? "Posez les dates de chaque lot, dans l'ordre du chantier : démolition, plomberie, électricité…" : "Le chargé de projet pose les dates des lots." }),
      ]);
    }
    let from = dated.reduce((min, lot) => (lot.startsOn < min ? lot.startsOn : min), dated[0].startsOn);
    let to = dated.reduce((max, lot) => (lot.endsOn > max ? lot.endsOn : max), dated[0].endsOn);
    if (p.today < from && isoDiff(p.today, from) <= 14) from = p.today;
    if (p.today > to && isoDiff(to, p.today) <= 14) to = p.today;
    const span = isoDiff(from, to) + 1;
    const pos = (iso) => (isoDiff(from, iso) / span) * 100;
    const mondays = [];
    for (let index = 0; index < span; index += 1) {
      const iso = isoAdd(from, index);
      if (new Date(`${iso}T12:00:00Z`).getUTCDay() === 1) mondays.push(iso);
    }
    const every = Math.max(1, Math.ceil(mondays.length / 5));
    const todayIn = p.today >= from && p.today <= to;
    return h("section", { class: "tr-gantt", "aria-label": `Frise du ${tickLabel(from)} au ${tickLabel(to)}` }, [
      h("div", { class: "tr-gantt-scale", "aria-hidden": "true" }, mondays.filter((_, index) => index % every === 0 && pos(mondays[index]) <= 86).map((iso) => h("span", { style: { left: `${pos(iso)}%` }, text: tickLabel(iso) }))),
      ...dated.map((lot) => h("div", { class: "tr-gantt-row" }, [
        h("span", { class: "tr-gantt-label" }, [h("strong", { text: lot.lotName }), lot.subcontractor ? ` · ${lot.subcontractor.name}` : null]),
        h("div", { class: "tr-gantt-track" }, [
          ...mondays.map((iso) => h("i", { class: "tr-gantt-tick", style: { left: `${pos(iso)}%` }, "aria-hidden": "true" })),
          todayIn ? h("i", { class: "tr-gantt-today", style: { left: `${pos(p.today) + 50 / span}%` }, "aria-hidden": "true" }) : null,
          h("span", {
            class: `tr-gantt-bar ${lot.phase}`,
            style: { left: `${pos(lot.startsOn)}%`, width: `${Math.max(2, ((isoDiff(lot.startsOn, lot.endsOn) + 1) / span) * 100)}%` },
            role: "img",
            "aria-label": `${lot.lotName} : ${shortDate(lot.startsOn)} → ${shortDate(lot.endsOn)}, ${lot.phaseLabel}`,
          }),
        ]),
      ])),
      h("p", { class: "tr-gantt-legend" }, ["proposed", "confirmed", "in_progress", "late", "done"].map((phase) => h("span", {}, [h("i", { class: `tr-gantt-bar ${phase}`, "aria-hidden": "true" }), PHASE_LABELS[phase]]))),
    ]);
  }

  function planLot(lot, p) {
    const last = lot.history[0];
    const editable = p.canWrite && lot.phase !== "done";
    const st = lot.subcontractor;
    return h("li", { class: `tr-lot plan ${lot.phase}` }, [
      h("div", { class: "tr-lot-head" }, [
        h("div", {}, [
          h("strong", { text: lot.lotName }),
          h("span", { class: "tr-lot-sub" }, st ? [`ST : ${st.name}`, st.phone ? [" · ", h("a", { href: `tel:${st.phone.replace(/[^\d+]/g, "")}`, class: "tr-tel", text: st.phone })] : null] : "Équipe HSM"),
        ]),
        h("span", { class: `tr-phase ${lot.phase}`, text: lot.phaseLabel }),
      ]),
      h("p", { class: "tr-dates" }, lot.startsOn
        ? [h("strong", { text: `${shortDate(lot.startsOn)} → ${shortDate(lot.endsOn)}` }), ` · ${duration(lot)} · ${Math.round(lot.progress)} %`]
        : "Pas encore de dates"),
      lot.alerts.length ? h("ul", { class: "tr-alerts compact" }, lot.alerts.map((alert) => h("li", { class: `tr-alert ${alert.level}`, text: alert.message }))) : null,
      editable ? h("div", { class: "tr-plan-actions" }, [
        h("button", { type: "button", class: `tr-btn ${lot.startsOn ? "ghost" : "primary"}`, text: lot.startsOn ? "Modifier" : "Poser les dates", onclick: () => planningSheet(lot) }),
        lot.startsOn && lot.status === "proposed"
          ? h("button", { type: "button", class: "tr-btn primary", text: "ST a confirmé", "aria-label": `Dates de ${lot.lotName} confirmées par le ST`, onclick: () => confirmLot(lot) })
          : null,
      ]) : null,
      last ? h("p", { class: "tr-lot-hint", text: [last.reason || (last.previousStartsOn ? `Avant : ${shortDate(last.previousStartsOn)} → ${shortDate(last.previousEndsOn)}` : "Dates posées"), last.by, dateFr(last.at, true)].filter(Boolean).join(" · ") }) : null,
    ]);
  }

  function contractsBlock(contracts) {
    return h("section", { class: "tr-contracts" }, [
      h("h2", { class: "tr-section-title", text: "Contrats de sous-traitance" }),
      h("ul", {}, contracts.map((contract) => h("li", { class: contract.matches ? "" : "off" }, [
        h("strong", { text: `${contract.subcontractor} · ${contract.number}` }),
        h("span", { text: `${{ draft: "Brouillon", sent: "Envoyé", signed: "Signé" }[contract.status] || contract.status} · ${contract.startsOn ? `${shortDate(contract.startsOn)} → ${contract.endsOn ? shortDate(contract.endsOn) : "?"}` : "sans dates"}${contract.matches ? (contract.planning ? " · suit le planning" : "") : " · différent du planning"}` }),
      ]))),
    ]);
  }

  function noticeBlock(notice) {
    const close = h("button", { type: "button", class: "tr-notice-close", "aria-label": "Masquer", text: "×", onclick: () => ((planNotice = null), drawPlanning()) });
    return h("section", { class: "tr-notice", role: "status" }, [
      close,
      h("strong", { text: notice.shifted.length ? `Enregistré · ${notice.shifted.length} lot${notice.shifted.length > 1 ? "s" : ""} décalé${notice.shifted.length > 1 ? "s" : ""}` : "Planning enregistré" }),
      notice.notify.length ? h("p", { text: "À prévenir des nouvelles dates :" }) : null,
      notice.notify.length ? h("ul", {}, notice.notify.map((item) => h("li", {}, [
        h("strong", { text: item.subcontractor }),
        item.phone ? [" · ", h("a", { href: `tel:${item.phone.replace(/[^\d+]/g, "")}`, text: item.phone })] : null,
        h("span", { text: item.lots.map((lot) => `${lot.name} : ${shortDate(lot.startsOn)} → ${shortDate(lot.endsOn)}`).join(" · ") }),
      ]))) : null,
      ...notice.contracts.updated.map((item) => h("p", { class: "ok", text: `Contrat ${item.number} (${item.subcontractor}) mis à jour : ${shortDate(item.startsOn)} → ${shortDate(item.endsOn)}.` })),
      ...notice.contracts.mismatches.map((item) => h("p", { class: "warn", text: `Contrat ${item.number} (${item.subcontractor}) déjà ${item.status === "signed" ? "signé" : "envoyé"} : ses dates ne suivent plus, prévoir l'accord du ST ou un avenant.` })),
    ]);
  }

  async function savePlanning(lot, body) {
    const result = await api(`/api/terrain/chantiers/${encodeURIComponent(current.project.id)}/lots/${encodeURIComponent(lot.lotId)}/planning`, { method: "PUT", body });
    plan = result.planning;
    const worthTelling = result.notify.length || result.shifted.length || result.contracts.updated.length || result.contracts.mismatches.length;
    planNotice = worthTelling ? result : null;
    drawPlanning();
    window.scrollTo({ top: 0, behavior: "smooth" });
    return result;
  }

  async function confirmLot(lot) {
    try {
      await savePlanning(lot, { status: "confirmed" });
      toast(`${lot.lotName} : dates confirmées par le ST.`);
    } catch (failure) {
      toast(failure.message, "error");
    }
  }

  function planningSheet(lot) {
    const p = plan;
    const lastEnd = p.lots.filter((item) => item.endsOn && item.lotId !== lot.lotId).map((item) => item.endsOn).sort().at(-1);
    const suggested = lot.startsOn || (lastEnd && lastEnd >= p.today ? isoAdd(lastEnd, 1) : p.today);
    const start = h("input", { type: "date", required: true, value: suggested });
    const end = h("input", { type: "date", required: true, value: lot.endsOn || isoAdd(suggested, 4) });
    const span = h("span", { class: "tr-field-hint" });
    const following = lot.startsOn ? p.lots.filter((item) => item.lotId !== lot.lotId && item.startsOn && item.startsOn > lot.startsOn && item.phase !== "done") : [];
    const shift = h("input", { type: "checkbox", checked: following.length > 0 });
    const shiftText = h("span");
    const confirmed = h("input", { type: "checkbox" });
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
    sheet({
      title: lot.lotName,
      intro: lot.subcontractor ? `ST : ${lot.subcontractor.name}. Les nouvelles dates repassent en « proposé » jusqu'à son accord.` : "Lot réalisé par l'équipe HSM.",
      body: [
        h("div", { class: "tr-dates-grid" }, [
          h("label", { class: "tr-field" }, [h("span", { text: "Début" }), start]),
          h("label", { class: "tr-field" }, [h("span", { text: "Fin" }), end]),
        ]),
        span,
        following.length ? h("label", { class: "tr-check" }, [shift, shiftText]) : null,
        lot.subcontractor ? h("label", { class: "tr-check" }, [confirmed, h("span", { text: "Dates déjà confirmées par le ST" })]) : null,
        h("label", { class: "tr-field" }, [h("span", { text: "Motif" }), reason]),
      ],
      submitLabel: "Enregistrer",
      onSubmit: async () => {
        if (!start.value || !end.value) throw new Error("Indiquez le début et la fin.");
        if (end.value < start.value) throw new Error("La fin doit suivre le début.");
        const result = await savePlanning(lot, {
          startsOn: start.value, endsOn: end.value, reason: reason.value,
          shiftFollowing: following.length > 0 && shift.checked,
          ...(confirmed.checked ? { status: "confirmed" } : {}),
        });
        toast(result.shifted.length ? `${lot.lotName} déplacé, ${result.shifted.length} lot${result.shifted.length > 1 ? "s" : ""} suivant${result.shifted.length > 1 ? "s" : ""} aussi.` : `${lot.lotName} : dates enregistrées.`);
      },
    });
  }

  // ---------- Saisies ----------
  function progressSheet(lot, step) {
    const photo = photoField("Prendre la photo du lot");
    const note = h("textarea", { rows: 2, maxlength: 500, placeholder: "Facultatif : réseaux posés, attente du placo…" });
    const internal = h("input", { type: "checkbox" });
    sheet({
      title: `${lot.name} : ${Math.round(lot.progress)} % → ${step} %`,
      intro: "Une photo à chaque changement : elle sert de preuve pour la facture d'acompte.",
      body: [
        photo.node,
        h("label", { class: "tr-field" }, [h("span", { text: "Commentaire" }), note]),
        h("label", { class: "tr-check" }, [internal, h("span", { text: "Photo interne (jamais montrée au client)" })]),
      ],
      submitLabel: `Passer à ${step} %`,
      onSubmit: async () => {
        if (!photo.value) throw new Error("Ajoutez la photo du lot avant d'enregistrer.");
        const result = await api(`/api/terrain/chantiers/${encodeURIComponent(current.project.id)}/lots/${encodeURIComponent(lot.id)}/avancement`, {
          method: "POST",
          body: { percent: step, photo: photo.value, note: note.value, internal: internal.checked },
        });
        toast(`${lot.name} à ${step} % · chantier à ${pct(result.progress)}`);
        await renderDetail(current.project.id, "avancement");
      },
    });
  }

  function photoSheet() {
    const photo = photoField("Prendre ou choisir une photo");
    const lot = h("select", {}, [h("option", { value: "", text: "Tout le chantier" }), ...current.lots.map((item) => h("option", { value: item.id, text: item.name }))]);
    const caption = h("input", { type: "text", maxlength: 300, placeholder: "Facultatif : cuisine, mur nord…" });
    const internal = h("input", { type: "checkbox" });
    sheet({
      title: "Ajouter une photo",
      intro: current.project.name,
      body: [
        photo.node,
        h("label", { class: "tr-field" }, [h("span", { text: "Lot" }), lot]),
        h("label", { class: "tr-field" }, [h("span", { text: "Légende" }), caption]),
        h("label", { class: "tr-check" }, [internal, h("span", { text: "Photo interne (jamais montrée au client)" })]),
      ],
      submitLabel: "Ajouter la photo",
      onSubmit: async () => {
        if (!photo.value) throw new Error("Prenez ou choisissez une photo.");
        await api(`/api/terrain/chantiers/${encodeURIComponent(current.project.id)}/photos`, {
          method: "POST",
          body: { photo: photo.value, lotId: lot.value || null, caption: caption.value, internal: internal.checked },
        });
        toast("Photo ajoutée au chantier.");
        await renderDetail(current.project.id, "photos");
        if (!location.hash.endsWith("/photos")) history.replaceState(null, "", `#chantier/${encodeURIComponent(current.project.id)}/photos`);
      },
    });
  }

  // Visionneuse plein écran.
  function viewer(photo) {
    const close = () => (box.remove(), document.removeEventListener("keydown", onKey));
    const onKey = (event) => event.key === "Escape" && close();
    const box = h("div", { class: "tr-viewer", role: "dialog", "aria-modal": "true", "aria-label": "Photo", onclick: (event) => event.target === box && close() }, [
      h("button", { class: "tr-viewer-close", type: "button", "aria-label": "Fermer", text: "×", onclick: close }),
      h("img", { src: photo.url, alt: photo.caption || photo.lotName || "Photo du chantier" }),
      h("div", { class: "tr-viewer-meta" }, [
        h("strong", { text: photo.caption || photo.lotName || "Photo du chantier" }),
        h("span", { text: [photo.lotName && photo.caption ? photo.lotName : null, photo.by, dateFr(photo.at, true), photo.internal ? "interne" : null].filter(Boolean).join(" · ") }),
        photo.note ? h("span", { text: photo.note }) : null,
      ]),
    ]);
    document.body.append(box);
    document.addEventListener("keydown", onKey);
    box.querySelector(".tr-viewer-close").focus();
  }

  // ---------- Routage ----------
  async function route() {
    const match = location.hash.match(/^#chantier\/([^/]+)(?:\/(planning|photos|documents))?$/);
    try {
      if (match) await renderDetail(decodeURIComponent(match[1]), match[2] || "avancement");
      else await renderList();
      window.scrollTo({ top: 0 });
    } catch (failure) {
      fill(root, h("div", { class: "tr-empty-block" }, [
        h("strong", { text: "Impossible d'afficher cette page" }),
        h("p", { text: failure.message }),
        h("a", { class: "tr-btn primary", href: "#", text: "Revenir à mes chantiers" }),
      ]));
    }
  }

  window.addEventListener("hashchange", route);
  route();
})();
