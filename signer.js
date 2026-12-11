"use strict";

// Page publique de signature (sans compte) : le jeton est dans l'ancre de l'adresse (#…), jamais dans les journaux du serveur.
(function () {
  const token = decodeURIComponent(location.hash.slice(1));
  const view = document.getElementById("view");

  function el(tag, props = {}, children = []) {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(props)) {
      if (value === undefined || value === null || value === false) continue;
      if (key === "text") node.textContent = value;
      else if (key === "class") node.className = value;
      else if (key.startsWith("on")) node.addEventListener(key.slice(2), value);
      else if (key === "hidden" || key === "disabled" || key === "checked") node[key] = Boolean(value);
      else node.setAttribute(key, value);
    }
    for (const child of [].concat(children)) if (child !== null && child !== undefined && child !== false) node.append(child instanceof Node ? child : document.createTextNode(String(child)));
    return node;
  }

  async function api(path, body) {
    const response = await fetch(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ token, ...body }), cache: "no-store" });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw Object.assign(new Error(data.error || "Une erreur est survenue. Réessayez."), { status: response.status });
    return data;
  }

  const dateTime = (value) => new Date(value).toLocaleString("fr-FR", { dateStyle: "long", timeStyle: "short" });
  const nb = (value) => String(value || "").replace(/ /g, "\u00a0"); // numéro masqué jamais coupé
  const date = (value) => new Date(value).toLocaleDateString("fr-FR", { dateStyle: "long" });

  function fill(children) {
    view.className = "card";
    view.replaceChildren(...[].concat(children).filter(Boolean));
  }

  function message(title, text, tone = "") {
    fill([el("div", { class: `state ${tone}` }, [el("span", { class: "state-icon", "aria-hidden": "true", text: tone === "ok" ? "✓" : "!" }), el("h1", { text: title }), el("p", { text })])]);
  }

  // Signature à main levée (doigt, stylet ou souris).
  function signaturePad(onChange) {
    const canvas = el("canvas", { "aria-label": "Cadre de signature" });
    const clear = el("button", { type: "button", class: "link", text: "Effacer" });
    const wrap = el("div", { class: "pad" }, [canvas, el("span", { class: "pad-hint", text: "Signez ici" }), clear]);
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
      context.lineWidth = 2.6;
      context.lineCap = "round";
      context.lineJoin = "round";
      context.strokeStyle = "#14171f";
    };
    const point = (event) => {
      const rect = canvas.getBoundingClientRect();
      return { x: event.clientX - rect.left, y: event.clientY - rect.top };
    };
    canvas.addEventListener("pointerdown", (event) => {
      if (!canvas.width) resize();
      event.preventDefault();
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
      if (empty) {
        empty = false;
        wrap.classList.add("signed");
        onChange();
      }
    });
    const stop = () => (drawing = false);
    canvas.addEventListener("pointerup", stop);
    canvas.addEventListener("pointercancel", stop);
    clear.addEventListener("click", () => {
      context.clearRect(0, 0, canvas.width, canvas.height);
      empty = true;
      wrap.classList.remove("signed");
      onChange();
    });
    requestAnimationFrame(resize);
    window.addEventListener("resize", () => { if (empty) resize(); });
    return {
      node: wrap,
      isEmpty: () => empty,
      image: () => {
        // Image recadrée sur fond blanc, légère pour l'envoi.
        const out = document.createElement("canvas");
        out.width = canvas.width;
        out.height = canvas.height;
        const ctx = out.getContext("2d");
        ctx.fillStyle = "#ffffff";
        ctx.fillRect(0, 0, out.width, out.height);
        ctx.drawImage(canvas, 0, 0);
        return out.toDataURL("image/png");
      },
    };
  }

  // « TVA à taux réduit : le client certifie… » : intitulé en gras, sans le répéter.
  function vatMention(mention) {
    const text = String(mention || "");
    const match = text.match(/^([^:]{3,60}):\s*(.*)$/s);
    return match ? [el("strong", { text: `${match[1].trim()} : ` }), match[2]] : [el("strong", { text: "Attestation TVA à taux réduit : " }), text];
  }

  function step(number, title, body, done = false) {
    return el("section", { class: `step${done ? " done" : ""}` }, [
      el("h2", {}, [el("span", { class: "num", "aria-hidden": "true", text: done ? "✓" : String(number) }), title]),
      el("div", { class: "step-body" }, body),
    ]);
  }

  function render(info) {
    const company = document.getElementById("company");
    company.textContent = info.companyName || "";
    document.title = `${info.title || "Signature"} · ${info.companyName || "Signature électronique"}`;

    if (info.status === "signed") {
      return fill([
        el("div", { class: "state ok" }, [el("span", { class: "state-icon", "aria-hidden": "true", text: "✓" }), el("h1", { text: "Document signé" }), el("p", { text: `${info.title} · signé le ${dateTime(info.signedAt)}.` })]),
        el("a", { class: "btn secondary", href: `/api/sign/document/${encodeURIComponent(token)}`, target: "_blank", rel: "noopener", text: "Voir le document signé (PDF)" }),
        el("p", { class: "muted small", text: "Une copie vous a été envoyée par e-mail avec son certificat de signature." }),
      ]);
    }
    if (info.status !== "pending") {
      const texts = {
        expired: "Ce lien de signature a expiré. Contactez l'entreprise pour en recevoir un nouveau.",
        locked: "Trop de codes erronés ont été saisis : ce lien est bloqué par sécurité. Contactez l'entreprise pour en recevoir un nouveau.",
        cancelled: info.reason || "Ce lien a été remplacé ou annulé. Utilisez le lien le plus récent reçu par e-mail.",
      };
      return message(info.statusLabel || "Lien inactif", texts[info.status] || texts.cancelled);
    }

    const state = { opened: false, codeSent: false };
    const submit = el("button", { type: "button", class: "btn primary", text: info.buttonLabel || "Signer", disabled: true });
    const error = el("p", { class: "error", role: "alert", hidden: true });
    const showError = (text) => { error.textContent = text; error.hidden = !text; };

    // 1. Lire le document.
    const openLink = el("a", { class: "btn secondary", href: `/api/sign/document/${encodeURIComponent(token)}`, target: "_blank", rel: "noopener", text: "Ouvrir le document (PDF)" });
    const readCheck = el("input", { type: "checkbox", id: "read" });
    openLink.addEventListener("click", () => { state.opened = true; refresh(); });

    // 2. Accords.
    const accept = el("input", { type: "checkbox", id: "accept" });
    const vat = info.reducedVat ? el("input", { type: "checkbox", id: "vat" }) : null;
    const early = info.offPremises ? el("input", { type: "checkbox", id: "early" }) : null;

    // 3. Signature.
    const pad = signaturePad(() => refresh());

    // 4. Code.
    const codeButton = el("button", { type: "button", class: "btn secondary", text: info.channel === "sms" ? "Recevoir mon code par SMS" : "Recevoir mon code par e-mail" });
    const codeInput = el("input", { type: "text", inputmode: "numeric", autocomplete: "one-time-code", maxlength: "6", pattern: "[0-9]*", placeholder: "• • • • • •", class: "code", "aria-label": "Code à 6 chiffres", disabled: true });
    const codeHint = el("p", { class: "muted small", text: `Le code est envoyé ${info.channel === "sms" ? "par SMS au" : "à l'adresse"} ${nb(info.sentTo)}. Il est valable 10 minutes.` });
    codeButton.addEventListener("click", async () => {
      showError("");
      codeButton.disabled = true;
      try {
        const sent = await api("/api/sign/code");
        state.codeSent = true;
        codeInput.disabled = false;
        codeInput.focus();
        codeHint.textContent = `Code envoyé ${sent.channel === "sms" ? "par SMS au" : "à"} ${nb(sent.sentTo)}. Valable ${sent.expiresInMinutes} minutes.`;
        codeButton.textContent = "Renvoyer un code";
        setTimeout(() => { codeButton.disabled = false; }, 45000);
      } catch (err) {
        showError(err.message);
        codeButton.disabled = false;
      }
      refresh();
    });
    codeInput.addEventListener("input", () => {
      codeInput.value = codeInput.value.replace(/\D/g, "").slice(0, 6);
      refresh();
    });

    function ready() {
      return readCheck.checked && accept.checked && (!vat || vat.checked) && !pad.isEmpty() && /^\d{6}$/.test(codeInput.value);
    }
    function refresh() {
      submit.disabled = !ready();
    }
    [readCheck, accept, vat].filter(Boolean).forEach((box) => box.addEventListener("change", refresh));

    submit.addEventListener("click", async () => {
      if (!ready()) return;
      showError("");
      submit.disabled = true;
      submit.textContent = "Signature en cours…";
      try {
        await api("/api/sign/complete", { code: codeInput.value, accepted: true, signatureImage: pad.image(), reducedVatCertified: vat ? vat.checked : false, earlyStartRequested: early ? early.checked : false });
        const fresh = await api("/api/sign/view");
        render(fresh);
        window.scrollTo({ top: 0, behavior: "smooth" });
      } catch (err) {
        showError(err.message);
        submit.textContent = info.buttonLabel || "Signer";
        if (err.status === 423 || err.status === 409) {
          const fresh = await api("/api/sign/view").catch(() => null);
          if (fresh && fresh.status !== "pending") return render(fresh);
        }
        refresh();
      }
    });

    fill([
      el("div", { class: "doc" }, [
        el("p", { class: "eyebrow", text: info.kind ? `${info.kind} à signer` : "Document à signer" }),
        el("h1", { text: info.title }),
        info.subtitle ? el("p", { class: "doc-sub", text: info.subtitle }) : null,
        el("div", { class: "doc-meta" }, [
          info.amount ? el("span", { class: "amount", text: info.amount }) : null,
          el("span", { class: "muted", text: `Pour ${info.signerName}` }),
        ]),
        el("p", { class: "muted small", text: `Lien valable jusqu'au ${date(info.expiresAt)}.` }),
      ]),
      step(1, "Lisez le document", [
        openLink,
        el("label", { class: "check", for: "read" }, [readCheck, el("span", { text: "J'ai lu le document dans son intégralité." })]),
      ]),
      step(2, "Donnez votre accord", [
        el("label", { class: "check", for: "accept" }, [accept, el("span", { text: info.consentLabel })]),
        vat ? el("label", { class: "check", for: "vat" }, [vat, el("span", {}, vatMention(info.reducedVat.mention))]) : null,
        early ? el("label", { class: "check", for: "early" }, [early, el("span", { text: "Facultatif : je demande que les travaux commencent avant la fin du délai de rétractation de 14 jours. Si je me rétracte, je devrai les travaux déjà réalisés." })]) : null,
      ]),
      step(3, "Signez", [pad.node]),
      step(4, "Confirmez avec votre code", [el("div", { class: "code-row" }, [codeButton, codeInput]), codeHint]),
      error,
      submit,
    ]);
  }

  async function start() {
    if (!/^[A-Za-z0-9_-]{30,80}$/.test(token)) return message("Lien incomplet", "Ouvrez le lien complet reçu par e-mail (il se termine par une longue suite de caractères).");
    fetch("/api/public/branding", { cache: "no-store" }).then((r) => r.json()).then((brand) => {
      if (brand.hasLogo) {
        const logo = document.getElementById("logo");
        logo.src = `/api/public/logo?v=${brand.logoVersion || ""}`;
        logo.alt = brand.name || "";
        logo.hidden = false;
      }
    }).catch(() => {});
    try {
      render(await api("/api/sign/view"));
    } catch (err) {
      message(err.status === 404 ? "Lien inconnu" : "Erreur", err.message);
    }
  }

  start();
})();
