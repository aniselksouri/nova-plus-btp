"use strict";

// Nova Prod — espace invité (sous-traitant ou client), ouvert par un lien personnel.
// Le jeton est après « # » : il n'est jamais envoyé dans l'adresse, seulement dans le corps des requêtes.
// Le serveur renvoie la fiche déjà filtrée ; cette page ne fait que l'afficher.

(() => {
  // Le jeton reste dans l'adresse (après « # », jamais envoyé au serveur par le navigateur) :
  // un favori ou un raccourci sur l'écran d'accueil rouvre le chantier.
  const TOKEN = decodeURIComponent(location.hash.slice(1));
  const MAX_SIDE = 1800;
  const view = document.getElementById("view");
  // « ?onglet=messages » : ouverture depuis l'e-mail de notification, directement sur le fil (marqué lu).
  const START_TAB = new URLSearchParams(location.search).get("onglet") === "messages" ? "messages" : null;
  const state = { data: null, tab: START_TAB, replyTo: null, photo: null, voice: null, draft: "" };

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
  const dateFr = (value, options = { day: "numeric", month: "long", year: "numeric" }) => (value ? new Date(value.length === 10 ? `${value}T12:00:00` : value).toLocaleDateString("fr-FR", options) : "");
  const timeFr = (value) => new Date(value).toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit" });
  const dayKey = (value) => new Date(value).toLocaleDateString("fr-FR", { weekday: "long", day: "numeric", month: "long" });
  const range = (from, to) => (from && to ? `du ${dateFr(from, { day: "numeric", month: "long" })} au ${dateFr(to)}` : "Dates à venir");

  async function api(path, body = {}) {
    const response = await fetch(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ token: TOKEN, ...body }), cache: "no-store" });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      const error = new Error(data.error || "Une erreur est survenue. Réessayez.");
      error.status = response.status;
      throw error;
    }
    return data;
  }

  function toast(message, kind = "ok") {
    const node = h("div", { class: `iv-toast ${kind}`, role: "status", text: message });
    document.body.append(node);
    requestAnimationFrame(() => node.classList.add("show"));
    setTimeout(() => (node.classList.remove("show"), setTimeout(() => node.remove(), 250)), 3200);
  }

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

  // ---------- Chargement ----------
  async function load({ keepTab = true, scroll = false, seen = state.tab === "messages" } = {}) {
    if (!TOKEN) return closed("Lien incomplet", "Ouvrez le lien reçu par e-mail ou par message, en entier.");
    try {
      state.data = await api("/api/invite/view", { seen });
    } catch (error) {
      if (error.status === 404 || error.status === 410) return closed(error.status === 404 ? "Lien invalide" : "Lien désactivé", error.message);
      return fill(view, h("div", { class: "iv-card" }, [h("p", { text: error.message }), h("button", { class: "iv-btn", type: "button", text: "Réessayer", onclick: () => load() })]));
    }
    const d = state.data;
    document.getElementById("company").textContent = d.company.name;
    document.title = `${d.project.name} · Suivi de chantier`;
    if (d.company.hasLogo) Object.assign(document.getElementById("logo"), { src: "/api/public/logo", hidden: false, alt: d.company.name });
    if (!keepTab || !state.tab) state.tab = "chantier";
    draw();
    if (scroll) requestAnimationFrame(() => window.scrollTo({ top: document.documentElement.scrollHeight }));
  }

  function closed(title, message) {
    fill(view, h("div", { class: "iv-card iv-closed" }, [h("h1", { text: title }), h("p", { text: message })]));
  }

  // ---------- Écran ----------
  function draw() {
    const d = state.data;
    const st = d.guest.kind === "st";
    const tabs = [["chantier", st ? "Mes lots" : "Avancement"], ["photos", "Photos"], ["messages", st ? "Équipe" : "Messages"]];
    fill(view,
      h("section", { class: "iv-hero" }, [
        h("p", { class: "iv-kicker", text: st ? `Accès sous-traitant · ${d.guest.name}` : `Bonjour ${d.guest.name}` }),
        h("h1", { text: d.project.name }),
        d.project.address ? h("a", { class: "iv-address", href: `https://maps.google.com/?q=${encodeURIComponent(d.project.address)}`, target: "_blank", rel: "noopener", text: d.project.address }) : null,
      ]),
      h("nav", { class: "iv-tabs", "aria-label": "Sections" }, tabs.map(([key, label]) => h("button", {
        type: "button", class: state.tab === key ? "active" : "", "aria-current": state.tab === key ? "page" : null,
        onclick: () => {
          state.tab = key;
          // Ouvrir le fil le marque lu côté serveur (la pastille disparaît aussi au prochain chargement).
          if (key === "messages" && d.unread) load({ scroll: true, seen: true });
          else draw();
          if (key === "messages") requestAnimationFrame(() => window.scrollTo({ top: document.documentElement.scrollHeight }));
        },
      }, [label, key === "messages" && d.unread && state.tab !== "messages" ? h("span", { text: String(d.unread) }) : null]))),
      state.tab === "chantier" ? (st ? stLots(d) : clientProgress(d)) : state.tab === "photos" ? photos(d) : messages(d),
      h("p", { class: "iv-foot", text: `Lien personnel, valable jusqu'au ${dateFr(d.guest.expiresAt)}. Ne le transférez pas.` }),
    );
  }

  // ---------- Sous-traitant : ses lots ----------
  function stLots(d) {
    if (!d.lots.length) return h("div", { class: "iv-card" }, h("p", { class: "iv-muted", text: "Aucun lot ne vous est attribué sur ce chantier pour le moment." }));
    return h("div", { class: "iv-list" }, [receptionCard(d), ...d.lots.map((lot) => h("article", { class: "iv-card iv-lot" }, [
      h("div", { class: "iv-lot-head" }, [h("h2", { text: lot.name }), h("span", { class: `iv-chip ${lot.phase}`, text: lot.confirmed && lot.phase === "confirmed" ? "Dates confirmées" : lot.phaseLabel })]),
      h("p", { class: "iv-dates", text: range(lot.startsOn, lot.endsOn) }),
      bar(lot.progress),
      lot.canConfirm ? h("button", { class: "iv-btn primary", type: "button", text: "Je confirme ces dates", onclick: (event) => confirmDates(lot, event.currentTarget) }) : null,
      !lot.canConfirm && lot.confirmed ? h("p", { class: "iv-ok", text: "✓ Vous avez confirmé ces dates." }) : null,
      claimLine(lot),
      lot.progress < 100 ? h("button", { class: "iv-btn", type: "button", text: "Déclarer mon avancement", onclick: () => claimSheet(lot) }) : null,
    ]))]);
  }

  // Libellé et pourcentage au-dessus d'une barre fine : lisible à 0 % comme à 100 %.
  function bar(value, label = "Avancement") {
    return h("div", { class: "iv-progress" }, [
      h("div", { class: "iv-progress-head" }, [h("span", { text: label }), h("strong", { text: pct(value) })]),
      h("div", { class: "iv-bar", role: "img", "aria-label": `${label} ${pct(value)}` }, h("span", { style: { width: `${Math.max(0, Math.min(100, value))}%` } })),
    ]);
  }

  function claimLine(lot) {
    const c = lot.claim;
    if (!c) return null;
    if (c.status === "pending") return h("p", { class: "iv-claim pending", text: `${c.percent} % déclaré le ${dateFr(c.at, { day: "numeric", month: "long" })} : en attente de validation par le chargé de projet.` });
    if (c.status === "accepted") return h("p", { class: "iv-claim ok", text: `${c.percent} % validé le ${dateFr(c.decidedAt, { day: "numeric", month: "long" })}.` });
    return h("p", { class: "iv-claim no", text: `${c.percent} % non validé${c.note ? ` : ${c.note}` : "."}` });
  }

  async function confirmDates(lot, button) {
    button.disabled = true;
    try {
      await api("/api/invite/confirm", { lotId: lot.id });
      toast("Dates confirmées. Merci !");
      await load();
    } catch (error) {
      toast(error.message, "error");
      button.disabled = false;
    }
  }

  function claimSheet(lot) {
    let percent = null;
    let photo = null;
    const error = h("p", { class: "iv-error", role: "alert" });
    const steps = state.data.steps.filter((step) => step !== lot.progress && step > 0);
    const preview = h("div", { class: "iv-shot" }, h("span", { text: "Photo obligatoire" }));
    const exact = h("input", { type: "number", min: 0, max: 100, step: 1, inputmode: "numeric", "aria-label": "Avancement exact en %" });
    exact.addEventListener("input", () => {
      const value = Math.round(Number(exact.value));
      percent = exact.value === "" || !Number.isFinite(value) ? null : Math.max(0, Math.min(100, value));
      form.querySelectorAll(".iv-steps button").forEach((b) => b.setAttribute("aria-checked", String(Number.parseInt(b.textContent, 10) === percent)));
    });
    const note = h("textarea", { rows: 2, maxlength: 500, placeholder: "Précision (facultatif)" });
    const submit = h("button", { class: "iv-btn primary", type: "submit", text: "Envoyer la déclaration" });
    const overlay = h("div", { class: "iv-overlay", onclick: (event) => event.target === overlay && close() });
    const close = () => overlay.remove();
    const form = h("form", { class: "iv-sheet", "aria-label": `Avancement ${lot.name}` }, [
      h("h2", { text: lot.name }),
      h("p", { class: "iv-muted", text: `Aujourd'hui à ${pct(lot.progress)}. Le chargé de projet valide votre déclaration.` }),
      h("div", { class: "iv-steps", role: "radiogroup", "aria-label": "Nouvel avancement" }, steps.map((step) => h("button", {
        type: "button", role: "radio", "aria-checked": "false", text: `${step} %`,
        onclick: (event) => {
          percent = step;
          exact.value = step;
          form.querySelectorAll(".iv-steps button").forEach((b) => b.setAttribute("aria-checked", String(b === event.currentTarget)));
        },
      }))),
      // Valeur exacte au pourcentage près (retours HSM du 14/12), en plus des raccourcis.
      h("label", { class: "iv-exact" }, [h("span", { text: "ou valeur exacte" }), exact, h("span", { text: "%" })]),
      h("label", { class: "iv-btn iv-file" }, [
        h("input", { type: "file", accept: "image/*", capture: "environment", class: "iv-hidden", onchange: async (event) => {
          try {
            photo = await readPhoto(event.target.files[0]);
            fill(preview, h("img", { src: photo.dataUrl, alt: "Photo jointe" }));
          } catch (failure) {
            error.textContent = failure.message;
          }
        } }),
        "📷 Prendre la photo",
      ]),
      preview, note, error,
      h("div", { class: "iv-row" }, [h("button", { class: "iv-btn", type: "button", text: "Annuler", onclick: close }), submit]),
    ]);
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      if (percent === null) return (error.textContent = "Choisissez le nouvel avancement.");
      if (percent === Math.round(lot.progress)) return (error.textContent = `Le lot est déjà à ${percent} %.`);
      if (!photo) return (error.textContent = "Ajoutez une photo de l'avancement.");
      submit.disabled = true;
      try {
        await api("/api/invite/avancement", { lotId: lot.id, percent, photo, note: note.value });
        close();
        toast("Déclaration envoyée au chargé de projet.");
        await load();
      } catch (failure) {
        error.textContent = failure.message;
        submit.disabled = false;
      }
    });
    overlay.append(form);
    document.body.append(overlay);
  }

  // ---------- Réception : réserves (ST : les siennes, à lever ; client : le PV et leur état) ----------
  function reserveStatus(reserve) {
    if (reserve.status === "reported") return h("span", { class: "iv-chip proposed", text: "En cours d'examen" });
    if (reserve.status === "refused") return h("span", { class: "iv-chip", text: "Hors garantie" });
    if (reserve.status === "lifted") return h("span", { class: "iv-chip done", text: reserve.liftedAt ? `Levée le ${dateFr(reserve.liftedAt, { day: "numeric", month: "short" })}` : "Levée" });
    if (reserve.status === "declared") return h("span", { class: "iv-chip confirmed", text: "Levée en vérification" });
    return h("span", { class: `iv-chip ${reserve.late ? "late" : "proposed"}`, text: `${reserve.late ? "En retard · " : "Avant le "}${dateFr(reserve.dueOn, { day: "numeric", month: "short" })}` });
  }

  function reserveItem(reserve, { st }) {
    return h("li", { class: "iv-reserve" }, [
      h("button", { type: "button", class: "iv-reserve-photo", style: { backgroundImage: `url("${reserve.photoUrl}")` }, "aria-label": `Photo ${String(reserve.number).startsWith("D") ? "du désordre" : "de la réserve"} n° ${reserve.number}`, onclick: () => viewer({ url: reserve.photoUrl, lotName: reserve.lotName, caption: reserve.description }) }),
      h("div", { class: "iv-reserve-main" }, [
        h("div", { class: "iv-lot-head" }, [h("strong", { text: [`N° ${reserve.number}`, reserve.lotName].filter(Boolean).join(" · ") }), reserveStatus(reserve)]),
        h("p", { text: reserve.description }),
        reserve.refusal ? h("p", { class: "iv-claim no", text: reserve.status === "refused" ? `Motif : ${reserve.refusal}` : `Levée non validée : ${reserve.refusal}` }) : null,
        reserve.reportedOn && !st ? h("p", { class: "iv-muted small", text: `Signalé le ${dateFr(reserve.reportedOn)}` }) : null,
        reserve.status === "declared" && st ? h("p", { class: "iv-claim pending", text: "Déclarée levée : le chargé de projet vérifie votre photo." }) : null,
        reserve.liftPhotoUrl ? h("button", { type: "button", class: "iv-link", text: "Voir la photo de la levée", onclick: () => viewer({ url: reserve.liftPhotoUrl, lotName: reserve.lotName, caption: `Levée · ${reserve.description}` }) }) : null,
        st && reserve.status === "open" ? h("button", { class: "iv-btn primary", type: "button", text: String(reserve.number).startsWith("D") ? "Désordre repris" : "Réserve levée", onclick: () => reserveSheet(reserve) }) : null,
      ]),
    ]);
  }

  function receptionCard(d) {
    const r = d.reception;
    if (!r) return null;
    const st = d.guest.kind === "st";
    const done = r.total - r.open;
    return h("article", { class: "iv-card iv-reception" }, [
      h("div", { class: "iv-lot-head" }, [
        h("h2", { text: st ? "Vos réserves" : "Réception des travaux" }),
        r.total ? h("span", { class: `iv-chip ${r.open ? "proposed" : "done"}`, text: r.open ? `${r.open} à lever` : "Toutes levées" }) : h("span", { class: "iv-chip done", text: "Sans réserve" }),
      ]),
      h("p", { class: "iv-muted", text: st
        ? (r.total ? `Réception signée le ${dateFr(r.receivedOn)}. Levez chaque réserve avant sa date, puis déclarez-la avec une photo.` : `Réception signée le ${dateFr(r.receivedOn)} : aucune réserve sur vos lots.`)
        : `PV signé le ${dateFr(r.receivedOn)}${r.signerName ? ` par ${r.signerName}` : ""}. ${r.total ? `${done} réserve${done > 1 ? "s" : ""} levée${done > 1 ? "s" : ""} sur ${r.total}.` : "Travaux acceptés sans réserve."}` }),
      r.reserves.length ? h("ol", { class: "iv-reserves" }, r.reserves.map((reserve) => reserveItem(reserve, { st }))) : null,
      h("a", { class: "iv-doc", href: r.pdfUrl, target: "_blank", rel: "noopener" }, [h("span", { text: st ? "Mes réserves (état du jour)" : "Procès-verbal de réception signé" }), h("strong", { text: "PDF" })]),
      warrantyBlock(r.warranty, st),
    ]);
  }

  // Garantie de parfait achèvement : un an après le PV. Le client signale un défaut, photo à l'appui ;
  // le ST voit les désordres de ses lots une fois qualifiés et déclare leur reprise.
  function warrantyBlock(w, st) {
    if (!w || (st && !w.items.length)) return null;
    const waiting = w.items.filter((item) => ["reported", "open", "declared"].includes(item.status)).length;
    return h("section", { class: "iv-warranty" }, [
      h("div", { class: "iv-lot-head" }, [
        h("h3", { text: st ? "Désordres à reprendre" : "Garantie de parfait achèvement" }),
        w.items.length ? h("span", { class: `iv-chip ${waiting ? "proposed" : "done"}`, text: waiting ? `${waiting} en cours` : "Tout est traité" }) : null,
      ]),
      h("p", { class: "iv-muted", text: st
        ? "Signalés par le client pendant l'année de garantie : reprenez-les avant la date, puis déclarez la reprise avec une photo."
        : w.active
          ? `Jusqu'au ${dateFr(w.endsOn)}. Un défaut apparaît (fuite, fissure, porte qui frotte…) ? Signalez-le avec une photo : l'entreprise l'examine et revient vers vous.`
          : `Terminée le ${dateFr(w.endsOn)}. Pour un problème, contactez directement l'entreprise.` }),
      w.items.length ? h("ol", { class: "iv-reserves" }, w.items.map((item) => reserveItem(item, { st }))) : null,
      w.canReport ? h("button", { class: "iv-btn primary", type: "button", text: "Signaler un défaut", onclick: defectSheet }) : null,
    ]);
  }

  function defectSheet() {
    let photo = null;
    const error = h("p", { class: "iv-error", role: "alert" });
    const preview = h("div", { class: "iv-shot" }, h("span", { text: "Photo obligatoire" }));
    const exact = h("input", { type: "number", min: 0, max: 100, step: 1, inputmode: "numeric", "aria-label": "Avancement exact en %" });
    exact.addEventListener("input", () => {
      const value = Math.round(Number(exact.value));
      percent = exact.value === "" || !Number.isFinite(value) ? null : Math.max(0, Math.min(100, value));
      form.querySelectorAll(".iv-steps button").forEach((b) => b.setAttribute("aria-checked", String(Number.parseInt(b.textContent, 10) === percent)));
    });
    const description = h("textarea", { rows: 3, maxlength: 1000, placeholder: "Où, et ce que vous voyez : « fuite sous le lavabo de la salle de bain »…" });
    const submit = h("button", { class: "iv-btn primary", type: "submit", text: "Envoyer le signalement" });
    const overlay = h("div", { class: "iv-overlay", onclick: (event) => event.target === overlay && close() });
    const close = () => overlay.remove();
    const form = h("form", { class: "iv-sheet", "aria-label": "Signaler un défaut" }, [
      h("h2", { text: "Signaler un défaut" }),
      h("p", { class: "iv-muted", text: "Garantie de parfait achèvement : l'entreprise examine chaque signalement et vous répond ici." }),
      description,
      h("label", { class: "iv-btn iv-file" }, [
        h("input", { type: "file", accept: "image/*", capture: "environment", class: "iv-hidden", onchange: async (event) => {
          try {
            photo = await readPhoto(event.target.files[0]);
            fill(preview, h("img", { src: photo.dataUrl, alt: "Photo jointe" }));
          } catch (failure) {
            error.textContent = failure.message;
          }
        } }),
        "📷 Photo du défaut",
      ]),
      preview, error,
      h("div", { class: "iv-row" }, [h("button", { class: "iv-btn", type: "button", text: "Annuler", onclick: close }), submit]),
    ]);
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      if (!description.value.trim()) return (error.textContent = "Décrivez le défaut constaté.");
      if (!photo) return (error.textContent = "Ajoutez une photo du défaut.");
      submit.disabled = true;
      try {
        await api("/api/invite/desordre", { description: description.value, photo });
        close();
        toast("Signalement envoyé. L'entreprise va l'examiner.");
        await load();
      } catch (failure) {
        error.textContent = failure.message;
        submit.disabled = false;
      }
    });
    overlay.append(form);
    document.body.append(overlay);
    description.focus();
  }

  function reserveSheet(reserve) {
    let photo = null;
    const error = h("p", { class: "iv-error", role: "alert" });
    const preview = h("div", { class: "iv-shot" }, h("span", { text: "Photo obligatoire" }));
    const exact = h("input", { type: "number", min: 0, max: 100, step: 1, inputmode: "numeric", "aria-label": "Avancement exact en %" });
    exact.addEventListener("input", () => {
      const value = Math.round(Number(exact.value));
      percent = exact.value === "" || !Number.isFinite(value) ? null : Math.max(0, Math.min(100, value));
      form.querySelectorAll(".iv-steps button").forEach((b) => b.setAttribute("aria-checked", String(Number.parseInt(b.textContent, 10) === percent)));
    });
    const note = h("textarea", { rows: 2, maxlength: 500, placeholder: "Ce que vous avez fait (facultatif)" });
    const defect = String(reserve.number).startsWith("D");
    const submit = h("button", { class: "iv-btn primary", type: "submit", text: defect ? "Déclarer le désordre repris" : "Déclarer la réserve levée" });
    const overlay = h("div", { class: "iv-overlay", onclick: (event) => event.target === overlay && close() });
    const close = () => overlay.remove();
    const form = h("form", { class: "iv-sheet", "aria-label": `${defect ? "Désordre" : "Réserve"} n° ${reserve.number}` }, [
      h("h2", { text: `${defect ? "Désordre" : "Réserve"} n° ${reserve.number}` }),
      h("p", { class: "iv-muted", text: `${reserve.lotName} · ${reserve.description}` }),
      h("label", { class: "iv-btn iv-file" }, [
        h("input", { type: "file", accept: "image/*", capture: "environment", class: "iv-hidden", onchange: async (event) => {
          try {
            photo = await readPhoto(event.target.files[0]);
            fill(preview, h("img", { src: photo.dataUrl, alt: "Photo jointe" }));
          } catch (failure) {
            error.textContent = failure.message;
          }
        } }),
        defect ? "📷 Photo après reprise" : "📷 Photo de la réserve levée",
      ]),
      preview, note, error,
      h("p", { class: "iv-muted", text: "Le chargé de projet vérifie votre photo avant de valider la levée." }),
      h("div", { class: "iv-row" }, [h("button", { class: "iv-btn", type: "button", text: "Annuler", onclick: close }), submit]),
    ]);
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      if (!photo) return (error.textContent = "Ajoutez une photo de la réserve levée.");
      submit.disabled = true;
      try {
        await api("/api/invite/reserve", { reserveId: reserve.id, photo, note: note.value });
        close();
        toast(defect ? "Reprise déclarée. Le chargé de projet va vérifier." : "Levée déclarée. Le chargé de projet va vérifier.");
        await load();
      } catch (failure) {
        error.textContent = failure.message;
        submit.disabled = false;
      }
    });
    overlay.append(form);
    document.body.append(overlay);
  }

  // Documents à signer (Prod 2) : le lien de signature part par e-mail ; ici, l'état et les PDF.
  function signaturesCard(d) {
    const docs = d.signatures || [];
    if (!docs.length) return null;
    const waiting = docs.filter((doc) => doc.status === "sent").length;
    return h("article", { class: "iv-card iv-signatures" }, [
      h("div", { class: "iv-lot-head" }, [
        h("h2", { text: "Documents à signer" }),
        h("span", { class: `iv-chip ${waiting ? "proposed" : "done"}`, text: waiting ? `${waiting} en attente` : "Tout est signé" }),
      ]),
      waiting ? h("p", { class: "iv-muted", text: "Le lien de signature vous a été envoyé par e-mail. Vous recevrez un code de confirmation au moment de signer." }) : null,
      ...docs.map((doc) => h("div", { class: "iv-signdoc" }, [
        h("div", {}, [
          h("strong", { text: doc.title }),
          h("span", { class: "iv-muted", text: doc.status === "signed" ? `${doc.categoryLabel} · signé le ${dateFr(doc.signedAt)}` : `${doc.categoryLabel} · envoyé le ${dateFr(doc.sentAt)}` }),
        ]),
        h("a", { class: "iv-doc", href: doc.signedUrl || doc.documentUrl, target: "_blank", rel: "noopener" }, [h("span", { text: doc.status === "signed" ? "Exemplaire signé" : "Lire" }), h("strong", { text: "PDF" })]),
      ])),
    ]);
  }

  // ---------- Client : avancement ----------
  function clientProgress(d) {
    const value = Math.max(0, Math.min(100, d.progress || 0));
    return h("div", { class: "iv-list" }, [
      h("article", { class: "iv-card iv-global" }, [
        h("div", { class: "iv-ring", style: { "--p": `${value * 3.6}deg` } }, h("strong", { text: pct(value) })),
        h("div", {}, [h("h2", { text: "Avancement du chantier" }), d.project.startDate ? h("p", { class: "iv-muted", text: `Démarré le ${dateFr(d.project.startDate)}` }) : null]),
      ]),
      (d.signatures || []).some((doc) => doc.status === "sent") ? signaturesCard(d) : null,
      receptionCard(d),
      h("article", { class: "iv-card" }, [h("h2", { text: "Par lot" }), ...d.lots.map((lot) => h("div", { class: "iv-lotline" }, bar(lot.progress, lot.name)))]),
      d.visits.length ? h("article", { class: "iv-card" }, [
        h("h2", { text: "Comptes rendus de visite" }),
        ...d.visits.map((visit) => h("a", { class: "iv-doc", href: visit.url, target: "_blank", rel: "noopener" }, [h("span", { text: `Visite du ${dateFr(visit.visitedOn)}` }), h("strong", { text: "PDF" })])),
      ]) : null,
      (d.signatures || []).length && !(d.signatures || []).some((doc) => doc.status === "sent") ? signaturesCard(d) : null,
    ]);
  }

  // ---------- Photos ----------
  function photos(d) {
    if (!d.photos.length) return h("div", { class: "iv-card" }, h("p", { class: "iv-muted", text: "Pas encore de photo." }));
    return h("div", { class: "iv-grid" }, d.photos.map((photo) => h("button", {
      type: "button", class: "iv-tile", "aria-label": `Photo${photo.lotName ? ` ${photo.lotName}` : ""} du ${dateFr(photo.at)}`, onclick: () => viewer(photo),
    }, [h("img", { src: photo.url, alt: "", loading: "lazy" }), photo.lotName ? h("span", { text: photo.lotName }) : null])));
  }

  function viewer(photo) {
    const overlay = h("div", { class: "iv-viewer", role: "dialog", "aria-label": "Photo", onclick: () => overlay.remove() }, [
      h("img", { src: photo.url, alt: photo.caption || "" }),
      h("p", {}, [photo.lotName ? h("strong", { text: `${photo.lotName} · ` }) : null, dateFr(photo.at), photo.caption ? h("span", { text: ` — ${photo.caption}` }) : null]),
      h("button", { type: "button", class: "iv-close", "aria-label": "Fermer", text: "×" }),
    ]);
    document.body.append(overlay);
  }

  // ---------- Messages ----------
  function messages(d) {
    const days = [];
    for (const m of d.messages) {
      const key = dayKey(m.at);
      if (!days.length || days[days.length - 1].key !== key) days.push({ key, items: [] });
      days[days.length - 1].items.push(m);
    }
    d.unread = 0;
    return h("div", { class: "iv-thread-wrap" }, [
      h("p", { class: "iv-muted iv-who", text: d.guest.kind === "st" ? "Fil de l'équipe : l'entreprise et les artisans du chantier." : "Vos échanges avec l'entreprise." }),
      d.messages.length
        ? h("ol", { class: "iv-thread" }, days.map((day) => [h("li", { class: "iv-day", text: day.key }), ...day.items.map(bubble)]))
        : h("div", { class: "iv-card" }, h("p", { class: "iv-muted", text: "Aucun message pour le moment. Posez votre question ici." })),
      composer(),
    ]);
  }

  function bubble(m) {
    return h("li", { class: `iv-msg ${m.mine ? "mine" : ""}${m.forMe ? " for-me" : ""}`, id: `m-${m.id}` }, [
      h("div", { class: "iv-msg-head" }, [h("strong", { text: m.mine ? "Vous" : m.author }), h("span", { text: timeFr(m.at) }), m.forMe ? h("span", { class: "iv-for-me", text: "Pour vous" }) : null]),
      m.replyTo ? h("p", { class: "iv-quote" }, [h("strong", { text: m.replyTo.author }), ` ${m.replyTo.body || (m.replyTo.hasAudio ? "Message vocal" : "Photo")}`]) : null,
      m.photo ? h("button", { type: "button", class: "iv-msg-photo", onclick: () => viewer({ url: m.photo.url, lotName: m.photo.lotName, at: m.at, caption: m.body }) }, h("img", { src: m.photo.url, alt: "Photo jointe", loading: "lazy" })) : null,
      m.audio ? voicePlayer(m.audio) : null,
      m.body ? h("p", { class: "iv-msg-body" }, withMentions(m.body, m.mentions)) : null,
      m.mine ? null : h("button", { type: "button", class: "iv-link", text: "Répondre", onclick: () => ((state.replyTo = m), draw(), document.querySelector(".iv-composer textarea")?.focus()) }),
    ]);
  }

  function withMentions(body, names = []) {
    const list = names.filter(Boolean).sort((a, b) => b.length - a.length);
    if (!list.length) return body;
    const escape = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const parts = [];
    let last = 0;
    for (const match of body.matchAll(new RegExp(`@(${list.map(escape).join("|")})`, "g"))) {
      parts.push(body.slice(last, match.index), h("span", { class: "iv-mention", text: match[0] }));
      last = match.index + match[0].length;
    }
    parts.push(body.slice(last));
    return parts;
  }

  // ---------- Vocal : lecture et enregistrement ----------
  const clock = (seconds) => `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, "0")}`;
  const VOICE_MAX = 180;
  let playing = null;
  function voicePlayer(audio, { local = false } = {}) {
    const total = Number(audio.seconds) || 0;
    const bar = h("span", { class: "iv-voice-fill" });
    const time = h("span", { class: "iv-voice-time", text: clock(total) });
    const button = h("button", { type: "button", class: "iv-voice-play", "aria-label": "Écouter le vocal" });
    const box = h("div", { class: "iv-voice", "data-state": "idle" }, [button, h("span", { class: "iv-voice-track", "aria-hidden": "true" }, bar), time]);
    let player = null;
    button.addEventListener("click", async () => {
      try {
        if (!player) {
          box.dataset.state = "load";
          let src = audio.url;
          if (!local) {
            const response = await fetch(audio.url);
            if (!response.ok) throw new Error("introuvable");
            src = URL.createObjectURL(await response.blob());
          }
          player = new Audio(src);
          player.addEventListener("timeupdate", () => {
            const length = Number.isFinite(player.duration) && player.duration > 0 ? player.duration : total;
            bar.style.width = `${length ? Math.min(100, (player.currentTime / length) * 100) : 0}%`;
            time.textContent = clock(player.currentTime);
          });
          player.addEventListener("ended", () => { box.dataset.state = "idle"; bar.style.width = "0%"; time.textContent = clock(total); });
          player.addEventListener("pause", () => { if (!player.ended) box.dataset.state = "pause"; });
        }
        if (!player.paused) return player.pause();
        if (playing && playing !== player) playing.pause();
        playing = player;
        await player.play();
        box.dataset.state = "play";
      } catch {
        box.dataset.state = "idle";
        toast("Lecture impossible : vérifiez le réseau puis réessayez.", "error");
      }
    });
    return box;
  }

  const rec = { state: "idle", recorder: null, stream: null, chunks: [], startedAt: 0, timer: null, cancelled: false };
  const voiceSupported = () => Boolean(navigator.mediaDevices?.getUserMedia && window.MediaRecorder);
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
      return toast("Micro refusé : autorisez le micro pour cette page dans les réglages du téléphone.", "error");
    }
    const mime = ["audio/mp4", "audio/mp4;codecs=mp4a.40.2", "audio/webm;codecs=opus", "audio/webm", "audio/ogg;codecs=opus"].find((type) => MediaRecorder.isTypeSupported?.(type)) || "";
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
      const blob = new Blob(rec.chunks, { type: String(rec.recorder.mimeType || mime || "audio/mp4").replace(/^video\//, "audio/") });
      const cancelled = rec.cancelled;
      Object.assign(rec, { state: "idle", recorder: null, stream: null, chunks: [] });
      if (!cancelled) {
        if (seconds < 1 || blob.size < 200) toast("Vocal trop court : appuyez, parlez, puis appuyez sur Terminer.", "error");
        else state.voice = { dataUrl: await blobToDataUrl(blob), seconds: Math.max(1, Math.round(seconds)), url: URL.createObjectURL(blob) };
      }
      draw();
    });
    rec.recorder.start(1000);
    rec.timer = setInterval(() => {
      const elapsed = (Date.now() - rec.startedAt) / 1000;
      const node = document.querySelector(".iv-rec-time");
      if (node) node.textContent = `${clock(elapsed)} / ${clock(VOICE_MAX)}`;
      if (elapsed >= VOICE_MAX) stopRecording();
    }, 250);
    draw();
  }
  function stopRecording(cancel = false) {
    if (rec.state !== "recording" || !rec.recorder) return;
    rec.cancelled = cancel;
    try { rec.recorder.stop(); } catch { /* déjà arrêté */ }
  }

  function composer() {
    const textarea = h("textarea", { rows: 1, maxlength: 4000, placeholder: "Votre message…", "aria-label": "Message" });
    textarea.value = state.draft;
    const send = h("button", { type: "submit", class: "iv-btn primary iv-send", text: "Envoyer" });
    const mic = h("button", { type: "button", class: "iv-icon iv-mic", "aria-label": "Enregistrer un vocal", title: "Message vocal", onclick: startRecording }, h("span", { "aria-hidden": "true", text: "🎤" }));
    const hasContent = () => Boolean(textarea.value.trim() || state.photo || state.voice);
    const swap = () => { const content = hasContent(); send.hidden = !content && voiceSupported(); mic.hidden = content || !voiceSupported(); };
    textarea.addEventListener("input", () => {
      state.draft = textarea.value;
      textarea.style.height = "auto";
      textarea.style.height = `${Math.min(160, textarea.scrollHeight)}px`;
      swap();
    });
    const recording = rec.state === "recording";
    const form = h("form", { class: "iv-composer" }, [
      state.replyTo ? h("div", { class: "iv-replying" }, [
        h("span", {}, [h("strong", { text: `Réponse à ${state.replyTo.author}` }), ` ${(state.replyTo.body || (state.replyTo.audio ? "Message vocal" : "Photo")).slice(0, 80)}`]),
        h("button", { type: "button", "aria-label": "Annuler la réponse", text: "×", onclick: () => ((state.replyTo = null), draw()) }),
      ]) : null,
      state.photo ? h("div", { class: "iv-attached" }, [h("img", { src: state.photo.dataUrl, alt: "" }), h("span", { text: "Photo jointe" }), h("button", { type: "button", class: "iv-link", text: "Retirer", onclick: () => ((state.photo = null), draw()) })]) : null,
      state.voice ? h("div", { class: "iv-attached iv-voice-attached" }, [voicePlayer({ url: state.voice.url, seconds: state.voice.seconds }, { local: true }), h("span", { text: "Vocal prêt" }), h("button", { type: "button", class: "iv-link", text: "Retirer", onclick: () => ((state.voice = null), draw()) })]) : null,
      recording
        ? h("div", { class: "iv-rec", role: "status", "aria-label": "Enregistrement en cours" }, [
            h("span", { class: "iv-rec-dot", "aria-hidden": "true" }),
            h("span", { class: "iv-rec-time", text: `${clock((Date.now() - rec.startedAt) / 1000)} / ${clock(VOICE_MAX)}` }),
            h("button", { type: "button", class: "iv-link", text: "Annuler", onclick: () => stopRecording(true) }),
            h("button", { type: "button", class: "iv-btn primary", text: "Terminer", onclick: () => stopRecording(false) }),
          ])
        : h("div", { class: "iv-compose-row" }, [
            h("label", { class: "iv-icon", "aria-label": "Joindre une photo" }, [
              h("input", { type: "file", accept: "image/*", class: "iv-hidden", onchange: async (event) => {
                try {
                  state.photo = await readPhoto(event.target.files[0]);
                  draw();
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
    ]);
    swap();
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      if (!hasContent()) return toast("Écrivez un message, enregistrez un vocal ou ajoutez une photo.", "error");
      send.disabled = true;
      try {
        await api("/api/invite/message", {
          body: textarea.value, replyTo: state.replyTo?.id ?? null,
          ...(state.photo ? { photo: state.photo } : {}),
          ...(state.voice ? { audio: { dataUrl: state.voice.dataUrl, seconds: state.voice.seconds } } : {}),
        });
        Object.assign(state, { replyTo: null, photo: null, voice: null, draft: "" });
        await load({ scroll: true });
      } catch (failure) {
        toast(failure.message, "error");
        send.disabled = false;
      }
    });
    return form;
  }

  // Retour sur la page (téléphone sorti de la poche) : nouvelles dates, nouveaux messages.
  document.addEventListener("visibilitychange", () => {
    // Écran verrouillé pendant un vocal : on garde ce qui a été dit (à réécouter avant envoi).
    if (document.visibilityState === "hidden") stopRecording(false);
    if (document.visibilityState === "visible" && state.data && !document.querySelector(".iv-overlay") && !state.draft && !state.photo && !state.voice && rec.state === "idle") load();
  });
  load({ scroll: Boolean(START_TAB) });
})();
