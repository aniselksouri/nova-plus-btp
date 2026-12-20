"use strict";

// Menu unique de Nova+ (cahier des charges du 25/11/2026, § 3.1) : le même menu latéral sur toutes
// les pages (chantiers, commercial, administration), filtré selon le rôle de la personne connectée.
// Page d'accueil selon le rôle (§ 3.2) : la commerciale arrive sur ses leads et devis, l'assistante
// sur la facturation, le chargé de projet sur les chantiers, le patron sur le portefeuille.

(() => {

  // Appli installable : enregistre le service worker (page « pas de réseau », aucune donnée en cache).
  if ("serviceWorker" in navigator && window.isSecureContext) {
    window.addEventListener("load", () => navigator.serviceWorker.register("/sw.js").catch(() => {}));
  }
  const ICONS = {
    home: '<path d="M3 10.5 12 3l9 7.5V20a1 1 0 0 1-1 1h-5v-6H9v6H4a1 1 0 0 1-1-1z"/>',
    leads: '<path d="M4 5h16l-6 8v5l-4 2v-7z"/>',
    quote: '<path d="M7 3h7l5 5v13H7z"/><path d="M14 3v5h5M10 13h6M10 17h6"/>',
    target: '<circle cx="12" cy="12" r="8"/><circle cx="12" cy="12" r="4"/><circle cx="12" cy="12" r=".6"/>',
    coins: '<ellipse cx="12" cy="6" rx="7" ry="3"/><path d="M5 6v6c0 1.7 3.1 3 7 3s7-1.3 7-3V6M5 12v6c0 1.7 3.1 3 7 3s7-1.3 7-3v-6"/>',
    site: '<path d="M3 21h18M5 21V9l7-5 7 5v12"/><path d="M10 21v-6h4v6"/>',
    pdf: '<path d="M7 3h7l5 5v13H7z"/><path d="M14 3v5h5"/><path d="M10 15h5"/>',
    chart: '<path d="M4 20V10M10 20V4M16 20v-7M22 20H2"/>',
    wallet: '<path d="M4 7h15a1 1 0 0 1 1 1v11a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V6a2 2 0 0 1 2-2h11v3"/><path d="M16 13.5h.01"/>',
    invoice: '<rect x="4" y="3" width="16" height="18" rx="2"/><path d="M8 8h8M8 12h8M8 16h5"/>',
    team: '<circle cx="9" cy="8" r="3.2"/><path d="M3 20c.7-3.6 3-5.5 6-5.5s5.3 1.9 6 5.5"/><path d="M16 4.6a3 3 0 0 1 0 6M18 14.8c1.6.8 2.6 2.5 3 5.2"/>',
    book: '<path d="M4 4.5A1.5 1.5 0 0 1 5.5 3H20v15H5.5A1.5 1.5 0 0 0 4 19.5z"/><path d="M4 19.5A1.5 1.5 0 0 0 5.5 21H20v-3"/>',
    calendar: '<rect x="3.5" y="5" width="17" height="15.5" rx="2"/><path d="M3.5 10h17M8 3v4M16 3v4"/>',
    truck: '<path d="M3 6h11v10H3zM14 10h4l3 3v3h-7"/><circle cx="7" cy="18" r="1.8"/><circle cx="17" cy="18" r="1.8"/>',
    folder: '<path d="M3 6.5A1.5 1.5 0 0 1 4.5 5H10l2 2h7.5A1.5 1.5 0 0 1 21 8.5V18a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 18z"/>',
    store: '<path d="M4 9.5 5.5 4h13L20 9.5M4 9.5h16M4 9.5V20h16V9.5M9.5 20v-5h5v5"/>',
    alert: '<path d="M12 4 2.8 20h18.4z"/><path d="M12 10v4.5M12 17.4v.1"/>',
    sliders: '<path d="M4 7h10M18 7h2M4 17h4M12 17h8"/><circle cx="16" cy="7" r="2"/><circle cx="10" cy="17" r="2"/>',
    tag: '<path d="M3 12V4h8l10 10-8 8z"/><circle cx="7.5" cy="8" r="1.3"/>',
    shield: '<path d="M12 3 4.5 6v5.5c0 4.6 3.1 8.2 7.5 9.5 4.4-1.3 7.5-4.9 7.5-9.5V6z"/>',
    logout: '<path d="M14 4h5v16h-5M10 8l-4 4 4 4M6 12h10"/>',
    menu: '<path d="M4 7h16M4 12h16M4 17h16"/>',
    gantt: '<path d="M4 5v14.5h16.5"/><path d="M7.5 8h6M10 12h7M8.5 16h5"/>',
    camera: '<path d="M4 8.5A1.5 1.5 0 0 1 5.5 7h2.3l1.6-2.2h5.2L16.2 7h2.3A1.5 1.5 0 0 1 20 8.5v9A1.5 1.5 0 0 1 18.5 19h-13A1.5 1.5 0 0 1 4 17.5z"/><circle cx="12" cy="12.8" r="3.4"/>',
  };
  const icon = (name) => `<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">${ICONS[name] || ""}</svg>`;

  const ALL = ["admin", "direction_commerciale", "commercial", "conducteur_travaux", "secretariat", "comptabilite"];
  const NOT_SALES = ALL.filter((role) => role !== "commercial");

  // page : "/" (chantiers) ou "/devis.html" ; hash : préfixes reconnus pour l'entrée active.
  const GROUPS = [
    { items: [{ label: "Accueil", icon: "home", page: "/", hash: ["#accueil"], roles: ALL }] },
    {
      // Nova Prod : le terrain (avancement, photos, visites, réception, liens ST et client), depuis le téléphone.
      // En tête du menu pour qu'on le voie ; compteur = ce qui attend le chargé de projet.
      title: "Terrain",
      note: "Nova Prod",
      items: [
        { label: "Mes chantiers", icon: "camera", page: "/terrain.html", hash: [""], grants: ["terrain.read"], fresh: true, badge: { url: "/api/terrain/a-traiter", key: "total", grant: "terrain.write", title: "à traiter sur le terrain (avancements, réserves, désordres)" } },
        { label: "Planning", icon: "gantt", page: "/planning.html", hash: [""], grants: ["terrain.read"] },
      ],
    },
    {
      title: "Commercial",
      items: [
        { label: "Leads", icon: "leads", page: "/devis.html", hash: ["#pipeline", "#lead/"], grants: ["crm.read_all", "crm.read_own"] },
        { label: "Devis", icon: "quote", page: "/devis.html", hash: ["#dossiers", "#dossier/", "#devis/"], grants: ["quotes.read_all", "quotes.read_own"] },
        { label: "Objectifs", icon: "target", page: "/devis.html", hash: ["#tableau-de-bord"], grants: ["goals.view"] },
        { label: "Commissions", icon: "coins", page: "/devis.html", hash: ["#commissions"], grants: ["goals.view", "commissions.all"] },
      ],
    },
    {
      title: "Chantiers",
      items: [
        { label: "Chantiers", icon: "site", page: "/", hash: ["#chantiers"], roles: ALL },
        { label: "Calendrier", icon: "calendar", page: "/", hash: ["#calendrier"], roles: NOT_SALES },
        { label: "Documents chantier", icon: "folder", page: "/", hash: ["#documents"], roles: NOT_SALES },
        { label: "Devis PDF (historique)", icon: "pdf", page: "/", hash: ["#import-pdf"], roles: NOT_SALES },
      ],
    },
    {
      // Commander relève du bureau ; le terrain (Nova Prod) ne fera que constater la livraison.
      title: "Achats",
      items: [
        { label: "Suivi commande", icon: "truck", page: "/", hash: ["#commandes"], roles: NOT_SALES },
        { label: "Fournisseurs", icon: "store", page: "/", hash: ["#fournisseurs"], roles: NOT_SALES },
      ],
    },
    {
      title: "Argent",
      items: [
        { label: "Vue patron", icon: "chart", page: "/devis.html", hash: ["#patron"], grants: ["boss.view"] },
        { label: "Paiements", icon: "wallet", page: "/devis.html", hash: ["#paiements"], grants: ["payments.read"], badge: { url: "/api/payments", key: "week", grant: "payments.validate", title: "paiement(s) à valider cette semaine" } },
        { label: "Facturation", icon: "invoice", page: "/", hash: ["#facturation"], roles: NOT_SALES },
      ],
    },
    {
      title: "Sous-traitants",
      items: [
        { label: "Sous-traitants", icon: "team", page: "/devis.html", hash: ["#sous-traitants", "#st/", "#grille/"], grants: ["st.read"] },
        { label: "Devis et factures ST", icon: "invoice", page: "/factures-st.html", hash: [""], grants: ["st_billing.read"], badge: { url: "/api/factures-st/a-valider", key: "count", grant: "st_billing.approve", title: "facture(s) de sous-traitant à valider" } },
        { label: "Conformité ST", icon: "shield", page: "/devis.html", hash: ["#conformite"], grants: ["st.read"], badge: { url: "/api/compliance/st", key: "alerts", grant: "st.read", title: "sous-traitant(s) avec des documents à mettre à jour" } },
      ],
    },
    {
      title: "Bibliothèque",
      items: [{ label: "Ouvrages et prix", icon: "book", page: "/devis.html", hash: ["#bibliotheque", "#ouvrage/"], grants: ["library.read"] }],
    },
    {
      title: "Réglages",
      items: [
        { label: "Exceptions de marge", icon: "alert", page: "/devis.html", hash: ["#exceptions"], grants: ["quotes.exceptions_report"], badge: { url: "/api/reports/margin-approvals", key: "approvals", grant: "quotes.margin_approve", title: "à valider : marges et attributions de lots" } },
        { label: "Objectifs et relances", icon: "sliders", page: "/devis.html", hash: ["#objectifs"], grants: ["goals.manage", "crm.settings"] },
        { label: "Marge et alertes", icon: "sliders", page: "/", hash: ["#reglages"], roles: ["admin"] },
        { label: "Tri des devis PDF", icon: "tag", page: "/", hash: ["#mots-cles"], roles: ["admin", "direction_commerciale", "conducteur_travaux"] },
        { label: "Administration", icon: "shield", page: "/admin.html", hash: [""], roles: ["admin"] },
      ],
    },
  ];

  const HOME_BY_ROLE = {
    commercial: "/devis.html#pipeline",
    direction_commerciale: "/devis.html#pipeline",
    secretariat: "/devis.html#paiements",
    comptabilite: "/devis.html#paiements",
    conducteur_travaux: "/terrain.html",
    admin: "/#accueil",
  };

  const visible = (item, me) => {
    if (item.roles && !item.roles.includes(me.user.role)) return false;
    if (item.grants && !item.grants.some((grant) => me.grants.includes(grant))) return false;
    return true;
  };
  const hrefOf = (item) => `${item.page}${item.hash[0] || ""}`;
  const currentPage = () => (window.location.pathname === "/index.html" ? "/" : window.location.pathname);
  const isActive = (item) => {
    if (item.page !== currentPage()) return false;
    const hash = window.location.hash || "";
    if (item.page === "/" && (hash === "" || hash === "#")) return item.hash[0] === "#accueil";
    return item.hash.some((prefix) => (prefix === "" ? true : hash.startsWith(prefix)));
  };
  const initials = (name) =>
    String(name || "?")
      .split(/\s+/)
      .filter((part) => /\p{L}/u.test(part))
      .slice(0, 2)
      .map((part) => (part.match(/\p{L}/u) || ["?"])[0].toUpperCase())
      .join("");
  const escapeHtml = (value) => String(value ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

  // « Nouveau » sur le terrain tant que la personne ne l'a pas ouvert depuis ce navigateur.
  const SEEN_KEY = "nova-terrain-vu";
  let seenTerrain = false;
  try {
    if (window.location.pathname === "/terrain.html") window.localStorage.setItem(SEEN_KEY, "1");
    seenTerrain = window.localStorage.getItem(SEEN_KEY) === "1";
  } catch {
    seenTerrain = true;
  }

  function render(me) {
    const nav = document.createElement("aside");
    nav.className = "nv-nav";
    nav.id = "novaNav";
    nav.setAttribute("aria-label", "Menu principal");
    const groups = GROUPS.map((group) => ({ ...group, items: group.items.filter((item) => visible(item, me)) })).filter((group) => group.items.length);
    const accountHref = "/admin.html";
    nav.innerHTML = `
      <div class="nv-brand"><span class="nv-mark" aria-hidden="true"></span><strong>Nova+</strong><button class="nv-close" type="button" aria-label="Fermer le menu">×</button></div>
      <nav class="nv-groups">
        ${groups
          .map(
            (group) => `
          <div class="nv-group">
            ${group.title ? `<p class="nv-title">${escapeHtml(group.title)}${group.note ? ` <span>${escapeHtml(group.note)}</span>` : ""}</p>` : ""}
            ${group.items.map((item) => `<a class="nv-item" href="${hrefOf(item)}" data-nv-key="${escapeHtml(item.label)}">${icon(item.icon)}<span>${escapeHtml(item.label)}</span>${item.fresh && !seenTerrain ? '<em class="nv-new">Nouveau</em>' : ""}</a>`).join("")}
          </div>`,
          )
          .join("")}
      </nav>
      <div class="nv-account">
        <a class="nv-me" href="${accountHref}" title="Mon compte">
          <span class="nv-avatar">${escapeHtml(initials(me.user.displayName))}</span>
          <span><strong>${escapeHtml(me.user.displayName)}</strong><small>${escapeHtml(me.user.roleLabel || me.user.role)}</small></span>
        </a>
        <button class="nv-logout" type="button" title="Se déconnecter" aria-label="Se déconnecter">${icon("logout")}</button>
      </div>`;
    const flat = groups.flatMap((group) => group.items);
    const mark = () =>
      nav.querySelectorAll(".nv-item").forEach((link) => {
        const item = flat.find((candidate) => candidate.label === link.dataset.nvKey);
        if (item && isActive(item)) link.setAttribute("aria-current", "page");
        else link.removeAttribute("aria-current");
      });
    mark();
    window.addEventListener("hashchange", mark);

    // Compteurs (ex. devis sous la marge minimum à valider par le patron).
    const refreshBadges = () =>
      flat.filter((item) => item.badge && me.grants.includes(item.badge.grant)).forEach(async (item) => {
        const link = [...nav.querySelectorAll(".nv-item")].find((node) => node.dataset.nvKey === item.label);
        if (!link) return;
        // La clé lue est une liste (on compte ses éléments) ou directement un nombre.
        const count = await fetch(item.badge.url, { credentials: "same-origin", cache: "no-store" }).then((r) => (r.ok ? r.json() : null)).then((data) => {
          const value = data?.[item.badge.key];
          return Array.isArray(value) ? value.length : Math.max(0, Number(value) || 0);
        }).catch(() => 0);
        link.querySelector(".nv-badge")?.remove();
        if (count) {
          link.querySelector(".nv-new")?.remove();
          link.insertAdjacentHTML("beforeend", `<span class="nv-badge" title="${count} ${escapeHtml(item.badge.title)}">${count}</span>`);
        }
      });
    refreshBadges();
    window.addEventListener("nova:approvals", refreshBadges);

    const bar = document.createElement("div");
    bar.className = "nv-bar";
    bar.innerHTML = `<button class="nv-burger" type="button" aria-label="Ouvrir le menu" aria-controls="novaNav" aria-expanded="false">${icon("menu")}</button><strong>Nova+</strong>`;
    const scrim = document.createElement("div");
    scrim.className = "nv-scrim";
    const setOpen = (open) => {
      document.body.classList.toggle("nv-open", open);
      bar.querySelector(".nv-burger").setAttribute("aria-expanded", String(open));
    };
    bar.querySelector(".nv-burger").addEventListener("click", () => setOpen(true));
    nav.querySelector(".nv-close").addEventListener("click", () => setOpen(false));
    scrim.addEventListener("click", () => setOpen(false));
    nav.addEventListener("click", (event) => {
      if (event.target.closest(".nv-item")) setOpen(false);
    });
    document.addEventListener("keydown", (event) => {
      if (event.key === "Escape") setOpen(false);
    });
    nav.querySelector(".nv-logout").addEventListener("click", async () => {
      // Saisies du terrain pas encore envoyées : elles restent sur ce téléphone et partiront à la reconnexion.
      const pending = Number(window.localStorage?.getItem("nova-terrain-attente") || 0);
      if (pending > 0 && !window.confirm(`${pending} saisie${pending > 1 ? "s" : ""} du terrain pas encore envoyée${pending > 1 ? "s" : ""} (pas de réseau). Elle${pending > 1 ? "s restent" : " reste"} sur ce téléphone et partir${pending > 1 ? "ont" : "a"} quand vous vous reconnecterez.\n\nSe déconnecter quand même ?`)) return;
      try {
        // Copies hors connexion (chantiers, photos) effacées du téléphone à la déconnexion.
        if (window.caches) await Promise.all(["nova-donnees-v1", "nova-photos-v1"].map((name) => window.caches.delete(name))).catch(() => {});
        await fetch("/api/auth/logout", { method: "POST", credentials: "same-origin", headers: { "Content-Type": "application/json" }, body: "{}" });
      } finally {
        window.location.replace("/login.html");
      }
    });

    document.body.prepend(scrim);
    document.body.prepend(nav);
    document.body.prepend(bar);
    document.body.classList.add("nv-shell");
  }

  // Arrivée sur « / » sans écran demandé : page d'accueil du rôle.
  function routeHome(me) {
    if (currentPage() !== "/" || (window.location.hash && window.location.hash !== "#")) return;
    const home = HOME_BY_ROLE[me.user.role] || "/#accueil";
    if (home.startsWith("/#")) window.history.replaceState(null, "", home);
    else window.location.replace(home);
  }

  window.NovaNav = { HOME_BY_ROLE };
  window.NovaMe = window.NovaMe || fetch("/api/auth/me", { credentials: "same-origin", cache: "no-store" }).then((response) => (response.ok ? response.json() : null)).catch(() => null);
  window.NovaMe.then((me) => {
    if (!me?.user || me.mfaPending || me.user.mustChangePassword) return;
    routeHome(me);
    const start = () => render(me);
    if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start);
    else start();
  });
})();
