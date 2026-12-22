"use strict";

// Nova Prod — le chantier sur le terrain (téléphone d'abord).
// « Mes chantiers » → fiche chantier : Avancement (au pourcentage près, photo obligatoire), Planning des lots
// et des ST (dates, confirmation, décalage de la suite, alertes), Visites (compte rendu PDF, photos
// annotées), Messages (un seul fil, une audience par message), Photos, Documents.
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

  // ---------- Réseau et hors connexion ----------
  // Lectures : le réseau d'abord ; sans réseau, le service worker rend la dernière version vue sur ce téléphone,
  // datée (X-Nova-Cached-At) : le bandeau l'annonce. Saisies (photo, avancement, message, visite, observation,
  // réserve) : sans réseau, elles sont gardées sur le téléphone (IndexedDB) et partent seules au retour du
  // réseau, chacune avec son identifiant : le serveur ne les enregistre jamais deux fois.
  class NoNetwork extends Error {}
  const net = { cachedAt: null, pending: [], me: null };

  async function api(path, { method = "GET", body, requestId = null, capturedAt = null, quiet = false } = {}) {
    let response;
    try {
      response = await fetch(path, {
        method,
        credentials: "same-origin",
        cache: "no-store",
        headers: {
          ...(body ? { "Content-Type": "application/json" } : {}),
          ...(requestId ? { "X-Nova-Request-Id": requestId, "X-Nova-Captured-At": capturedAt || new Date().toISOString() } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
      });
    } catch {
      throw new NoNetwork(method === "GET"
        ? "Pas de réseau, et cette page n'a pas encore été ouverte sur ce téléphone."
        : "Pas de réseau : cette action attendra le retour du réseau.");
    }
    if (method === "GET") noteFreshness(response.headers.get("X-Nova-Cached-At"));
    if (response.status === 401 && !quiet) {
      window.location.replace(`/login.html?suite=terrain${/^#[A-Za-z0-9/_.%-]*$/.test(location.hash) ? location.hash : ""}`);
      throw new Error("Session expirée.");
    }
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw Object.assign(new Error(data.error || "Action impossible pour le moment."), { status: response.status, code: data.code });
    // Une action réussie peut vider le compteur « à traiter » du menu : il se relit.
    if (method !== "GET") window.dispatchEvent(new Event("nova:approvals"));
    return data;
  }

  function noteFreshness(cachedAt) {
    if (!cachedAt) return;
    if (!net.cachedAt || cachedAt < net.cachedAt) net.cachedAt = cachedAt;
    drawNetBar();
  }

  const newId = () => (crypto.randomUUID ? crypto.randomUUID() : "10000000-1000-4000-8000-100000000000".replace(/[018]/g, (c) => (c ^ (crypto.getRandomValues(new Uint8Array(1))[0] & (15 >> (c / 4)))).toString(16)));

  async function whoAmI() {
    if (net.me) return net.me;
    const me = await (window.NovaMe || Promise.resolve(null));
    net.me = me?.user || null;
    return net.me;
  }

  // File d'attente sur le téléphone : « attente » (saisies à envoyer), « reperes » (identifiant serveur de chaque
  // saisie envoyée, pour rattacher une observation à une visite créée sans réseau).
  const outbox = (() => {
    let opening = null;
    const done = (request) => new Promise((resolve, reject) => ((request.onsuccess = () => resolve(request.result)), (request.onerror = () => reject(request.error))));
    const open = () => (opening ||= new Promise((resolve, reject) => {
      const request = indexedDB.open("nova-terrain", 1);
      request.onupgradeneeded = () => {
        request.result.createObjectStore("attente", { keyPath: "id" });
        request.result.createObjectStore("reperes", { keyPath: "id" });
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    }));
    const store = async (name, mode = "readonly") => (await open()).transaction(name, mode).objectStore(name);
    return {
      all: async () => (await done((await store("attente")).getAll())).sort((a, b) => a.createdAt.localeCompare(b.createdAt)),
      put: async (item) => done((await store("attente", "readwrite")).put(item)),
      remove: async (id) => done((await store("attente", "readwrite")).delete(id)),
      ref: async (id) => done((await store("reperes")).get(id)),
      setRef: async (id, value) => done((await store("reperes", "readwrite")).put({ id, value, at: new Date().toISOString() })),
    };
  })();

  async function refreshPending() {
    try {
      const me = await whoAmI();
      net.pending = (await outbox.all()).filter((item) => !me || item.userId === me.id);
    } catch {
      net.pending = [];
    }
    try {
      window.localStorage.setItem("nova-terrain-attente", String(net.pending.length));
    } catch {
      /* stockage indisponible */
    }
    drawNetBar();
    return net.pending;
  }
  const pendingFor = (kind, test = () => true) => net.pending.filter((item) => item.kind === kind && current && item.projectId === current.project.id && test(item));

  // Saisie : envoyée tout de suite si possible ; sans réseau, gardée sur le téléphone.
  // `after` : identifiant d'une saisie en attente dont l'URL dépend (« {{ref}} » remplacé à l'envoi).
  async function submit({ kind, label, url, method = "POST", body, after = null, meta = {} }) {
    const me = await whoAmI();
    const item = { id: newId(), userId: me?.id || null, projectId: current.project.id, projectName: current.project.name, kind, label, method, url, body, after, meta, createdAt: new Date().toISOString(), status: "pending" };
    if (!after && navigator.onLine !== false) {
      try {
        return { queued: false, result: await api(url, { method, body, requestId: item.id, capturedAt: item.createdAt }) };
      } catch (failure) {
        if (!(failure instanceof NoNetwork)) throw failure;
      }
    }
    await outbox.put(item);
    await refreshPending();
    toast("Pas de réseau : gardé sur le téléphone, envoi automatique au retour du réseau.", "warn");
    return { queued: true, item };
  }

  let syncing = null;
  function sync({ manual = false } = {}) {
    if (!syncing) syncing = runSync(manual).finally(() => (syncing = null));
    return syncing;
  }

  async function runSync(manual) {
    const items = await refreshPending();
    if (!items.length || navigator.onLine === false) return { sent: 0 };
    let sent = 0;
    let stopped = null;
    for (const item of items) {
      if (item.status === "error" && !manual) continue;
      let url = item.url;
      if (item.after) {
        const ref = await outbox.ref(item.after);
        if (!ref) {
          if (items.some((other) => other.id === item.after)) continue; // la visite part d'abord
          await outbox.put({ ...item, status: "error", error: "La visite de cette observation n'a pas pu être créée." });
          continue;
        }
        url = url.replace("{{ref}}", encodeURIComponent(ref.value));
      }
      try {
        const result = await api(url, { method: item.method, body: item.body, requestId: item.id, capturedAt: item.createdAt, quiet: true });
        if (result && result.id !== undefined) await outbox.setRef(item.id, result.id);
        await outbox.remove(item.id);
        sent += 1;
      } catch (failure) {
        if (failure instanceof NoNetwork) { stopped = "network"; break; }
        if (failure.status === 401) { stopped = "session"; break; }
        if (!failure.status || failure.status >= 500 || failure.code === "offline_in_progress") { stopped = "server"; break; }
        await outbox.put({ ...item, status: "error", error: failure.message });
      }
    }
    const left = await refreshPending();
    if (sent) {
      toast(`${sent} saisie${sent > 1 ? "s" : ""} hors connexion envoyée${sent > 1 ? "s" : ""}.`);
      if (!document.querySelector(".tr-overlay")) route({ keepScroll: true });
    }
    if (stopped === "session") toast("Reconnectez-vous pour envoyer les saisies en attente.", "error");
    else if (manual && left.some((item) => item.status === "error")) toast("Une saisie a été refusée : voyez le détail.", "error");
    return { sent, stopped };
  }

  // Bandeau : hors connexion (et date des données affichées), saisies en attente.
  const netBar = document.createElement("div");
  netBar.className = "tr-net";
  netBar.setAttribute("role", "status");
  root.before(netBar);
  function drawNetBar() {
    const offline = navigator.onLine === false || Boolean(net.cachedAt);
    const waiting = net.pending.length;
    const errors = net.pending.filter((item) => item.status === "error").length;
    netBar.className = `tr-net ${offline || waiting ? "show" : ""} ${offline ? "offline" : ""}`;
    fill(netBar,
      offline ? h("span", { class: "tr-net-state" }, [h("strong", { text: "Hors connexion" }), net.cachedAt ? ` · données du ${dateFr(net.cachedAt, true)}` : ""]) : null,
      waiting ? h("button", { type: "button", class: `tr-net-wait ${errors ? "error" : ""}`, onclick: pendingSheet }, `${waiting} saisie${waiting > 1 ? "s" : ""} en attente${errors ? ` · ${errors} refusée${errors > 1 ? "s" : ""}` : ""} ›`) : null,
    );
  }

  function pendingSheet() {
    const list = h("ul", { class: "tr-wait-list" });
    const draw = () => fill(list, net.pending.length ? net.pending.map((item) => h("li", { class: item.status === "error" ? "error" : "" }, [
      item.meta?.photo ? h("span", { class: "tr-thumb", style: { backgroundImage: `url("${item.meta.photo}")` }, "aria-hidden": "true" }) : null,
      h("span", { class: "tr-wait-text" }, [
        h("strong", { text: item.label }),
        h("span", { text: `${item.projectName} · saisi le ${dateFr(item.createdAt, true)}` }),
        item.status === "error" ? h("span", { class: "warn", text: `Refusée : ${item.error}` }) : null,
      ]),
      item.status === "error" ? h("button", { type: "button", class: "tr-link", text: "Retirer", onclick: async () => {
        if (!window.confirm(`« ${item.label} » a été refusée par Nova+ et ne sera pas enregistrée. La retirer de ce téléphone ?`)) return;
        await outbox.remove(item.id);
        await refreshPending();
        draw();
      } }) : null,
    ])) : h("li", { class: "tr-empty", text: "Tout est envoyé." }));
    draw();
    sheet({
      title: "Saisies en attente",
      intro: "Gardées sur ce téléphone, elles partent seules dès que le réseau revient (Nova+ ouvert). Rien n'est enregistré deux fois.",
      body: [list],
      submitLabel: "Envoyer maintenant",
      onSubmit: async () => {
        if (navigator.onLine === false) throw new Error("Toujours pas de réseau.");
        const { stopped } = await sync({ manual: true });
        draw();
        if (stopped === "network" || stopped === "server") throw new Error("Le réseau ne répond pas encore : nouvel essai automatique.");
        return net.pending.length ? false : undefined;
      },
    });
  }

  window.addEventListener("online", () => ((net.cachedAt = null), drawNetBar(), sync()));
  window.addEventListener("offline", drawNetBar);
  document.addEventListener("visibilitychange", () => document.visibilityState === "visible" && sync());
  setInterval(() => net.pending.some((item) => item.status !== "error") && navigator.onLine !== false && sync(), 30000);

  // Préchargement : avec du réseau, la fiche, les visites et la réception de chaque chantier sont lues une fois
  // (au plus tous les quarts d'heure) pour être consultables ensuite sans réseau. Le fil de messages n'est
  // jamais lu ainsi (l'ouvrir le marque comme lu).
  async function prefetch(chantiers) {
    try {
      const last = Number(window.localStorage.getItem("nova-terrain-prechargement") || 0);
      if (Date.now() - last < 15 * 60 * 1000 || navigator.onLine === false || !navigator.serviceWorker?.controller) return;
      window.localStorage.setItem("nova-terrain-prechargement", String(Date.now()));
      for (const c of chantiers) {
        const base = `/api/terrain/chantiers/${encodeURIComponent(c.id)}`;
        for (const url of [base, `${base}/visites`, `${base}/reception`]) await fetch(url, { credentials: "same-origin", cache: "no-store" }).catch(() => null);
      }
    } catch {
      /* préchargement facultatif */
    }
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
    prefetch(chantiers);
  }

  function card(c) {
    return h("a", { class: `tr-card ${c.coverUrl ? "has-cover" : ""}`, href: `#chantier/${encodeURIComponent(c.id)}` }, [
      c.coverUrl ? h("span", { class: "tr-card-cover", style: { backgroundImage: `url("${c.coverUrl}")` }, "aria-hidden": "true" }) : null,
      h("div", { class: "tr-card-top" }, [
        h("div", { class: "tr-card-names" }, [h("strong", { text: c.name }), h("span", { text: [c.client, c.address].filter(Boolean).join(" · ") })]),
        ring(c.progress),
      ]),
      h("div", { class: "tr-card-meta" }, [
        c.status ? h("span", { class: `tr-chip ${c.status === "En cours" ? "live" : ""}`, text: c.status }) : null,
        h("span", { text: `${c.lots} lot${c.lots > 1 ? "s" : ""}` }),
        h("span", { text: c.photos ? `${c.photos} photo${c.photos > 1 ? "s" : ""}` : "Aucune photo" }),
        c.mentions ? h("span", { class: "tr-chip mention", text: c.mentions > 1 ? `@ ${c.mentions} pour vous` : "@ Pour vous" }) : null,
        c.unread ? h("span", { class: "tr-chip unread", text: `${c.unread} message${c.unread > 1 ? "s" : ""}` }) : null,
        c.todo ? h("span", { class: "tr-chip todo", text: `${c.todo} à traiter` }) : null,
      ]),
    ]);
  }

  function ring(value) {
    const safe = Math.max(0, Math.min(100, Number(value) || 0));
    return h("div", { class: "tr-ring", style: { "--p": `${safe}` }, role: "img", "aria-label": `Avancement ${pct(safe)}` }, h("span", { text: `${Math.round(safe)}%` }));
  }

  // ---------- Fiche chantier ----------
  let current = null;

  // Le bureau rouvre le dernier chantier choisi dans ce navigateur (nova-plus-ui-v1, app.js).
  function openInOffice(projectId) {
    try {
      const saved = JSON.parse(window.localStorage.getItem("nova-plus-ui-v1") || "{}");
      window.localStorage.setItem("nova-plus-ui-v1", JSON.stringify({ ...saved, activeProjectId: projectId }));
    } catch {
      // Préférence d'affichage facultative : le bureau s'ouvre sur son dernier chantier.
    }
  }

  async function renderDetail(projectId, tab) {
    fill(root, h("p", { class: "tr-loading", text: "Chargement du chantier…" }));
    current = await api(`/api/terrain/chantiers/${encodeURIComponent(projectId)}`);
    drawDetail(tab);
  }

  function drawDetail(tab = "avancement") {
    const d = current;
    document.title = `${d.project.name} · Terrain`;
    const tabs = [
      ["avancement", "Avancement", d.claims?.length || 0],
      ["planning", "Planning", 0],
      ["materiel", "Matériel", materialToReceive(d)],
      ["visites", "Visites", d.visits],
      ["reception", "Réception", d.reception ? (d.reception.declared + (d.reception.toQualify || 0)) || d.reception.open : 0],
      ["plans", "Plans", 0],
      ["messages", "Messages", d.messagesUnread],
      ["photos", "Photos", d.photos.length],
      ["documents", "Docs", d.documents.length + (d.signatures?.total || 0)],
    ];
    const base = `#chantier/${encodeURIComponent(d.project.id)}`;
    const content = { avancement: lotsView, planning: planningView, materiel: materialView, visites: visitsView, reception: receptionView, plans: plansView, messages: messagesView, photos: photosView, documents: documentsView }[tab] || lotsView;
    document.querySelectorAll(".tr-fab[data-rec]").forEach((node) => node.remove());
    fill(root,
      h("header", { class: "tr-head" }, [
        h("a", { class: "tr-back", href: "#", "aria-label": "Retour à mes chantiers" }, "‹ Chantiers"),
        d.project.coverUrl ? h("button", {
          type: "button", class: "tr-cover", style: { backgroundImage: `url("${d.project.coverUrl}")` }, "aria-label": "Photo de couverture du chantier",
          onclick: () => (d.canWrite ? coverSheet() : viewer({ url: d.project.coverUrl, caption: "Photo de couverture" })),
        }, d.canWrite ? h("span", { class: "tr-cover-edit", text: "Changer" }) : null) : null,
        h("div", { class: "tr-head-main" }, [
          h("div", { class: "tr-head-names" }, [
            h("h1", { class: "tr-title small", text: d.project.name }),
            h("p", { class: "tr-hero-sub", text: [d.project.client, d.project.address].filter(Boolean).join(" · ") }),
          ]),
          ring(d.progress),
        ]),
        h("div", { class: "tr-bar", role: "img", "aria-label": `Avancement global ${pct(d.progress)}` }, h("span", { style: { width: `${Math.min(100, d.progress)}%` } })),
        h("p", { class: "tr-bar-note", text: `Avancement global ${pct(d.progress)} · pondéré par le montant des lots` }),
        h("div", { class: "tr-head-actions" }, [
          // Deux accès bien séparés (demande d'Anis) : le client et le sous-traitant ne voient pas la même chose.
          d.canInvite ? h("button", { type: "button", class: "tr-share", onclick: () => linksSheet("client") }, [h("span", { "aria-hidden": "true", text: "🏠" }), "Accès client"]) : null,
          d.canInvite ? h("button", { type: "button", class: "tr-share", onclick: () => linksSheet("st") }, [h("span", { "aria-hidden": "true", text: "🦺" }), "Accès sous-traitant"]) : null,
          // Même chantier côté bureau (montants, marge, commandes, facturation) : on rouvre la fiche du bureau.
          h("a", { class: "tr-office", href: "/#chantiers", onclick: () => openInOffice(d.project.id) }, "Voir au bureau"),
          d.canWrite && !d.project.coverUrl ? h("button", { type: "button", class: "tr-share", onclick: coverSheet }, [h("span", { "aria-hidden": "true", text: "📷" }), "Photo de couverture"]) : null,
        ]),
      ]),
      // Seuls les onglets restent fixés en haut : sur téléphone, l'écran reste au contenu.
      h("nav", { class: "tr-tabs", "aria-label": "Rubriques du chantier" }, tabs.map(([key, label, count]) =>
        h("a", { href: key === "avancement" ? base : `${base}/${key}`, class: key === tab ? "active" : "", "aria-current": key === tab ? "page" : null }, [label, count ? h("span", { class: key === "messages" || key === "avancement" || (key === "reception" && (d.reception?.declared || d.reception?.toQualify)) ? "unread" : null, text: String(count) }) : null]))),
      h("section", { class: "tr-content" }, content(d)),
      d.canWrite && tab === "visites" ? h("button", { class: "tr-fab", type: "button", "aria-label": "Commencer une visite", onclick: newVisit }, [h("span", { "aria-hidden": "true", text: "+" }), "Visite"]) : null,
      d.canWrite && tab === "plans" ? h("button", { class: "tr-fab", type: "button", "aria-label": "Ajouter un plan", onclick: planSheet }, [h("span", { "aria-hidden": "true", text: "+" }), "Plan"]) : null,
      d.canWrite && tab === "documents" ? h("button", { class: "tr-fab", type: "button", "aria-label": "Faire signer un document", onclick: () => (sigData ? signSheet() : toast("Chargement des documents…")) }, [h("span", { "aria-hidden": "true", text: "+" }), "Faire signer"]) : null,
      d.canWrite && !["planning", "materiel", "visites", "messages", "reception", "documents", "plans"].includes(tab) && !(tab === "photos" && pick.on) ? h("button", { class: "tr-fab", type: "button", "aria-label": "Ajouter une photo", onclick: () => photoSheet() }, [h("span", { "aria-hidden": "true", text: "+" }), "Photo"]) : null,
    );
    // Onglet actif toujours visible sur téléphone (la barre défile à l'horizontale).
    const nav = root.querySelector(".tr-tabs");
    const active = nav?.querySelector(".active");
    if (nav && active) nav.scrollLeft = Math.max(0, active.offsetLeft - (nav.clientWidth - active.offsetWidth) / 2);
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
          })).concat(h("button", {
            type: "button", class: "tr-step tr-step-free", disabled: !d.canWrite, text: "Autre",
            "aria-label": `Autre avancement pour ${lot.name}`, onclick: () => progressSheet(lot, Math.round(lot.progress)),
          }))),
        last && last.photoUrl
          ? h("button", { type: "button", class: "tr-last", onclick: () => viewer({ url: last.photoUrl, caption: `${lot.name} : ${last.previous ?? 0} % → ${last.percent} %`, by: last.by, at: last.at, note: last.note }) }, [
              h("span", { class: "tr-thumb", style: { backgroundImage: `url("${last.photoUrl}")` }, "aria-hidden": "true" }),
              h("span", {}, [h("strong", { text: `${last.percent} % le ${dateFr(last.at, true)}` }), h("span", { text: [last.by, last.note].filter(Boolean).join(" · ") || "Photo à l'appui" })]),
            ])
          : last
            ? h("p", { class: "tr-lot-hint", text: `${last.percent} % le ${dateFr(last.at, true)}, saisi au bureau${last.by ? ` par ${last.by}` : ""} (sans photo).` })
            : h("p", { class: "tr-lot-hint", text: lot.progress > 0 ? "Valeur reprise du bureau, pas encore de photo terrain." : "Pas encore commencé." }),
        ...pendingFor("progress", (item) => item.meta.lotId === lot.id).map((item) => h("p", { class: "tr-pending-line" }, [
          h("span", { class: "tr-thumb", style: { backgroundImage: `url("${item.meta.photo}")` }, "aria-hidden": "true" }),
          h("span", {}, [h("strong", { text: `${item.meta.percent} % · en attente d'envoi` }), h("span", { text: `Saisi le ${dateFr(item.createdAt, true)} sans réseau` })]),
        ])),
        ...(d.claims || []).filter((claim) => claim.lotId === lot.id).map((claim) => claimBlock(claim, d.canWrite)),
      ]);
    }));
  }

  // ---------- Matériel (cahier Nova Prod : « matériel livré ? ») ----------
  // Commander reste au bureau (Suivi commande). Ici, le chargé de projet note ce qui est arrivé sur le chantier ;
  // le bureau le voit à côté de la ligne et la passe en « Reçu » d'un clic. Rien n'est réécrit côté bureau.
  const AWAITED = new Set(["ordered", "late", "to_order"]);
  const allMaterial = (d) => [...(d.lots || []).flatMap((lot) => (lot.material || []).map((order) => ({ order, lotName: lot.name }))), ...(d.otherMaterial || []).map((order) => ({ order, lotName: null }))];
  // Pastille de l'onglet : commandes passées pas encore reçues (« À commander » n'attend rien du chantier).
  const materialToReceive = (d) => allMaterial(d).filter(({ order }) => (order.state === "ordered" || order.state === "late")
    && !pendingFor("delivery", (item) => item.meta.orderId === order.id).length).length;

  function materialRow(order, d) {
    const waiting = pendingFor("delivery", (item) => item.meta.orderId === order.id)[0];
    const detail = [order.supplier, [order.quantity, order.unit].filter(Boolean).join(" "), order.reference && `Réf. ${order.reference}`].filter(Boolean).join(" · ");
    const tone = waiting ? "pending" : order.state;
    const stateText = waiting ? (waiting.status === "error" ? `Refusé : ${waiting.error}` : "Reçu · en attente d'envoi") : order.stateLabel;
    return h("li", { class: `tr-mat ${tone}` }, [
      h("div", { class: "tr-mat-main" }, [
        h("strong", { text: order.label }),
        detail ? h("span", { class: "tr-mat-sub", text: detail }) : null,
        h("span", { class: `tr-mat-state ${tone}`, text: stateText }),
        order.terrain ? h("span", { class: "tr-mat-sub", text: [order.terrain.by && `Noté par ${order.terrain.by}`, order.terrain.note].filter(Boolean).join(" · ") }) : null,
      ]),
      h("div", { class: "tr-mat-actions" }, [
        order.terrain?.photoUrl ? h("button", {
          type: "button", class: "tr-mat-thumb", style: { backgroundImage: `url("${order.terrain.photoUrl}")` }, "aria-label": `Photo de la livraison : ${order.label}`,
          onclick: () => viewer({ url: order.terrain.photoUrl, caption: `Livraison : ${order.label}`, by: order.terrain.by, at: order.terrain.at, note: order.terrain.note }),
        }) : null,
        d.canWrite && !waiting && AWAITED.has(order.state) ? h("button", { type: "button", class: "tr-btn small primary", text: "Reçu", "aria-label": `Noter reçu : ${order.label}`, onclick: () => receiveSheet(order) }) : null,
        d.canWrite && !waiting && order.state === "site" ? h("button", { type: "button", class: "tr-link", text: "Annuler", "aria-label": `Annuler la réception : ${order.label}`, onclick: () => cancelReceiveSheet(order) }) : null,
      ]),
    ]);
  }

  function materialGroup(title, orders, d) {
    const awaited = orders.filter((order) => order.state !== "received" && order.state !== "site");
    const done = orders.filter((order) => order.state === "received" || order.state === "site");
    return h("section", { class: "tr-mat-group" }, [
      h("h2", { class: "tr-section-title" }, [title, h("small", { text: ` · ${done.length}/${orders.length} reçu${done.length > 1 ? "s" : ""}` })]),
      awaited.length ? h("ol", { class: "tr-mat-list" }, awaited.map((order) => materialRow(order, d))) : null,
      done.length ? h("details", { class: "tr-mat-done", open: awaited.length ? null : "" }, [
        h("summary", { text: `${done.length} reçu${done.length > 1 ? "s" : ""}` }),
        h("ol", { class: "tr-mat-list" }, done.map((order) => materialRow(order, d))),
      ]) : null,
    ]);
  }

  function materialView(d) {
    const groups = (d.lots || []).filter((lot) => (lot.material || []).length).map((lot) => materialGroup(lot.name, lot.material, d));
    if ((d.otherMaterial || []).length) groups.push(materialGroup("Autres commandes", d.otherMaterial, d));
    if (!groups.length) {
      return h("div", { class: "tr-empty-block" }, [
        h("strong", { text: "Aucune commande sur ce chantier" }),
        h("p", { text: "Les commandes se saisissent au bureau, dans Suivi commande. Elles apparaissent ici, lot par lot, pour noter ce qui arrive sur le chantier." }),
      ]);
    }
    return [
      h("p", { class: "tr-mat-lead", text: d.canWrite
        ? "Touchez « Reçu » quand le matériel est sur le chantier. Le bureau le voit tout de suite dans Suivi commande."
        : "Matériel du chantier, tel que suivi au bureau et noté sur le chantier." }),
      ...groups,
    ];
  }

  function receiveSheet(order) {
    const today = new Date().toLocaleDateString("sv-SE", { timeZone: "Europe/Paris" });
    const date = h("input", { type: "date", value: today, max: today, required: true });
    const photo = photoField("Photo du bon de livraison", { required: false });
    const note = h("textarea", { rows: 2, maxlength: 500, placeholder: "Facultatif : livré incomplet, 2 plaques cassées…" });
    sheet({
      title: `Reçu : ${order.label}`,
      intro: [order.supplier, [order.quantity, order.unit].filter(Boolean).join(" ")].filter(Boolean).join(" · ") || "Matériel arrivé sur le chantier.",
      body: [
        h("label", { class: "tr-field" }, [h("span", { text: "Reçu le" }), date]),
        photo.node,
        h("label", { class: "tr-field" }, [h("span", { text: "Commentaire" }), note]),
      ],
      submitLabel: "Noter reçu",
      onSubmit: async () => {
        if (!date.value) throw new Error("Indiquez la date de réception.");
        if (date.value > today) throw new Error("La date ne peut pas être dans le futur.");
        const sent = await submit({
          kind: "delivery", label: `Reçu : ${order.label}`,
          url: `/api/terrain/chantiers/${encodeURIComponent(current.project.id)}/materiel/${encodeURIComponent(order.id)}/recu`,
          body: { receivedOn: date.value, note: note.value, photo: photo.value || undefined },
          meta: { orderId: order.id, photo: photo.value?.dataUrl || null },
        });
        if (sent.queued) return drawDetail("materiel");
        toast(`${order.label} : reçu sur le chantier`);
        await renderDetail(current.project.id, "materiel");
      },
    });
  }

  function cancelReceiveSheet(order) {
    const reason = h("input", { type: "text", maxlength: 300, required: true, placeholder: "Touché par erreur, mauvaise commande…" });
    sheet({
      title: `Annuler la réception : ${order.label}`,
      intro: "La ligne repasse « à recevoir ». La saisie annulée reste dans l'historique.",
      body: [h("label", { class: "tr-field" }, [h("span", { text: "Motif" }), reason])],
      submitLabel: "Annuler la réception",
      onSubmit: async () => {
        if (!reason.value.trim()) throw new Error("Indiquez le motif.");
        await api(`/api/terrain/chantiers/${encodeURIComponent(current.project.id)}/materiel/${encodeURIComponent(order.id)}/annuler`, { method: "POST", body: { reason: reason.value } });
        toast("Réception annulée");
        await renderDetail(current.project.id, "materiel");
      },
    });
  }

  function photosView(d) {
    const waiting = [...pendingFor("photo"), ...pendingFor("progress")];
    const waitingBlock = waiting.length ? h("section", { class: "tr-day" }, [
      h("h2", { text: "En attente d'envoi" }),
      h("div", { class: "tr-grid" }, waiting.map((item) => h("button", {
        type: "button", class: "tr-tile pending", style: { backgroundImage: `url("${item.meta.photo}")` }, "aria-label": `${item.label} · en attente d'envoi`,
        onclick: () => viewer({ url: item.meta.photo, caption: item.meta.caption || item.label, at: item.createdAt, internal: item.meta.internal }),
      }, h("span", { class: "tr-tile-tag", text: "En attente" })))),
    ]) : null;
    if (waitingBlock) return [waitingBlock, d.photos.length ? photosGrid(d) : null];
    return photosGrid(d);
  }

  // Dossiers photos (retours de Hans du 18/12) : un dossier par jour, nommable (« Démolition »…), et
  // téléchargement groupé en ZIP (un dossier entier, ou les photos cochées en mode « Sélectionner »).
  const MAX_ZIP = 300;
  const pick = { on: false, ids: new Set(), projectId: null };
  const parisDay = (value) => new Date(value).toLocaleDateString("sv-SE", { timeZone: "Europe/Paris" });
  const capital = (value) => value.charAt(0).toUpperCase() + value.slice(1);
  const dayTitle = (day) => capital(new Date(`${day}T12:00:00Z`).toLocaleDateString("fr-FR", { weekday: "long", day: "numeric", month: "long", year: new Date().getFullYear() === Number(day.slice(0, 4)) ? undefined : "numeric" }));
  const plural = (n, one, many = `${one}s`) => `${n}\u00a0${n > 1 ? many : one}`;
  const dayShort = (day) => capital(new Date(`${day}T12:00:00Z`).toLocaleDateString("fr-FR", { weekday: "short", day: "numeric", month: "short" })).replace(/ /g, "\u00a0");

  function photosGrid(d) {
    if (!d.photos.length) {
      return h("div", { class: "tr-empty-block" }, [
        h("strong", { text: "Aucune photo pour l'instant" }),
        h("p", { text: d.canWrite ? "Touchez « Photo » pour commencer le reportage. Chaque mise à jour d'avancement ajoute aussi sa photo ici." : "Les photos prises sur le chantier apparaîtront ici." }),
      ]);
    }
    if (pick.projectId !== d.project.id) Object.assign(pick, { on: false, ids: new Set(), projectId: d.project.id });
    const groups = new Map();
    for (const photo of d.photos) {
      const key = photo.day || parisDay(photo.at);
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(photo);
    }
    const toggles = [];
    const count = h("span", { class: "tr-select-count", "aria-live": "polite" });
    const download = h("button", { type: "button", class: "tr-btn primary", text: "Télécharger", onclick: () => downloadZip({ ids: [...pick.ids] }) });
    const refresh = () => {
      const n = pick.ids.size;
      count.textContent = n ? `${plural(n, "photo sélectionnée", "photos sélectionnées")}` : "Touchez les photos à télécharger";
      download.disabled = !n;
      download.textContent = n > 1 ? `Télécharger (${n})` : "Télécharger";
      toggles.forEach((update) => update());
    };
    const tile = (photo) => {
      const node = h("button", {
        type: "button",
        class: "tr-tile",
        style: { backgroundImage: `url("${photo.url}")` },
        "aria-label": `${photo.lotName || "Photo"} · ${photo.caption || ""}`,
        onclick: () => {
          if (!pick.on) return viewer(photo);
          if (pick.ids.has(photo.id)) pick.ids.delete(photo.id);
          else if (pick.ids.size >= MAX_ZIP) return toast(`${MAX_ZIP} photos au maximum par téléchargement.`, "warn");
          else pick.ids.add(photo.id);
          refresh();
        },
      }, [
        photo.kind === "progress" ? h("span", { class: "tr-tile-tag", text: "Avancement" }) : null,
        photo.internal ? h("span", { class: "tr-tile-tag internal", text: "Interne" }) : null,
        pick.on ? h("span", { class: "tr-tile-check", "aria-hidden": "true" }) : null,
      ]);
      if (pick.on) toggles.push(() => {
        node.classList.toggle("selected", pick.ids.has(photo.id));
        node.setAttribute("aria-pressed", String(pick.ids.has(photo.id)));
      });
      return node;
    };
    const sections = [...groups].map(([day, photos]) => {
      const name = d.folders?.[day] || "";
      let actions;
      if (pick.on) {
        const all = h("button", {
          type: "button", class: "tr-pill",
          onclick: () => {
            const every = photos.every((photo) => pick.ids.has(photo.id));
            for (const photo of photos) every ? pick.ids.delete(photo.id) : pick.ids.add(photo.id);
            if (pick.ids.size > MAX_ZIP) {
              for (const photo of photos) pick.ids.delete(photo.id);
              toast(`${MAX_ZIP} photos au maximum par téléchargement.`, "warn");
            }
            refresh();
          },
        });
        toggles.push(() => (all.textContent = photos.every((photo) => pick.ids.has(photo.id)) ? "Tout décocher" : "Tout cocher"));
        actions = all;
      } else {
        actions = h("div", { class: "tr-folder-actions" }, [
          d.canWrite ? h("button", { type: "button", class: "tr-pill", text: name ? "Renommer" : "Nommer", onclick: () => folderSheet(day, name, photos.length) }) : null,
          h("button", { type: "button", class: "tr-pill", "aria-label": `Télécharger le dossier ${name || dayTitle(day)} (${plural(photos.length, "photo")})`, onclick: () => downloadZip({ jour: day }) }, [h("span", { "aria-hidden": "true", text: "↓" }), "ZIP"]),
        ]);
      }
      return h("section", { class: "tr-day tr-folder" }, [
        h("div", { class: "tr-folder-head" }, [
          h("span", { class: "tr-folder-icon", "aria-hidden": "true" }),
          h("div", { class: "tr-folder-names" }, [
            h("h2", { text: name || dayTitle(day) }),
            h("span", { text: [name ? dayShort(day) : null, plural(photos.length, "photo")].filter(Boolean).join(" · ") }),
          ]),
          actions,
        ]),
        h("div", { class: "tr-grid" }, photos.map(tile)),
      ]);
    });
    const bar = h("div", { class: "tr-photo-bar" }, [
      h("span", { text: `${plural(groups.size, "dossier")} · ${plural(d.photos.length, "photo")}` }),
      h("button", {
        type: "button", class: `tr-pill${pick.on ? " on" : ""}`, text: pick.on ? "Annuler" : "Sélectionner",
        onclick: () => {
          Object.assign(pick, { on: !pick.on, ids: new Set() });
          drawDetail("photos");
        },
      }),
    ]);
    refresh();
    return [bar, ...sections, pick.on ? h("div", { class: "tr-select-bar" }, [count, download]) : null];
  }

  // Le téléchargement passe par le navigateur (fichier enregistré dans Téléchargements / Fichiers),
  // jamais par le service worker : la photo n'est pas copiée une fois de plus sur le téléphone.
  function downloadZip({ ids, jour }) {
    if (!navigator.onLine) return toast("Le téléchargement demande du réseau.", "warn");
    if (ids && !ids.length) return toast("Touchez d'abord les photos à télécharger.", "warn");
    if (ids && ids.length > MAX_ZIP) return toast(`${MAX_ZIP} photos au maximum par téléchargement.`, "warn");
    const query = jour ? `jour=${encodeURIComponent(jour)}` : `ids=${ids.join(",")}`;
    const link = h("a", { href: `/api/terrain/chantiers/${encodeURIComponent(current.project.id)}/photos.zip?${query}`, download: "" });
    document.body.append(link);
    link.click();
    link.remove();
    toast("Préparation du fichier ZIP : le téléchargement démarre.");
  }

  function folderSheet(day, name, total) {
    const input = h("input", { type: "text", maxlength: 60, value: name, placeholder: "Démolition, réseaux posés, avant travaux…", autocomplete: "off" });
    sheet({
      title: name ? "Renommer le dossier" : "Nommer le dossier",
      intro: `${dayTitle(day)} · ${plural(total, "photo")}. Le nom s'affiche dans la galerie et dans les fichiers ZIP ; sans nom, le dossier garde sa date.`,
      body: [h("label", { class: "tr-field" }, [h("span", { text: "Nom du dossier" }), input])],
      submitLabel: "Enregistrer",
      onSubmit: async () => {
        const saved = await api(`/api/terrain/chantiers/${encodeURIComponent(current.project.id)}/photos/dossiers/${day}`, { method: "PUT", body: { name: input.value } });
        const folders = { ...(current.folders || {}) };
        if (saved.name) folders[day] = saved.name;
        else delete folders[day];
        current.folders = folders;
        drawDetail("photos");
        toast(saved.name ? `Dossier « ${saved.name} » enregistré.` : "Nom retiré : le dossier garde sa date.");
      },
    });
    setTimeout(() => input.focus(), 250);
  }

  // ---------- Documents et « Faire signer » (Prod 2) ----------
  // Le bureau range les documents ; le terrain les fait signer au client par le moteur de signature Nova+
  // (lien personnel, code à usage unique, signature à main levée), à distance ou sur ce téléphone.
  let sigData = null;
  let docBox = null;
  const sigUrl = (suffix = "") => `/api/terrain/chantiers/${encodeURIComponent(current.project.id)}/signatures${suffix}`;
  const signable = (file) => /pdf|jpe?g|png/i.test(`${file.type} ${file.name}`);

  function documentsView(d) {
    docBox = h("div", { class: "tr-sigs" }, h("p", { class: "tr-loading", text: "Chargement des documents…" }));
    reloadSignatures(d);
    return docBox;
  }

  async function reloadSignatures(d = current) {
    try {
      sigData = await api(sigUrl());
      drawDocuments(d);
    } catch (failure) {
      fill(docBox, h("p", { class: "tr-empty", text: failure.message }));
    }
  }

  function drawDocuments(d) {
    const docs = sigData.documents;
    const live = docs.filter((doc) => doc.status !== "cancelled");
    const cancelled = docs.filter((doc) => doc.status === "cancelled");
    fill(docBox,
      sigData.joinery && (sigData.joinery.signed || sigData.joinery.pending || d.lots.some((lot) => /menuiser/i.test(lot.name.normalize("NFD").replace(/[̀-ͯ]/g, ""))))
        ? h("p", { class: `tr-joinery ${sigData.joinery.signed ? "ok" : "warn"}`, text: sigData.joinery.signed
          ? `Plan menuiserie signé le ${dateFr(sigData.joinery.signedAt)} : le bureau peut commander les menuiseries.`
          : "Plan menuiserie pas encore signé : le bureau ne peut pas commander les menuiseries." })
        : null,
      live.length ? h("section", {}, [
        h("h2", { class: "tr-section-title", text: "Faire signer" }),
        h("ul", { class: "tr-sig-list" }, live.map((doc) => sigCard(doc))),
      ]) : null,
      h("h2", { class: "tr-section-title", text: "Documents du chantier" }),
      d.documents.length
        ? h("ul", { class: "tr-docs" }, d.documents.flatMap((doc) => doc.files.map((file) => h("li", { class: "tr-doc-row" }, [
          h("a", { href: file.url, target: "_blank", rel: "noopener", class: "tr-doc" }, [
            h("span", { class: "tr-doc-icon", "aria-hidden": "true", text: /pdf/i.test(file.type || file.name) ? "PDF" : "DOC" }),
            h("span", {}, [h("strong", { text: doc.label || file.name }), h("span", { text: [doc.category, doc.uploadedAt && dateFr(doc.uploadedAt)].filter(Boolean).join(" · ") })]),
          ]),
          sigData.canWrite && signable(file) ? h("button", { type: "button", class: "tr-btn ghost small", text: "Faire signer", onclick: () => signSheet({ bureauFile: file.url, title: doc.label || file.name.replace(/\.[a-z0-9]+$/i, "") }) }) : null,
        ]))))
        : h("p", { class: "tr-empty", text: "Aucun document rangé par le bureau sur ce chantier." }),
      cancelled.length ? h("details", { class: "tr-sig-cancelled" }, [
        h("summary", { text: `${cancelled.length} demande${cancelled.length > 1 ? "s" : ""} annulée${cancelled.length > 1 ? "s" : ""}` }),
        h("ul", { class: "tr-sig-list" }, cancelled.map((doc) => sigCard(doc))),
      ]) : null,
    );
  }

  function sigCard(doc) {
    const tone = { sent: "todo", signed: "lifted", cancelled: "" }[doc.status];
    const link = doc.link;
    const meta = doc.status === "signed"
      ? `Signé par ${doc.signerName} le ${dateFr(doc.signedAt, true)}`
      : doc.status === "cancelled"
        ? `Annulé le ${dateFr(doc.cancelledAt, true)}`
        : `Envoyé à ${doc.signerName} (${doc.signerEmail}) le ${dateFr(doc.sentAt, true)}${link?.viewedAt ? ` · ouvert le ${dateFr(link.viewedAt, true)}` : " · pas encore ouvert"}`;
    return h("li", { class: `tr-sig ${doc.status}` }, [
      h("div", { class: "tr-sig-head" }, [
        h("strong", { text: doc.title }),
        h("span", { class: `tr-level ${tone}`, text: doc.status === "sent" && link?.status && link.status !== "pending" ? link.label : doc.statusLabel }),
      ]),
      h("p", { class: "tr-sig-meta", text: `${doc.categoryLabel} · ${meta}` }),
      h("div", { class: "tr-sig-actions" }, [
        h("a", { class: "tr-btn ghost small", href: doc.signedUrl || doc.documentUrl, target: "_blank", rel: "noopener", text: doc.signedUrl ? "Exemplaire signé" : "Ouvrir" }),
        sigData.canWrite && doc.status === "sent" ? h("button", { type: "button", class: "tr-btn primary small", text: "Signer sur place", onclick: () => resendSignature(doc, true) }) : null,
        sigData.canWrite && doc.status === "sent" ? h("button", { type: "button", class: "tr-btn ghost small", text: "Relancer", onclick: () => resendSignature(doc, false) }) : null,
        sigData.canWrite && doc.status === "sent" ? h("button", { type: "button", class: "tr-link", text: "Annuler", onclick: () => cancelSignature(doc) }) : null,
      ]),
    ]);
  }

  function readDocument(file) {
    if (!file) return Promise.reject(new Error("Choisissez le document."));
    if (/^image\//.test(file.type)) return readPhoto(file).then((photo) => ({ ...photo, name: `${(file.name || "plan").replace(/\.[a-z0-9]+$/i, "")}.jpg` }));
    if (!/pdf/i.test(file.type) && !/\.pdf$/i.test(file.name)) return Promise.reject(new Error("Un PDF ou une photo, s'il vous plaît."));
    if (file.size > 20 * 1024 * 1024) return Promise.reject(new Error("PDF trop lourd (20 Mo au plus)."));
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve({ name: file.name || "document.pdf", type: "application/pdf", dataUrl: reader.result });
      reader.onerror = () => reject(new Error("Document illisible."));
      reader.readAsDataURL(file);
    });
  }

  function signSheet({ bureauFile = null, title: presetTitle = "" } = {}) {
    if (!sigData.emailReady) return toast("Envoi par e-mail pas encore activé (clé Brevo) : la signature à distance est indisponible.", "error");
    const contact = sigData.contact || {};
    let file = null;
    let onSite = true;
    const status = h("span", { class: "tr-photo-status", text: "PDF ou photo du plan" });
    const input = h("input", { type: "file", accept: "application/pdf,image/*", class: "tr-visually-hidden" });
    const pick = h("label", { class: "tr-photo-pick" }, [input, h("span", { class: "tr-photo-preview", "aria-hidden": "true" }), h("span", { class: "tr-photo-text" }, [h("strong", { text: "Document à signer" }), status])]);
    input.addEventListener("change", async () => {
      status.textContent = "Préparation…";
      try {
        file = await readDocument(input.files[0]);
        pick.classList.add("has-photo");
        if (file.type.startsWith("image/")) pick.querySelector(".tr-photo-preview").style.backgroundImage = `url("${file.dataUrl}")`;
        status.textContent = `${file.name} · prêt`;
        if (!title.value) title.value = file.name.replace(/\.[a-z0-9]+$/i, "").replace(/[-_]+/g, " ");
      } catch (failure) {
        file = null;
        status.textContent = failure.message;
      }
    });
    const category = h("select", { required: true }, [h("option", { value: "", text: "Choisir…" }), ...sigData.categories.map((item) => h("option", { value: item.value, text: item.label }))]);
    const title = h("input", { type: "text", maxlength: 140, required: true, value: presetTitle, placeholder: "Ex. Plan menuiseries séjour" });
    const name = h("input", { type: "text", maxlength: 160, required: true, value: contact.name || current.project.client || "", autocomplete: "name" });
    const email = h("input", { type: "email", required: true, value: contact.email || "", autocomplete: "email", placeholder: "client@adresse.fr" });
    const phone = h("input", { type: "tel", value: contact.phone || "", autocomplete: "tel", placeholder: "06 12 34 56 78" });
    const ways = [["site", "Sur ce téléphone"], ["remote", "À distance"]];
    const hint = h("p", { class: "tr-field-hint" });
    const sheetRef = {};
    const setWay = (key) => {
      onSite = key === "site";
      seg.querySelectorAll("button").forEach((button) => button.setAttribute("aria-checked", String(button.dataset.way === key)));
      hint.textContent = onSite
        ? "Le client lit le document sur votre téléphone, reçoit son code sur son propre mobile (ou par e-mail) et signe à l'écran. Il reçoit aussi le lien par e-mail."
        : "Le client reçoit le lien par e-mail et signe depuis son téléphone ou son ordinateur.";
      const submit = sheetRef.form?.querySelector("button[type=submit]");
      if (submit) submit.textContent = onSite ? "Faire signer" : "Envoyer le lien";
    };
    const seg = h("div", { class: "tr-seg tr-aud-seg", role: "radiogroup", "aria-label": "Où signer" }, ways.map(([key, label]) => h("button", {
      type: "button", role: "radio", "data-way": key, class: "tr-aud", "aria-checked": String(key === "site"), text: label, onclick: () => setWay(key),
    })));
    category.addEventListener("change", () => {
      if (!title.value && category.value) title.value = category.selectedOptions[0].textContent;
    });
    const { close } = sheet({
      title: "Faire signer",
      intro: "Un plan menuiserie signé débloque la commande des menuiseries au bureau. Le document n'est jamais modifié : le client reçoit son exemplaire signé avec le certificat.",
      body: [
        bureauFile ? h("p", { class: "tr-field-hint", text: "Document rangé par le bureau, présenté tel quel." }) : pick,
        h("label", { class: "tr-field" }, [h("span", { text: "Type de document" }), category]),
        h("label", { class: "tr-field" }, [h("span", { text: "Titre" }), title]),
        h("label", { class: "tr-field" }, [h("span", { text: "Signataire" }), name]),
        h("label", { class: "tr-field" }, [h("span", { text: "E-mail du signataire" }), email]),
        h("label", { class: "tr-field" }, [h("span", { text: "Mobile (code par SMS, sinon par e-mail)" }), phone]),
        h("div", { class: "tr-field" }, [h("span", { text: "Signature" }), seg, hint]),
      ],
      submitLabel: "Faire signer",
      onSubmit: async () => {
        if (!bureauFile && !file) throw new Error("Choisissez le document (PDF ou photo du plan).");
        if (!category.value) throw new Error("Choisissez le type de document.");
        const result = await api(sigUrl(), { method: "POST", body: {
          title: title.value, category: category.value, signerName: name.value, email: email.value, phone: phone.value,
          onSite, ...(bureauFile ? { bureauFile } : { file }),
        } });
        await reloadSignatures();
        if (result.signUrl) signHere(result.signUrl, result.document.title);
        else toast(`Lien de signature envoyé à ${email.value}.`);
      },
    });
    sheetRef.form = document.querySelector(".tr-overlay:last-of-type .tr-sheet");
    setWay("site");
    return close;
  }

  // Signature sur place : le lien s'ouvre d'un toucher (jamais affiché ni stocké en clair).
  function signHere(url, title) {
    sheet({
      title: "À vous de tendre le téléphone",
      intro: `« ${title} » est prêt. Le client lit le document, demande son code, coche son accord et signe du doigt.`,
      body: h("a", { class: "tr-btn primary wide", href: url, target: "_blank", rel: "noopener", text: "Ouvrir la page de signature" }),
      submitLabel: "Terminé",
      onSubmit: () => reloadSignatures().then(() => refreshDocCount()),
    });
  }

  async function refreshDocCount() {
    current = await api(`/api/terrain/chantiers/${encodeURIComponent(current.project.id)}`);
    drawDetail("documents");
  }

  async function resendSignature(doc, here) {
    try {
      const result = await api(sigUrl(`/${doc.id}/relancer`), { method: "POST", body: { onSite: here } });
      await reloadSignatures();
      if (here && result.signUrl) signHere(result.signUrl, doc.title);
      else toast(`Nouveau lien envoyé à ${doc.signerEmail}.`);
    } catch (failure) {
      toast(failure.message, "error");
    }
  }

  async function cancelSignature(doc) {
    if (!window.confirm(`Annuler la demande de signature « ${doc.title} » ? Le lien envoyé ne fonctionnera plus. La demande reste dans l'historique.`)) return;
    try {
      await api(sigUrl(`/${doc.id}/annuler`), { method: "POST", body: {} });
      await refreshDocCount();
      toast("Demande annulée.");
    } catch (failure) {
      toast(failure.message, "error");
    }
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
  // Avancement au pourcentage près (retours HSM du 14/12) : le raccourci choisi se règle au curseur.
  function progressSheet(lot, initial) {
    const before = Math.round(lot.progress);
    let step = initial;
    const readout = h("strong", { class: "tr-range-value", text: `${step} %` });
    const range = h("input", { type: "range", min: 0, max: 100, step: 1, value: step, "aria-label": `Nouvel avancement ${lot.name}` });
    const number = h("input", { type: "number", min: 0, max: 100, step: 1, value: step, inputmode: "numeric", "aria-label": "Avancement en %" });
    const sync = (value) => {
      step = Math.max(0, Math.min(100, Math.round(Number(value) || 0)));
      range.value = step;
      number.value = step;
      readout.textContent = `${step} %`;
    };
    range.addEventListener("input", () => sync(range.value));
    number.addEventListener("change", () => sync(number.value));
    const photo = photoField("Prendre la photo du lot");
    const note = h("textarea", { rows: 2, maxlength: 500, placeholder: "Facultatif : réseaux posés, attente du placo…" });
    const internal = h("input", { type: "checkbox" });
    sheet({
      title: `${lot.name} : ${before} % aujourd'hui`,
      intro: "Une photo à chaque changement : elle sert de preuve pour la facture d'acompte.",
      body: [
        h("div", { class: "tr-range" }, [h("div", { class: "tr-range-head" }, [h("span", { text: "Nouvel avancement" }), readout]), range, h("label", { class: "tr-range-number" }, [h("span", { text: "Valeur exacte" }), number, h("span", { text: "%" })])]),
        photo.node,
        h("label", { class: "tr-field" }, [h("span", { text: "Commentaire" }), note]),
        h("label", { class: "tr-check" }, [internal, h("span", { text: "Photo interne (jamais montrée au client)" })]),
      ],
      submitLabel: "Enregistrer l'avancement",
      onSubmit: async () => {
        if (step === before) throw new Error(`Le lot est déjà à ${before} %.`);
        if (!photo.value) throw new Error("Ajoutez la photo du lot avant d'enregistrer.");
        const sent = await submit({
          kind: "progress", label: `${lot.name} : ${step} %`,
          url: `/api/terrain/chantiers/${encodeURIComponent(current.project.id)}/lots/${encodeURIComponent(lot.id)}/avancement`,
          body: { percent: step, photo: photo.value, note: note.value, internal: internal.checked },
          meta: { lotId: lot.id, percent: step, photo: photo.value.dataUrl, caption: `${lot.name} · ${step} %`, internal: internal.checked },
        });
        if (sent.queued) return drawDetail("avancement");
        toast(`${lot.name} à ${step} % · chantier à ${pct(sent.result.progress)}`);
        await renderDetail(current.project.id, "avancement");
      },
    });
  }

  // Plusieurs photos d'un coup (retours HSM du 17/12) : l'appareil photo ou la galerie du téléphone
  // (sélection multiple). Chaque photo part séparément (une saisie par photo, gardée sur le téléphone sans réseau) :
  // si l'envoi s'arrête en route, celles déjà parties restent et les autres restent dans la feuille.
  const MAX_BATCH = 30;
  function multiPhotoField(onChange) {
    const photos = [];
    const grid = h("div", { class: "tr-multi-grid" });
    const status = h("p", { class: "tr-field-hint tr-multi-status", role: "status" });
    const draw = () => {
      fill(grid, photos.map((photo, index) => h("span", { class: "tr-multi-tile", style: { backgroundImage: `url("${photo.dataUrl}")` } }, [
        h("button", { type: "button", class: "tr-multi-remove", "aria-label": `Retirer la photo ${index + 1}`, text: "×", onclick: () => (photos.splice(index, 1), draw()) }),
      ])));
      status.textContent = photos.length ? `${photos.length} photo${photos.length > 1 ? "s" : ""} prête${photos.length > 1 ? "s" : ""}` : "Aucune photo choisie";
      onChange(photos.length, node);
    };
    const add = async (input) => {
      const files = [...(input.files || [])];
      input.value = "";
      if (!files.length) return;
      const room = MAX_BATCH - photos.length;
      if (files.length > room) toast(`${MAX_BATCH} photos au maximum par envoi : les ${files.length - Math.max(0, room)} dernières sont ignorées.`, "warn");
      let failed = 0;
      for (const [index, file] of files.slice(0, Math.max(0, room)).entries()) {
        status.textContent = `Préparation ${index + 1}/${Math.min(files.length, room)}…`;
        try {
          photos.push(await readPhoto(file));
        } catch {
          failed += 1;
        }
      }
      draw();
      if (failed) toast(`${failed} fichier${failed > 1 ? "s" : ""} illisible${failed > 1 ? "s" : ""} ignoré${failed > 1 ? "s" : ""}.`, "warn");
    };
    const camera = h("input", { type: "file", accept: "image/*", capture: "environment", class: "tr-visually-hidden", onchange: (event) => add(event.target) });
    const library = h("input", { type: "file", accept: "image/*", multiple: true, class: "tr-visually-hidden", onchange: (event) => add(event.target) });
    const node = h("div", { class: "tr-multi" }, [
      h("div", { class: "tr-multi-actions" }, [
        h("label", { class: "tr-btn primary" }, [camera, "Prendre une photo"]),
        h("label", { class: "tr-btn ghost" }, [library, "Choisir plusieurs photos"]),
      ]),
      grid,
      status,
    ]);
    draw();
    return { node, photos, draw };
  }

  function photoSheet() {
    const field = multiPhotoField((count, node) => {
      const button = node.closest("form")?.querySelector("button[type=submit]");
      if (button) button.textContent = count > 1 ? `Ajouter les ${count} photos` : "Ajouter la photo";
    });
    const lot = h("select", {}, [h("option", { value: "", text: "Tout le chantier" }), ...current.lots.map((item) => h("option", { value: item.id, text: item.name }))]);
    const caption = h("input", { type: "text", maxlength: 300, placeholder: "Facultatif : mur nord, avant pose…" });
    const roomList = [...new Set(current.photos.map((item) => item.room).filter(Boolean))].sort((a, b) => a.localeCompare(b, "fr"));
    const room = h("input", { type: "text", maxlength: 80, list: "tr-photo-rooms", placeholder: "Facultatif : cuisine, salle de bain…" });
    const internal = h("input", { type: "checkbox" });
    // Nom du dossier du jour : déjà rempli s'il existe, il ne s'efface jamais en le laissant vide.
    const today = parisDay(new Date());
    const folder = h("input", { type: "text", maxlength: 60, value: current.folders?.[today] || "", placeholder: "Facultatif : démolition, réseaux posés…" });
    sheet({
      title: "Ajouter des photos",
      intro: `${current.project.name} · lot, pièce et légende s'appliquent à toutes les photos choisies.`,
      body: [
        field.node,
        h("label", { class: "tr-field" }, [h("span", { text: "Lot" }), lot]),
        h("label", { class: "tr-field" }, [h("span", { text: "Pièce" }), room, h("datalist", { id: "tr-photo-rooms" }, roomList.map((value) => h("option", { value })))]),
        h("label", { class: "tr-field" }, [h("span", { text: "Légende" }), caption]),
        h("label", { class: "tr-field" }, [h("span", { text: "Dossier du jour" }), folder, h("small", { class: "tr-field-hint", text: "Toutes les photos du jour sont rangées dans le même dossier daté." })]),
        h("label", { class: "tr-check" }, [internal, h("span", { text: "Photos internes (jamais montrées au client)" })]),
      ],
      submitLabel: "Ajouter la photo",
      onSubmit: async () => {
        if (!field.photos.length) throw new Error("Prenez ou choisissez au moins une photo.");
        const lotName = current.lots.find((item) => item.id === lot.value)?.name || "";
        const total = field.photos.length;
        let sent = 0;
        let queued = 0;
        try {
          while (field.photos.length) {
            const photo = field.photos[0];
            const result = await submit({
              kind: "photo", label: `Photo${lotName ? ` · ${lotName}` : ""}${caption.value ? ` · ${caption.value}` : ""}${total > 1 ? ` (${sent + queued + 1}/${total})` : ""}`,
              url: `/api/terrain/chantiers/${encodeURIComponent(current.project.id)}/photos`,
              body: { photo, lotId: lot.value || null, caption: caption.value, internal: internal.checked, room: room.value.trim() || undefined, folder: folder.value.trim() || undefined },
              meta: { photo: photo.dataUrl, caption: caption.value, internal: internal.checked },
            });
            field.photos.shift();
            if (result.queued) queued += 1;
            else sent += 1;
          }
        } catch (failure) {
          if (!sent && !queued) throw failure;
          // Une partie est partie : on l'affiche, le reste attend dans la feuille.
          setTimeout(field.draw, 0); // après la remise en état du bouton par la feuille
          await renderDetail(current.project.id, "photos").catch(() => null);
          throw new Error(`${sent + queued} photo${sent + queued > 1 ? "s" : ""} ajoutée${sent + queued > 1 ? "s" : ""}, ${field.photos.length} restante${field.photos.length > 1 ? "s" : ""} : ${failure.message}`);
        }
        if (queued) {
          drawDetail("photos");
        } else {
          toast(sent > 1 ? `${sent} photos ajoutées au chantier.` : "Photo ajoutée au chantier.");
          await renderDetail(current.project.id, "photos");
        }
        if (!location.hash.endsWith("/photos")) history.replaceState(null, "", `#chantier/${encodeURIComponent(current.project.id)}/photos`);
      },
    });
  }

  // ---------- Photo de couverture du chantier (la façade) ----------
  // Une nouvelle photo (elle rejoint aussi la galerie) ou une photo de la galerie. Retirer la couverture
  // n'efface aucune photo.
  async function setCover(photoId) {
    try {
      const result = await api(`/api/terrain/chantiers/${encodeURIComponent(current.project.id)}/couverture`, { method: "POST", body: { photoId } });
      Object.assign(current.project, result);
      toast(photoId ? "Photo de couverture enregistrée." : "Couverture retirée (la photo reste dans la galerie).");
      route({ keepScroll: true });
    } catch (failure) {
      toast(failure.message, "error");
    }
  }

  function coverSheet() {
    const photo = photoField("Prendre la photo de la façade", { required: false });
    const hasGallery = current.photos.length > 0;
    let opened = null;
    opened = sheet({
      title: "Photo de couverture",
      intro: "Elle illustre le chantier dans la liste, en tête de fiche et sur les cartes du bureau. Elle n'est pas montrée au client ni aux ST.",
      body: [
        photo.node,
        hasGallery ? h("button", { type: "button", class: "tr-btn ghost wide", text: `Choisir dans la galerie (${current.photos.length})`, onclick: () => (opened?.close(), pickCover()) }) : null,
        current.project.coverUrl ? h("button", { type: "button", class: "tr-link danger", text: "Retirer la couverture", onclick: () => (opened?.close(), setCover(null)) }) : null,
      ],
      submitLabel: "Enregistrer la photo",
      onSubmit: async () => {
        if (!photo.value) throw new Error(hasGallery ? "Prenez une photo ou choisissez-en une dans la galerie." : "Prenez une photo de la façade.");
        const sent = await submit({
          kind: "photo", label: "Photo de couverture",
          url: `/api/terrain/chantiers/${encodeURIComponent(current.project.id)}/photos`,
          body: { photo: photo.value, caption: "Façade", cover: true },
          meta: { photo: photo.value.dataUrl, caption: "Façade" },
        });
        if (sent.queued) return drawDetail("avancement");
        toast("Photo de couverture enregistrée.");
        await route({ keepScroll: true });
      },
    });
  }

  // Galerie complète (photos internes comprises : la couverture n'est jamais montrée au client).
  function pickCover() {
    const close = () => (box.remove(), document.removeEventListener("keydown", onKey));
    const onKey = (event) => event.key === "Escape" && close();
    const box = h("div", { class: "tr-viewer tr-picker", role: "dialog", "aria-modal": "true", "aria-label": "Choisir la photo de couverture" }, [
      h("div", { class: "tr-picker-bar" }, [h("strong", { text: "Photo de couverture" }), h("button", { type: "button", class: "tr-btn ghost", text: "Fermer", onclick: close })]),
      h("div", { class: "tr-grid" }, current.photos.map((item) => h("button", {
        type: "button", class: "tr-tile", style: { backgroundImage: `url("${item.url}")` }, "aria-label": [item.lotName, item.caption, dateFr(item.at, true)].filter(Boolean).join(" · ") || "Photo",
        onclick: () => (close(), setCover(item.id)),
      }))),
    ]);
    document.body.append(box);
    document.addEventListener("keydown", onKey);
  }

  // ---------- Accès client / Accès sous-traitant (liens personnels) ----------
  // Deux feuilles distinctes pour ne pas confondre. Un lien par personne ; le lien complet n'est montré qu'à la
  // création (seule son empreinte est gardée). Chacun reçoit ensuite un e-mail quand on lui écrit dans son fil.
  function linksSheet(kind) {
    const st = kind === "st";
    const body = h("div", { class: "tr-links" }, h("p", { class: "tr-loading", text: "Chargement…" }));
    sheet({
      title: st ? "Accès sous-traitant" : "Accès client",
      intro: st
        ? "Chaque sous-traitant ouvre le chantier par son lien personnel, sans compte : ses lots, ses dates à confirmer et le fil Équipe. Il reçoit un e-mail quand l'équipe écrit dans ce fil. Jamais un prix, jamais le fil Client ni une note interne."
        : "Le client ouvre son chantier par un lien personnel, sans compte : l'avancement, les photos visibles et le fil Client. Il reçoit un e-mail quand vous lui écrivez dans ce fil. Jamais un prix, jamais le fil Équipe ni une note interne.",
      body, submitLabel: "Terminé", onSubmit: () => true,
    });
    const load = async () => {
      try {
        drawLinks(body, await api(`/api/terrain/chantiers/${encodeURIComponent(current.project.id)}/liens`), load, kind);
      } catch (failure) {
        fill(body, h("p", { class: "tr-sheet-error", text: failure.message }));
      }
    };
    load();
  }

  function drawLinks(box, data, reload, kind) {
    const status = (link) => {
      if (!link) return "Aucun lien";
      const seen = link.lastSeenAt ? `ouvert le ${dateFr(link.lastSeenAt, true)}` : "jamais ouvert";
      return `Lien actif · ${seen}`;
    };
    const activeFor = (kind, key) => data.links.find((link) => link.kind === kind && link.status === "active" && (kind === "client" || link.subcontractorKey === key));
    const people = kind === "st"
      ? data.subcontractors.map((st) => ({ kind: "st", key: st.key, name: st.name, sub: `Sous-traitant · ${st.lots.join(", ")}`, email: st.email }))
      : [{ kind: "client", key: null, name: data.client.name, sub: "Client", email: data.client.email }];
    fill(box,
      h("ul", { class: "tr-link-list" }, people.map((person) => {
        const link = activeFor(person.kind, person.key);
        const row = h("li", { class: `tr-link-row ${link ? "on" : ""}` });
        const draw = () => fill(row,
          h("div", { class: "tr-link-main" }, [
            h("strong", { text: person.name }),
            h("span", { text: person.sub }),
            h("span", { class: "tr-link-status", text: status(link) }),
          ]),
          h("div", { class: "tr-link-actions" }, [
            h("button", { type: "button", class: "tr-btn small primary", text: link ? "Nouveau lien" : "Créer le lien", onclick: () => askCreate(row, person, data, reload) }),
            link ? h("button", { type: "button", class: "tr-btn small ghost", text: "Désactiver", onclick: () => revokeLink(link, reload) }) : null,
          ]),
        );
        draw();
        return row;
      })),
      kind === "st" && !data.subcontractors.length ? h("p", { class: "tr-field-hint", text: "Aucun sous-traitant sur les lots de ce chantier : affectez-en un à un lot au bureau." }) : null,
    );
  }

  function askCreate(row, person, data, reload) {
    const email = h("input", { type: "email", value: person.email || "", placeholder: "adresse e-mail", autocomplete: "off", "aria-label": `E-mail de ${person.name}` });
    const create = async (send) => {
      try {
        const result = await api(`/api/terrain/chantiers/${encodeURIComponent(current.project.id)}/liens`, {
          method: "POST", body: { kind: person.kind, subcontractorKey: person.key, email: email.value, send },
        });
        showLink(row, person, result, reload);
      } catch (failure) {
        toast(failure.message, "error");
      }
    };
    fill(row,
      h("div", { class: "tr-link-main" }, [h("strong", { text: person.name }), h("span", { text: "Un lien déjà donné à cette personne sera désactivé." })]),
      data.emailReady ? h("label", { class: "tr-field" }, ["E-mail", email]) : null,
      h("div", { class: "tr-link-actions" }, [
        data.emailReady ? h("button", { type: "button", class: "tr-btn small primary", text: "Créer et envoyer", onclick: () => create(true) }) : null,
        h("button", { type: "button", class: `tr-btn small ${data.emailReady ? "ghost" : "primary"}`, text: data.emailReady ? "Créer sans envoyer" : "Créer le lien", onclick: () => create(false) }),
      ]),
    );
  }

  function showLink(row, person, result, reload) {
    const field = h("input", { type: "text", readonly: true, value: result.url, "aria-label": "Lien personnel", onfocus: (event) => event.target.select() });
    const share = async () => {
      try {
        await navigator.share({ title: current.project.name, text: `Suivi du chantier ${current.project.name}`, url: result.url });
      } catch {
        /* partage annulé */
      }
    };
    const copy = async () => {
      try {
        await navigator.clipboard.writeText(result.url);
        toast("Lien copié.");
      } catch {
        field.select();
        toast("Sélectionnez le lien et copiez-le.", "error");
      }
    };
    fill(row,
      h("div", { class: "tr-link-main" }, [
        h("strong", { text: person.name }),
        result.sent ? h("span", { class: result.sent.ok ? "tr-link-ok" : "tr-link-ko", text: result.sent.ok ? `Envoyé à ${result.sent.to}${result.sent.simulated ? " (simulé)" : ""}` : `E-mail non envoyé : ${result.sent.error}` }) : null,
        h("span", { text: "Copiez ou partagez-le maintenant : il ne sera plus affiché." }),
      ]),
      field,
      h("div", { class: "tr-link-actions" }, [
        navigator.share ? h("button", { type: "button", class: "tr-btn small primary", text: "Partager", onclick: share }) : null,
        h("button", { type: "button", class: `tr-btn small ${navigator.share ? "ghost" : "primary"}`, text: "Copier", onclick: copy }),
        h("button", { type: "button", class: "tr-btn small ghost", text: "OK", onclick: reload }),
      ]),
    );
  }

  async function revokeLink(link, reload) {
    if (!window.confirm(`Désactiver le lien de ${link.name} ? Il ne pourra plus ouvrir le chantier.`)) return;
    try {
      await api(`/api/terrain/chantiers/${encodeURIComponent(current.project.id)}/liens/${link.id}/revoquer`, { method: "POST", body: {} });
      toast("Lien désactivé.");
      reload();
    } catch (failure) {
      toast(failure.message, "error");
    }
  }

  // ---------- Avancement déclaré par un ST : à valider ----------
  function claimBlock(claim, canWrite) {
    return h("div", { class: "tr-claim" }, [
      h("button", { type: "button", class: "tr-thumb", style: { backgroundImage: `url("${claim.photoUrl}")` }, "aria-label": "Voir la photo", onclick: () => viewer({ url: claim.photoUrl, caption: `${claim.lotName} : ${claim.percent} % déclaré`, by: claim.by, at: claim.at, note: claim.note }) }),
      h("div", { class: "tr-claim-main" }, [
        h("strong", { text: `${claim.by} déclare ${claim.percent} %` }),
        h("span", { text: [dateFr(claim.at, true), claim.note].filter(Boolean).join(" · ") }),
        canWrite ? h("div", { class: "tr-claim-actions" }, [
          h("button", { type: "button", class: "tr-btn small primary", text: "Valider", onclick: () => decideClaim(claim, true) }),
          h("button", { type: "button", class: "tr-btn small ghost", text: "Refuser", onclick: () => decideClaim(claim, false) }),
        ]) : h("span", { text: "En attente du chargé de projet." }),
      ]),
    ]);
  }

  function decideClaim(claim, accept) {
    const note = h("textarea", { rows: 2, maxlength: 300, placeholder: accept ? "Commentaire (facultatif)" : "Ce qu'il reste à faire, visible par le ST" });
    sheet({
      title: accept ? `Valider ${claim.percent} % ?` : "Refuser la déclaration ?",
      intro: accept
        ? `${claim.lotName} passera à ${claim.percent} %, avec la photo du ST. Comme pour votre propre saisie, un palier peut déclencher une facture d'acompte dans Paiements.`
        : `${claim.lotName} reste à son avancement actuel. Le ST voit votre motif.`,
      body: h("label", { class: "tr-field" }, [accept ? "Commentaire" : "Motif", note]),
      submitLabel: accept ? "Valider" : "Refuser",
      onSubmit: async () => {
        await api(`/api/terrain/chantiers/${encodeURIComponent(current.project.id)}/declarations/${claim.id}/${accept ? "valider" : "refuser"}`, { method: "POST", body: { note: note.value } });
        toast(accept ? "Avancement validé." : "Déclaration refusée.");
        await renderDetail(current.project.id, "avancement");
      },
    });
  }

  // ---------- Messages : un seul fil par chantier ----------
  // Chaque message a son audience (client, équipe, interne), choisie à l'envoi ; « Interne » par défaut,
  // pour qu'aucune note ne parte au client par erreur.
  const AUDIENCE = {
    internal: { label: "Interne", who: "Visible par l'entreprise seule" },
    team: { label: "Équipe", who: "Visible par l'entreprise et les sous-traitants" },
    client: { label: "Client", who: "Visible par le client et l'entreprise" },
  };
  const FILTERS = [["all", "Tout"], ["forme", "Pour moi"], ["client", "Client"], ["team", "Équipe"], ["internal", "Interne"], ["tasks", "À faire"]];
  const msg = { filter: "all", startFilter: null, audience: "internal", replyTo: null, photo: null, gallery: null, voice: null, mentions: [], task: false, draft: "", data: null, box: null, projectId: null };
  const timeFr = (value) => new Date(value).toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit" });
  const clock = (seconds) => `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, "0")}`;
  const fold = (value) => String(value || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
  const VOICE_MAX = 180; // 3 minutes par vocal
  const freshDraft = () => ({ replyTo: null, photo: null, gallery: null, voice: null, mentions: [], task: false, draft: "" });

  function messagesView(d) {
    if (msg.projectId !== d.project.id) {
      stopRecording(true);
      Object.assign(msg, { filter: "all", audience: "internal", ...freshDraft(), projectId: d.project.id });
    }
    if (msg.startFilter) {
      msg.filter = msg.startFilter;
      msg.startFilter = null;
    }
    msg.box = h("div", { class: "tr-thread-wrap" }, h("p", { class: "tr-loading", text: "Chargement du fil…" }));
    loadMessages(true);
    return msg.box;
  }

  async function loadMessages(scroll = false) {
    try {
      msg.data = await api(`/api/terrain/chantiers/${encodeURIComponent(current.project.id)}/messages`);
      drawMessages();
      if (scroll) requestAnimationFrame(() => window.scrollTo({ top: document.documentElement.scrollHeight }));
      const badge = document.querySelector('.tr-tabs a.active span');
      if (badge && current.messagesUnread) badge.remove();
      current.messagesUnread = 0;
    } catch (failure) {
      if (!(failure instanceof NoNetwork)) return fill(msg.box, h("p", { class: "tr-empty", text: failure.message }));
      // Fil jamais ouvert sur ce téléphone : on peut tout de même écrire, le message partira avec le réseau.
      msg.data = { messages: [], truncated: false, canPost: Boolean(current.canWrite), me: null, people: [], forMe: 0, unavailable: true };
      drawMessages();
    }
  }

  function drawMessages() {
    const { messages, truncated } = msg.data;
    const openTasks = messages.filter((m) => m.task && !m.task.done).length;
    const keep = {
      all: () => true,
      forme: (m) => m.forMe,
      tasks: (m) => m.task && !m.task.done,
    }[msg.filter] || ((m) => m.audience === msg.filter);
    const shown = messages.filter(keep);
    const days = [];
    for (const m of shown) {
      const key = dayKey(m.at);
      if (!days.length || days[days.length - 1].key !== key) days.push({ key, items: [] });
      days[days.length - 1].items.push(m);
    }
    const counts = { tasks: openTasks, forme: msg.data.forMe || 0 };
    const emptyText = {
      all: ["Aucun message", "Le fil du chantier : une info à l'équipe, une réponse au client, une note interne. Choisissez qui voit chaque message."],
      forme: ["Rien pour vous", "Les messages où l'on vous mentionne (@) apparaissent ici."],
      tasks: ["Rien à faire", "Changez de filtre pour voir les autres messages."],
    }[msg.filter] || [`Aucun message ${AUDIENCE[msg.filter].label.toLowerCase()}`, "Changez de filtre pour voir les autres messages."];
    fill(msg.box,
      h("div", { class: "tr-filters", role: "group", "aria-label": "Filtrer le fil" }, FILTERS.map(([key, label]) => h("button", {
        type: "button", class: `tr-filter${key === "forme" && counts.forme ? " hot" : ""}`, "aria-pressed": String(msg.filter === key),
        onclick: () => ((msg.filter = key), drawMessages()),
      }, [label, counts[key] ? h("span", { text: String(counts[key]) }) : null]))),
      truncated ? h("p", { class: "tr-field-hint", text: "Seuls les 300 derniers messages sont affichés." }) : null,
      msg.data.unavailable ? h("p", { class: "tr-field-hint", text: "Pas de réseau : le fil n'a pas encore été ouvert sur ce téléphone. Vous pouvez écrire, le message partira au retour du réseau." }) : null,
      shown.length
        ? h("ol", { class: "tr-thread" }, days.map((day) => [h("li", { class: "tr-thread-day", text: day.key }), ...day.items.map(bubble)]))
        : h("div", { class: "tr-empty-block" }, [h("strong", { text: emptyText[0] }), h("p", { text: emptyText[1] })]),
      pendingFor("message").length ? h("ol", { class: "tr-thread" }, pendingFor("message").map((item) => h("li", { class: `tr-msg mine pending ${item.body.audience}` }, [
        h("div", { class: "tr-msg-head" }, [
          h("strong", { text: "Vous" }),
          h("span", { text: timeFr(item.createdAt) }),
          h("span", { class: `tr-aud ${item.body.audience}`, text: AUDIENCE[item.body.audience].label }),
        ]),
        item.meta.photo ? h("span", { class: "tr-msg-photo", style: { backgroundImage: `url("${item.meta.photo}")` }, "aria-hidden": "true" }) : null,
        item.body.audio ? h("p", { class: "tr-voice-wait", text: `Vocal · ${clock(item.body.audio.seconds)}` }) : null,
        item.body.body ? h("p", { class: "tr-msg-body", text: item.body.body }) : null,
        h("p", { class: "tr-msg-wait", text: item.status === "error" ? `Refusé : ${item.error}` : "En attente d'envoi" }),
      ]))) : null,
      msg.data.canPost ? composer() : null,
    );
  }

  // Texte du message avec les @mentions mises en évidence (la vôtre plus fort).
  function bodyWithMentions(body, mentions) {
    const names = (mentions || []).filter((p) => p.name).sort((a, b) => b.name.length - a.name.length);
    if (!names.length) return body;
    const escape = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const pattern = new RegExp(`@(${names.map((p) => escape(p.name)).join("|")})`, "g");
    const out = [];
    let last = 0;
    for (const match of body.matchAll(pattern)) {
      out.push(body.slice(last, match.index));
      const person = names.find((p) => p.name === match[1]);
      out.push(h("span", { class: `tr-mention${person.key === msg.data.meKey ? " me" : ""}`, text: match[0] }));
      last = match.index + match[0].length;
    }
    out.push(body.slice(last));
    return out;
  }

  // ---------- Lecteur de vocal ----------
  // Le fichier est lu en entier puis joué depuis la mémoire : fiable sur iPhone comme sur Android.
  let playing = null;
  function voicePlayer(audio, { local = false } = {}) {
    const total = Number(audio.seconds) || 0;
    const bar = h("span", { class: "tr-voice-fill" });
    const time = h("span", { class: "tr-voice-time", text: clock(total) });
    const button = h("button", { type: "button", class: "tr-voice-play", "aria-label": "Écouter le vocal" });
    const box = h("div", { class: "tr-voice" }, [button, h("span", { class: "tr-voice-track", "aria-hidden": "true" }, bar), time]);
    let player = null;
    const setState = (state) => { box.dataset.state = state; button.setAttribute("aria-label", state === "play" ? "Mettre en pause" : "Écouter le vocal"); };
    setState("idle");
    async function ensure() {
      if (player) return player;
      setState("load");
      let src = audio.url;
      if (!local) {
        const response = await fetch(audio.url, { credentials: "same-origin" });
        if (!response.ok) throw new Error("Vocal introuvable.");
        src = URL.createObjectURL(await response.blob());
      }
      player = new Audio(src);
      player.addEventListener("timeupdate", () => {
        const length = Number.isFinite(player.duration) && player.duration > 0 ? player.duration : total;
        bar.style.width = `${length ? Math.min(100, (player.currentTime / length) * 100) : 0}%`;
        time.textContent = clock(player.currentTime);
      });
      player.addEventListener("ended", () => { setState("idle"); bar.style.width = "0%"; time.textContent = clock(total); });
      player.addEventListener("pause", () => { if (!player.ended) setState("pause"); });
      return player;
    }
    button.addEventListener("click", async () => {
      try {
        const p = await ensure();
        if (!p.paused) return p.pause();
        if (playing && playing !== p) playing.pause();
        playing = p;
        await p.play();
        setState("play");
      } catch (failure) {
        setState("idle");
        toast(failure instanceof TypeError ? "Pas de réseau : le vocal sera lisible au retour du réseau." : "Lecture impossible sur cet appareil.", "error");
      }
    });
    return box;
  }

  function bubble(m) {
    const mine = m.authorId === msg.data.me;
    const forWho = (m.mentions || []).map((p) => (p.key === msg.data.meKey ? "vous" : p.name));
    return h("li", { class: `tr-msg ${mine ? "mine" : ""} ${m.audience}${m.forMe ? " for-me" : ""}`, id: `msg-${m.id}` }, [
      h("div", { class: "tr-msg-head" }, [
        h("strong", { text: mine ? "Vous" : m.author || "Nova+" }),
        m.guest ? h("span", { class: "tr-guest", text: m.guest === "st" ? "ST · lien" : "Client · lien" }) : null,
        h("span", { text: timeFr(m.at) }),
        h("span", { class: `tr-aud ${m.audience}`, text: AUDIENCE[m.audience].label }),
        m.newForMe ? h("span", { class: "tr-for-me", text: "Pour vous" }) : null,
      ]),
      m.replyTo ? h("a", { class: "tr-msg-quote", href: `#msg-${m.replyTo.id}`, onclick: (event) => { event.preventDefault(); document.getElementById(`msg-${m.replyTo.id}`)?.scrollIntoView({ behavior: "smooth", block: "center" }); } }, [
        h("strong", { text: m.replyTo.author || "Message" }), ` ${m.replyTo.body || (m.replyTo.hasAudio ? "Message vocal" : m.replyTo.hasPhoto ? "Photo" : "")}`,
      ]) : null,
      m.photo ? h("button", { type: "button", class: "tr-msg-photo", style: { backgroundImage: `url("${m.photo.url}")` }, "aria-label": "Voir la photo", onclick: () => viewer({ url: m.photo.url, caption: m.body, lotName: m.photo.lotName, by: m.author, at: m.at, internal: m.photo.internal }) }) : null,
      m.audio ? voicePlayer(m.audio) : null,
      m.body ? h("p", { class: "tr-msg-body" }, bodyWithMentions(m.body, m.mentions)) : null,
      m.task ? h("label", { class: `tr-msg-task ${m.task.done ? "done" : ""}` }, [
        h("input", { type: "checkbox", checked: m.task.done, onchange: (event) => toggleTask(m, event.target.checked) }),
        h("span", { text: m.task.done ? `Fait${m.task.doneBy ? ` par ${m.task.doneBy}` : ""} · ${dateFr(m.task.doneAt, true)}` : forWho.length ? `À faire · pour ${forWho.join(", ")}` : "À faire" }),
      ]) : null,
      msg.data.canPost ? h("button", { type: "button", class: "tr-link", text: "Répondre", onclick: () => startReply(m) }) : null,
    ]);
  }

  async function toggleTask(m, done) {
    try {
      const fresh = await api(`/api/terrain/chantiers/${encodeURIComponent(current.project.id)}/messages/${m.id}/tache`, { method: "POST", body: { done } });
      Object.assign(m, fresh, { forMe: m.forMe, newForMe: m.newForMe });
      msg.data.forMe = msg.data.messages.filter((x) => x.forMe && x.authorId !== msg.data.me && (x.newForMe || (x.task && !x.task.done))).length;
      drawMessages();
      toast(done ? "Tâche faite." : "Tâche rouverte.");
    } catch (failure) {
      toast(failure.message, "error");
      drawMessages();
    }
  }

  function startReply(m) {
    msg.replyTo = m;
    // La réponse garde l'audience d'origine (une note interne reste interne).
    msg.audience = m.audience;
    drawMessages();
    document.querySelector(".tr-composer textarea")?.focus();
  }

  // ---------- Enregistreur de vocal ----------
  // Un appui pour commencer, un appui pour terminer ; on réécoute avant d'envoyer. 3 minutes au plus.
  const rec = { state: "idle", recorder: null, stream: null, chunks: [], startedAt: 0, timer: null, cancelled: false };
  const voiceSupported = () => Boolean(navigator.mediaDevices?.getUserMedia && window.MediaRecorder);
  // Quitter le fil coupe le micro (jamais d'enregistrement qui continue en arrière-plan).
  window.addEventListener("hashchange", () => { if (!/\/messages$/.test(location.hash)) stopRecording(true); });
  function pickMime() {
    const list = ["audio/mp4", "audio/mp4;codecs=mp4a.40.2", "audio/webm;codecs=opus", "audio/webm", "audio/ogg;codecs=opus"];
    return list.find((type) => MediaRecorder.isTypeSupported?.(type)) || "";
  }
  const blobToDataUrl = (blob) => new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });

  async function startRecording() {
    if (!voiceSupported()) return toast("Les messages vocaux ne sont pas possibles sur ce navigateur.", "error");
    if (rec.state !== "idle") return;
    rec.state = "asking";
    try {
      rec.stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
    } catch {
      rec.state = "idle";
      return toast("Micro refusé : autorisez le micro pour Nova+ dans les réglages du téléphone.", "error");
    }
    const mime = pickMime();
    try {
      rec.recorder = new MediaRecorder(rec.stream, mime ? { mimeType: mime, audioBitsPerSecond: 32000 } : undefined);
    } catch {
      rec.recorder = new MediaRecorder(rec.stream);
    }
    Object.assign(rec, { chunks: [], cancelled: false, startedAt: Date.now(), state: "recording" });
    rec.recorder.addEventListener("dataavailable", (event) => { if (event.data?.size) rec.chunks.push(event.data); });
    rec.recorder.addEventListener("stop", async () => {
      clearInterval(rec.timer);
      rec.stream?.getTracks().forEach((track) => track.stop());
      const seconds = (Date.now() - rec.startedAt) / 1000;
      const type = String(rec.recorder.mimeType || mime || "audio/mp4").replace(/^video\//, "audio/");
      const blob = new Blob(rec.chunks, { type });
      const cancelled = rec.cancelled;
      Object.assign(rec, { state: "idle", recorder: null, stream: null, chunks: [] });
      if (!cancelled) {
        if (seconds < 1 || blob.size < 200) toast("Vocal trop court : appuyez, parlez, puis appuyez sur Terminer.", "error");
        else msg.voice = { dataUrl: await blobToDataUrl(blob), seconds: Math.max(1, Math.round(seconds)), url: URL.createObjectURL(blob) };
      }
      if (msg.box?.isConnected) drawMessages();
    });
    rec.recorder.start(1000);
    rec.timer = setInterval(() => {
      const elapsed = (Date.now() - rec.startedAt) / 1000;
      const clockNode = document.querySelector(".tr-rec-time");
      if (clockNode) clockNode.textContent = `${clock(elapsed)} / ${clock(VOICE_MAX)}`;
      if (elapsed >= VOICE_MAX) stopRecording();
    }, 250);
    drawMessages();
  }

  function stopRecording(cancel = false) {
    if (rec.state !== "recording" || !rec.recorder) return;
    rec.cancelled = cancel;
    try { rec.recorder.stop(); } catch { /* déjà arrêté */ }
  }

  // ---------- @mentions ----------
  // Seulement les personnes qui voient le message : l'équipe partout, le ST dans « Équipe », le client dans « Client ».
  const mentionable = () => (msg.data.people || []).filter((p) => p.key !== msg.data.meKey && p.audiences.includes(msg.audience));
  const personLabel = (p) => (p.kind === "st" ? "Sous-traitant" : p.kind === "client" ? "Client" : { admin: "Direction", conducteur_travaux: "Chargé de projet", secretariat: "Secrétariat", comptabilite: "Comptabilité", direction_commerciale: "Direction commerciale" }[p.role] || "Équipe");

  function composer() {
    const parent = msg.replyTo;
    const allowed = parent ? (parent.audience === "internal" ? ["internal"] : [parent.audience, "internal"]) : ["internal", "team", "client"];
    if (!allowed.includes(msg.audience)) msg.audience = allowed[0];
    const recording = rec.state === "recording";
    const textarea = h("textarea", { rows: 1, maxlength: 4000, placeholder: `Message ${AUDIENCE[msg.audience].label.toLowerCase()}…`, "aria-label": "Message" });
    textarea.value = msg.draft;
    const suggest = h("ul", { class: "tr-mention-list", role: "listbox", hidden: true, "aria-label": "Personnes à mentionner" });
    const send = h("button", { type: "submit", class: "tr-btn primary tr-send", text: "Envoyer" });
    const mic = h("button", { type: "button", class: "tr-icon-btn tr-mic", "aria-label": "Enregistrer un vocal", title: "Message vocal", onclick: startRecording }, h("span", { "aria-hidden": "true", text: "🎤" }));
    const attachment = msg.photo || msg.gallery;
    const hasContent = () => Boolean(textarea.value.trim() || attachment || msg.voice);
    // Sans rien à envoyer, le bouton devient le micro (comme dans les messageries habituelles).
    const swap = () => { const content = hasContent(); send.hidden = !content; mic.hidden = content || !voiceSupported(); if (!content && !voiceSupported()) send.hidden = false; };

    function mentionQuery() {
      const before = textarea.value.slice(0, textarea.selectionStart ?? textarea.value.length);
      const match = before.match(/(^|\s)@([^\s@]{0,30}(?: [^\s@]{0,30})?)$/u);
      return match ? { query: match[2], start: before.length - match[2].length - 1 } : null;
    }
    function showSuggestions() {
      const found = mentionQuery();
      const list = found ? mentionable().filter((p) => fold(p.name).includes(fold(found.query)) || fold(p.name).split(/\s+/).some((part) => part.startsWith(fold(found.query)))).slice(0, 6) : [];
      if (!found || !list.length) {
        suggest.hidden = true;
        if (found && found.query === "" && !mentionable().length) toast(msg.audience === "internal" ? "Personne d'autre à mentionner dans l'équipe." : "Personne à mentionner dans ce fil.", "warn");
        return;
      }
      fill(suggest, list.map((p) => h("li", {}, h("button", {
        type: "button", role: "option",
        onmousedown: (event) => event.preventDefault(),
        onclick: () => {
          const end = textarea.selectionStart ?? textarea.value.length;
          textarea.value = `${textarea.value.slice(0, found.start)}@${p.name} ${textarea.value.slice(end)}`;
          const caret = found.start + p.name.length + 2;
          textarea.setSelectionRange(caret, caret);
          if (!msg.mentions.some((x) => x.key === p.key)) msg.mentions.push(p);
          msg.draft = textarea.value;
          suggest.hidden = true;
          drawChips();
          swap();
          grow();
          textarea.focus();
        },
      }, [h("strong", { text: p.name }), h("span", { text: personLabel(p) })]))));
      suggest.hidden = false;
    }
    const chips = h("div", { class: "tr-mention-chips" });
    function drawChips() {
      msg.mentions = msg.mentions.filter((p) => textarea.value.includes(`@${p.name}`));
      fill(chips, msg.mentions.length ? [h("span", { class: "tr-mchip-title", text: "Prévenus :" }), ...msg.mentions.map((p) => h("span", { class: `tr-mchip${p.audiences.includes(msg.audience) ? "" : " bad"}`, text: p.name }))] : null);
      chips.hidden = !msg.mentions.length;
    }

    function grow() {
      textarea.style.height = "auto";
      textarea.style.height = `${Math.min(160, textarea.scrollHeight)}px`;
    }
    textarea.addEventListener("input", () => {
      msg.draft = textarea.value;
      grow();
      showSuggestions();
      drawChips();
      swap();
    });
    textarea.addEventListener("blur", () => setTimeout(() => (suggest.hidden = true), 150));

    const form = h("form", { class: `tr-composer ${msg.audience}` }, [
      parent ? h("div", { class: "tr-composer-reply" }, [
        h("span", {}, [h("strong", { text: `Réponse à ${parent.authorId === msg.data.me ? "vous" : parent.author || "ce message"}` }), ` ${parent.body.slice(0, 80) || (parent.audio ? "Message vocal" : "Photo")}`]),
        h("button", { type: "button", class: "tr-notice-close", "aria-label": "Annuler la réponse", text: "×", onclick: () => ((msg.replyTo = null), drawMessages()) }),
      ]) : null,
      h("div", { class: "tr-seg tr-aud-seg", role: "radiogroup", "aria-label": "Qui voit ce message" }, allowed.map((key) => h("button", {
        type: "button", role: "radio", class: `tr-aud ${key}`, "aria-checked": String(key === msg.audience), text: AUDIENCE[key].label,
        onclick: () => ((msg.audience = key), drawMessages()),
      }))),
      h("p", { class: "tr-composer-who", text: AUDIENCE[msg.audience].who }),
      attachment ? h("div", { class: "tr-composer-photo" }, [
        h("span", { class: "tr-thumb", style: { backgroundImage: `url("${msg.photo ? msg.photo.dataUrl : msg.gallery.url}")` }, "aria-hidden": "true" }),
        h("span", { text: msg.photo ? "Nouvelle photo" : "Photo de la galerie" }),
        h("button", { type: "button", class: "tr-link", text: "Retirer", onclick: () => ((msg.photo = null), (msg.gallery = null), drawMessages()) }),
      ]) : null,
      msg.voice ? h("div", { class: "tr-composer-voice" }, [
        voicePlayer({ url: msg.voice.url, seconds: msg.voice.seconds }, { local: true }),
        h("span", { class: "tr-voice-ready", text: "Vocal prêt" }),
        h("button", { type: "button", class: "tr-link", text: "Retirer", onclick: () => ((msg.voice = null), drawMessages()) }),
      ]) : null,
      chips,
      suggest,
      recording
        ? h("div", { class: "tr-rec", role: "status", "aria-label": "Enregistrement en cours" }, [
            h("span", { class: "tr-rec-dot", "aria-hidden": "true" }),
            h("span", { class: "tr-rec-time", text: `${clock((Date.now() - rec.startedAt) / 1000)} / ${clock(VOICE_MAX)}` }),
            h("button", { type: "button", class: "tr-link", text: "Annuler", onclick: () => stopRecording(true) }),
            h("button", { type: "button", class: "tr-btn primary", text: "Terminer", onclick: () => stopRecording(false) }),
          ])
        : h("div", { class: "tr-composer-row" }, [
            h("label", { class: "tr-icon-btn", "aria-label": "Joindre une photo" }, [
              h("input", { type: "file", accept: "image/*", capture: "environment", class: "tr-visually-hidden", onchange: async (event) => {
                try {
                  msg.photo = await readPhoto(event.target.files[0]);
                  msg.gallery = null;
                  drawMessages();
                } catch (failure) {
                  toast(failure.message, "error");
                }
              } }),
              h("span", { "aria-hidden": "true", text: "📷" }),
            ]),
            textarea,
            mic,
            send,
          ]),
      recording ? null : h("div", { class: "tr-composer-options" }, [
        h("label", { class: "tr-check small" }, [
          h("input", { type: "checkbox", checked: msg.task, onchange: (event) => (msg.task = event.target.checked) }),
          h("span", { text: "À faire (tâche à cocher)" }),
        ]),
        h("button", { type: "button", class: "tr-link", text: "@ Mentionner", onclick: () => {
          const caret = textarea.selectionStart ?? textarea.value.length;
          const before = textarea.value.slice(0, caret);
          const insert = `${before && !/\s$/.test(before) ? " " : ""}@`;
          textarea.value = `${before}${insert}${textarea.value.slice(caret)}`;
          textarea.focus();
          textarea.setSelectionRange(caret + insert.length, caret + insert.length);
          msg.draft = textarea.value;
          showSuggestions();
          swap();
        } }),
      ]),
    ]);
    drawChips();
    swap();
    if (textarea.value) requestAnimationFrame(grow);
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      if (!hasContent()) return toast("Écrivez un message, enregistrez un vocal ou ajoutez une photo.", "error");
      const mentions = msg.mentions.filter((p) => textarea.value.includes(`@${p.name}`));
      const blocked = mentions.find((p) => !p.audiences.includes(msg.audience));
      if (blocked) return toast(`${blocked.name} ne voit pas les messages « ${AUDIENCE[msg.audience].label} » : retirez la mention ou changez l'audience.`, "error");
      send.disabled = true;
      try {
        const sent = await submit({
          kind: "message", label: `Message ${AUDIENCE[msg.audience].label.toLowerCase()} : ${textarea.value.trim().slice(0, 60) || (msg.voice ? "vocal" : "photo")}`,
          url: `/api/terrain/chantiers/${encodeURIComponent(current.project.id)}/messages`,
          body: {
            audience: msg.audience, body: textarea.value, isTask: msg.task, replyTo: msg.replyTo?.id ?? null,
            ...(mentions.length ? { mentions: mentions.map((p) => p.key) } : {}),
            ...(msg.photo ? { photo: msg.photo } : {}), ...(msg.gallery ? { photoId: msg.gallery.id } : {}),
            ...(msg.voice ? { audio: { dataUrl: msg.voice.dataUrl, seconds: msg.voice.seconds } } : {}),
          },
          meta: { photo: msg.photo?.dataUrl || msg.gallery?.url || null },
        });
        Object.assign(msg, freshDraft());
        if (!["all", msg.audience].includes(msg.filter)) msg.filter = "all";
        if (sent.queued) {
          drawMessages();
          requestAnimationFrame(() => window.scrollTo({ top: document.documentElement.scrollHeight }));
        } else {
          await loadMessages(true);
        }
      } catch (failure) {
        toast(failure.message, "error");
        send.disabled = false;
      }
    });
    return form;
  }

  // Depuis la visionneuse : commenter une photo de la galerie dans le fil.
  function commentPhoto(photo) {
    msg.projectId = current.project.id;
    Object.assign(msg, { filter: "all", replyTo: null, photo: null, voice: null, gallery: { id: photo.id, url: photo.url }, audience: photo.internal ? "internal" : msg.audience });
    location.hash = `#chantier/${encodeURIComponent(current.project.id)}/messages`;
  }

  // ---------- Visites : compte rendu (socle Archireport) ----------
  const LEVELS = [["info", "Constat"], ["todo", "À faire"], ["urgent", "Urgent"]];
  const levelLabel = (level) => (LEVELS.find(([key]) => key === level) || LEVELS[0])[1];
  const visitTitle = (v) => `Visite du ${dateFr(`${v.visitedOn}T12:00:00`)}`;
  const visitsBase = () => `#chantier/${encodeURIComponent(current.project.id)}/visites`;

  function visitsView(d) {
    const box = h("div", { class: "tr-visits" }, h("p", { class: "tr-loading", text: "Chargement des visites…" }));
    const waiting = pendingFor("visit").map((item) => h("li", {}, h("a", { class: "tr-card pending", href: `${visitsBase()}/local-${item.id}` }, [
      h("div", { class: "tr-card-top" }, [
        h("div", { class: "tr-card-names" }, [h("strong", { text: visitTitle({ visitedOn: item.meta.visitedOn }) }), h("span", { text: "Créée sans réseau" })]),
        h("span", { class: "tr-chip", text: "En attente" }),
      ]),
      h("div", { class: "tr-card-meta" }, [h("span", { text: `${pendingFor("observation", (obs) => obs.meta.visit === `local-${item.id}`).length} observation(s) en attente d'envoi` })]),
    ])));
    // Visites supprimées : repliées en bas de liste, restaurables d'un geste (rien n'est effacé).
    const removedBlock = (removed) => (removed?.length ? h("details", { class: "tr-removed" }, [
      h("summary", { text: `Visites supprimées (${removed.length})` }),
      h("ul", { class: "tr-removed-list" }, removed.map((v) => h("li", {}, [
        h("a", { href: `${visitsBase()}/${v.id}` }, [h("strong", { text: visitTitle(v) }), h("span", { text: `Supprimée le ${dateFr(v.removedAt, true)}${v.removedBy ? ` par ${v.removedBy}` : ""} · ${v.observations} observation${v.observations > 1 ? "s" : ""}` })]),
        h("button", { type: "button", class: "tr-btn ghost", text: "Restaurer", onclick: () => restoreVisit(v) }),
      ]))),
    ]) : null);
    const showVisits = ({ visits, removed }) => {
      if (waiting.length) visits = visits || [];
      if (!visits.length && waiting.length) return fill(box, h("ol", { class: "tr-visit-list" }, waiting), removedBlock(removed));
      if (!visits.length) {
        return fill(box, h("div", { class: "tr-empty-block" }, [
          h("strong", { text: "Aucune visite pour l'instant" }),
          h("p", { text: d.canWrite ? "Touchez « Visite » pour relever vos observations lot par lot, photos annotées à l'appui. Le compte rendu PDF part ensuite au client et aux ST." : "Les comptes rendus de visite apparaîtront ici." }),
        ]), removedBlock(removed));
      }
      fill(box, h("ol", { class: "tr-visit-list" }, visits.map((v) => h("li", {}, h("a", { class: "tr-card", href: `${visitsBase()}/${v.id}` }, [
        h("div", { class: "tr-card-top" }, [
          h("div", { class: "tr-card-names" }, [h("strong", { text: visitTitle(v) }), h("span", { text: [v.by, v.attendees && `Présents : ${v.attendees}`].filter(Boolean).join(" · ") })]),
          h("span", { class: `tr-chip ${v.status === "closed" ? "live" : ""}`, text: v.status === "closed" ? "PDF prêt" : "Brouillon" }),
        ]),
        h("div", { class: "tr-card-meta" }, [h("span", { text: `${v.observations} observation${v.observations > 1 ? "s" : ""}` }), v.summary ? h("span", { class: "tr-clip", text: v.summary }) : null]),
      ]))), waiting), removedBlock(removed));
    };
    api(`/api/terrain/chantiers/${encodeURIComponent(d.project.id)}/visites`).then(showVisits).catch((failure) => (
      waiting.length && failure instanceof NoNetwork ? showVisits({ visits: [] }) : fill(box, h("p", { class: "tr-empty", text: failure.message }))));
    return box;
  }

  async function newVisit() {
    try {
      const visitedOn = new Date().toLocaleDateString("sv-SE", { timeZone: "Europe/Paris" });
      const sent = await submit({ kind: "visit", label: visitTitle({ visitedOn }), url: `/api/terrain/chantiers/${encodeURIComponent(current.project.id)}/visites`, body: {}, meta: { visitedOn } });
      location.hash = `${visitsBase()}/${sent.queued ? `local-${sent.item.id}` : sent.result.id}`;
    } catch (failure) {
      toast(failure.message, "error");
    }
  }

  let visitData = null;

  async function renderVisit(projectId, visitId) {
    fill(root, h("p", { class: "tr-loading", text: "Chargement de la visite…" }));
    if (String(visitId).startsWith("local-")) {
      const localId = String(visitId).slice(6);
      const ref = await outbox.ref(localId).catch(() => null);
      if (ref) return location.replace(`#chantier/${encodeURIComponent(projectId)}/visites/${ref.value}`); // déjà envoyée
      current = await api(`/api/terrain/chantiers/${encodeURIComponent(projectId)}`);
      await refreshPending();
      const created = net.pending.find((item) => item.id === localId);
      if (!created) throw new Error("Cette visite n'est plus en attente sur ce téléphone : ouvrez la liste des visites.");
      const changes = Object.assign({}, ...net.pending.filter((item) => item.kind === "visit-patch" && item.after === localId).map((item) => item.body));
      visitData = { visit: { id: visitId, local: localId, status: "draft", visitedOn: created.meta.visitedOn, attendees: "", summary: "", ...changes }, items: [], sends: [], recipients: [], canWrite: true, emailReady: false };
      return drawVisit();
    }
    // Fiche rechargée à chaque fois : la galerie doit contenir les dernières photos.
    [current, visitData] = await Promise.all([
      api(`/api/terrain/chantiers/${encodeURIComponent(projectId)}`),
      api(`/api/terrain/chantiers/${encodeURIComponent(projectId)}/visites/${encodeURIComponent(visitId)}`),
    ]);
    drawVisit();
  }

  const visitUrl = (suffix = "") => `/api/terrain/chantiers/${encodeURIComponent(current.project.id)}/visites/${visitData.visit.id}${suffix}`;

  function drawVisit() {
    const { visit, canWrite } = visitData;
    const items = [...visitData.items, ...pendingFor("observation", (obs) => obs.meta.visit === String(visit.id)).map((obs) => ({
      id: obs.id, pending: obs.status === "error" ? `Refusée : ${obs.error}` : "En attente d'envoi", lotId: obs.meta.lotId, lotName: obs.meta.lotName, level: obs.body.level, observation: obs.body.observation, photoUrl: obs.meta.photo, at: obs.createdAt,
    }))];
    const draft = visit.status === "draft";
    const removed = Boolean(visit.removedAt);
    const editable = draft && canWrite && !removed;
    document.title = `${visitTitle(visit)} · ${current.project.name}`;
    const save = async (patch) => {
      try {
        const local = visitData.visit.local;
        const sent = await submit({
          kind: "visit-patch", label: `${visitTitle(visitData.visit)} · modification`, method: "PATCH",
          url: local ? `/api/terrain/chantiers/${encodeURIComponent(current.project.id)}/visites/{{ref}}` : visitUrl(), body: patch, after: local || null,
        });
        if (sent.queued) Object.assign(visitData.visit, patch);
        else (visitData.visit = sent.result), toast("Enregistré.");
      } catch (failure) {
        toast(failure.message, "error");
      }
    };
    const date = h("input", { type: "date", value: visit.visitedOn, disabled: !editable, onchange: (event) => event.target.value && save({ visitedOn: event.target.value }).then(drawVisit) });
    const attendees = h("input", { type: "text", maxlength: 300, value: visit.attendees, placeholder: "Client, ST présents…", disabled: !editable, onchange: (event) => save({ attendees: event.target.value }) });
    const summary = h("textarea", { rows: 3, maxlength: 4000, placeholder: "Synthèse : ce qui avance, ce qui bloque, la suite.", disabled: !editable, onchange: (event) => save({ summary: event.target.value }) });
    summary.value = visit.summary;

    // Observations regroupées par lot, dans l'ordre du chantier ; « Général » à la fin.
    const order = new Map(current.lots.map((lot, index) => [lot.id, index]));
    const groups = new Map();
    for (const item of items) {
      const key = item.lotId || "";
      if (!groups.has(key)) groups.set(key, { title: item.lotName || "Général", rank: item.lotId ? order.get(item.lotId) ?? 998 : 999, items: [] });
      groups.get(key).items.push(item);
    }
    let number = 0;
    const observations = [...groups.values()].sort((a, b) => a.rank - b.rank).map((group) => h("section", { class: "tr-obs-group" }, [
      h("h2", { class: "tr-section-title", text: group.title }),
      h("ol", { class: "tr-obs-list" }, group.items.map((item) => {
        number += 1;
        return h("li", { class: `tr-obs ${item.level}` }, [
          item.photoUrl
            ? h("button", { type: "button", class: "tr-obs-photo", style: { backgroundImage: `url("${item.photoUrl}")` }, "aria-label": "Voir la photo", onclick: () => viewer({ url: item.photoUrl, caption: item.observation, lotName: item.lotName, at: item.at }) }, item.annotated ? h("span", { class: "tr-tile-tag", text: "Annotée" }) : null)
            : null,
          h("div", { class: "tr-obs-body" }, [
            h("p", { class: "tr-obs-meta" }, [h("strong", { text: `N° ${number}` }), h("span", { class: `tr-level ${item.level}`, text: levelLabel(item.level) }), item.pending ? h("span", { class: "tr-level pending", text: item.pending }) : null]),
            item.room ? h("p", { class: "tr-obs-room", text: item.room }) : null,
        h("p", { class: "tr-obs-text", text: item.observation }),
            editable && !item.pending ? h("button", { type: "button", class: "tr-link", text: "Retirer", onclick: () => removeObservation(item) }) : null,
          ]),
        ]);
      })),
    ]));

    fill(root,
      h("header", { class: "tr-head" }, [
        h("a", { class: "tr-back", href: visitsBase() }, `‹ ${current.project.name}`),
        h("div", { class: "tr-head-main" }, [
          h("div", { class: "tr-head-names" }, [
            h("h1", { class: "tr-title small", text: visitTitle(visit) }),
            h("p", { class: "tr-hero-sub", text: draft ? `${items.length} observation${items.length > 1 ? "s" : ""}${visit.by ? ` · ${visit.by}` : ""}` : `Clôturée le ${dateFr(visit.closedAt, true)}${visit.closedBy ? ` par ${visit.closedBy}` : ""}` }),
          ]),
          h("span", { class: `tr-chip ${removed ? "removed" : draft ? "" : "live"}`, text: removed ? "Supprimée" : draft ? "Brouillon" : "PDF prêt" }),
        ]),
      ]),
      removed ? h("section", { class: "tr-notice tr-visit-removed" }, [
        h("strong", { text: "Visite supprimée" }),
        h("p", { text: `Supprimée le ${dateFr(visit.removedAt, true)}${visit.removedBy ? ` par ${visit.removedBy}` : ""}. Rien n'a été effacé : elle n'apparaît simplement plus dans la liste, sur les plans ni dans l'espace client.` }),
        canWrite ? h("button", { type: "button", class: "tr-btn primary", text: "Restaurer la visite", onclick: () => restoreVisit(visit) }) : null,
      ]) : null,
      !draft && !removed ? closedBlock() : null,
      editable ? h("section", { class: "tr-visit-form" }, [
        h("label", { class: "tr-field" }, [h("span", { text: "Date de la visite" }), date]),
        h("label", { class: "tr-field" }, [h("span", { text: "Présents" }), attendees]),
        h("label", { class: "tr-field" }, [h("span", { text: "Synthèse" }), summary]),
      ]) : visit.attendees || visit.summary ? h("section", { class: "tr-visit-form readonly" }, [
        visit.attendees ? h("div", { class: "tr-field" }, [h("span", { text: "Présents" }), h("p", { text: visit.attendees })]) : null,
        visit.summary ? h("div", { class: "tr-field" }, [h("span", { text: "Synthèse" }), h("p", { text: visit.summary })]) : null,
      ]) : null,
      items.length ? observations : h("div", { class: "tr-empty-block" }, [
        h("strong", { text: "Aucune observation" }),
        h("p", { text: editable ? "Touchez « Observation » : choisissez le lot, décrivez, ajoutez la photo et annotez-la." : "Aucune observation relevée." }),
      ]),
      editable && visit.local ? h("div", { class: "tr-visit-close" }, [
        h("p", { class: "tr-field-hint", text: "Visite créée sans réseau : elle part avec ses observations dès que le réseau revient. La clôture et le PDF se font ensuite." }),
      ]) : editable ? h("div", { class: "tr-visit-close" }, [
        h("button", { type: "button", class: "tr-btn primary wide", text: "Clôturer et créer le PDF", onclick: closeSheet }),
        h("p", { class: "tr-field-hint", text: "Le compte rendu est alors figé : plus d'ajout ni de modification." }),
      ]) : null,
      canWrite && !removed && !visit.local ? h("div", { class: "tr-visit-delete" }, [
        h("button", { type: "button", class: "tr-link danger", text: "Supprimer cette visite", onclick: () => removeVisit(visit) }),
      ]) : null,
      editable ? h("button", { class: "tr-fab", type: "button", "aria-label": "Ajouter une observation", onclick: observationSheet }, [h("span", { "aria-hidden": "true", text: "+" }), "Observation"]) : null,
    );
  }

  async function removeVisit(visit) {
    const closed = visit.status === "closed";
    const message = closed
      ? `Supprimer la ${visitTitle(visit).toLowerCase()} ? Son compte rendu ne sera plus visible dans l'espace client. Rien n'est effacé : vous pourrez la restaurer depuis la liste des visites.`
      : `Supprimer la ${visitTitle(visit).toLowerCase()} ? Rien n'est effacé : vous pourrez la restaurer depuis la liste des visites.`;
    if (!window.confirm(message)) return;
    try {
      await api(`/api/terrain/chantiers/${encodeURIComponent(current.project.id)}/visites/${visit.id}/supprimer`, { method: "POST", body: {} });
      toast("Visite supprimée. Elle reste restaurable en bas de la liste.");
      location.hash = visitsBase();
    } catch (failure) {
      toast(failure.message, "error");
    }
  }

  async function restoreVisit(visit) {
    try {
      await api(`/api/terrain/chantiers/${encodeURIComponent(current.project.id)}/visites/${visit.id}/restaurer`, { method: "POST", body: {} });
      toast("Visite restaurée.");
      route({ keepScroll: true }); // reste sur la page affichée (liste ou visite)
    } catch (failure) {
      toast(failure.message, "error");
    }
  }

  function closedBlock() {
    const { visit, sends, canWrite, emailReady } = visitData;
    return h("section", { class: "tr-notice tr-visit-done" }, [
      h("strong", { text: "Compte rendu prêt" }),
      h("div", { class: "tr-plan-actions" }, [
        h("a", { class: "tr-btn ghost", href: visit.pdfUrl, target: "_blank", rel: "noopener", text: "Ouvrir le PDF" }),
        canWrite ? h("button", { type: "button", class: "tr-btn primary", text: "Envoyer par e-mail", onclick: sendSheet, disabled: !emailReady }) : null,
      ]),
      canWrite && !emailReady ? h("p", { class: "warn", text: "Envoi par e-mail pas encore activé (clé Brevo) : ouvrez le PDF et partagez-le depuis le téléphone." }) : null,
      sends.length ? h("ul", { class: "tr-sends" }, sends.map((send) => h("li", { class: send.status === "failed" ? "warn" : "" }, `${send.recipientName || send.recipient} · ${{ sent: "envoyé", simulated: "simulé (test)", failed: "échec" }[send.status] || send.status} · ${dateFr(send.createdAt, true)}`))) : null,
    ]);
  }

  async function removeObservation(item) {
    if (!window.confirm("Retirer cette observation du compte rendu ? Elle reste gardée dans l'historique.")) return;
    try {
      await api(visitUrl(`/observations/${item.id}/retirer`), { method: "POST", body: {} });
      await renderVisit(current.project.id, visitData.visit.id);
      toast("Observation retirée.");
    } catch (failure) {
      toast(failure.message, "error");
    }
  }

  function closeSheet() {
    if (pendingFor("observation", (obs) => obs.meta.visit === String(visitData.visit.id)).length) return toast("Des observations attendent encore le réseau : clôturez une fois qu'elles sont envoyées.", "error");
    const count = visitData.items.length;
    sheet({
      title: "Clôturer la visite",
      intro: `${count} observation${count > 1 ? "s" : ""}. Le PDF est créé et la visite est figée : plus d'ajout ni de modification. Vous pourrez ensuite l'envoyer au client et aux ST.`,
      body: [],
      submitLabel: "Créer le PDF",
      onSubmit: async () => {
        await api(visitUrl("/cloture"), { method: "POST", body: {} });
        toast("Compte rendu créé.");
        await renderVisit(current.project.id, visitData.visit.id);
      },
    });
  }

  function sendSheet() {
    const rows = visitData.recipients.map((recipient) => ({ recipient, box: h("input", { type: "checkbox", checked: true }) }));
    const extra = h("input", { type: "email", placeholder: "autre@adresse.fr", autocomplete: "email" });
    sheet({
      title: "Envoyer le compte rendu",
      intro: "Le PDF part en pièce jointe, avec un message court.",
      body: [
        rows.length ? rows.map(({ recipient, box }) => h("label", { class: "tr-check" }, [box, h("span", {}, [h("strong", { text: recipient.name || recipient.email }), ` · ${recipient.role}`, h("br"), h("small", { text: recipient.email })])]))
          : h("p", { class: "tr-field-hint", text: "Aucune adresse connue pour le client ni les ST de ces lots : saisissez-en une." }),
        h("label", { class: "tr-field" }, [h("span", { text: "Autre destinataire" }), extra]),
      ],
      submitLabel: "Envoyer",
      onSubmit: async () => {
        const recipients = rows.filter(({ box }) => box.checked).map(({ recipient }) => ({ email: recipient.email, name: recipient.name }));
        if (extra.value.trim()) recipients.push({ email: extra.value.trim() });
        if (!recipients.length) throw new Error("Choisissez au moins un destinataire.");
        const { results } = await api(visitUrl("/envoi"), { method: "POST", body: { recipients } });
        const failed = results.filter((result) => !result.ok);
        toast(failed.length ? `${failed.length} envoi(s) en échec : ${failed.map((result) => result.email).join(", ")}` : `Compte rendu envoyé à ${results.length} destinataire${results.length > 1 ? "s" : ""}.`, failed.length ? "error" : "ok");
        await renderVisit(current.project.id, visitData.visit.id);
      },
    });
  }

  // Ajout d'une observation : lot, niveau, texte, photo (nouvelle ou de la galerie) annotable.
  function observationSheet() {
    let chosen = null; // { source: "new", photo } | { source: "gallery", id, url }
    let annotated = null; // { dataUrl, annotations }
    const lot = h("select", {}, [h("option", { value: "", text: "Tout le chantier" }), ...current.lots.map((item) => h("option", { value: item.id, text: item.subcontractor ? `${item.name} · ${item.subcontractor}` : item.name }))]);
    let level = "info";
    const seg = h("div", { class: "tr-seg", role: "radiogroup", "aria-label": "Niveau" }, LEVELS.map(([key, label]) => h("button", {
      type: "button", role: "radio", class: `tr-level ${key}`, "aria-checked": String(key === level), text: label,
      onclick: (event) => { level = key; seg.querySelectorAll("button").forEach((button) => button.setAttribute("aria-checked", String(button === event.currentTarget))); },
    })));
    const observation = h("textarea", { rows: 3, maxlength: 2000, required: true, placeholder: "Ce que vous constatez, ce qu'il faut faire…" });
    const preview = h("div", { class: "tr-obs-preview" });
    const drawPreview = () => {
      const url = annotated?.dataUrl || (chosen?.source === "new" ? chosen.photo.dataUrl : chosen?.url);
      fill(preview, url ? [
        h("span", { class: "tr-obs-preview-img", style: { backgroundImage: `url("${url}")` }, "aria-hidden": "true" }),
        h("span", { class: "tr-obs-preview-actions" }, [
          h("button", { type: "button", class: "tr-btn primary", text: annotated ? "Refaire l'annotation" : "Annoter", onclick: () => annotate(chosen?.source === "new" ? chosen.photo.dataUrl : chosen.url, (result) => ((annotated = result), drawPreview())) }),
          h("button", { type: "button", class: "tr-btn ghost", text: "Changer", onclick: () => ((chosen = null), (annotated = null), drawPreview()) }),
        ]),
      ] : [
        h("label", { class: "tr-btn ghost" }, [h("input", { type: "file", accept: "image/*", capture: "environment", class: "tr-visually-hidden", onchange: async (event) => {
          try {
            chosen = { source: "new", photo: await readPhoto(event.target.files[0]) };
            annotated = null;
            drawPreview();
          } catch (failure) {
            toast(failure.message, "error");
          }
        } }), "Prendre une photo"]),
        gallery.length ? h("button", { type: "button", class: "tr-btn ghost", text: `Galerie (${gallery.length})`, onclick: () => pickGallery((photo) => ((chosen = { source: "gallery", id: photo.id, url: photo.url }), (annotated = null), drawPreview())) }) : null,
      ]);
    };
    const gallery = current.photos.filter((photo) => !photo.internal);
    drawPreview();
    const place = placeField();
    sheet({
      title: "Nouvelle observation",
      intro: visitTitle(visitData.visit),
      body: [
        h("label", { class: "tr-field" }, [h("span", { text: "Lot concerné" }), lot]),
        h("div", { class: "tr-field" }, [h("span", { text: "Niveau" }), seg]),
        h("label", { class: "tr-field" }, [h("span", { text: "Observation" }), observation]),
        h("div", { class: "tr-field" }, [h("span", { text: "Photo (facultative)" }), preview]),
        place.node,
      ],
      submitLabel: "Ajouter",
      onSubmit: async () => {
        if (!observation.value.trim()) throw new Error("Décrivez l'observation.");
        const local = visitData.visit.local;
        const sent = await submit({
          kind: "observation", label: `Observation · ${observation.value.trim().slice(0, 60)}`,
          url: local ? `/api/terrain/chantiers/${encodeURIComponent(current.project.id)}/visites/{{ref}}/observations` : visitUrl("/observations"),
          after: local || null,
          body: {
            lotId: lot.value || null, level, observation: observation.value, ...place.payload(),
            ...(chosen?.source === "new" ? { photo: chosen.photo } : {}),
            ...(chosen?.source === "gallery" ? { photoId: chosen.id } : {}),
            ...(annotated ? { annotated: { name: "annotation.jpg", type: "image/jpeg", dataUrl: annotated.dataUrl }, annotations: annotated.annotations } : {}),
          },
          meta: { visit: String(visitData.visit.id), lotId: lot.value || null, lotName: current.lots.find((item) => item.id === lot.value)?.name || "", photo: annotated?.dataUrl || (chosen?.source === "new" ? chosen.photo.dataUrl : chosen?.url) || null },
        });
        if (sent.queued) return drawVisit();
        toast("Observation ajoutée.");
        await renderVisit(current.project.id, visitData.visit.id);
      },
    });
  }

  function pickGallery(onPick) {
    const close = () => (box.remove(), document.removeEventListener("keydown", onKey));
    const onKey = (event) => event.key === "Escape" && close();
    const box = h("div", { class: "tr-viewer tr-picker", role: "dialog", "aria-modal": "true", "aria-label": "Choisir une photo" }, [
      h("div", { class: "tr-picker-bar" }, [h("strong", { text: "Choisir une photo" }), h("button", { type: "button", class: "tr-btn ghost", text: "Fermer", onclick: close })]),
      h("div", { class: "tr-grid" }, current.photos.filter((photo) => !photo.internal).map((photo) => h("button", {
        type: "button", class: "tr-tile", style: { backgroundImage: `url("${photo.url}")` }, "aria-label": [photo.lotName, photo.caption, dateFr(photo.at, true)].filter(Boolean).join(" · ") || "Photo",
        onclick: () => (close(), onPick(photo)),
      }))),
    ]);
    document.body.append(box);
    document.addEventListener("keydown", onKey);
  }

  // ---------- Annotation (flèche, cercle, texte) ----------
  // Les formes sont gardées en coordonnées 0 à 1 ; l'image aplatie (JPEG) est envoyée à part :
  // la photo d'origine n'est jamais modifiée.
  const COLORS = [["#ff3b30", "Rouge"], ["#ffcc00", "Jaune"], ["#ffffff", "Blanc"]];
  function annotate(source, onDone) {
    const image = new Image();
    image.onload = () => openEditor(image, onDone);
    image.onerror = () => toast("Photo illisible pour l'annotation.", "error");
    image.src = source;
  }

  function openEditor(image, onDone) {
    const scale = Math.min(1, MAX_SIDE / Math.max(image.naturalWidth, image.naturalHeight));
    const canvas = h("canvas", { class: "tr-annot-canvas", width: Math.round(image.naturalWidth * scale), height: Math.round(image.naturalHeight * scale), "aria-label": "Photo à annoter" });
    const ctx = canvas.getContext("2d");
    const shapes = [];
    let tool = "arrow";
    let color = COLORS[0][0];
    let draft = null;
    const W = canvas.width;
    const H = canvas.height;
    const line = Math.max(5, Math.round(Math.max(W, H) / 110));

    function drawShape(shape) {
      const [x1, y1, x2, y2] = [shape.x1 * W, shape.y1 * H, shape.x2 * W, shape.y2 * H];
      ctx.save();
      ctx.lineCap = "round";
      ctx.lineJoin = "round";
      if (shape.type === "text") {
        const size = Math.round(Math.max(W, H) / 16);
        ctx.font = `800 ${size}px -apple-system, "Segoe UI", sans-serif`;
        const width = ctx.measureText(shape.text).width;
        const pad = size * 0.3;
        ctx.fillStyle = "rgba(16, 17, 22, 0.78)";
        ctx.beginPath();
        ctx.roundRect(x1 - pad, y1 - size * 0.95 - pad * 0.5, width + pad * 2, size * 1.2 + pad, size * 0.25);
        ctx.fill();
        ctx.fillStyle = shape.color;
        ctx.fillText(shape.text, x1, y1);
      } else {
        // Liseré sombre sous le trait : lisible sur fond clair comme sur fond sombre.
        for (const [stroke, width] of [["rgba(0,0,0,0.45)", line + 4], [shape.color, line]]) {
          ctx.strokeStyle = stroke;
          ctx.lineWidth = width;
          ctx.beginPath();
          if (shape.type === "circle") {
            ctx.ellipse((x1 + x2) / 2, (y1 + y2) / 2, Math.max(4, Math.abs(x2 - x1) / 2), Math.max(4, Math.abs(y2 - y1) / 2), 0, 0, Math.PI * 2);
          } else {
            const angle = Math.atan2(y2 - y1, x2 - x1);
            const head = line * 4.2;
            ctx.moveTo(x1, y1);
            ctx.lineTo(x2, y2);
            ctx.moveTo(x2 - head * Math.cos(angle - 0.45), y2 - head * Math.sin(angle - 0.45));
            ctx.lineTo(x2, y2);
            ctx.lineTo(x2 - head * Math.cos(angle + 0.45), y2 - head * Math.sin(angle + 0.45));
          }
          ctx.stroke();
        }
      }
      ctx.restore();
    }
    function redraw() {
      ctx.drawImage(image, 0, 0, W, H);
      shapes.forEach(drawShape);
      if (draft) drawShape(draft);
      undo.disabled = !shapes.length;
    }
    const point = (event) => {
      const rect = canvas.getBoundingClientRect();
      return [Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width)), Math.max(0, Math.min(1, (event.clientY - rect.top) / rect.height))];
    };
    canvas.addEventListener("pointerdown", (event) => {
      const [x, y] = point(event);
      if (tool === "text") return askText(x, y);
      canvas.setPointerCapture(event.pointerId);
      draft = { type: tool, color, x1: x, y1: y, x2: x, y2: y };
    });
    canvas.addEventListener("pointermove", (event) => {
      if (!draft) return;
      [draft.x2, draft.y2] = point(event);
      redraw();
    });
    const finish = () => {
      if (!draft) return;
      if (Math.hypot((draft.x2 - draft.x1) * W, (draft.y2 - draft.y1) * H) > line * 3) shapes.push(draft);
      draft = null;
      redraw();
    };
    canvas.addEventListener("pointerup", finish);
    canvas.addEventListener("pointercancel", () => ((draft = null), redraw()));

    const textInput = h("input", { type: "text", maxlength: 120, placeholder: "Texte à poser sur la photo" });
    const textBar = h("form", { class: "tr-annot-text", hidden: true }, [textInput, h("button", { type: "submit", class: "tr-btn primary", text: "Poser" })]);
    let textAt = null;
    function askText(x, y) {
      textAt = [x, y];
      textBar.hidden = false;
      textInput.value = "";
      textInput.focus();
    }
    textBar.addEventListener("submit", (event) => {
      event.preventDefault();
      if (textInput.value.trim() && textAt) shapes.push({ type: "text", color, text: textInput.value.trim(), x1: textAt[0], y1: textAt[1], x2: textAt[0], y2: textAt[1] });
      textBar.hidden = true;
      textAt = null;
      redraw();
    });

    const toolButtons = [["arrow", "Flèche"], ["circle", "Cercle"], ["text", "Texte"]].map(([key, label]) => h("button", {
      type: "button", class: "tr-annot-tool", "aria-pressed": String(key === tool), text: label,
      onclick: (event) => { tool = key; toolButtons.forEach((button) => button.setAttribute("aria-pressed", String(button === event.currentTarget))); textBar.hidden = true; },
    }));
    const colorButtons = COLORS.map(([value, label]) => h("button", {
      type: "button", class: "tr-annot-color", style: { "--c": value }, "aria-label": label, "aria-pressed": String(value === color),
      onclick: (event) => { color = value; colorButtons.forEach((button) => button.setAttribute("aria-pressed", String(button === event.currentTarget))); },
    }));
    const undo = h("button", { type: "button", class: "tr-annot-tool", text: "Défaire", onclick: () => (shapes.pop(), redraw()) });
    const close = () => (box.remove(), document.removeEventListener("keydown", onKey));
    const onKey = (event) => event.key === "Escape" && !document.activeElement?.closest?.(".tr-annot-text") && close();
    const box = h("div", { class: "tr-annot", role: "dialog", "aria-modal": "true", "aria-label": "Annoter la photo" }, [
      h("div", { class: "tr-annot-bar" }, [
        h("button", { type: "button", class: "tr-btn ghost", text: "Annuler", onclick: close }),
        h("strong", { text: "Annoter" }),
        h("button", { type: "button", class: "tr-btn primary", text: "Valider", onclick: () => {
          if (!shapes.length) return toast("Dessinez au moins une flèche, un cercle ou un texte.", "error");
          redraw();
          onDone({ dataUrl: canvas.toDataURL("image/jpeg", 0.86), annotations: shapes.map((shape) => ({ ...shape })) });
          close();
        } }),
      ]),
      h("div", { class: "tr-annot-stage" }, canvas),
      textBar,
      h("div", { class: "tr-annot-tools" }, [h("div", { class: "tr-annot-group" }, toolButtons), h("div", { class: "tr-annot-group" }, colorButtons), undo]),
      h("p", { class: "tr-annot-hint", text: "Glissez pour tracer une flèche ou un cercle · touchez pour poser un texte" }),
    ]);
    document.body.append(box);
    document.addEventListener("keydown", onKey);
    redraw();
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
        h("span", { text: [photo.room || null, photo.lotName && photo.caption ? photo.lotName : null, photo.by, dateFr(photo.at, true), photo.internal ? "interne" : null].filter(Boolean).join(" · ") }),
        photo.note ? h("span", { text: photo.note }) : null,
        photo.id && current?.project ? h("button", { type: "button", class: "tr-btn primary tr-viewer-action", text: "Commenter dans le fil", onclick: () => (close(), commentPhoto(photo)) }) : null,
        photo.id && current?.project && current.canWrite && current.project.coverPhotoId !== photo.id
          ? h("button", { type: "button", class: "tr-btn ghost tr-viewer-action", text: "Mettre en couverture du chantier", onclick: () => (close(), setCover(photo.id)) })
          : null,
      ]),
    ]);
    document.body.append(box);
    document.addEventListener("keydown", onKey);
    box.querySelector(".tr-viewer-close").focus();
  }

  // ---------- Plans du logement (socle Archireport) ----------
  // Un plan par niveau, toujours avec son origine (architecte, client, relevé…). Un plan PDF est lu sur le
  // téléphone (pdf.js, chargé seulement à ce moment) : la page choisie devient l'image de travail, le PDF
  // d'origine est gardé tel quel. Observations, réserves et désordres y sont placés au doigt, avec une loupe
  // de visée et le zoom à deux doigts ; ils sont numérotés par plan et repris dans le compte rendu et le PV.
  let planData = null; // { projectId, plans, canWrite, sources }
  let floorBox = null;
  let floorFilter = "all";
  const plansUrl = (suffix = "") => `/api/terrain/chantiers/${encodeURIComponent(current.project.id)}/plans${suffix}`;
  const PIN_KINDS = { observation: "Observation", reserve: "Réserve", defect: "Désordre" };
  const PLAN_SOURCES = { architecte: "Plan d'architecte", client: "Plan fourni par le client", releve: "Relevé de l'entreprise", visuary: "Visuary", autre: "Autre origine" };
  const PLAN_FILTERS = [
    ["all", "Tout", () => true],
    ["open", "À traiter", (pin) => pin.open],
    ["reserve", "Réserves", (pin) => pin.kind === "reserve"],
    ["defect", "Désordres", (pin) => pin.kind === "defect"],
    ["observation", "Observations", (pin) => pin.kind === "observation"],
  ];
  const todayIso = () => new Date().toLocaleDateString("sv-SE", { timeZone: "Europe/Paris" });

  async function loadPlans(force = false) {
    if (!force && planData && planData.projectId === current.project.id) return planData;
    const data = await api(plansUrl());
    planData = { projectId: current.project.id, ...data };
    return planData;
  }

  // Couleur d'un point : rouge = urgent ou en retard, orange = à faire, bleu = levée déclarée (à valider),
  // vert = levée, gris = constat ou hors garantie.
  function pinTone(pin) {
    if (pin.kind === "observation") return pin.level === "urgent" ? "urgent" : pin.level === "todo" ? "todo" : "info";
    if (pin.status === "lifted") return "done";
    if (pin.status === "declared") return "declared";
    if (pin.status === "refused") return "info";
    if (pin.status === "reported") return "urgent";
    return pin.dueOn && pin.dueOn < todayIso() ? "urgent" : "todo";
  }
  function pinState(pin) {
    if (pin.kind === "observation") return pin.state;
    if (pin.status === "open" && pin.dueOn) return `${pin.dueOn < todayIso() ? "En retard · " : ""}à lever avant le ${dateFr(`${pin.dueOn}T12:00:00`)}`;
    return pin.state;
  }
  const pinLabel = (pin) => `${pin.number} · ${PIN_KINDS[pin.kind]}${pin.room ? ` · ${pin.room}` : ""} · ${pin.label}`;

  function pinNode(pin, { onTap = null, selected = false, ghost = false } = {}) {
    return h(onTap ? "button" : "span", {
      type: onTap ? "button" : null,
      class: `tr-pin ${pin.kind || ""} ${pinTone(pin)}${selected ? " selected" : ""}${ghost ? " ghost" : ""}`,
      style: { left: `${pin.x * 100}%`, top: `${pin.y * 100}%` },
      "data-pin": `${pin.kind}:${pin.id}`,
      "aria-label": onTap ? pinLabel(pin) : null,
      "aria-hidden": onTap ? null : "true",
      onclick: onTap ? (event) => (event.stopPropagation(), onTap(pin, event)) : null,
    }, String(pin.number ?? ""));
  }

  // ----- Plan zoomable : deux doigts pour zoomer et déplacer, double appui pour agrandir, molette à la souris.
  // Mode « place » : un doigt posé vise (loupe au-dessus du doigt), le point est fixé au lever du doigt.
  function zoomStage({ url, alt, pins = [], mode = "view", point = null, selectedKey = null, onPinTap = null, onPoint = null }) {
    let scale = 1; let tx = 0; let ty = 0; let baseW = 0; let baseH = 0; let ratio = 1;
    let pending = null; // zoom demandé avant le chargement de l'image
    let aim = point;
    const pointers = new Map();
    let gesture = null;
    let lastTap = 0;
    const image = h("img", { src: url, alt, draggable: "false" });
    const marker = h("span", { class: "tr-pin new", "aria-hidden": "true", hidden: !aim });
    const layer = h("div", { class: "tr-zoom-pins" }, [
      ...pins.map((pin) => pinNode(pin, { onTap: mode === "view" && onPinTap ? (tapped, event) => event.detail === 0 && onPinTap(tapped) : null, selected: `${pin.kind}:${pin.id}` === selectedKey, ghost: mode === "place" })),
      marker,
    ]);
    const content = h("div", { class: "tr-zoom-content" }, [image, layer]);
    const loupe = h("div", { class: "tr-loupe", "aria-hidden": "true", hidden: true });
    const zoomBy = (factor) => {
      const rect = viewport.getBoundingClientRect();
      zoomAt(rect.width / 2, rect.height / 2, scale * factor);
    };
    const controls = h("div", { class: "tr-zoom-controls" }, [
      h("button", { type: "button", "aria-label": "Zoomer", text: "+", onclick: () => zoomBy(1.8) }),
      h("button", { type: "button", "aria-label": "Dézoomer", text: "−", onclick: () => zoomBy(1 / 1.8) }),
      h("button", { type: "button", "aria-label": "Plan entier", class: "fit", onclick: () => fit() }, h("span", { "aria-hidden": "true" })),
    ]);
    const viewport = h("div", { class: `tr-zoom ${mode}` }, [content, loupe, controls]);

    const apply = () => {
      const maxX = Math.max(0, baseW * scale - viewport.clientWidth);
      const maxY = Math.max(0, baseH * scale - viewport.clientHeight);
      const offX = (viewport.clientWidth - baseW * scale) / 2;
      const offY = (viewport.clientHeight - baseH * scale) / 2;
      tx = maxX ? Math.min(0, Math.max(-maxX, tx)) : offX;
      ty = maxY ? Math.min(0, Math.max(-maxY, ty)) : offY;
      content.style.width = `${baseW}px`;
      content.style.height = `${baseH}px`;
      content.style.transform = `translate(${tx}px, ${ty}px) scale(${scale})`;
      content.style.setProperty("--inv", String(1 / scale));
    };
    function zoomAt(cx, cy, next) {
      const target = Math.min(10, Math.max(1, next));
      const px = (cx - tx) / scale;
      const py = (cy - ty) / scale;
      scale = target;
      tx = cx - px * scale;
      ty = cy - py * scale;
      apply();
    }
    function fit() {
      ratio = image.naturalWidth && image.naturalHeight ? image.naturalWidth / image.naturalHeight : 1.4;
      const vw = viewport.clientWidth;
      const vh = viewport.clientHeight || vw / ratio;
      baseW = Math.min(vw, vh * ratio);
      baseH = baseW / ratio;
      scale = 1; tx = 0; ty = 0;
      apply();
    }
    function focus(x, y, level = 3.2) {
      if (!image.naturalWidth || !viewport.clientWidth) return void (pending = [x, y, level]);
      if (!baseW) fit();
      scale = level;
      tx = viewport.clientWidth / 2 - x * baseW * scale;
      ty = viewport.clientHeight / 2 - y * baseH * scale;
      apply();
    }
    const toPlan = (clientX, clientY) => {
      const rect = viewport.getBoundingClientRect();
      return { x: (clientX - rect.left - tx) / (baseW * scale), y: (clientY - rect.top - ty) / (baseH * scale), vx: clientX - rect.left, vy: clientY - rect.top };
    };
    const showMarker = (value) => {
      marker.hidden = !value;
      if (value) Object.assign(marker.style, { left: `${value.x * 100}%`, top: `${value.y * 100}%` });
    };
    function drawLoupe(at) {
      const size = 136;
      const magnify = 2.6;
      const w = baseW * scale * magnify;
      const hgt = baseH * scale * magnify;
      loupe.hidden = false;
      loupe.style.backgroundImage = `url("${url}")`;
      loupe.style.backgroundSize = `${w}px ${hgt}px`;
      loupe.style.backgroundPosition = `${size / 2 - at.x * w}px ${size / 2 - at.y * hgt}px`;
      const above = at.vy - size - 56;
      loupe.style.left = `${Math.min(viewport.clientWidth - size - 6, Math.max(6, at.vx - size / 2))}px`;
      loupe.style.top = `${above >= 6 ? above : at.vy + 56}px`;
    }
    const clamp01 = (value) => Math.min(1, Math.max(0, value));

    viewport.addEventListener("pointerdown", (event) => {
      if (event.target.closest(".tr-zoom-controls")) return;
      viewport.setPointerCapture?.(event.pointerId);
      pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
      if (pointers.size === 2) {
        const [a, b] = [...pointers.values()];
        const rect = viewport.getBoundingClientRect();
        gesture = { type: "pinch", distance: Math.hypot(a.x - b.x, a.y - b.y) || 1, scale, mid: { x: (a.x + b.x) / 2 - rect.left, y: (a.y + b.y) / 2 - rect.top }, tx, ty };
        loupe.hidden = true;
        showMarker(aim);
        return;
      }
      if (pointers.size > 2) return;
      const start = { x: event.clientX, y: event.clientY, at: Date.now(), tx, ty, target: event.target };
      if (mode === "place" && event.pointerType !== "mouse") {
        gesture = { type: "aim", ...start };
        const at = toPlan(event.clientX, event.clientY);
        if (at.x >= 0 && at.x <= 1 && at.y >= 0 && at.y <= 1) (showMarker({ x: at.x, y: at.y }), drawLoupe(at));
      } else {
        gesture = { type: "pan", ...start };
      }
    });
    viewport.addEventListener("pointermove", (event) => {
      if (!pointers.has(event.pointerId)) {
        if (mode === "place" && event.pointerType === "mouse" && !pointers.size) {
          const at = toPlan(event.clientX, event.clientY);
          if (at.x >= 0 && at.x <= 1 && at.y >= 0 && at.y <= 1) drawLoupe(at);
          else loupe.hidden = true;
        }
        return;
      }
      pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
      if (gesture?.type === "pinch" && pointers.size >= 2) {
        const [a, b] = [...pointers.values()];
        const rect = viewport.getBoundingClientRect();
        const mid = { x: (a.x + b.x) / 2 - rect.left, y: (a.y + b.y) / 2 - rect.top };
        const next = Math.min(10, Math.max(1, gesture.scale * (Math.hypot(a.x - b.x, a.y - b.y) / gesture.distance)));
        const px = (gesture.mid.x - gesture.tx) / gesture.scale;
        const py = (gesture.mid.y - gesture.ty) / gesture.scale;
        scale = next;
        tx = mid.x - px * scale;
        ty = mid.y - py * scale;
        apply();
      } else if (gesture?.type === "aim") {
        const at = toPlan(event.clientX, event.clientY);
        const clamped = { ...at, x: clamp01(at.x), y: clamp01(at.y) };
        showMarker(clamped);
        drawLoupe(clamped);
      } else if (gesture?.type === "pan") {
        tx = gesture.tx + (event.clientX - gesture.x);
        ty = gesture.ty + (event.clientY - gesture.y);
        apply();
      }
    });
    const release = (event) => {
      if (!pointers.has(event.pointerId)) return;
      pointers.delete(event.pointerId);
      if (gesture?.type === "pinch") {
        if (!pointers.size) gesture = null;
        return;
      }
      const ended = gesture;
      gesture = null;
      loupe.hidden = mode !== "place" || event.pointerType !== "mouse";
      if (!ended || event.type === "pointercancel") return showMarker(aim);
      const moved = Math.hypot(event.clientX - ended.x, event.clientY - ended.y);
      const at = toPlan(event.clientX, event.clientY);
      if (ended.type === "aim" || (mode === "place" && moved < 8)) {
        if (at.x < -0.02 || at.x > 1.02 || at.y < -0.02 || at.y > 1.02) return showMarker(aim);
        aim = { x: Math.round(clamp01(at.x) * 10000) / 10000, y: Math.round(clamp01(at.y) * 10000) / 10000 };
        showMarker(aim);
        onPoint?.(aim);
        return;
      }
      if (moved < 8 && Date.now() - ended.at < 350) {
        const pinButton = ended.target.closest?.(".tr-pin[data-pin]");
        if (pinButton) {
          const tapped = pins.find((pin) => `${pin.kind}:${pin.id}` === pinButton.dataset.pin);
          if (tapped && mode === "view") onPinTap?.(tapped);
          return;
        }
        const now = Date.now();
        if (now - lastTap < 320) {
          lastTap = 0;
          const rect = viewport.getBoundingClientRect();
          if (scale > 1.4) fit();
          else zoomAt(event.clientX - rect.left, event.clientY - rect.top, 3);
        } else {
          lastTap = now;
        }
      }
    };
    viewport.addEventListener("pointerup", release);
    viewport.addEventListener("pointercancel", release);
    viewport.addEventListener("pointerleave", (event) => event.pointerType === "mouse" && !pointers.size && (loupe.hidden = true));
    viewport.addEventListener("wheel", (event) => {
      event.preventDefault();
      const rect = viewport.getBoundingClientRect();
      zoomAt(event.clientX - rect.left, event.clientY - rect.top, scale * (event.deltaY < 0 ? 1.15 : 1 / 1.15));
    }, { passive: false });
    const ready = () => {
      fit();
      if (aim) showMarker(aim);
      if (pending) {
        const [x, y, level] = pending;
        pending = null;
        focus(x, y, level);
      }
    };
    image.addEventListener("load", () => requestAnimationFrame(() => (!baseW || pending) && viewport.clientWidth && ready()));
    const observer = new ResizeObserver(() => {
      if (!image.complete || !image.naturalWidth) return;
      if (!baseW || pending) ready();
      else if (scale === 1) fit();
      else apply();
    });
    observer.observe(viewport);
    return {
      node: viewport,
      focus,
      fit,
      get point() { return aim; },
      select(key) {
        layer.querySelectorAll(".tr-pin.selected").forEach((node) => node.classList.remove("selected"));
        if (key) layer.querySelector(`[data-pin="${key}"]`)?.classList.add("selected");
      },
    };
  }

  // ----- Lecture du fichier du plan : PDF (page au choix) ou image ; rotation par quart de tour.
  let pdfjsPromise = null;
  function loadPdfjs() {
    pdfjsPromise ||= import("/vendor/pdfjs/pdf.min.mjs").then((lib) => {
      lib.GlobalWorkerOptions.workerSrc = "/vendor/pdfjs/pdf.worker.min.mjs";
      return lib;
    }).catch((failure) => {
      pdfjsPromise = null;
      throw new Error(navigator.onLine ? "Lecture des PDF indisponible sur ce navigateur : faites une capture du plan." : "Connexion nécessaire pour lire un PDF.");
    });
    return pdfjsPromise;
  }
  const PLAN_MAX_SIDE = 3200; // assez pour lire les cotes et les noms de pièces une fois zoomé
  const fileDataUrl = (file) => new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(new Error("Fichier illisible."));
    reader.readAsDataURL(file);
  });
  async function pdfPageCanvas(pdfDoc, number) {
    const page = await pdfDoc.getPage(number);
    const unit = page.getViewport({ scale: 1 });
    const viewport = page.getViewport({ scale: Math.min(6, PLAN_MAX_SIDE / Math.max(unit.width, unit.height)) });
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(viewport.width);
    canvas.height = Math.round(viewport.height);
    const context = canvas.getContext("2d");
    context.fillStyle = "#ffffff";
    context.fillRect(0, 0, canvas.width, canvas.height);
    await page.render({ canvasContext: context, viewport }).promise;
    return canvas;
  }
  function imageCanvas(file) {
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(file);
      const image = new Image();
      image.onload = () => {
        const scale = Math.min(1, PLAN_MAX_SIDE / Math.max(image.naturalWidth, image.naturalHeight));
        const canvas = document.createElement("canvas");
        canvas.width = Math.round(image.naturalWidth * scale);
        canvas.height = Math.round(image.naturalHeight * scale);
        const context = canvas.getContext("2d");
        context.fillStyle = "#ffffff"; // plan PNG transparent : fond blanc
        context.fillRect(0, 0, canvas.width, canvas.height);
        context.drawImage(image, 0, 0, canvas.width, canvas.height);
        URL.revokeObjectURL(url);
        resolve(canvas);
      };
      image.onerror = () => (URL.revokeObjectURL(url), reject(new Error("Image du plan illisible.")));
      image.src = url;
    });
  }
  function rotatedCanvas(source, quarterTurns) {
    const turns = ((quarterTurns % 4) + 4) % 4;
    if (!turns) return source;
    const canvas = document.createElement("canvas");
    canvas.width = turns % 2 ? source.height : source.width;
    canvas.height = turns % 2 ? source.width : source.height;
    const context = canvas.getContext("2d");
    context.translate(canvas.width / 2, canvas.height / 2);
    context.rotate((turns * Math.PI) / 2);
    context.drawImage(source, -source.width / 2, -source.height / 2);
    return canvas;
  }

  // ----- Onglet « Plans »
  function plansView() {
    floorBox = h("div", { class: "tr-floors" }, h("p", { class: "tr-loading", text: "Chargement des plans…" }));
    loadPlans(true).then(drawPlans).catch((failure) => fill(floorBox, h("div", { class: "tr-empty-block" }, [h("strong", { text: "Plans indisponibles" }), h("p", { text: failure.message })])));
    return floorBox;
  }

  function drawPlans() {
    if (!floorBox) return;
    const { plans, canWrite } = planData;
    if (!plans.length) {
      fill(floorBox, h("div", { class: "tr-empty-block tr-floor-empty" }, [
        h("strong", { text: "Aucun plan pour ce chantier" }),
        h("p", { text: canWrite
          ? "Ajoutez le plan de chaque niveau : le PDF de l'architecte, un plan fourni par le client ou votre relevé. Vous placerez ensuite les observations, réserves et désordres dessus, pièce par pièce."
          : "Le chargé de projet ajoutera ici les plans du logement." }),
        canWrite ? h("button", { type: "button", class: "tr-btn primary", text: "Ajouter un plan", onclick: planSheet }) : null,
      ]));
      return;
    }
    const all = plans.flatMap((plan) => plan.pins);
    const test = PLAN_FILTERS.find(([key]) => key === floorFilter)?.[2] || (() => true);
    fill(floorBox, [
      h("div", { class: "tr-floor-filters", role: "group", "aria-label": "Filtrer les points" }, PLAN_FILTERS.map(([key, label, keep]) => {
        const count = all.filter(keep).length;
        return h("button", {
          type: "button", class: key === floorFilter ? "active" : null, "aria-pressed": key === floorFilter ? "true" : "false",
          onclick: () => ((floorFilter = key), drawPlans()),
        }, [label, h("span", { text: String(count) })]);
      })),
      h("div", { class: "tr-floor-legend", "aria-label": "Légende" }, [
        h("span", {}, [h("i", { class: "tr-pin static reserve info" }), "Réserve"]),
        h("span", {}, [h("i", { class: "tr-pin static defect info" }), "Désordre"]),
        h("span", {}, [h("i", { class: "tr-pin static observation info" }), "Observation"]),
        h("span", { class: "break", "aria-hidden": "true" }),
        h("span", {}, [h("i", { class: "dot urgent" }), "Urgent / en retard"]),
        h("span", {}, [h("i", { class: "dot todo" }), "À faire"]),
        h("span", {}, [h("i", { class: "dot declared" }), "Levée déclarée"]),
        h("span", {}, [h("i", { class: "dot done" }), "Levée"]),
        h("span", {}, [h("i", { class: "dot info" }), "Constat"]),
      ]),
      ...plans.map((plan) => floorCard(plan, plan.pins.filter(test), canWrite)),
    ]);
  }

  function floorCard(plan, pins, canWrite) {
    const open = (pin) => planViewer(plan, pins, pin);
    const rooms = new Map();
    for (const pin of pins) {
      const key = pin.room || "";
      if (!rooms.has(key)) rooms.set(key, []);
      rooms.get(key).push(pin);
    }
    const roomKeys = [...rooms.keys()].sort((a, b) => (a ? (b ? a.localeCompare(b, "fr") : -1) : 1));
    return h("section", { class: "tr-floor" }, [
      h("header", { class: "tr-floor-head" }, [
        h("div", {}, [
          h("h2", { text: plan.name }),
          h("p", { class: "tr-floor-origin", text: plan.origin || plan.sourceLabel || "" }),
        ]),
        h("span", { class: "tr-floor-count", text: plan.pins.length ? `${plan.pins.length} point${plan.pins.length > 1 ? "s" : ""}` : "Aucun point" }),
      ]),
      h("button", { type: "button", class: "tr-floor-stage", "aria-label": `Ouvrir le plan ${plan.name} en plein écran`, onclick: () => open(null) }, [
        h("img", { src: plan.url, alt: "", draggable: "false" }),
        ...pins.map((pin) => pinNode(pin)),
        h("span", { class: "tr-floor-zoom", "aria-hidden": "true", text: "Agrandir" }),
      ]),
      pins.length
        ? h("div", { class: "tr-floor-points" }, roomKeys.map((room) => h("div", { class: "tr-floor-room" }, [
          h("h3", { text: room || "Pièce non précisée" }),
          h("ul", {}, rooms.get(room).map((pin) => h("li", {}, h("button", { type: "button", onclick: () => open(pin) }, [
            pinNode(pin),
            h("span", { class: "tr-floor-point-text" }, [
              h("strong", { text: pin.label }),
              h("small", { text: [PIN_KINDS[pin.kind], pin.lotName, pinState(pin)].filter(Boolean).join(" · ") }),
            ]),
          ])))),
        ])))
        : h("p", { class: "tr-floor-none", text: plan.pins.length ? "Aucun point pour ce filtre." : "Aucun point placé : ajoutez une observation, une réserve ou un désordre et touchez « Placer sur le plan »." }),
      h("footer", { class: "tr-floor-actions" }, [
        plan.originalUrl ? h("a", { class: "tr-link-btn", href: plan.originalUrl, target: "_blank", rel: "noopener", text: `PDF d'origine${plan.originalPage ? ` · page ${plan.originalPage}` : ""}` }) : null,
        canWrite ? h("button", { type: "button", class: "tr-link-btn danger", text: "Retirer ce plan", onclick: () => removePlan(plan) }) : null,
      ]),
    ]);
  }

  // Plein écran : plan zoomable, points de ce plan, fiche du point choisi, point précédent / suivant.
  function planViewer(plan, pins, startPin) {
    let index = startPin ? pins.findIndex((pin) => pin.kind === startPin.kind && pin.id === startPin.id) : -1;
    const close = () => (box.remove(), document.removeEventListener("keydown", onKey), document.body.classList.remove("tr-noscroll"));
    const card = h("div", { class: "tr-viewer-card" });
    const stage = zoomStage({ url: plan.url, alt: `Plan ${plan.name}`, pins, mode: "view", selectedKey: startPin ? `${startPin.kind}:${startPin.id}` : null, onPinTap: (pin) => show(pins.indexOf(pin), false) });
    function show(next, move = true) {
      index = next;
      const pin = pins[index];
      stage.select(pin ? `${pin.kind}:${pin.id}` : null);
      if (pin && move) stage.focus(pin.x, pin.y);
      if (!pin) {
        fill(card, h("p", { class: "tr-viewer-hint", text: pins.length ? `${pins.length} point${pins.length > 1 ? "s" : ""} · touchez un point, ou parcourez-les avec les flèches. Deux doigts pour zoomer.` : "Aucun point sur ce plan. Deux doigts pour zoomer." }));
      } else {
        const link = pin.kind === "observation" ? `#chantier/${encodeURIComponent(current.project.id)}/visites/${pin.visitId}` : `#chantier/${encodeURIComponent(current.project.id)}/reception`;
        fill(card, [
          h("div", { class: "tr-viewer-card-head" }, [
            pinNode(pin),
            h("div", {}, [
              h("strong", { text: `${PIN_KINDS[pin.kind]}${pin.room ? ` · ${pin.room}` : ""}` }),
              h("small", { text: [pin.lotName, pinState(pin), pin.kind === "observation" && pin.visitedOn ? `visite du ${dateFr(`${pin.visitedOn}T12:00:00`)}` : null].filter(Boolean).join(" · ") }),
            ]),
          ]),
          h("p", { text: pin.label }),
          h("a", { class: "tr-link-btn", href: link, onclick: close, text: pin.kind === "observation" ? "Ouvrir la visite" : "Ouvrir la réception" }),
        ]);
      }
      prev.disabled = !pins.length;
      next_.disabled = !pins.length;
    }
    const step = (delta) => pins.length && show(index < 0 ? (delta > 0 ? 0 : pins.length - 1) : (index + delta + pins.length) % pins.length);
    const prev = h("button", { type: "button", class: "tr-btn ghost", "aria-label": "Point précédent", text: "‹", onclick: () => step(-1) });
    const next_ = h("button", { type: "button", class: "tr-btn ghost", "aria-label": "Point suivant", text: "›", onclick: () => step(1) });
    const onKey = (event) => {
      if (event.key === "Escape") close();
      if (event.key === "ArrowRight") step(1);
      if (event.key === "ArrowLeft") step(-1);
    };
    const box = h("div", { class: "tr-plan-viewer", role: "dialog", "aria-modal": "true", "aria-label": `Plan ${plan.name}` }, [
      h("div", { class: "tr-plan-viewer-bar" }, [
        h("div", {}, [h("strong", { text: plan.name }), h("small", { text: plan.origin || "" })]),
        h("button", { type: "button", class: "tr-btn ghost", text: "Fermer", onclick: close }),
      ]),
      stage.node,
      h("div", { class: "tr-plan-viewer-foot" }, [prev, card, next_]),
    ]);
    document.body.append(box);
    document.body.classList.add("tr-noscroll");
    document.addEventListener("keydown", onKey);
    requestAnimationFrame(() => show(index, true));
    box.querySelector(".tr-plan-viewer-bar .tr-btn").focus({ preventScroll: true });
  }

  function planSheet() {
    let pdfDoc = null; let original = null; let sourceCanvas = null; let turns = 0; let pageNumber = 1;
    const status = h("p", { class: "tr-plan-file-status", text: "PDF de l'architecte, photo ou capture du plan." });
    const input = h("input", { type: "file", accept: "application/pdf,image/*", class: "tr-visually-hidden" });
    const pick = h("label", { class: "tr-btn ghost tr-plan-file-pick" }, [input, "Choisir le fichier du plan"]);
    const previewImg = h("img", { alt: "Aperçu du plan" });
    const pagePrev = h("button", { type: "button", class: "tr-btn ghost", "aria-label": "Page précédente", text: "‹", onclick: () => goPage(pageNumber - 1) });
    const pageNext = h("button", { type: "button", class: "tr-btn ghost", "aria-label": "Page suivante", text: "›", onclick: () => goPage(pageNumber + 1) });
    const pageLabel = h("span", { class: "tr-plan-page" });
    const pager = h("div", { class: "tr-plan-pager", hidden: true }, [pagePrev, pageLabel, pageNext]);
    const rotate = h("button", { type: "button", class: "tr-btn ghost", text: "Tourner ↻", onclick: () => ((turns += 1), drawPreview()) });
    const preview = h("div", { class: "tr-plan-preview", hidden: true }, [previewImg, h("div", { class: "tr-plan-preview-tools" }, [pager, rotate])]);
    const name = h("input", { type: "text", maxlength: 80, required: true, placeholder: "Rez-de-chaussée, étage, combles…" });
    const sources = planData?.sources || PLAN_SOURCES;
    const source = h("select", { required: true }, [h("option", { value: "", text: "Choisir…" }), ...Object.entries(sources).map(([value, text]) => h("option", { value, text }))]);
    const detail = h("input", { type: "text", maxlength: 120, placeholder: "Ex. Cabinet Martin, indice B du 02/12" });
    const drawPreview = () => {
      if (!sourceCanvas) return;
      previewImg.src = rotatedCanvas(sourceCanvas, turns).toDataURL("image/jpeg", 0.6);
      preview.hidden = false;
    };
    async function goPage(number) {
      if (!pdfDoc || number < 1 || number > pdfDoc.numPages) return;
      pageNumber = number;
      pageLabel.textContent = `Page ${number} / ${pdfDoc.numPages}`;
      pagePrev.disabled = number <= 1;
      pageNext.disabled = number >= pdfDoc.numPages;
      status.textContent = "Lecture de la page…";
      sourceCanvas = await pdfPageCanvas(pdfDoc, number);
      status.textContent = pdfDoc.numPages > 1 ? "Choisissez la page du plan à utiliser." : "Plan prêt.";
      drawPreview();
    }
    input.addEventListener("change", async () => {
      const file = input.files[0];
      if (!file) return;
      pdfDoc = null; original = null; sourceCanvas = null; turns = 0; pageNumber = 1;
      pager.hidden = true; preview.hidden = true;
      try {
        if (file.type === "application/pdf" || /\.pdf$/i.test(file.name)) {
          status.textContent = "Ouverture du PDF…";
          const lib = await loadPdfjs();
          pdfDoc = await lib.getDocument({ data: new Uint8Array(await file.arrayBuffer()) }).promise;
          if (file.size <= 25 * 1024 * 1024) original = { name: file.name, dataUrl: await fileDataUrl(file) };
          pager.hidden = pdfDoc.numPages < 2;
          await goPage(1);
          if (!original) status.textContent += " PDF de plus de 25 Mo : seule la page choisie sera gardée.";
        } else if (/^image\//.test(file.type || "")) {
          status.textContent = "Préparation…";
          sourceCanvas = await imageCanvas(file);
          status.textContent = "Plan prêt. Tournez-le si besoin.";
          drawPreview();
        } else {
          throw new Error("Choisissez un PDF ou une image du plan.");
        }
        if (!name.value.trim()) name.value = file.name.replace(/\.[a-z0-9]+$/i, "").replace(/[_-]+/g, " ").slice(0, 80);
        pick.lastChild.textContent = "Changer de fichier";
      } catch (failure) {
        sourceCanvas = null;
        status.textContent = failure.message || "Fichier illisible.";
      }
    });
    sheet({
      title: "Ajouter un plan",
      intro: "Un plan par niveau. Le PDF d'origine est gardé tel quel ; la page choisie sert à placer les points.",
      body: [
        h("div", { class: "tr-field" }, [h("span", { text: "Fichier du plan" }), pick, status, preview]),
        h("label", { class: "tr-field" }, [h("span", { text: "Nom du plan" }), name]),
        h("label", { class: "tr-field" }, [h("span", { text: "D'où vient ce plan ?" }), source]),
        h("label", { class: "tr-field" }, [h("span", { text: "Auteur, indice ou date (facultatif)" }), detail]),
      ],
      submitLabel: "Ajouter le plan",
      onSubmit: async () => {
        if (!sourceCanvas) throw new Error("Choisissez le fichier du plan.");
        if (!name.value.trim()) throw new Error("Nommez le plan.");
        if (!source.value) throw new Error("Indiquez d'où vient le plan.");
        const image = { name: "plan.jpg", type: "image/jpeg", dataUrl: rotatedCanvas(sourceCanvas, turns).toDataURL("image/jpeg", 0.9) };
        await api(plansUrl(), { method: "POST", body: { name: name.value, source: source.value, sourceDetail: detail.value, image, original, page: original ? pageNumber : undefined } });
        toast("Plan ajouté.");
        await loadPlans(true);
        drawPlans();
      },
    });
  }

  async function removePlan(plan) {
    if (!confirm(`Retirer le plan « ${plan.name} » ? Il n'apparaîtra plus ici ; les points déjà placés restent dans les comptes rendus et les PV.`)) return;
    try {
      await api(plansUrl(`/${plan.id}/retirer`), { method: "POST", body: {} });
      toast("Plan retiré.");
      await loadPlans(true);
      drawPlans();
    } catch (failure) {
      toast(failure.message, "error");
    }
  }

  // Champ « Pièce + point sur le plan » des formulaires (observation, réserve, désordre).
  function placeField() {
    let place = null; // { planId, planX, planY, planName }
    const rooms = [...new Set([
      ...(planData?.projectId === current.project.id ? planData.plans.flatMap((plan) => plan.pins.map((pin) => pin.room)) : []),
      ...current.photos.map((photo) => photo.room),
    ].filter(Boolean))].sort((a, b) => a.localeCompare(b, "fr"));
    const listId = `tr-rooms-${Math.random().toString(36).slice(2, 8)}`;
    const room = h("input", { type: "text", maxlength: 80, list: listId, placeholder: "Cuisine, salle de bain, chambre 1…" });
    const summary = h("div", { class: "tr-place" });
    const draw = () => fill(summary, place
      ? [h("span", { class: "tr-place-on", text: `Placé · ${place.planName}` }), h("button", { type: "button", class: "tr-link-btn", text: "Déplacer", onclick: open }), h("button", { type: "button", class: "tr-link-btn", text: "Retirer", onclick: () => ((place = null), draw()) })]
      : [h("button", { type: "button", class: "tr-btn ghost", text: "Placer sur le plan", onclick: open })]);
    async function open() {
      try {
        const data = await loadPlans();
        if (!data.plans.length) return toast(data.canWrite ? "Ajoutez d'abord un plan (onglet Plans)." : "Aucun plan sur ce chantier.", "error");
        placePicker(data.plans, place, (chosen) => ((place = chosen), draw()));
      } catch (failure) {
        toast(failure.message, "error");
      }
    }
    draw();
    return {
      node: h("div", { class: "tr-field" }, [
        h("span", { text: "Pièce et plan (facultatif)" }),
        room, h("datalist", { id: listId }, rooms.map((value) => h("option", { value }))),
        summary,
      ]),
      payload: () => ({ room: room.value.trim() || undefined, ...(place ? { planId: place.planId, planX: place.planX, planY: place.planY } : {}) }),
    };
  }

  // Plein écran : choisir le plan, poser le doigt (la loupe montre l'endroit exact), lever pour fixer.
  function placePicker(plans, initial, onDone) {
    let planIndex = Math.max(0, plans.findIndex((plan) => plan.id === initial?.planId));
    let point = initial ? { x: initial.planX, y: initial.planY } : null;
    const close = () => (box.remove(), document.removeEventListener("keydown", onKey), document.body.classList.remove("tr-noscroll"));
    const onKey = (event) => event.key === "Escape" && close();
    const holder = h("div", { class: "tr-place-holder" });
    const validate = h("button", { type: "button", class: "tr-btn primary", text: "Valider l'emplacement", disabled: !point });
    let stage = null;
    const draw = () => {
      const plan = plans[planIndex];
      stage = zoomStage({ url: plan.url, alt: `Plan ${plan.name}`, pins: plan.pins, mode: "place", point, onPoint: (value) => ((point = value), (validate.disabled = false)) });
      fill(holder, stage.node);
      validate.disabled = !point;
    };
    validate.addEventListener("click", () => {
      const plan = plans[planIndex];
      close();
      onDone({ planId: plan.id, planX: point.x, planY: point.y, planName: plan.name });
    });
    const select = plans.length > 1
      ? h("select", { "aria-label": "Plan", onchange: (event) => ((planIndex = Number(event.target.value)), (point = null), draw()) }, plans.map((plan, index) => h("option", { value: String(index), text: plan.name, selected: index === planIndex })))
      : h("strong", { text: plans[0].name });
    const box = h("div", { class: "tr-plan-viewer tr-place-picker", role: "dialog", "aria-modal": "true", "aria-label": "Placer sur le plan" }, [
      h("div", { class: "tr-plan-viewer-bar" }, [select, h("button", { type: "button", class: "tr-btn ghost", text: "Annuler", onclick: close })]),
      h("p", { class: "tr-place-hint", text: "Posez le doigt sur l'endroit et glissez : la loupe montre le point exact. Deux doigts pour zoomer." }),
      holder,
      h("div", { class: "tr-place-actions" }, validate),
    ]);
    document.body.append(box);
    document.body.classList.add("tr-noscroll");
    document.addEventListener("keydown", onKey);
    draw();
  }

  // ---------- Réception (Prod 2) : réserves, PV signé sur place, levée ----------
  // Une réserve = un lot (donc son ST) + une photo (annotable) + un délai. Le client signe le PV sur ce
  // téléphone ; le PV est alors figé. Le ST déclare la levée par son lien, le chargé de projet valide.
  let recData = null;
  let recBox = null;
  const recUrl = (suffix = "") => `/api/terrain/chantiers/${encodeURIComponent(current.project.id)}/reception${suffix}`;
  const isoDay = (iso) => (iso ? dateFr(`${iso}T12:00:00`) : "");

  function receptionView() {
    recBox = h("div", { class: "tr-rec" }, h("p", { class: "tr-loading", text: "Chargement de la réception…" }));
    reloadReception();
    return recBox;
  }

  async function reloadReception() {
    try {
      recData = await api(recUrl());
      drawReception();
    } catch (failure) {
      fill(recBox, h("p", { class: "tr-empty", text: failure.message }));
    }
  }

  // Après une action : la fiche (pastilles, galerie) et la réception sont relues.
  async function refreshAll(message) {
    current = await api(`/api/terrain/chantiers/${encodeURIComponent(current.project.id)}`);
    drawDetail("reception");
    if (message) toast(message);
  }

  function drawReception() {
    const { reception, reserves, canWrite } = recData;
    document.querySelectorAll(".tr-fab[data-rec]").forEach((node) => node.remove());
    if (!reception) {
      return fill(recBox, h("div", { class: "tr-empty-block" }, [
        h("strong", { text: "Réception des travaux" }),
        h("p", { text: canWrite
          ? "En fin de chantier, avec le client : relevez les réserves lot par lot, photo à l'appui, puis faites-lui signer le PV sur ce téléphone, ou envoyez-le-lui pour qu'il le signe à distance. Chaque ST reçoit ses réserves et les lève par son lien."
          : "Le chargé de projet ouvre la réception en fin de chantier, avec le client." }),
        canWrite ? h("button", { type: "button", class: "tr-btn primary", text: "Commencer la réception", onclick: startReception }) : null,
      ]));
    }
    const draft = reception.status === "draft";
    const sentOut = draft && Boolean(reception.remoteSentAt);
    const editable = draft && canWrite && !sentOut;
    const groups = new Map();
    for (const reserve of reserves) {
      if (!groups.has(reserve.lotId)) groups.set(reserve.lotId, { title: reserve.lotName, subtitle: reserve.subcontractor, items: [] });
      groups.get(reserve.lotId).items.push(reserve);
    }
    const open = reserves.filter((reserve) => reserve.status !== "lifted").length;
    fill(recBox,
      draft ? h("section", { class: "tr-visit-form" }, [
        h("p", { class: "tr-rec-lead" }, [h("strong", { text: sentOut ? "PV envoyé au client" : "Brouillon du PV" }), ` · ${reserves.length} réserve${reserves.length > 1 ? "s" : ""}`]),
        h("label", { class: "tr-field" }, [h("span", { text: "Date de la réception" }), h("input", { type: "date", value: reception.receivedOn, max: recData.today, disabled: !editable, onchange: (event) => event.target.value && patchReception({ receivedOn: event.target.value }) })]),
        h("label", { class: "tr-field" }, [h("span", { text: "Présents" }), h("input", { type: "text", maxlength: 300, value: reception.attendees, placeholder: "Client, ST présents…", disabled: !editable, onchange: (event) => patchReception({ attendees: event.target.value }) })]),
      ]) : signedBlock(open),
      sentOut ? remoteBlock() : null,
      !draft && recData.subcontractors.length ? h("section", { class: "tr-rec-sts" }, [
        h("h2", { class: "tr-section-title", text: "Par sous-traitant" }),
        h("ul", {}, recData.subcontractors.map((st) => h("li", {}, [
          h("div", {}, [h("strong", { text: st.name }), h("span", { text: `${st.lots.join(", ")} · ${st.total ? (st.open ? `${st.open} sur ${st.total} à lever` : `${st.total} levée${st.total > 1 ? "s" : ""}`) : "sans réserve"}` })]),
          st.pdfUrl ? h("a", { class: "tr-btn small ghost", href: st.pdfUrl, target: "_blank", rel: "noopener", text: "Extrait PDF" }) : null,
        ]))),
      ]) : null,
      reserves.length ? [...groups.values()].map((group) => h("section", { class: "tr-obs-group" }, [
        h("h2", { class: "tr-section-title" }, [group.title, group.subtitle ? h("small", { text: ` · ${group.subtitle}` }) : null]),
        h("ol", { class: "tr-obs-list" }, group.items.map((reserve) => reserveCard(reserve, { editable, canWrite, draft }))),
      ])) : h("div", { class: "tr-empty-block" }, [
        h("strong", { text: draft ? "Aucune réserve pour l'instant" : "Réception sans réserve" }),
        h("p", { text: draft ? (editable ? "Touchez « Réserve » pour chaque défaut constaté. Sans réserve, faites signer directement." : "Aucune réserve relevée.") : "Le client a accepté les travaux sans réserve." }),
      ]),
      !draft ? warrantySection() : null,
      pendingFor("reserve").length ? h("section", { class: "tr-obs-group" }, [
        h("h2", { class: "tr-section-title", text: "En attente d'envoi" }),
        h("ol", { class: "tr-obs-list" }, pendingFor("reserve").map((item) => h("li", { class: "tr-obs todo" }, [
          item.meta.photo ? h("span", { class: "tr-obs-photo", style: { backgroundImage: `url("${item.meta.photo}")` }, "aria-hidden": "true" }) : null,
          h("div", { class: "tr-obs-body" }, [
            h("p", { class: "tr-obs-meta" }, [h("strong", { text: item.meta.lotName }), h("span", { class: "tr-level pending", text: item.status === "error" ? `Refusée : ${item.error}` : "En attente d'envoi" })]),
            h("p", { class: "tr-obs-text", text: item.body.description }),
          ]),
        ]))),
      ]) : null,
      editable ? h("div", { class: "tr-visit-close" }, [
        h("button", { type: "button", class: "tr-btn primary wide", text: "Faire signer le PV au client", onclick: signReceptionSheet }),
        recData.remoteReady ? h("button", { type: "button", class: "tr-btn ghost wide", text: "Client absent : lui envoyer le PV à signer", onclick: remoteReceptionSheet }) : null,
        h("p", { class: "tr-field-hint", text: "Une fois signé, le PV est figé : plus d'ajout ni de modification. Le solde client devient exigible dans Paiements." }),
        h("button", { type: "button", class: "tr-link", text: "Annuler cette réception", onclick: cancelReception }),
      ]) : null,
    );
    if (editable) document.body.append(h("button", { class: "tr-fab", "data-rec": "", type: "button", "aria-label": "Ajouter une réserve", onclick: reserveSheet }, [h("span", { "aria-hidden": "true", text: "+" }), "Réserve"]));
    if (!draft && canWrite && recData.warranty?.active) document.body.append(h("button", { class: "tr-fab", "data-rec": "", type: "button", "aria-label": "Saisir un désordre", onclick: defectSheet }, [h("span", { "aria-hidden": "true", text: "+" }), "Désordre"]));
  }

  function signedBlock(open) {
    const { reception, sends, canWrite, emailReady } = recData;
    return h("section", { class: "tr-notice tr-visit-done" }, [
      h("strong", { text: `PV signé le ${isoDay(reception.receivedOn)}` }),
      h("p", { class: open ? "warn" : "ok", text: `${reception.signedRemotely ? "Signé à distance par" : "Par"} ${reception.signerName}${reception.signedBy ? `, recueilli par ${reception.signedBy}` : ""} · ${recData.reserves.length ? (open ? `${open} réserve${open > 1 ? "s" : ""} à lever` : "toutes les réserves sont levées") : "sans réserve"}` }),
      h("div", { class: "tr-plan-actions" }, [
        h("a", { class: "tr-btn ghost", href: reception.pdfUrl, target: "_blank", rel: "noopener", text: "Ouvrir le PV" }),
        canWrite ? h("button", { type: "button", class: "tr-btn primary", text: "Envoyer par e-mail", onclick: sendReceptionSheet, disabled: !emailReady }) : null,
      ]),
      canWrite && !emailReady ? h("p", { class: "warn", text: "Envoi par e-mail pas encore activé (clé Brevo) : ouvrez le PDF et partagez-le depuis le téléphone." }) : null,
      sends.length ? h("ul", { class: "tr-sends" }, sends.map((send) => h("li", { class: send.status === "failed" ? "warn" : "" }, `${send.recipientName || send.recipient} · ${{ sent: "envoyé", simulated: "simulé (test)", failed: "échec" }[send.status] || send.status} · ${dateFr(send.createdAt, true)}`))) : null,
    ]);
  }

  function reserveCard(reserve, { editable, canWrite, draft }) {
    const last = reserve.last;
    const tone = reserve.status === "lifted" ? "lifted" : reserve.status === "declared" ? "declared" : reserve.late ? "urgent" : "todo";
    const chip = reserve.status === "lifted" ? `Levée le ${dateFr(reserve.liftedAt)}` : reserve.status === "declared" ? "Levée déclarée par le ST" : reserve.late ? `En retard · ${isoDay(reserve.dueOn)}` : `À lever avant le ${isoDay(reserve.dueOn)}`;
    return h("li", { class: `tr-obs ${tone}` }, [
      h("button", { type: "button", class: "tr-obs-photo", style: { backgroundImage: `url("${reserve.photoUrl}")` }, "aria-label": "Voir la photo de la réserve", onclick: () => viewer({ url: reserve.photoUrl, caption: reserve.description, lotName: reserve.lotName }) }, reserve.annotated ? h("span", { class: "tr-tile-tag", text: "Annotée" }) : null),
      h("div", { class: "tr-obs-body" }, [
        h("p", { class: "tr-obs-meta" }, [h("strong", { text: `N° ${reserve.number}` }), draft ? h("span", { class: "tr-level", text: `Délai ${isoDay(reserve.dueOn)}` }) : h("span", { class: `tr-level ${tone}`, text: chip })]),
        reserve.room ? h("p", { class: "tr-obs-room", text: reserve.room }) : null,
        h("p", { class: "tr-obs-text", text: reserve.description }),
        // Dernier évènement : déclaration du ST (photo, note), refus, levée.
        !draft && last ? h("div", { class: "tr-rec-event" }, [
          last.photoUrl ? h("button", { type: "button", class: "tr-thumb", style: { backgroundImage: `url("${last.photoUrl}")` }, "aria-label": "Voir la photo de la levée", onclick: () => viewer({ url: last.photoUrl, caption: `Levée · ${reserve.description}`, by: last.by, at: last.at, note: last.note }) }) : null,
          h("span", {}, [
            h("strong", { text: { declared: String(reserve.number).startsWith("D") ? `${last.by} déclare le désordre repris` : `${last.by} déclare la réserve levée`, rejected: `Levée refusée par ${last.by}`, lifted: `Levée validée par ${last.by}`, reported: `Signalé${last.by ? ` par ${last.by}` : ""}`, qualified: `À reprendre${last.by ? ` · qualifié par ${last.by}` : ""}` }[last.event] || "" }),
            h("span", { text: [dateFr(last.at, true), last.note].filter(Boolean).join(" · ") }),
          ]),
        ]) : null,
        editable ? h("button", { type: "button", class: "tr-link", text: "Retirer", onclick: () => removeReserve(reserve) }) : null,
        !draft && canWrite && reserve.status === "declared" ? h("div", { class: "tr-claim-actions" }, [
          h("button", { type: "button", class: "tr-btn small primary", text: "Valider la levée", onclick: () => decideReserve(reserve, true) }),
          h("button", { type: "button", class: "tr-btn small ghost", text: "Refuser", onclick: () => decideReserve(reserve, false) }),
        ]) : null,
        !draft && canWrite && reserve.status === "open" ? h("div", { class: "tr-claim-actions" }, [
          h("button", { type: "button", class: "tr-btn small ghost", text: "Lever moi-même", onclick: () => liftSheet(reserve) }),
        ]) : null,
      ]),
    ]);
  }

  async function startReception() {
    try {
      await api(recUrl(), { method: "POST", body: {} });
      await refreshAll("Réception ouverte.");
    } catch (failure) {
      toast(failure.message, "error");
    }
  }

  async function patchReception(patch) {
    try {
      recData.reception = await api(recUrl(), { method: "PATCH", body: patch });
      toast("Enregistré.");
    } catch (failure) {
      toast(failure.message, "error");
      reloadReception();
    }
  }

  async function cancelReception() {
    if (!window.confirm("Annuler cette réception ? Elle reste gardée dans l'historique, avec ses réserves ; vous pourrez en ouvrir une autre.")) return;
    try {
      await api(recUrl("/annuler"), { method: "POST", body: {} });
      await refreshAll("Réception annulée.");
    } catch (failure) {
      toast(failure.message, "error");
    }
  }

  async function removeReserve(reserve) {
    if (!window.confirm("Retirer cette réserve du PV ? Elle reste gardée dans l'historique.")) return;
    try {
      await api(recUrl(`/reserves/${reserve.id}/retirer`), { method: "POST", body: {} });
      await refreshAll("Réserve retirée.");
    } catch (failure) {
      toast(failure.message, "error");
    }
  }

  // Photo nouvelle ou de la galerie (jamais interne), annotable : mêmes gestes que la visite.
  function annotatedPhotoField() {
    let chosen = null;
    let annotated = null;
    const preview = h("div", { class: "tr-obs-preview" });
    const gallery = current.photos.filter((photo) => !photo.internal);
    const draw = () => {
      const url = annotated?.dataUrl || (chosen?.source === "new" ? chosen.photo.dataUrl : chosen?.url);
      fill(preview, url ? [
        h("span", { class: "tr-obs-preview-img", style: { backgroundImage: `url("${url}")` }, "aria-hidden": "true" }),
        h("span", { class: "tr-obs-preview-actions" }, [
          h("button", { type: "button", class: "tr-btn primary", text: annotated ? "Refaire l'annotation" : "Annoter", onclick: () => annotate(chosen.source === "new" ? chosen.photo.dataUrl : chosen.url, (result) => ((annotated = result), draw())) }),
          h("button", { type: "button", class: "tr-btn ghost", text: "Changer", onclick: () => ((chosen = null), (annotated = null), draw()) }),
        ]),
      ] : [
        h("label", { class: "tr-btn ghost" }, [h("input", { type: "file", accept: "image/*", capture: "environment", class: "tr-visually-hidden", onchange: async (event) => {
          try {
            chosen = { source: "new", photo: await readPhoto(event.target.files[0]) };
            annotated = null;
            draw();
          } catch (failure) {
            toast(failure.message, "error");
          }
        } }), "Prendre une photo"]),
        gallery.length ? h("button", { type: "button", class: "tr-btn ghost", text: `Galerie (${gallery.length})`, onclick: () => pickGallery((photo) => ((chosen = { source: "gallery", id: photo.id, url: photo.url }), (annotated = null), draw())) }) : null,
      ]);
    };
    draw();
    return {
      node: preview,
      get ready() { return Boolean(chosen); },
      payload: () => ({
        ...(chosen?.source === "new" ? { photo: chosen.photo } : {}),
        ...(chosen?.source === "gallery" ? { photoId: chosen.id } : {}),
        ...(annotated ? { annotated: { name: "annotation.jpg", type: "image/jpeg", dataUrl: annotated.dataUrl }, annotations: annotated.annotations } : {}),
      }),
    };
  }

  function reserveSheet() {
    const reception = recData.reception;
    const lot = h("select", { required: true }, [h("option", { value: "", text: "Choisir le lot…" }), ...current.lots.map((item) => h("option", { value: item.id, text: item.subcontractor ? `${item.name} · ${item.subcontractor}` : item.name }))]);
    const description = h("textarea", { rows: 3, maxlength: 1000, required: true, placeholder: "Le défaut constaté, précisément (pièce, endroit)…" });
    const due = h("input", { type: "date", min: reception.receivedOn, value: isoAdd(reception.receivedOn, 30) });
    const photo = annotatedPhotoField();
    const place = placeField();
    sheet({
      title: "Nouvelle réserve",
      intro: "Le lot désigne l'entreprise qui lève la réserve. La photo est obligatoire.",
      body: [
        h("label", { class: "tr-field" }, [h("span", { text: "Lot concerné" }), lot]),
        h("label", { class: "tr-field" }, [h("span", { text: "Réserve" }), description]),
        h("div", { class: "tr-field" }, [h("span", { text: "Photo" }), photo.node]),
        place.node,
        h("label", { class: "tr-field" }, [h("span", { text: "À lever avant le" }), due]),
      ],
      submitLabel: "Ajouter la réserve",
      onSubmit: async () => {
        if (!lot.value) throw new Error("Choisissez le lot concerné.");
        if (!description.value.trim()) throw new Error("Décrivez la réserve.");
        if (!photo.ready) throw new Error("Ajoutez la photo de la réserve.");
        const lotItem = current.lots.find((item) => item.id === lot.value);
        const body = { lotId: lot.value, description: description.value, dueOn: due.value || undefined, ...photo.payload(), ...place.payload() };
        const sent = await submit({
          kind: "reserve", label: `Réserve · ${lotItem?.name || ""} · ${description.value.trim().slice(0, 50)}`, url: recUrl("/reserves"), body,
          meta: { lotName: lotItem?.name || "", subcontractor: lotItem?.subcontractor || "", photo: body.annotated?.dataUrl || body.photo?.dataUrl || current.photos.find((item) => item.id === body.photoId)?.url || null },
        });
        if (sent.queued) return drawReception();
        await refreshAll("Réserve ajoutée.");
      },
    });
  }

  // Signature du client sur l'écran (doigt) : le PV est produit et figé.
  function signaturePad() {
    const canvas = h("canvas", { class: "tr-sign-canvas", "aria-label": "Zone de signature" });
    const wrap = h("div", { class: "tr-sign" }, [canvas, h("span", { class: "tr-sign-hint", text: "Signez ici avec le doigt" })]);
    const context = canvas.getContext("2d");
    let drawing = false;
    let empty = true;
    let last = null;
    const resize = () => {
      const ratio = Math.max(window.devicePixelRatio || 1, 1);
      const rect = canvas.getBoundingClientRect();
      canvas.width = Math.round(rect.width * ratio);
      canvas.height = Math.round(rect.height * ratio);
      context.setTransform(ratio, 0, 0, ratio, 0, 0);
      Object.assign(context, { lineWidth: 2.6, lineCap: "round", lineJoin: "round", strokeStyle: "#101116" });
    };
    const point = (event) => {
      const rect = canvas.getBoundingClientRect();
      return { x: event.clientX - rect.left, y: event.clientY - rect.top };
    };
    canvas.addEventListener("pointerdown", (event) => {
      if (!canvas.width) resize();
      drawing = true;
      last = point(event);
      canvas.setPointerCapture(event.pointerId);
    });
    canvas.addEventListener("pointermove", (event) => {
      if (!drawing) return;
      const next = point(event);
      context.beginPath();
      context.moveTo(last.x, last.y);
      context.lineTo(next.x, next.y);
      context.stroke();
      last = next;
      if (empty) (empty = false), wrap.classList.add("signed");
    });
    const stop = () => (drawing = false);
    canvas.addEventListener("pointerup", stop);
    canvas.addEventListener("pointercancel", stop);
    requestAnimationFrame(resize);
    return {
      node: wrap,
      isEmpty: () => empty,
      clear: () => (context.clearRect(0, 0, canvas.width, canvas.height), (empty = true), wrap.classList.remove("signed")),
      toDataUrl: () => canvas.toDataURL("image/png"),
    };
  }

  // PV chez le client (signature à distance) : suivi du lien, relance, annulation (le brouillon se rouvre).
  function remoteBlock() {
    const remote = recData.remote || {};
    const { canWrite } = recData;
    const waiting = remote.status === "pending";
    const steps = [
      `Envoyé le ${dateFr(remote.sentAt || recData.reception.remoteSentAt, true)}${remote.email ? ` à ${remote.email}` : ""}`,
      remote.viewedAt ? `ouvert le ${dateFr(remote.viewedAt, true)}` : "pas encore ouvert",
    ];
    return h("section", { class: "tr-notice tr-rec-remote" }, [
      h("strong", { text: waiting ? "PV chez le client pour signature" : `Lien ${String(remote.statusLabel || "inactif").toLowerCase()}` }),
      h("p", { class: waiting ? "" : "warn", text: `${steps.join(" · ")}.${waiting && remote.expiresAt ? ` Lien valable jusqu'au ${dateFr(remote.expiresAt)}.` : ""}` }),
      h("p", { class: "tr-field-hint", text: "Le PV est figé tant que le client n'a pas signé : il signe exactement ce qu'il a reçu. Pour corriger une réserve, annulez l'envoi." }),
      canWrite ? h("div", { class: "tr-plan-actions" }, [
        h("button", { type: "button", class: "tr-btn primary", text: waiting ? "Relancer" : "Envoyer un nouveau lien", onclick: resendRemote }),
        h("button", { type: "button", class: "tr-btn ghost", text: "Annuler l'envoi", onclick: cancelRemote }),
      ]) : null,
    ]);
  }

  function remoteReceptionSheet() {
    if (pendingFor("reserve").length) return toast("Des réserves attendent encore le réseau : envoyez le PV une fois qu'elles sont parties, pour qu'elles y figurent.", "error");
    const count = recData.reserves.length;
    const contact = recData.remoteContact || {};
    const name = h("input", { type: "text", maxlength: 160, required: true, value: contact.name || recData.defaultSigner || "", autocomplete: "name" });
    const email = h("input", { type: "email", required: true, value: contact.email || "", autocomplete: "email", placeholder: "client@adresse.fr" });
    const phone = h("input", { type: "tel", value: contact.phone || "", autocomplete: "tel", placeholder: "06 12 34 56 78" });
    sheet({
      title: "Envoyer le PV à signer",
      intro: `${count ? `PV avec ${count} réserve${count > 1 ? "s" : ""}` : "PV sans réserve"}. Le client le reçoit par e-mail, confirme son identité par un code et signe depuis son téléphone. Jusqu'à sa signature, le PV ne peut plus être modifié.`,
      body: [
        h("label", { class: "tr-field" }, [h("span", { text: "Maître d'ouvrage (signataire)" }), name]),
        h("label", { class: "tr-field" }, [h("span", { text: "E-mail" }), email]),
        h("label", { class: "tr-field" }, [h("span", { text: "Mobile (code par SMS, sinon par e-mail)" }), phone]),
      ],
      submitLabel: "Envoyer le PV",
      onSubmit: async () => {
        if (!name.value.trim()) throw new Error("Indiquez le nom du signataire.");
        if (!email.value.trim()) throw new Error("Indiquez l'e-mail du client.");
        await api(recUrl("/distance"), { method: "POST", body: { signerName: name.value, email: email.value, phone: phone.value } });
        await refreshAll(`PV envoyé à ${email.value.trim()}.`);
      },
    });
  }

  async function resendRemote() {
    try {
      await api(recUrl("/distance/relancer"), { method: "POST", body: {} });
      await refreshAll("Nouveau lien envoyé au client. L'ancien ne marche plus.");
    } catch (failure) {
      toast(failure.message, "error");
    }
  }

  async function cancelRemote() {
    if (!confirm("Annuler l'envoi ? Le lien du client ne marchera plus et le PV redevient modifiable.")) return;
    try {
      await api(recUrl("/distance/annuler"), { method: "POST", body: {} });
      await refreshAll("Envoi annulé : le PV est de nouveau modifiable.");
    } catch (failure) {
      toast(failure.message, "error");
    }
  }

  function signReceptionSheet() {
    if (pendingFor("reserve").length) return toast("Des réserves attendent encore le réseau : faites signer une fois qu'elles sont envoyées, pour qu'elles figurent au PV.", "error");
    const count = recData.reserves.length;
    const name = h("input", { type: "text", maxlength: 120, required: true, value: recData.defaultSigner || "", autocomplete: "name" });
    const pad = signaturePad();
    const accept = h("input", { type: "checkbox" });
    sheet({
      title: "Signature du PV",
      intro: count
        ? `Le client accepte les travaux avec ${count} réserve${count > 1 ? "s" : ""}, à lever dans les délais indiqués. Faites-lui relire la liste avant de signer.`
        : "Le client accepte les travaux sans réserve.",
      body: [
        h("label", { class: "tr-field" }, [h("span", { text: "Nom du maître d'ouvrage" }), name]),
        h("div", { class: "tr-field" }, [h("span", { text: "Signature" }), pad.node, h("button", { type: "button", class: "tr-link", text: "Effacer", onclick: pad.clear })]),
        h("label", { class: "tr-check" }, [accept, h("span", { text: count ? `J'accepte les travaux avec les ${count} réserve${count > 1 ? "s" : ""} listée${count > 1 ? "s" : ""}.` : "J'accepte les travaux sans réserve." })]),
      ],
      submitLabel: "Signer le PV",
      onSubmit: async () => {
        if (!name.value.trim()) throw new Error("Indiquez le nom du signataire.");
        if (pad.isEmpty()) throw new Error("Le client doit signer dans le cadre.");
        if (!accept.checked) throw new Error("Le client doit cocher l'acceptation des travaux.");
        await api(recUrl("/signer"), { method: "POST", body: { signerName: name.value, accept: true, signatureImage: pad.toDataUrl() } });
        await refreshAll("PV signé. Le solde client est exigible dans Paiements.");
      },
    });
  }

  // ---------- Garantie de parfait achèvement ----------
  // Un an après le PV : désordres signalés par le client (lien) ou saisis ici ; à qualifier (lot donc ST,
  // délai) ou à classer hors garantie (motif vu du client), puis levés comme les réserves.
  function warrantySection() {
    const w = recData.warranty;
    if (!w) return null;
    const { canWrite } = recData;
    const waiting = pendingFor("defect");
    return h("section", { class: "tr-warranty" }, [
      h("div", { class: "tr-warranty-head" }, [
        h("h2", { class: "tr-section-title", text: "Parfait achèvement" }),
        h("span", { class: `tr-chip ${w.active ? "live" : ""}`, text: w.active ? `Jusqu'au ${isoDay(w.endsOn)}` : `Terminée le ${isoDay(w.endsOn)}` }),
      ]),
      h("p", { class: "tr-field-hint", text: w.items.length || waiting.length
        ? `${w.toQualify ? `${w.toQualify} désordre${w.toQualify > 1 ? "s" : ""} à qualifier · ` : ""}${w.open} en cours sur ${w.items.length}.`
        : "Un an de garantie depuis le PV : le client signale un défaut par son lien, photo à l'appui. Vous le qualifiez (lot, délai) ou le classez hors garantie." }),
      w.items.length ? h("ol", { class: "tr-obs-list" }, w.items.map((item) => (["reported", "refused"].includes(item.status) ? defectCard(item, canWrite) : reserveCard({ ...item, number: item.code }, { editable: false, canWrite, draft: false })))) : null,
      waiting.length ? h("ol", { class: "tr-obs-list" }, waiting.map((item) => h("li", { class: "tr-obs todo" }, [
        item.meta.photo ? h("span", { class: "tr-obs-photo", style: { backgroundImage: `url("${item.meta.photo}")` }, "aria-hidden": "true" }) : null,
        h("div", { class: "tr-obs-body" }, [
          h("p", { class: "tr-obs-meta" }, [h("strong", { text: "Désordre" }), h("span", { class: "tr-level pending", text: item.status === "error" ? `Refusé : ${item.error}` : "En attente d'envoi" })]),
          h("p", { class: "tr-obs-text", text: item.body.description }),
        ]),
      ]))) : null,
    ]);
  }

  function defectCard(item, canWrite) {
    const refused = item.status === "refused";
    return h("li", { class: `tr-obs ${refused ? "" : "urgent"}` }, [
      h("button", { type: "button", class: "tr-obs-photo", style: { backgroundImage: `url("${item.photoUrl}")` }, "aria-label": "Voir la photo du désordre", onclick: () => viewer({ url: item.photoUrl, caption: item.description }) }),
      h("div", { class: "tr-obs-body" }, [
        h("p", { class: "tr-obs-meta" }, [
          h("strong", { text: `N° ${item.code}` }),
          h("span", { class: `tr-level ${refused ? "" : "urgent"}`, text: refused ? "Hors garantie" : "À qualifier" }),
          h("span", { class: "tr-level", text: `${item.byClient ? "Client" : "Saisi"} · ${isoDay(item.reportedOn)}` }),
        ]),
        item.room ? h("p", { class: "tr-obs-room", text: item.room }) : null,
        h("p", { class: "tr-obs-text", text: item.description }),
        refused && item.refusal ? h("p", { class: "tr-field-hint", text: `Motif donné au client : ${item.refusal}` }) : null,
        !refused && canWrite ? h("div", { class: "tr-claim-actions" }, [
          h("button", { type: "button", class: "tr-btn small primary", text: "Qualifier", onclick: () => qualifySheet(item) }),
          h("button", { type: "button", class: "tr-btn small ghost", text: "Hors garantie", onclick: () => refuseDefectSheet(item) }),
        ]) : null,
      ]),
    ]);
  }

  const lotSelect = (placeholder) => h("select", {}, [h("option", { value: "", text: placeholder }), ...current.lots.map((lot) => h("option", { value: lot.id, text: lot.subcontractor ? `${lot.name} · ${lot.subcontractor}` : lot.name }))]);

  function qualifySheet(item) {
    const lot = lotSelect("Choisir le lot…");
    const due = h("input", { type: "date", min: recData.today, value: isoAdd(recData.today, 30) });
    const notify = h("input", { type: "checkbox", checked: true });
    const note = h("textarea", { rows: 2, maxlength: 500, placeholder: "Facultatif : précisions pour le ST" });
    sheet({
      title: `Désordre ${item.code} : à reprendre`,
      intro: item.description,
      body: [
        h("label", { class: "tr-field" }, [h("span", { text: "Lot concerné (désigne l'entreprise)" }), lot]),
        h("label", { class: "tr-field" }, [h("span", { text: "À reprendre avant le" }), due]),
        h("label", { class: "tr-field" }, [h("span", { text: "Note" }), note]),
        recData.emailReady ? h("label", { class: "tr-check" }, [notify, h("span", { text: "Prévenir le ST par e-mail" })]) : null,
      ],
      submitLabel: "Confirmer",
      onSubmit: async () => {
        if (!lot.value) throw new Error("Choisissez le lot concerné.");
        await api(recUrl(`/desordres/${item.id}/qualifier`), { method: "POST", body: { lotId: lot.value, dueOn: due.value || undefined, note: note.value, notify: recData.emailReady && notify.checked } });
        await refreshAll(`Désordre ${item.code} à reprendre.`);
      },
    });
  }

  function refuseDefectSheet(item) {
    const note = h("textarea", { rows: 3, maxlength: 500, placeholder: "Usure normale, mauvais usage, hors travaux réalisés…" });
    sheet({
      title: `Désordre ${item.code} : hors garantie`,
      intro: `${item.description} · Le client verra ce motif sur son lien.`,
      body: h("label", { class: "tr-field" }, [h("span", { text: "Motif" }), note]),
      submitLabel: "Classer hors garantie",
      onSubmit: async () => {
        if (!note.value.trim()) throw new Error("Indiquez le motif au client.");
        await api(recUrl(`/desordres/${item.id}/hors-garantie`), { method: "POST", body: { note: note.value } });
        await refreshAll(`Désordre ${item.code} classé hors garantie.`);
      },
    });
  }

  // Saisie par le chargé de projet (appel du client, constat) : avec le lot, le désordre est tout de suite à reprendre.
  function defectSheet() {
    const lot = lotSelect("Lot pas encore connu (à qualifier)");
    const description = h("textarea", { rows: 3, maxlength: 1000, placeholder: "Le défaut, précisément (pièce, endroit)…" });
    const reported = h("input", { type: "date", min: recData.warranty.startsOn, max: recData.today, value: recData.today });
    const due = h("input", { type: "date", min: recData.today, value: isoAdd(recData.today, 30) });
    const dueField = h("label", { class: "tr-field", hidden: true }, [h("span", { text: "À reprendre avant le" }), due]);
    lot.addEventListener("change", () => (dueField.hidden = !lot.value));
    const photo = annotatedPhotoField();
    const place = placeField();
    sheet({
      title: "Nouveau désordre",
      intro: "Garantie de parfait achèvement. La photo est obligatoire : le client la voit sur son lien.",
      body: [
        h("label", { class: "tr-field" }, [h("span", { text: "Désordre" }), description]),
        h("div", { class: "tr-field" }, [h("span", { text: "Photo" }), photo.node]),
        place.node,
        h("label", { class: "tr-field" }, [h("span", { text: "Lot concerné" }), lot]),
        dueField,
        h("label", { class: "tr-field" }, [h("span", { text: "Signalé le" }), reported]),
      ],
      submitLabel: "Enregistrer",
      onSubmit: async () => {
        if (!description.value.trim()) throw new Error("Décrivez le désordre.");
        if (!photo.ready) throw new Error("Ajoutez la photo du désordre.");
        const body = { description: description.value, reportedOn: reported.value || undefined, ...(lot.value ? { lotId: lot.value, dueOn: due.value || undefined } : {}), ...photo.payload(), ...place.payload() };
        const sent = await submit({ kind: "defect", label: `Désordre · ${description.value.trim().slice(0, 50)}`, url: recUrl("/desordres"), body, meta: { photo: body.annotated?.dataUrl || body.photo?.dataUrl || current.photos.find((item) => item.id === body.photoId)?.url || null } });
        if (sent.queued) return drawReception();
        await refreshAll("Désordre enregistré.");
      },
    });
  }

  function liftSheet(reserve) {
    const photo = photoField("Photo de la réserve levée");
    const note = h("textarea", { rows: 2, maxlength: 500, placeholder: "Ce qui a été fait (facultatif)" });
    sheet({
      title: `Lever ${String(reserve.number).startsWith("D") ? "le désordre" : "la réserve"} n° ${reserve.number}`,
      intro: reserve.description,
      body: [photo.node, h("label", { class: "tr-field" }, [h("span", { text: "Note" }), note])],
      submitLabel: "Réserve levée",
      onSubmit: async () => {
        if (!photo.value) throw new Error("Une photo est obligatoire pour lever une réserve.");
        await api(recUrl(`/reserves/${reserve.id}/lever`), { method: "POST", body: { photo: photo.value, note: note.value } });
        await refreshAll("Réserve levée.");
      },
    });
  }

  function decideReserve(reserve, accept) {
    const note = h("textarea", { rows: 2, maxlength: 500, placeholder: accept ? "Commentaire (facultatif)" : "Ce qu'il reste à faire, visible par le ST" });
    sheet({
      title: accept ? "Valider la levée ?" : "Refuser la levée ?",
      intro: accept
        ? (String(reserve.number).startsWith("D") ? `Désordre ${reserve.number} repris, avec la photo du ST. Le client le voit sur son lien.` : `Réserve n° ${reserve.number} levée, avec la photo du ST. Quand toutes ses réserves sont levées, son solde se débloque dans Paiements.`)
        : `La réserve n° ${reserve.number} redevient à lever. Le ST voit votre motif sur son lien.`,
      body: h("label", { class: "tr-field" }, [h("span", { text: accept ? "Commentaire" : "Motif" }), note]),
      submitLabel: accept ? "Valider" : "Refuser",
      onSubmit: async () => {
        if (!accept && !note.value.trim()) throw new Error("Dites au ST ce qui manque.");
        await api(recUrl(`/reserves/${reserve.id}/${accept ? "valider" : "refuser"}`), { method: "POST", body: { note: note.value } });
        await refreshAll(accept ? "Levée validée." : "Levée refusée.");
      },
    });
  }

  function sendReceptionSheet() {
    const rows = recData.recipients.map((recipient) => ({ recipient, box: h("input", { type: "checkbox", checked: true }) }));
    const extra = h("input", { type: "email", placeholder: "autre@adresse.fr", autocomplete: "email" });
    sheet({
      title: "Envoyer le PV",
      intro: "Le client reçoit le PV signé ; chaque sous-traitant reçoit l'extrait de ses réserves (ou « sans réserve »).",
      body: [
        rows.length ? rows.map(({ recipient, box }) => h("label", { class: "tr-check" }, [box, h("span", {}, [h("strong", { text: recipient.name || recipient.email }), ` · ${recipient.role}`, h("br"), h("small", { text: recipient.email })])]))
          : h("p", { class: "tr-field-hint", text: "Aucune adresse connue pour le client ni les ST : saisissez-en une." }),
        h("label", { class: "tr-field" }, [h("span", { text: "Autre destinataire (reçoit le PV)" }), extra]),
      ],
      submitLabel: "Envoyer",
      onSubmit: async () => {
        const recipients = rows.filter(({ box }) => box.checked).map(({ recipient }) => ({ email: recipient.email, name: recipient.name, stKey: recipient.stKey || null }));
        if (extra.value.trim()) recipients.push({ email: extra.value.trim() });
        if (!recipients.length) throw new Error("Choisissez au moins un destinataire.");
        const { results } = await api(recUrl("/envoi"), { method: "POST", body: { recipients } });
        const failed = results.filter((result) => !result.ok);
        toast(failed.length ? `${failed.length} envoi(s) en échec : ${failed.map((result) => result.email).join(", ")}` : `PV envoyé à ${results.length} destinataire${results.length > 1 ? "s" : ""}.`, failed.length ? "error" : "ok");
        reloadReception();
      },
    });
  }

  // ---------- Routage ----------
  async function route(options) {
    const keepScroll = options?.keepScroll === true;
    const scrollY = window.scrollY;
    document.querySelectorAll(".tr-fab[data-rec]").forEach((node) => node.remove());
    // « …/messages/pour-moi » : ouverture depuis le résumé du jour, directement sur le filtre « Pour moi ».
    if (/^#chantier\/[^/]+\/messages\/pour-moi$/.test(location.hash)) {
      msg.startFilter = "forme";
      history.replaceState(null, "", location.hash.replace(/\/pour-moi$/, ""));
    }
    const match = location.hash.match(/^#chantier\/([^/]+)(?:\/(planning|materiel|visites|reception|plans|messages|photos|documents))?$/);
    const visit = location.hash.match(/^#chantier\/([^/]+)\/visites\/(\d+|local-[0-9a-f-]{36})$/);
    net.cachedAt = null;
    drawNetBar();
    await refreshPending();
    try {
      if (visit) await renderVisit(decodeURIComponent(visit[1]), visit[2]);
      else if (match) await renderDetail(decodeURIComponent(match[1]), match[2] || "avancement");
      else await renderList();
      window.scrollTo({ top: keepScroll ? scrollY : 0 });
    } catch (failure) {
      fill(root, h("div", { class: "tr-empty-block" }, [
        h("strong", { text: "Impossible d'afficher cette page" }),
        h("p", { text: failure.message }),
        h("a", { class: "tr-btn primary", href: "#", text: "Revenir à mes chantiers" }),
      ]));
    }
  }

  window.addEventListener("hashchange", route);
  route().then(() => sync());
})();
