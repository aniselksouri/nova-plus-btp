"use strict";

// Documents PDF : devis / avenant (vue client, sans coût, ST ni marge), grille de prix ST,
// bon de commande ST, PV de réception, formulaire de rétractation.

const fs = require("fs");
const path = require("path");
const PDFDocument = require("pdfkit");
const pricing = require("./pricing");

const INK = "#14171f";
const MUTED = "#5d6472";
const LINE = "#d9dde5";
const ACCENT = "#3e36b0";
const SOFT = "#f3f4f8";
const PAGE = { size: "A4", margins: { top: 48, bottom: 56, left: 44, right: 44 } };

// Polices standard PDF (WinAnsi) : on remplace les caractères qu'elles ne savent pas afficher.
const WIN_ANSI_EXTRA = new Set("€‚ƒ„…†‡ˆ‰Š‹ŒŽ''\"\"•–—˜™š›œžŸ‘’“”");
function clean(value) {
  return String(value ?? "")
    .replace(/[   ]/g, " ")
    .replace(/[‐‑‒]/g, "-")
    .replace(/≤/g, "<=")
    .replace(/≥/g, ">=")
    .replace(/²/g, "²")
    .split("")
    .map((char) => (char.charCodeAt(0) < 256 || WIN_ANSI_EXTRA.has(char) ? char : "?"))
    .join("");
}

const moneyFormat = new Intl.NumberFormat("fr-FR", { style: "currency", currency: "EUR" });
const numberFormat = new Intl.NumberFormat("fr-FR", { maximumFractionDigits: 3 });
const money = (value) => clean(moneyFormat.format(Number(value || 0)));
const qty = (value) => clean(numberFormat.format(Number(value || 0)));
const pct = (value) => `${String(Number(value || 0)).replace(".", ",")} %`;
function frDate(value) {
  if (!value) return "";
  const iso = typeof value === "string" ? value.slice(0, 10) : new Date(value).toISOString().slice(0, 10);
  const [y, m, d] = iso.split("-");
  return `${d}/${m}/${y}`;
}
function frDateTime(value) {
  const date = new Date(value);
  return clean(date.toLocaleString("fr-FR", { timeZone: "Europe/Paris", dateStyle: "short", timeStyle: "medium" }));
}

function render(build) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ ...PAGE, bufferPages: true, info: { Producer: "Nova+", Creator: "Nova+" } });
    const chunks = [];
    doc.on("data", (chunk) => chunks.push(chunk));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);
    try {
      build(doc);
      doc.end();
    } catch (error) {
      reject(error);
    }
  });
}

const contentWidth = (doc) => doc.page.width - doc.page.margins.left - doc.page.margins.right;
const left = (doc) => doc.page.margins.left;
const bottomLimit = (doc) => doc.page.height - doc.page.margins.bottom;

function ensureSpace(doc, height) {
  if (doc.y + height > bottomLimit(doc)) doc.addPage();
}

function usableLogo(logoPath) {
  if (!logoPath || !fs.existsSync(logoPath)) return null;
  return [".png", ".jpg", ".jpeg"].includes(path.extname(logoPath).toLowerCase()) ? logoPath : null; // pdfkit ne lit pas le WebP
}

function companyLines(company) {
  const address = [company.address?.line, [company.address?.postalCode, company.address?.city].filter(Boolean).join(" ")].filter(Boolean).join(", ");
  return [
    [company.name, company.legalForm].filter(Boolean).join(" · "),
    address,
    [company.phone, company.email].filter(Boolean).join(" · "),
    [company.siret && `SIRET ${company.siret}`, company.vatNumber && `TVA ${company.vatNumber}`].filter(Boolean).join(" · "),
  ].filter(Boolean);
}

// En-tête commun : logo + identité à gauche, titre du document à droite.
function header(doc, { company, logoPath, title, subtitle, meta = [] }) {
  const top = doc.page.margins.top;
  const x = left(doc);
  const width = contentWidth(doc);
  let y = top;
  const logo = usableLogo(logoPath);
  if (logo) {
    try {
      doc.image(logo, x, y, { fit: [150, 52] });
      y += 60;
    } catch {
      /* logo illisible : ignoré */
    }
  }
  doc.font("Helvetica-Bold").fontSize(12).fillColor(INK).text(clean(company.name || "Entreprise"), x, y, { width: width * 0.5 });
  doc.font("Helvetica").fontSize(8.5).fillColor(MUTED);
  companyLines(company).slice(1).forEach((line) => doc.text(clean(line), { width: width * 0.5 }));
  const leftBottom = doc.y;

  doc.font("Helvetica-Bold").fontSize(18).fillColor(ACCENT).text(clean(title), x + width * 0.5, top, { width: width * 0.5, align: "right" });
  if (subtitle) doc.font("Helvetica").fontSize(10).fillColor(INK).text(clean(subtitle), { width: width * 0.5, align: "right" });
  doc.moveDown(0.3);
  doc.font("Helvetica").fontSize(8.5).fillColor(MUTED);
  meta.filter(Boolean).forEach((line) => doc.text(clean(line), x + width * 0.5, doc.y, { width: width * 0.5, align: "right" }));
  doc.y = Math.max(leftBottom, doc.y) + 16;
  doc.moveTo(x, doc.y).lineTo(x + width, doc.y).lineWidth(0.8).strokeColor(LINE).stroke();
  doc.y += 14;
}

function partyBoxes(doc, boxes) {
  const x = left(doc);
  const gap = 14;
  const width = (contentWidth(doc) - gap * (boxes.length - 1)) / boxes.length;
  const top = doc.y;
  let maxBottom = top;
  boxes.forEach((box, index) => {
    const bx = x + index * (width + gap);
    doc.font("Helvetica-Bold").fontSize(7.5).fillColor(ACCENT).text(clean(box.title.toUpperCase()), bx + 10, top + 9, { width: width - 20, characterSpacing: 0.6 });
    doc.font("Helvetica-Bold").fontSize(10).fillColor(INK).text(clean(box.name || ""), bx + 10, doc.y + 3, { width: width - 20 });
    doc.font("Helvetica").fontSize(8.5).fillColor(MUTED);
    (box.lines || []).filter(Boolean).forEach((line) => doc.text(clean(line), bx + 10, doc.y + 1, { width: width - 20 }));
    maxBottom = Math.max(maxBottom, doc.y + 10);
  });
  boxes.forEach((_, index) => doc.roundedRect(x + index * (width + gap), top, width, maxBottom - top, 6).lineWidth(0.8).strokeColor(LINE).stroke());
  doc.y = maxBottom + 16;
}

// Tableau simple : colonnes { label, width (fraction), align }, lignes = tableaux de cellules
// (chaîne, ou { text, sub, bold }), lignes de groupe { group: "Lot" } et de sous-total { subtotal: [...] }.
// Codes HSM parfois très longs (le libellé sert de code) : affichage court, le libellé est à côté.
const shortCode = (code) => (String(code || "").length > 24 ? `${String(code).slice(0, 22).trim()}…` : String(code || ""));

function table(doc, columns, rows) {
  const x = left(doc);
  const width = contentWidth(doc);
  const widths = columns.map((column) => column.width * width);
  const drawHead = () => {
    const y = doc.y;
    doc.rect(x, y, width, 20).fill(SOFT);
    let cx = x;
    columns.forEach((column, index) => {
      doc.font("Helvetica-Bold").fontSize(7.5).fillColor(MUTED).text(clean(column.label.toUpperCase()), cx + 6, y + 6.5, { width: widths[index] - 12, align: column.align || "left", characterSpacing: 0.4 });
      cx += widths[index];
    });
    doc.y = y + 24;
  };
  drawHead();
  for (const row of rows) {
    if (row.group) {
      ensureSpace(doc, 40);
      if (doc.y < doc.page.margins.top + 4) drawHead();
      doc.font("Helvetica-Bold").fontSize(9).fillColor(ACCENT).text(clean(row.group), x + 6, doc.y + 4, { width: width - 12 });
      doc.y += 4;
      continue;
    }
    const cells = row.subtotal || row;
    const heights = cells.map((cell, index) => {
      const value = typeof cell === "object" && cell !== null ? cell : { text: cell };
      doc.font(value.bold || row.subtotal ? "Helvetica-Bold" : "Helvetica").fontSize(8.8);
      let h = doc.heightOfString(clean(value.text ?? ""), { width: widths[index] - 12 });
      if (value.sub) h += doc.font("Helvetica").fontSize(7.6).heightOfString(clean(value.sub), { width: widths[index] - 12 }) + 2;
      return h;
    });
    const height = Math.max(...heights) + 10;
    if (doc.y + height > bottomLimit(doc)) {
      doc.addPage();
      drawHead();
    }
    const y = doc.y;
    if (row.subtotal) doc.rect(x, y, width, height).fill("#fafafc");
    let cx = x;
    cells.forEach((cell, index) => {
      const value = typeof cell === "object" && cell !== null ? cell : { text: cell };
      doc.font(value.bold || row.subtotal ? "Helvetica-Bold" : "Helvetica").fontSize(8.8).fillColor(INK).text(clean(value.text ?? ""), cx + 6, y + 5, { width: widths[index] - 12, align: columns[index].align || "left" });
      if (value.sub) doc.font("Helvetica").fontSize(7.6).fillColor(MUTED).text(clean(value.sub), cx + 6, doc.y + 2, { width: widths[index] - 12, align: columns[index].align || "left" });
      cx += widths[index];
    });
    doc.y = y + height;
    doc.moveTo(x, doc.y).lineTo(x + width, doc.y).lineWidth(0.5).strokeColor(LINE).stroke();
  }
  doc.y += 10;
}

// Bloc de totaux aligné à droite.
function totalsBlock(doc, entries) {
  const width = 230;
  const x = left(doc) + contentWidth(doc) - width;
  ensureSpace(doc, entries.length * 18 + 10);
  entries.forEach((entry) => {
    const y = doc.y;
    if (entry.strong) doc.rect(x, y - 3, width, 22).fill(ACCENT);
    doc.font(entry.strong ? "Helvetica-Bold" : "Helvetica").fontSize(entry.strong ? 10.5 : 9).fillColor(entry.strong ? "#ffffff" : INK);
    doc.text(clean(entry.label), x + 8, y + (entry.strong ? 2 : 0), { width: width * 0.58 - 8, lineBreak: false, ellipsis: true });
    doc.text(clean(entry.value), x + width * 0.58, y + (entry.strong ? 2 : 0), { width: width * 0.42 - 8, align: "right", lineBreak: false });
    doc.y = y + (entry.strong ? 24 : 16);
  });
  doc.y += 8;
}

function sectionTitle(doc, title) {
  ensureSpace(doc, 50);
  doc.font("Helvetica-Bold").fontSize(9.5).fillColor(INK).text(clean(title), left(doc), doc.y, { width: contentWidth(doc) });
  doc.y += 4;
}

function paragraph(doc, value, { size = 8.2, color = MUTED } = {}) {
  if (!value) return;
  ensureSpace(doc, 30);
  doc.font("Helvetica").fontSize(size).fillColor(color).text(clean(value), left(doc), doc.y, { width: contentWidth(doc), lineGap: 1.2 });
  doc.y += 6;
}

function signatureBoxes(doc, boxes) {
  const height = 112;
  ensureSpace(doc, height + 20);
  const x = left(doc);
  const gap = 14;
  const width = (contentWidth(doc) - gap * (boxes.length - 1)) / boxes.length;
  const top = doc.y;
  boxes.forEach((box, index) => {
    const bx = x + index * (width + gap);
    doc.roundedRect(bx, top, width, height, 6).lineWidth(0.8).strokeColor(LINE).stroke();
    doc.font("Helvetica-Bold").fontSize(8).fillColor(INK).text(clean(box.title), bx + 10, top + 9, { width: width - 20 });
    doc.font("Helvetica").fontSize(7.6).fillColor(MUTED).text(clean(box.hint || ""), bx + 10, doc.y + 2, { width: width - 20 });
    if (box.imagePath && fs.existsSync(box.imagePath)) {
      try {
        doc.image(box.imagePath, bx + 10, top + 38, { fit: [width - 20, 52] });
      } catch {
        /* image illisible */
      }
    }
    if (box.footer) doc.font("Helvetica").fontSize(7.6).fillColor(INK).text(clean(box.footer), bx + 10, top + height - 18, { width: width - 20 });
  });
  doc.y = top + height + 14;
}

function footers(doc, label) {
  const range = doc.bufferedPageRange();
  for (let index = range.start; index < range.start + range.count; index += 1) {
    doc.switchToPage(index);
    const y = doc.page.height - doc.page.margins.bottom + 22;
    const bottom = doc.page.margins.bottom;
    doc.page.margins.bottom = 0; // écrire dans la marge sans créer de page
    doc.font("Helvetica").fontSize(7).fillColor(MUTED);
    doc.text(clean(label), left(doc), y, { width: contentWidth(doc) * 0.75, lineBreak: false });
    doc.text(`Page ${index + 1} / ${range.count}`, left(doc) + contentWidth(doc) * 0.75, y, { width: contentWidth(doc) * 0.25, align: "right", lineBreak: false });
    doc.page.margins.bottom = bottom;
  }
}

function legalFooter(company) {
  return [company.name, company.legalForm, company.siret && `SIRET ${company.siret}`, company.vatNumber && `TVA ${company.vatNumber}`].filter(Boolean).join(" · ");
}

function insuranceText(company) {
  const parts = [];
  if (company.insurance?.insurer || company.insurance?.policyNumber) {
    parts.push(`Assurance responsabilité civile décennale : ${[company.insurance.insurer, company.insurance.policyNumber && `contrat n° ${company.insurance.policyNumber}`].filter(Boolean).join(", ")}${company.insurance.coverage ? `. Couverture géographique : ${company.insurance.coverage}` : ""}.`);
  }
  if (company.rge?.certified && company.rge?.number) {
    parts.push(`Entreprise qualifiée RGE n° ${company.rge.number}${company.rge.body ? ` (${company.rge.body})` : ""}${company.rge.validUntil ? `, valable jusqu'au ${frDate(company.rge.validUntil)}` : ""}.`);
  }
  return parts.join(" ");
}

// Preuve d'une signature à distance (lien personnel + code à usage unique) : texte du certificat.
const EIDAS_MENTION = "Signature électronique simple au sens de l'article 25 du règlement (UE) n° 910/2014 (eIDAS) et des articles 1366 et 1367 du Code civil.";
function remoteCertificateText(signature, { what, consent, company }) {
  const r = signature.remote || {};
  const channel = r.otpChannel === "email" ? `par e-mail à ${r.emailMasked || r.email || "l'adresse du signataire"}` : `par SMS au ${r.phoneMasked || "mobile du signataire"}`;
  return [
    `Signé électroniquement à distance par ${signature.signerName} le ${frDateTime(signature.signedAt)} (heure de Paris).`,
    r.sentAt ? `Lien de signature personnel envoyé le ${frDateTime(r.sentAt)}${r.email ? ` à ${r.email}` : ""}${r.viewedAt ? `, ouvert le ${frDateTime(r.viewedAt)}` : ""}.` : "",
    `Identité confirmée par un code à usage unique envoyé ${channel}${r.codeSentAt ? ` le ${frDateTime(r.codeSentAt)}` : ""}, saisi avant la signature.`,
    `Le signataire a ouvert ${what}, ${consent} et signé à main levée sur son écran.`,
    `Empreinte SHA-256 du document présenté : ${signature.documentSha256}.`,
    `Adresse IP : ${signature.ip || "non disponible"} · Appareil : ${signature.userAgent || "non disponible"}.`,
    `${EIDAS_MENTION} Dossier de preuve n° ${r.requestId || "-"} conservé par ${company?.name || "l'entreprise"}.`,
  ].filter(Boolean).join(" ");
}

// Page « Certificat de signature » des documents signés électroniquement (contrats, annexe 1, avenants).
function certificateSection(doc, { label, signers }) {
  const list = signers.filter(Boolean);
  if (!list.length) return;
  doc.addPage();
  sectionTitle(doc, "Certificat de signature électronique");
  paragraph(doc, label, { color: INK });
  for (const signer of list) {
    sectionTitle(doc, signer.role);
    if (signer.method === "remote") paragraph(doc, remoteCertificateText(signer, { what: "le document", consent: signer.consentLabel || "accepté son contenu", company: signer.company }), { size: 7.8 });
    else paragraph(doc, `Signé dans Nova+ par ${signer.signerName}${signer.userEmail ? ` (compte ${signer.userEmail})` : ""} le ${frDateTime(signer.signedAt)} (heure de Paris), après connexion à son compte, par signature manuscrite sur écran. Empreinte SHA-256 du document : ${signer.documentSha256 || "-"}. Adresse IP : ${signer.ip || "non disponible"}. ${EIDAS_MENTION}`, { size: 7.8 });
  }
}

function signatureFooter(signature) {
  return signature ? `${signature.signerName} · ${frDateTime(signature.signedAt)}` : "";
}

const MODE_SUFFIX = { labor: " (main-d'œuvre seule)", supply: " (fourniture seule)" };

// ---------- Devis / avenant (vue client) ----------

function quote({ quote: q, lines, computed, company, logoPath, dossier, signature = null }) {
  return render((doc) => {
    const title = q.amendmentNo ? `Avenant n° ${q.amendmentNo}` : "Devis";
    const created = q.sentAt || q.createdAt || new Date();
    const validUntil = new Date(new Date(created).getTime() + (q.validDays || 30) * 86400000);
    header(doc, {
      company,
      logoPath,
      title,
      subtitle: q.amendmentNo ? `au devis n° ${q.number} · ${q.versionLabel}` : `N° ${q.number} · ${q.versionLabel}`,
      meta: [`Date : ${frDate(created)}`, `Valable jusqu'au ${frDate(validUntil)}`, q.workStartOn && `Début des travaux prévu : ${frDate(q.workStartOn)}`, q.executionDelay && `Délai d'exécution : ${q.executionDelay}`],
    });
    partyBoxes(doc, [
      { title: "Client", name: dossier.clientName, lines: [dossier.clientAddress, [dossier.clientPhone, dossier.clientEmail].filter(Boolean).join(" · ")] },
      { title: "Adresse du chantier", name: dossier.siteAddress || dossier.clientAddress || "Identique à l'adresse du client", lines: [q.title] },
    ]);

    const rows = [];
    const byLot = new Map();
    lines.forEach((line, index) => byLot.set(line.lotName, [...(byLot.get(line.lotName) || []), { line, result: computed.lines[index] }]));
    for (const [lotName, entries] of byLot) {
      rows.push({ group: lotName });
      entries.forEach(({ line, result }) => {
        rows.push([{ text: `${line.label}${MODE_SUFFIX[line.mode] || ""}`, sub: line.description }, qty(line.quantity), line.unit, money(result.unitPrice), pct(result.vatRate), money(result.sale)]);
      });
      const lotSale = pricing.round2(entries.reduce((sum, entry) => sum + entry.result.sale, 0));
      const lotRates = [...new Set(entries.map((entry) => Number(entry.result.vatRate)))];
      if (byLot.size > 1) rows.push({ subtotal: [`Sous-total ${lotName}${lotRates.length === 1 ? ` · TVA ${pct(lotRates[0])}` : ""}`, "", "", "", "", money(lotSale)] });
    }
    table(doc, [
      { label: "Désignation", width: 0.46 },
      { label: "Qté", width: 0.07, align: "right" },
      { label: "Unité", width: 0.09 },
      { label: "PU HT", width: 0.13, align: "right" },
      { label: "TVA", width: 0.09, align: "right" },
      { label: "Total HT", width: 0.16, align: "right" },
    ], rows);

    totalsBlock(doc, [
      { label: "Total HT", value: money(computed.sale) },
      ...computed.vatLines.map((entry) => ({ label: `TVA ${pct(entry.rate)} sur ${money(entry.base)}`, value: money(entry.vat) })),
      { label: "Total TTC", value: money(computed.total), strong: true },
    ]);

    sectionTitle(doc, "Échéancier de paiement");
    table(doc, [
      { label: "Échéance", width: 0.6 },
      { label: "Part", width: 0.16, align: "right" },
      { label: "Montant TTC", width: 0.24, align: "right" },
    ], pricing.splitSchedule(computed.total, q.schedule).map((step) => [step.label, pct(step.percent), money(step.amount)]));
    if (q.amendmentNo && q.scheduleMode === "merge") paragraph(doc, "Le montant de cet avenant s'ajoute aux échéances restantes du devis initial.");

    const reducedRates = computed.vatLines.filter((entry) => entry.rate < 20 && entry.base !== 0).map((entry) => Number(entry.rate));
    sectionTitle(doc, "Mentions");
    paragraph(doc, insuranceText(company));
    if (!q.workStartOn && q.executionDelay) paragraph(doc, `Délai d'exécution des travaux : ${q.executionDelay}.`);
    else if (q.workStartOn) paragraph(doc, `Début des travaux prévu le ${frDate(q.workStartOn)}${q.executionDelay ? `, pour un délai d'exécution de ${q.executionDelay}` : ""}.`);
    if (dossier.offPremises) {
      paragraph(doc, "Contrat conclu hors établissement : vous disposez d'un délai de 14 jours à compter de la signature pour vous rétracter, sans avoir à motiver votre décision, au moyen du formulaire joint ou de toute autre déclaration dénuée d'ambiguïté (articles L221-18 et suivants du Code de la consommation). Aucun paiement ne peut être exigé avant l'expiration d'un délai de 7 jours à compter de la conclusion du contrat. Les travaux ne commencent pas avant la fin du délai de rétractation, sauf demande expresse de votre part.");
    }
    paragraph(doc, `Délai de paiement : ${company.billing?.paymentTermsDays ?? 30} jours à réception de facture. Prix en euros.`);
    if (company.documents?.quoteTerms) {
      sectionTitle(doc, "Conditions générales");
      paragraph(doc, company.documents.quoteTerms);
    }

    if (reducedRates.length) {
      // Attestation du client pour les taux réduits : mention signée avec le devis (modèle à valider par le comptable).
      const lotsByRate = new Map();
      for (const [lotName, entries] of byLot) for (const { result } of entries) {
        const rate = Number(result.vatRate);
        if (rate < 20) lotsByRate.set(rate, new Set([...(lotsByRate.get(rate) || []), lotName]));
      }
      sectionTitle(doc, "Attestation du client · TVA à taux réduit");
      paragraph(doc, [...lotsByRate].map(([rate, names]) => `TVA ${pct(rate)} : ${[...names].join(", ")}.`).join(" "), { color: INK });
      paragraph(doc, company.documents?.reducedVatMention, { color: INK });
      if (reducedRates.includes(5.5)) paragraph(doc, company.documents?.energyVatMention, { color: INK });
      if (signature?.reducedVatCertified) paragraph(doc, `Attestation acceptée par ${signature.signerName} lors de la signature.`, { color: INK });
    }

    sectionTitle(doc, "Bon pour accord");
    if (dossier.offPremises && signature?.earlyStart) {
      paragraph(doc, "Le client demande expressément que les travaux commencent avant la fin du délai de rétractation. En cas de rétractation, il devra le montant correspondant aux travaux réalisés jusqu'à la communication de sa décision (article L221-25 du Code de la consommation).", { color: INK });
    }
    signatureBoxes(doc, [
      { title: "Le client", hint: "Date, signature précédée de la mention « Bon pour accord »", imagePath: signature?.imagePath, footer: signature ? `Bon pour accord · ${signature.signerName} · ${frDateTime(signature.signedAt)}` : "" },
      { title: `Pour ${company.name || "l'entreprise"}`, hint: "Signature et cachet" },
    ]);

    if (signature?.method === "remote") {
      sectionTitle(doc, "Certificat de signature électronique");
      paragraph(doc, [
        remoteCertificateText(signature, { what: q.amendmentNo ? "l'avenant" : "le devis", consent: "coché la mention « Bon pour accord »", company }),
        signature.withdrawalUntil ? `Fin du délai de rétractation : ${frDate(signature.withdrawalUntil)}.` : "",
      ].filter(Boolean).join(" "), { size: 7.6 });
    } else if (signature) {
      sectionTitle(doc, "Certificat de signature électronique");
      paragraph(doc, [
        `Signé par ${signature.signerName} le ${frDateTime(signature.signedAt)} (heure de Paris), sur place, par signature manuscrite sur écran, après acceptation de la mention « Bon pour accord ».`,
        `Empreinte SHA-256 du devis présenté : ${signature.documentSha256}.`,
        `Adresse IP : ${signature.ip || "non disponible"} · Appareil : ${signature.userAgent || "non disponible"}.`,
        signature.withdrawalUntil ? `Fin du délai de rétractation : ${frDate(signature.withdrawalUntil)}.` : "",
      ].filter(Boolean).join(" "), { size: 7.6 });
    }

    if (dossier.offPremises) withdrawalForm(doc, company);
    footers(doc, `${legalFooter(company)} · ${title} ${q.number}`);
  });
}

// Formulaire type de rétractation (annexe à l'article R221-1 du Code de la consommation).
function withdrawalForm(doc, company) {
  doc.addPage();
  doc.font("Helvetica-Bold").fontSize(14).fillColor(ACCENT).text("Formulaire de rétractation", left(doc), doc.page.margins.top, { width: contentWidth(doc) });
  doc.y += 10;
  const address = [company.address?.line, [company.address?.postalCode, company.address?.city].filter(Boolean).join(" ")].filter(Boolean).join(", ");
  const body = [
    "Veuillez compléter et renvoyer le présent formulaire uniquement si vous souhaitez vous rétracter du contrat.",
    `À l'attention de ${company.name || "[nom de l'entreprise]"}, ${address || "[adresse]"}${company.email ? `, ${company.email}` : ""} :`,
    "Je/Nous (*) vous notifie/notifions (*) par la présente ma/notre (*) rétractation du contrat portant sur la prestation de services ci-dessous :",
    "Commandé le (*) : ............................................................",
    "Nom du (des) consommateur(s) : ............................................................",
    "Adresse du (des) consommateur(s) : ............................................................",
    "Signature du (des) consommateur(s) (uniquement en cas de notification du présent formulaire sur papier) :",
    "\n\n",
    "Date : ............................................................",
    "(*) Rayez la mention inutile.",
  ];
  body.forEach((line) => {
    doc.font("Helvetica").fontSize(10).fillColor(INK).text(clean(line), left(doc), doc.y, { width: contentWidth(doc), lineGap: 2 });
    doc.y += 10;
  });
}

// ---------- Grille de prix sous-traitant ----------

function grid({ grid: g, subcontractor, company, logoPath }) {
  return render((doc) => {
    header(doc, { company, logoPath, title: "Grille de prix", subtitle: `Sous-traitant · version ${g.version}`, meta: [`Période : du ${frDate(g.startsOn)} au ${frDate(g.endsOn)}`, `Éditée le ${frDate(new Date())}`] });
    partyBoxes(doc, [
      { title: "Entreprise principale", name: company.name, lines: companyLines(company).slice(1) },
      { title: "Sous-traitant", name: subcontractor.name, lines: [subcontractor.address, subcontractor.siret && `SIRET ${subcontractor.siret}`, [subcontractor.contactName, subcontractor.phone, subcontractor.email].filter(Boolean).join(" · ")] },
    ]);
    const rows = [];
    const byLot = new Map();
    g.lines.forEach((line) => byLot.set(line.lotName, [...(byLot.get(line.lotName) || []), line]));
    for (const [lotName, lots] of byLot) {
      rows.push({ group: lotName });
      lots.forEach((line) => rows.push([shortCode(line.code), { text: line.label, sub: line.description }, line.unit, money(line.laborPrice), line.supplyIncluded ? "Oui" : "Non", line.supplyPrice === null ? "-" : money(line.supplyPrice)]));
    }
    table(doc, [
      { label: "Code", width: 0.11 },
      { label: "Ouvrage", width: 0.41 },
      { label: "Unité", width: 0.09 },
      { label: "Prix MO HT", width: 0.13, align: "right" },
      { label: "Fourn. incluse", width: 0.12, align: "right" },
      { label: "Prix fourn. HT", width: 0.14, align: "right" },
    ], rows);
    sectionTitle(doc, "Conditions");
    paragraph(doc, `Prix fermes du ${frDate(g.startsOn)} au ${frDate(g.endsOn)}.`, { color: INK });
    paragraph(doc, company.documents?.gridTerms);
    signatureBoxes(doc, [
      { title: "Le sous-traitant", hint: "Date, cachet et signature précédés de « Lu et approuvé »" },
      { title: `Pour ${company.name || "l'entreprise principale"}`, hint: "Date et signature" },
    ]);
    footers(doc, `${legalFooter(company)} · Grille ${subcontractor.name} v${g.version}`);
  });
}

// ---------- Bon de commande sous-traitant (sans prix de vente client) ----------

const SCOPE_LABEL = { labor: "Main-d'œuvre", supply: "Fourniture", both: "MO + fourniture" };

function purchaseOrder({ order, quote: q, dossier, subcontractor, company, logoPath }) {
  return render((doc) => {
    header(doc, { company, logoPath, title: "Bon de commande", subtitle: `N° ${order.number}`, meta: [`Date : ${frDate(order.createdAt)}`, `${q.amendmentNo ? `Avenant ${q.amendmentNo} au devis` : "Devis client"} ${q.number}`] });
    partyBoxes(doc, [
      { title: "Sous-traitant", name: subcontractor.name, lines: [subcontractor.address, subcontractor.siret && `SIRET ${subcontractor.siret}`, [subcontractor.contact_name, subcontractor.phone, subcontractor.email].filter(Boolean).join(" · ")] },
      { title: "Chantier", name: dossier.clientName, lines: [dossier.siteAddress || dossier.clientAddress, q.workStartOn && `Début prévu : ${frDate(q.workStartOn)}`] },
    ]);
    table(doc, [
      { label: "Code", width: 0.1 },
      { label: "Ouvrage", width: 0.34 },
      { label: "Nature", width: 0.14 },
      { label: "Qté", width: 0.07, align: "right" },
      { label: "Unité", width: 0.1 },
      { label: "PU HT", width: 0.11, align: "right" },
      { label: "Total HT", width: 0.14, align: "right" },
    ], order.lines.map((line) => [shortCode(line.code), { text: line.label, sub: line.lotName }, SCOPE_LABEL[line.scope], qty(line.quantity), line.unit, money(line.laborUnit + line.supplyUnit), money(line.total)]));
    totalsBlock(doc, [{ label: "Total HT", value: money(order.total), strong: true }]);
    paragraph(doc, "TVA autoliquidée : facture à établir hors taxes.", { color: INK });
    sectionTitle(doc, "Échéancier de règlement");
    table(doc, [
      { label: "Échéance", width: 0.6 },
      { label: "Part", width: 0.16, align: "right" },
      { label: "Montant HT", width: 0.24, align: "right" },
    ], order.schedule.map((step) => [`${step.label} (au paiement correspondant du client)`, pct(step.percent), money(step.amount)]));
    sectionTitle(doc, "Conditions");
    paragraph(doc, company.documents?.orderTerms);
    signatureBoxes(doc, [
      { title: "Le sous-traitant", hint: "Bon pour accord, date et signature" },
      { title: `Pour ${company.name || "l'entreprise principale"}`, hint: "Date et signature" },
    ]);
    footers(doc, `${legalFooter(company)} · ${order.number}`);
  });
}

// ---------- PV de réception ----------

function reception({ reception: r, dossier, company, logoPath, signature }) {
  return render((doc) => {
    header(doc, { company, logoPath, title: "Procès-verbal", subtitle: "de réception des travaux", meta: [`Réception du ${frDate(r.receivedOn)}`] });
    partyBoxes(doc, [
      { title: "Maître d'ouvrage", name: dossier.clientName, lines: [dossier.clientAddress] },
      { title: "Entreprise", name: company.name, lines: companyLines(company).slice(1, 3) },
    ]);
    paragraph(doc, `Chantier : ${dossier.siteAddress || dossier.clientAddress || ""}`, { color: INK, size: 9 });
    paragraph(doc, r.reserves.length ? `Le maître d'ouvrage déclare accepter les travaux avec les ${r.reserves.length} réserve(s) ci-dessous, que l'entreprise s'engage à lever dans les délais indiqués.` : "Le maître d'ouvrage déclare accepter les travaux sans réserve.", { color: INK, size: 9.5 });
    if (r.reserves.length) {
      table(doc, [
        { label: "N°", width: 0.07 },
        { label: "Lot", width: 0.2 },
        { label: "Réserve", width: 0.55 },
        { label: "Levée avant le", width: 0.18 },
      ], r.reserves.map((reserve, index) => [String(index + 1), reserve.lot || "", reserve.label, reserve.deadline ? frDate(reserve.deadline) : ""]));
    }
    paragraph(doc, "La réception est l'acte par lequel le maître d'ouvrage accepte l'ouvrage (article 1792-6 du Code civil). Elle fait courir la garantie de parfait achèvement (1 an), la garantie biennale de bon fonctionnement (2 ans) et la garantie décennale (10 ans).");
    paragraph(doc, insuranceText(company));
    signatureBoxes(doc, [
      { title: "Le maître d'ouvrage", hint: "Signature", imagePath: signature?.imagePath, footer: signature ? `${signature.signerName} · ${frDateTime(signature.signedAt)}` : "" },
      { title: `Pour ${company.name || "l'entreprise"}`, hint: "Signature" },
    ]);
    if (signature) paragraph(doc, `Signé sur place sur écran par ${signature.signerName} le ${frDateTime(signature.signedAt)} (heure de Paris) · IP ${signature.ip || "non disponible"}.`, { size: 7.4 });
    footers(doc, `${legalFooter(company)} · PV de réception ${frDate(r.receivedOn)}`);
  });
}

// ---------- Compte rendu de visite de chantier (socle Archireport) ----------
// Observations regroupées par lot (donc par intervenant), chacune avec sa photo, annotée si besoin.
const VISIT_LEVELS = { info: { label: "Constat", color: MUTED }, todo: { label: "A faire", color: "#a35a00" }, urgent: { label: "Urgent", color: "#c0262d" } };

function visitImage(doc, imagePath, maxWidth, maxHeight) {
  if (!imagePath || !fs.existsSync(imagePath) || ![".jpg", ".jpeg", ".png"].includes(path.extname(imagePath).toLowerCase())) return null;
  try {
    const image = doc.openImage(imagePath);
    const scale = Math.min(maxWidth / image.width, maxHeight / image.height);
    return { image, width: image.width * scale, height: image.height * scale };
  } catch {
    return null; // image illisible : l'observation reste, sans photo
  }
}

// Texte d'une observation ou d'une réserve, précédé de la pièce quand elle est renseignée.
const withRoom = (item, field) => (item.room ? `${item.room} : ${item[field]}` : item[field]);
const levelColor = (level) => (VISIT_LEVELS[level] || VISIT_LEVELS.info).color;

// Plans du logement : un plan par page (paysage si le plan est large), origine du plan sous le titre,
// points numérotés comme dans le document et légende sous le plan (pièce, constat, lot, état).
function planPin(doc, cx, cy, pin, radius) {
  doc.circle(cx, cy, radius).fillColor(pin.color || ACCENT).fill();
  doc.circle(cx, cy, radius).lineWidth(radius > 7 ? 1.6 : 1).strokeColor("#ffffff").stroke();
  const label = String(pin.number);
  const size = radius * (label.length > 2 ? 0.72 : label.length > 1 ? 0.86 : 0.95);
  doc.font("Helvetica-Bold").fontSize(size).fillColor("#ffffff")
    .text(label, cx - radius * 1.2, cy - size * 0.36, { width: radius * 2.4, align: "center", lineBreak: false });
}

// Une ligne de légende : pastille, « Pièce · constat » en gras, « — lot · état » en gris, sur une seule ligne.
function planLegendRow(doc, pin, x, y, columnWidth) {
  planPin(doc, x + 5.5, y + 4.5, pin, 5.5);
  const head = clean([pin.room, pin.text].filter(Boolean).join(" · "));
  const tail = clean([pin.detail, pin.state].filter(Boolean).join(" · "));
  const room = columnWidth - 15;
  doc.font("Helvetica-Bold").fontSize(7.6);
  const headWidth = head ? Math.min(doc.widthOfString(head), tail ? room * 0.66 : room) : 0;
  if (head) doc.fillColor(INK).text(head, x + 15, y + 1.2, { width: headWidth + 1, height: 9, lineBreak: false, ellipsis: true });
  if (tail) {
    doc.font("Helvetica").fontSize(7.6).fillColor(MUTED)
      .text(head ? `—  ${tail}` : tail, x + 15 + headWidth + (head ? 6 : 0), y + 1.2, { width: Math.max(10, room - headWidth - (head ? 6 : 0)), height: 9, lineBreak: false, ellipsis: true });
  }
}

// Légende en colonnes à partir de `top` ; renvoie le nombre de points écrits (la suite va sur une autre page).
function planLegend(doc, pins, top, bottom, columns) {
  const rowHeight = 13;
  const width = contentWidth(doc);
  const columnWidth = (width - (columns - 1) * 16) / columns;
  const perColumn = Math.max(1, Math.floor((bottom - top) / rowHeight));
  const shown = Math.min(pins.length, perColumn * columns);
  const rows = Math.ceil(shown / columns);
  pins.slice(0, shown).forEach((pin, index) => {
    const column = Math.floor(index / rows);
    planLegendRow(doc, pin, left(doc) + column * (columnWidth + 16), top + (index % rows) * rowHeight, columnWidth);
  });
  return { shown, height: rows * rowHeight };
}

// Plans du logement : un plan par page (paysage si le plan est large), origine du plan sous le titre,
// points numérotés comme dans le document. Peu de points : légende sous le plan. Beaucoup : le plan garde
// toute sa page et la légende complète suit sur la page suivante (aucun point n'est omis).
function planSection(doc, plans, legend) {
  const rowHeight = 13;
  for (const plan of plans || []) {
    if (!plan.imagePath || !fs.existsSync(plan.imagePath)) continue;
    let image;
    try {
      image = doc.openImage(plan.imagePath);
    } catch {
      continue; // image illisible : le document reste complet sans cette page
    }
    const landscape = image.width / image.height > 1.15;
    doc.addPage({ ...PAGE, layout: landscape ? "landscape" : "portrait" });
    sectionTitle(doc, `Plan · ${plan.name}`);
    if (plan.origin) {
      doc.font("Helvetica").fontSize(7.6).fillColor(MUTED).text(clean(`Origine du plan : ${plan.origin}`), left(doc), doc.y, { width: contentWidth(doc), lineBreak: false, ellipsis: true });
      doc.y += 6;
    }
    const pins = plan.pins || [];
    const width = contentWidth(doc);
    const bottom = doc.page.height - doc.page.margins.bottom;
    const available = bottom - doc.y - 4;
    const columns = landscape || pins.length > 6 ? 2 : 1;
    const inline = Math.ceil(pins.length / columns) * rowHeight <= available * 0.26;
    const legendHeight = (inline ? Math.ceil(pins.length / columns) * rowHeight : 0) + 24;
    const scale = Math.min(width / image.width, (available - legendHeight - 8) / image.height);
    const w = image.width * scale;
    const h = image.height * scale;
    const x0 = left(doc) + (width - w) / 2;
    const y0 = doc.y;
    doc.image(image, x0, y0, { width: w, height: h });
    doc.rect(x0, y0, w, h).lineWidth(0.6).strokeColor(LINE).stroke();
    const radius = Math.max(7.5, Math.min(11, w / 55));
    for (const pin of pins) {
      planPin(doc, x0 + Math.max(0, Math.min(1, Number(pin.x))) * w, y0 + Math.max(0, Math.min(1, Number(pin.y))) * h, pin, radius);
    }
    let y = y0 + h + 10;
    let rest = pins;
    if (inline) {
      const { shown, height } = planLegend(doc, rest, y, bottom - 14, columns);
      rest = rest.slice(shown);
      y += height + 4;
    }
    const note = rest.length ? `${legend || ""} Liste des ${pins.length} points à la page suivante.`.trim() : legend || "";
    // Note de lecture écrite sur place, sans saut de page (la place est réservée plus haut).
    doc.font("Helvetica").fontSize(7.4).fillColor(MUTED).text(clean(note), left(doc), Math.min(y, bottom - 10), { width, height: 10, lineBreak: false, ellipsis: true });
    for (let page = 0; rest.length; page += 1) {
      doc.addPage({ ...PAGE, layout: "portrait" });
      sectionTitle(doc, `Plan · ${plan.name} · liste des points${page ? " (suite)" : ""}`);
      const { shown } = planLegend(doc, rest, doc.y + 4, doc.page.height - doc.page.margins.bottom, 1);
      rest = rest.slice(shown);
    }
    doc.y = doc.page.height - doc.page.margins.bottom;
  }
}

function siteVisit({ visit, project, lots, groups, plans = [], company, logoPath, author }) {
  return render((doc) => {
    const count = groups.reduce((sum, group) => sum + group.items.length, 0);
    header(doc, { company, logoPath, title: "Compte rendu", subtitle: "de visite de chantier", meta: [`Visite du ${frDate(visit.visitedOn)}`, `Réf. CR-${visit.id}`] });
    partyBoxes(doc, [
      { title: "Chantier", name: project.name, lines: [project.client, project.address] },
      { title: "Visite", name: author ? `Par ${author}` : company.name, lines: [visit.attendees ? `Présents : ${visit.attendees}` : "", `${count} observation${count > 1 ? "s" : ""}`] },
    ]);
    if (visit.summary) {
      sectionTitle(doc, "Synthèse");
      paragraph(doc, visit.summary, { color: INK, size: 9.5 });
    }
    if (lots.length) {
      sectionTitle(doc, "Avancement des lots");
      table(doc, [
        { label: "Lot", width: 0.46 },
        { label: "Intervenant", width: 0.36 },
        { label: "Avancement", width: 0.18, align: "right" },
      ], lots.map((lot) => [{ text: lot.name, bold: true }, lot.subcontractor || company.name || "Entreprise", pct(lot.progress)]));
    }
    sectionTitle(doc, count ? "Observations" : "Aucune observation relevée lors de cette visite");
    const x = left(doc);
    const width = contentWidth(doc);
    let number = 0;
    // Hauteur d'une observation (photo à gauche, texte à droite) : sert aussi à garder le titre du lot avec la première.
    const measure = (item) => {
      const photo = visitImage(doc, item.imagePath, 210, 158);
      const textWidth = width - (photo ? 8 + photo.width + 14 : 10) - 10;
      doc.font("Helvetica").fontSize(9.2);
      const textHeight = doc.heightOfString(clean(withRoom(item, "observation")), { width: textWidth, lineGap: 1.2 }) + 30;
      return { photo, textWidth, height: Math.max(photo ? photo.height + 16 : 0, textHeight) };
    };
    for (const group of groups) {
      ensureSpace(doc, 34 + (group.items.length ? measure(group.items[0]).height + 8 : 0));
      doc.y += 4;
      doc.font("Helvetica-Bold").fontSize(10).fillColor(ACCENT).text(clean(group.title), x, doc.y, { width, continued: Boolean(group.subtitle) });
      if (group.subtitle) doc.font("Helvetica").fontSize(8.5).fillColor(MUTED).text(clean(`   ${group.subtitle}`));
      doc.y += 6;
      for (const item of group.items) {
        number = item.number || number + 1;
        const { photo, textWidth, height } = measure(item);
        const textX = photo ? x + 8 + photo.width + 14 : x + 10;
        ensureSpace(doc, height + 8);
        const top = doc.y;
        doc.roundedRect(x, top, width, height, 6).lineWidth(0.8).strokeColor(LINE).stroke();
        if (photo) doc.image(photo.image, x + 8, top + 8, { width: photo.width, height: photo.height });
        const level = VISIT_LEVELS[item.level] || VISIT_LEVELS.info;
        doc.font("Helvetica-Bold").fontSize(8).fillColor(INK).text(`N° ${number}`, textX, top + 9, { continued: true });
        doc.fillColor(level.color).text(clean(`   ${level.label.toUpperCase()}`), { characterSpacing: 0.5 });
        doc.font("Helvetica").fontSize(9.2).fillColor(INK).text(clean(withRoom(item, "observation")), textX, doc.y + 4, { width: textWidth, lineGap: 1.2 });
        doc.y = top + height + 8;
      }
    }
    doc.y += 6;
    paragraph(doc, "Ce compte rendu vaut constat à la date de la visite. Les intervenants sont invités à signaler toute remarque dans les 8 jours suivant sa réception.");
    planSection(doc, plans, "Les numéros renvoient aux observations du compte rendu. Couleur : gris = constat, orange = à faire, rouge = urgent.");
    footers(doc, `${legalFooter(company)} · Compte rendu de visite du ${frDate(visit.visitedOn)}`);
  });
}

// ---------- Nova Prod 2 : PV de réception (client) et extrait des réserves (ST) ----------
// Une réserve = un lot (donc son intervenant), une photo (annotée si besoin) et un délai de levée.
const RESERVE_STATUS = { open: { label: "À lever", color: "#a35a00" }, declared: { label: "Levée déclarée", color: ACCENT }, lifted: { label: "Levée", color: "#1d7a46" } };

function reserveBlocks(doc, reserves, { withStatus = false, withSubcontractor = true } = {}) {
  const x = left(doc);
  const width = contentWidth(doc);
  const measure = (item) => {
    const photo = visitImage(doc, item.imagePath, 190, 142);
    const textWidth = width - (photo ? 8 + photo.width + 14 : 10) - 10;
    doc.font("Helvetica").fontSize(9.2);
    const textHeight = doc.heightOfString(clean(withRoom(item, "description")), { width: textWidth, lineGap: 1.2 }) + 56;
    return { photo, textWidth, height: Math.max(photo ? photo.height + 16 : 0, textHeight) };
  };
  let lotName = null;
  for (const item of reserves) {
    const { photo, textWidth, height } = measure(item);
    if (item.lotName !== lotName) {
      ensureSpace(doc, 30 + height + 8);
      lotName = item.lotName;
      doc.y += 4;
      doc.font("Helvetica-Bold").fontSize(10).fillColor(ACCENT).text(clean(item.lotName), x, doc.y, { width, continued: Boolean(withSubcontractor && item.subcontractor) });
      if (withSubcontractor && item.subcontractor) doc.font("Helvetica").fontSize(8.5).fillColor(MUTED).text(clean(`   Intervenant : ${item.subcontractor}`));
      doc.y += 6;
    }
    ensureSpace(doc, height + 8);
    const top = doc.y;
    const textX = photo ? x + 8 + photo.width + 14 : x + 10;
    doc.roundedRect(x, top, width, height, 6).lineWidth(0.8).strokeColor(LINE).stroke();
    if (photo) doc.image(photo.image, x + 8, top + 8, { width: photo.width, height: photo.height });
    doc.font("Helvetica-Bold").fontSize(8).fillColor(INK).text(`Réserve n° ${item.number}`, textX, top + 9, { continued: withStatus });
    if (withStatus) {
      const status = RESERVE_STATUS[item.status] || RESERVE_STATUS.open;
      doc.fillColor(status.color).text(clean(`   ${status.label.toUpperCase()}${item.status === "lifted" && item.liftedAt ? ` LE ${frDate(item.liftedAt)}` : ""}`), { characterSpacing: 0.5 });
    }
    doc.font("Helvetica").fontSize(9.2).fillColor(INK).text(clean(withRoom(item, "description")), textX, doc.y + 4, { width: textWidth, lineGap: 1.2 });
    doc.font("Helvetica").fontSize(8.2).fillColor(MUTED).text(clean(`À lever avant le ${frDate(item.dueOn)}`), textX, doc.y + 6, { width: textWidth });
    doc.y = top + height + 8;
  }
}

// Travaux réceptionnés : les lots et les lignes du devis du chantier, présentés comme sur le devis,
// avec l'état de chaque lot (sans réserve, ou les numéros de ses réserves). Aucun montant : le PV
// porte sur les travaux, pas sur les prix.
const WORKS_MAX_LINES = 30;
function worksSection(doc, works, reserves) {
  const lots = (works?.lots || []).filter((lot) => lot && lot.name);
  if (!lots.length) return;
  sectionTitle(doc, "Travaux réceptionnés");
  const sources = [works.quote && `au devis « ${works.quote} »`, works.amendments?.length && `${works.quote ? "et " : "aux "}${works.amendments.length > 1 ? `${works.amendments.length} avenants` : "à l'avenant"} « ${works.amendments.join(" », « ")} »`].filter(Boolean);
  paragraph(doc, `Travaux prévus ${sources.length ? sources.join(" ") : "au chantier"}, lot par lot.`);
  const byLot = (lot) => reserves.filter((item) => (item.lotId && lot.id ? item.lotId === lot.id : item.lotName === lot.name));
  table(doc, [
    { label: "Lot", width: 0.24 },
    { label: "Travaux prévus", width: 0.54 },
    { label: "Réception", width: 0.22 },
  ], lots.map((lot) => {
    const lines = (lot.lines || []).filter(Boolean);
    const shown = lines.slice(0, WORKS_MAX_LINES);
    const detail = shown.length
      ? [...shown.map((line) => `• ${line}`), lines.length > shown.length ? `… et ${lines.length - shown.length} autre${lines.length - shown.length > 1 ? "s" : ""} ligne${lines.length - shown.length > 1 ? "s" : ""} du devis` : ""].filter(Boolean).join("\n")
      : lot.summary || "Voir le devis";
    const mine = byLot(lot);
    const state = mine.length
      ? { text: `${mine.length} réserve${mine.length > 1 ? "s" : ""}`, sub: `n° ${mine.map((item) => item.number).join(", ")}`, bold: true }
      : { text: "Sans réserve" };
    return [{ text: lot.name, bold: true }, detail, state];
  }));
}

function siteReception({ project, reception, reserves, plans = [], works = null, company, logoPath, signature, representative }) {
  return render((doc) => {
    header(doc, { company, logoPath, title: "Procès-verbal", subtitle: "de réception des travaux", meta: [`Réception du ${frDate(reception.receivedOn)}`, `Réf. PV-${reception.id}`] });
    partyBoxes(doc, [
      { title: "Maître d'ouvrage", name: signature?.signerName || project.client, lines: [project.client && signature?.signerName && signature.signerName !== project.client ? project.client : "", project.address] },
      { title: "Entreprise", name: company.name, lines: companyLines(company).slice(1, 3) },
    ]);
    paragraph(doc, `Chantier : ${[project.name, project.address].filter(Boolean).join(" · ")}`, { color: INK, size: 9 });
    if (reception.attendees) paragraph(doc, `Présents : ${reception.attendees}`, { color: INK, size: 9 });
    paragraph(doc, reserves.length
      ? `Après visite contradictoire des travaux, le maître d'ouvrage déclare les accepter avec les ${reserves.length} réserve${reserves.length > 1 ? "s" : ""} ci-dessous, que l'entreprise s'engage à faire lever dans les délais indiqués.`
      : "Après visite contradictoire des travaux, le maître d'ouvrage déclare les accepter sans réserve.", { color: INK, size: 9.5 });
    worksSection(doc, works, reserves);
    if (reserves.length) {
      sectionTitle(doc, "Récapitulatif des réserves");
      table(doc, [
        { label: "N°", width: 0.07 },
        { label: "Lot", width: 0.25 },
        { label: "Réserve", width: 0.5 },
        { label: "Levée avant le", width: 0.18 },
      ], reserves.map((item) => [String(item.number), item.lotName, withRoom(item, "description").length > 110 ? `${withRoom(item, "description").slice(0, 107)}...` : withRoom(item, "description"), frDate(item.dueOn)]));
      ensureSpace(doc, 190); // le titre reste avec sa première réserve
      sectionTitle(doc, "Détail des réserves");
      reserveBlocks(doc, reserves, { withSubcontractor: false });
    }
    doc.y += 4;
    ensureSpace(doc, 250); // mentions légales et signatures toujours sur la même page
    paragraph(doc, "La réception est l'acte par lequel le maître d'ouvrage accepte l'ouvrage (article 1792-6 du Code civil). Elle fait courir la garantie de parfait achèvement (1 an), la garantie biennale de bon fonctionnement (2 ans) et la garantie décennale (10 ans).");
    paragraph(doc, insuranceText(company));
    signatureBoxes(doc, [
      { title: "Le maître d'ouvrage", hint: "Bon pour réception", imagePath: signature?.imagePath, footer: signature ? `${signature.signerName} · ${frDateTime(signature.signedAt)}` : "" },
      { title: `Pour ${company.name || "l'entreprise"}`, hint: representative ? `Représentée par ${representative}` : "Signature" },
    ]);
    if (signature?.method === "remote") paragraph(doc, `Signé électroniquement à distance par ${signature.signerName} le ${frDateTime(signature.signedAt)} (heure de Paris) : voir le certificat de signature en dernière page.`, { size: 7.4 });
    else if (signature) paragraph(doc, `Signé sur place sur écran par ${signature.signerName} le ${frDateTime(signature.signedAt)} (heure de Paris) · IP ${signature.ip || "non disponible"}.`, { size: 7.4 });
    if (signature?.method === "remote") {
      certificateSection(doc, {
        label: `Procès-verbal de réception PV-${reception.id} · chantier ${project.name || ""} · réception du ${frDate(reception.receivedOn)}`,
        signers: [{ role: "Maître d'ouvrage", method: "remote", signerName: signature.signerName, signedAt: signature.signedAt, ip: signature.ip, userAgent: signature.userAgent, documentSha256: signature.documentSha256, remote: signature.remote, consentLabel: "coché la mention « bon pour réception »", company }],
      });
    }
    planSection(doc, plans, "Les numéros renvoient aux réserves du procès-verbal.");
    footers(doc, `${legalFooter(company)} · PV de réception du ${frDate(reception.receivedOn)}`);
  });
}

// Documents chantier à faire signer (plan menuiserie, métré, choix…) : feuille présentée quand la source est
// une image, puis document signé (image + signature) ou certificat seul (source PDF, jamais modifiée).
function fullImage(doc, imagePath, maxHeight) {
  const image = doc.openImage(imagePath);
  const width = contentWidth(doc);
  const scale = Math.min(width / image.width, maxHeight / image.height, 1.6);
  const w = image.width * scale;
  const h = image.height * scale;
  ensureSpace(doc, h + 10);
  doc.image(image, left(doc) + (width - w) / 2, doc.y, { width: w, height: h });
  doc.y += h + 10;
}

function siteSignSheet({ project, company, logoPath, title, categoryLabel, imagePath }) {
  return render((doc) => {
    header(doc, { company, logoPath, title: "Document", subtitle: "à signer", meta: [categoryLabel, frDate(new Date())] });
    sectionTitle(doc, title);
    paragraph(doc, `Chantier : ${[project.name, project.client, project.address].filter(Boolean).join(" · ")}`, { color: INK, size: 9 });
    fullImage(doc, imagePath, bottomLimit(doc) - doc.y - 30);
    footers(doc, `${legalFooter(company)} · ${title}`);
  });
}

function siteSignCertificate({ project, company, logoPath, title, categoryLabel, source, imagePath, signature }) {
  return render((doc) => {
    header(doc, { company, logoPath, title: "Document signé", subtitle: categoryLabel, meta: [`Signé le ${frDate(signature.signedAt)}`] });
    partyBoxes(doc, [
      { title: "Signataire", name: signature.signerName, lines: [project.client && project.client !== signature.signerName ? project.client : "", project.address] },
      { title: "Entreprise", name: company.name, lines: companyLines(company).slice(1, 3) },
    ]);
    sectionTitle(doc, title);
    paragraph(doc, `Chantier : ${[project.name, project.address].filter(Boolean).join(" · ")}`, { color: INK, size: 9 });
    if (imagePath) fullImage(doc, imagePath, 430);
    else paragraph(doc, `Document signé : « ${source.name || title} » (PDF transmis au signataire avec ce certificat). Le fichier n'est pas modifié : son empreinte SHA-256 ci-dessous l'identifie de façon certaine.`, { color: INK, size: 9 });
    paragraph(doc, `Mention d'accord cochée par le signataire : « ${signature.consentLabel} »`, { color: INK, size: 9 });
    ensureSpace(doc, 140);
    signatureBoxes(doc, [{ title: signature.signerName, hint: "Bon pour accord", imagePath: signature.imagePath, footer: frDateTime(signature.signedAt) }]);
    certificateSection(doc, {
      label: `${title} · ${categoryLabel} · chantier ${project.name || ""}`,
      signers: [{ role: "Signataire", method: "remote", signerName: signature.signerName, signedAt: signature.signedAt, ip: signature.ip, userAgent: signature.userAgent, documentSha256: signature.documentSha256, remote: signature.remote, consentLabel: "coché la mention d'accord", company }],
    });
    footers(doc, `${legalFooter(company)} · ${title} signé le ${frDate(signature.signedAt)}`);
  });
}

function siteReceptionSt({ project, reception, reserves, plans = [], company, logoPath, subcontractor, signerName, signedAt }) {
  return render((doc) => {
    header(doc, { company, logoPath, title: "Réception", subtitle: "réserves du sous-traitant", meta: [`Réception du ${frDate(reception.receivedOn)}`, `Réf. PV-${reception.id}`, `État au ${frDate(new Date())}`] });
    partyBoxes(doc, [
      { title: "Entreprise principale", name: company.name, lines: companyLines(company).slice(1, 3) },
      { title: "Sous-traitant", name: subcontractor.name, lines: [`Lot${subcontractor.lots.length > 1 ? "s" : ""} : ${subcontractor.lots.join(", ")}`] },
    ]);
    paragraph(doc, `Chantier : ${[project.name, project.address].filter(Boolean).join(" · ")}`, { color: INK, size: 9 });
    paragraph(doc, `La réception des travaux a été prononcée par le maître d'ouvrage le ${frDate(reception.receivedOn)}${signerName ? ` (PV signé par ${signerName}${signedAt ? ` le ${frDate(signedAt)}` : ""})` : ""}.`, { color: INK, size: 9.5 });
    const open = reserves.filter((item) => item.status !== "lifted").length;
    paragraph(doc, reserves.length
      ? `${reserves.length} réserve${reserves.length > 1 ? "s concernent" : " concerne"} vos lots${open ? `, dont ${open} restant${open > 1 ? "s" : ""} à lever` : ", toutes levées"}. Conformément à votre contrat de sous-traitance (article 9), les réserves sont à lever dans les délais indiqués ; le solde de votre marché est réglé une fois toutes vos réserves levées.`
      : "Aucune réserve ne concerne vos lots : vos travaux sont réceptionnés sans réserve.", { color: INK, size: 9.5 });
    if (reserves.length) {
      sectionTitle(doc, "Vos réserves");
      reserveBlocks(doc, reserves, { withStatus: true, withSubcontractor: false });
    }
    doc.y += 4;
    paragraph(doc, "Déclarez chaque réserve levée depuis votre lien chantier, photo à l'appui : le chargé de projet la vérifie et la valide.");
    planSection(doc, plans, "Les numéros renvoient à vos réserves.");
    footers(doc, `${legalFooter(company)} · Réserves ${subcontractor.name} · réception du ${frDate(reception.receivedOn)}`);
  });
}

// ---------- Contrat de sous-traitance (fiche A à E remplie par Nova+, annexes 1 à 3) ----------

const CONTRACT_TEXT = require("./contract-text");
// Libellés de l'échéancier du modèle (rubrique E).
const CONTRACT_WHEN = ["Au démarrage des travaux", "À 50 % d'avancement constaté", "À l'achèvement des travaux", "Après visite commune et PV de fin de chantier signé (article 9)"];

function stContract({ contract, company, logoPath, signatures = null }) {
  const f = contract.fiche;
  const sig = signatures || {};
  const draft = contract.status === "draft";
  const box = (checked) => (checked ? "[X]" : "[  ]");
  return render((doc) => {
    header(doc, {
      company,
      logoPath,
      title: "Contrat de sous-traitance",
      subtitle: `N° ${contract.number}`,
      meta: [CONTRACT_TEXT.SUBTITLE, `Date : ${frDate(contract.sentAt || new Date())}`, draft ? "PROJET : fiche en cours de complétion" : ""],
    });
    sectionTitle(doc, "Fiche du contrat");
    const val = (value) => value || "À compléter";
    table(doc, [{ label: "Rubrique", width: 0.36 }, { label: "Information", width: 0.64 }], [
      { group: "A. Entreprise principale" },
      ["Raison sociale", val(f.A.name)],
      ["Forme juridique et capital", val(f.A.legalForm)],
      ["SIREN et ville du RCS", val(f.A.siren)],
      ["Adresse du siège", val(f.A.address)],
      ["Représentée par (nom, qualité)", val(f.A.representative)],
      { group: "B. Sous-traitant" },
      ["Raison sociale", val(f.B.name)],
      ["Forme juridique", val(f.B.legalForm)],
      ["SIRET", val(f.B.siret)],
      ["Adresse du siège", val(f.B.address)],
      ["Représenté par (nom, qualité)", val(f.B.representative)],
      ["Téléphone et e-mail", val(f.B.contact)],
      ["Assurance décennale", val(f.B.decennale)],
      ["Assurance RC pro", val(f.B.rcPro)],
      ["Attestation de vigilance URSSAF", val(f.B.urssaf)],
      ["Kbis ou carte d'artisan", val(f.B.kbis)],
      { group: "C. Chantier" },
      ["Référence du chantier", val(f.C.reference)],
      ["Adresse du chantier", val(f.C.siteAddress)],
      ["Client (maître d'ouvrage)", val(f.C.client)],
      ["Devis client", val(f.C.quote)],
      { group: "D. Travaux confiés" },
      ["Lot(s) confié(s)", val(f.D.lots)],
      ["Type de prestation", `${box(f.D.scope === "labor")} Pose seule (fournitures apportées par l'Entrepreneur principal)\n${box(f.D.scope === "both")} Fourniture et pose (fournitures comprises dans le prix)`],
      ["Descriptif détaillé", "Joint en annexe 3 (ouvrages et quantités)"],
      [{ text: "Prix forfaitaire HT", bold: true }, { text: money(f.D.price), bold: true }],
      ["Date de début des travaux", f.D.startsOn ? frDate(f.D.startsOn) : "À compléter"],
      ["Date de fin des travaux", f.D.endsOn ? frDate(f.D.endsOn) : "À compléter"],
    ]);
    sectionTitle(doc, "E. Échéancier de paiement");
    table(doc, [
      { label: "Échéance", width: 0.16 },
      { label: "Quand", width: 0.5 },
      { label: "%", width: 0.1, align: "right" },
      { label: "Montant HT", width: 0.24, align: "right" },
    ], f.E.map((step, index) => [step.label, f.E.length === 4 ? CONTRACT_WHEN[index] : step.when, pct(step.percent), money(step.amount)]));
    paragraph(doc, CONTRACT_TEXT.PAYMENT_NOTE, { color: INK });

    doc.y += 6;
    sectionTitle(doc, "Conditions du contrat");
    CONTRACT_TEXT.PREAMBLE.forEach((value) => paragraph(doc, value, { color: INK }));
    for (const article of CONTRACT_TEXT.ARTICLES) {
      sectionTitle(doc, article.title);
      article.paragraphs.forEach((value) => paragraph(doc, value, { color: INK }));
    }
    ensureSpace(doc, 190); // titre et cadres de signature jamais séparés
    sectionTitle(doc, "Signatures");
    paragraph(doc, "Fait en deux exemplaires ou signé électroniquement.");
    signatureBoxes(doc, [
      { title: "Pour l'Entrepreneur principal", hint: `${f.A.representative || "Nom, qualité :"}\nDate et signature`, imagePath: sig.company?.imagePath, footer: signatureFooter(sig.company) },
      { title: "Pour le Sous-traitant", hint: `${f.B.representative || "Nom, qualité :"}\nDate et signature précédée de « Lu et approuvé »`, imagePath: sig.st?.imagePath, footer: sig.st ? `Lu et approuvé · ${signatureFooter(sig.st)}` : "" },
    ]);
    paragraph(doc, CONTRACT_TEXT.ANNEX_LIST);

    doc.addPage();
    sectionTitle(doc, "Annexe 1 · Acceptation du sous-traitant par le client");
    paragraph(doc, `Contrat n° ${contract.number} · Sous-traitant : ${f.B.name} · Lot(s) : ${f.D.lots} · Montant : ${money(f.D.price)} HT`, { color: INK });
    CONTRACT_TEXT.ANNEX1.forEach((value) => paragraph(doc, value, { color: INK }));
    signatureBoxes(doc, [{ title: "Le client (maître d'ouvrage)", hint: `${f.C.client || "Nom :"}\nDate et signature` }]);

    completionSection(doc, contract, null);

    doc.addPage();
    sectionTitle(doc, "Annexe 3 · Descriptif des travaux");
    paragraph(doc, "Ouvrages et quantités confiés, sans les prix de vente au client.");
    const rows = [];
    let lot = null;
    for (const line of f.annex) {
      if (line.lotName !== lot) {
        lot = line.lotName;
        rows.push({ group: lot || "Divers" });
      }
      rows.push([{ text: line.label, sub: line.description }, line.unit, qty(line.quantity)]);
    }
    table(doc, [{ label: "Ouvrage", width: 0.7 }, { label: "Unité", width: 0.14 }, { label: "Quantité", width: 0.16, align: "right" }], rows);
    certificateSection(doc, {
      label: `Contrat de sous-traitance n° ${contract.number} · ${f.B.name} · ${f.C.reference}`,
      signers: [sig.st && { ...sig.st, role: "Le sous-traitant", company }, sig.company && { ...sig.company, role: "L'entrepreneur principal", company }],
    });
    footers(doc, `${legalFooter(company)} · Contrat de sous-traitance ${contract.number}${draft ? " · projet" : ""}`);
  });
}

// Annexe 2 : PV de fin de chantier. Vierge dans le contrat ; prérempli (visite, réserves) quand il est édité seul.
function completionSection(doc, contract, completion) {
  const f = contract.fiche;
  const box = (checked) => (checked ? "[X]" : "[  ]");
  const reserves = completion?.reserves || [];
  const recorded = Boolean(completion?.recordedAt);
  sectionTitle(doc, "Annexe 2 · Procès-verbal de fin de chantier");
  paragraph(doc, `Contrat n° ${contract.number} · Chantier : ${f.C.reference} · Sous-traitant : ${f.B.name} · Lot(s) : ${f.D.lots}`, { color: INK });
  paragraph(doc, `Date de la visite commune : ${completion?.visitOn ? frDate(completion.visitOn) : "____ / ____ / ________"}`, { color: INK });
  paragraph(doc, "Après visite contradictoire des travaux réalisés par le Sous-traitant, les parties constatent :", { color: INK });
  paragraph(doc, `${box(recorded && !reserves.length)} Travaux terminés sans réserve : le solde de 10 % peut être facturé.`, { color: INK });
  paragraph(doc, `${box(recorded && reserves.length > 0)} Travaux terminés avec les réserves ci-dessous : le solde sera facturé après leur levée.`, { color: INK });
  const rows = reserves.length
    ? reserves.map((item) => [item.item || " ", item.reserve || " ", item.dueOn ? frDate(item.dueOn) : " "])
    : [[" ", " ", " "], [" ", " ", " "], [" ", " ", " "]];
  table(doc, [{ label: "Lot / ouvrage", width: 0.3 }, { label: "Réserve constatée", width: 0.5 }, { label: "À lever avant le", width: 0.2 }], rows);
  paragraph(doc, `Levée des réserves constatée le : ${completion?.liftedOn ? frDate(completion.liftedOn) : "____ / ____ / ________"}`, { color: INK });
  signatureBoxes(doc, [
    { title: "Pour l'Entrepreneur principal", hint: `${f.A.representative || "Nom, qualité :"}\nDate et signature` },
    { title: "Pour le Sous-traitant", hint: `${f.B.representative || "Nom, qualité :"}\nDate et signature précédée de « Lu et approuvé »` },
  ]);
}

// PV de fin de chantier édité seul, à imprimer pour la visite commune (ou rempli après coup).
function stCompletion({ contract, company, logoPath }) {
  return render((doc) => {
    header(doc, {
      company,
      logoPath,
      title: "PV de fin de chantier",
      subtitle: `Contrat ${contract.number}`,
      meta: ["Annexe 2 du contrat de sous-traitance (article 9)", `Chantier : ${contract.fiche.C.reference}`],
    });
    completionSection(doc, contract, contract.completion);
    footers(doc, `${legalFooter(company)} · PV de fin de chantier · contrat ${contract.number}`);
  });
}

// Annexe 1 éditée seule : le client (maître d'ouvrage) accepte le sous-traitant et agrée ses conditions de paiement.
function stAcceptance({ contract, company, logoPath, signature = null }) {
  const f = contract.fiche;
  return render((doc) => {
    header(doc, {
      company,
      logoPath,
      title: "Acceptation du sous-traitant",
      subtitle: `Contrat ${contract.number}`,
      meta: ["Annexe 1 du contrat de sous-traitance", "Loi n° 75-1334 du 31 décembre 1975, article 3", `Chantier : ${f.C.reference}`],
    });
    partyBoxes(doc, [
      { title: "Client (maître d'ouvrage)", name: f.C.client, lines: [f.C.siteAddress && `Chantier : ${f.C.siteAddress}`, f.C.quote && `Devis ${f.C.quote}`] },
      { title: "Sous-traitant présenté", name: f.B.name, lines: [f.B.address, f.B.siret && `SIRET ${f.B.siret}`, f.B.decennale && `Décennale : ${f.B.decennale}`] },
    ]);
    table(doc, [{ label: "Travaux sous-traités", width: 0.5 }, { label: "Prestation", width: 0.26 }, { label: "Montant HT", width: 0.24, align: "right" }], [
      [f.D.lots, f.D.scopeLabel || "", money(f.D.price)],
    ]);
    CONTRACT_TEXT.ANNEX1.forEach((value) => paragraph(doc, value, { color: INK }));
    signatureBoxes(doc, [{ title: "Le client (maître d'ouvrage)", hint: `${f.C.client || "Nom :"}\nDate et signature`, imagePath: signature?.imagePath, footer: signature ? `Bon pour accord · ${signatureFooter(signature)}` : "" }]);
    if (signature) {
      sectionTitle(doc, "Certificat de signature électronique");
      paragraph(doc, remoteCertificateText(signature, { what: "l'acceptation du sous-traitant", consent: "coché la mention d'acceptation", company }), { size: 7.6 });
    }
    footers(doc, `${legalFooter(company)} · Acceptation du sous-traitant · contrat ${contract.number}`);
  });
}

// Avenant au contrat de sous-traitance : travaux en plus ou en moins décidés par un avenant client sur le lot.
function stAmendment({ contract, company, logoPath, signatures = null }) {
  const f = contract.fiche;
  const sig = signatures || {};
  const draft = contract.status === "draft";
  const minus = Number(f.D.price) < 0;
  return render((doc) => {
    header(doc, {
      company,
      logoPath,
      title: "Avenant au contrat",
      subtitle: `N° ${contract.number}`,
      meta: [`Contrat de sous-traitance initial n° ${contract.parentNumber || "-"}`, `Date : ${frDate(contract.sentAt || new Date())}`, draft ? "PROJET : avenant en cours de complétion" : ""],
    });
    partyBoxes(doc, [
      { title: "Entrepreneur principal", name: f.A.name, lines: [f.A.legalForm, f.A.siren, f.A.address, f.A.representative && `Représentée par ${f.A.representative}`] },
      { title: "Sous-traitant", name: f.B.name, lines: [f.B.legalForm, f.B.siret && `SIRET ${f.B.siret}`, f.B.address, f.B.representative && `Représenté par ${f.B.representative}`] },
    ]);
    sectionTitle(doc, "Objet de l'avenant");
    paragraph(doc, `Avenant client ${f.C.quote}, chantier ${f.C.reference} (${f.C.siteAddress || "adresse du chantier"}). Le présent avenant reporte sur le contrat de sous-traitance n° ${contract.parentNumber || "-"} les travaux ${minus ? "retirés" : "ajoutés"} sur le(s) lot(s) : ${f.D.lots}.`, { color: INK });
    table(doc, [{ label: "Rubrique", width: 0.5 }, { label: "Montant HT", width: 0.5, align: "right" }], [
      ["Prix du contrat initial (et avenants précédents)", money(contract.parentPrice || 0)],
      [{ text: minus ? "Moins-value du présent avenant" : "Plus-value du présent avenant", bold: true }, { text: money(f.D.price), bold: true }],
      [{ text: "Nouveau prix forfaitaire du contrat", bold: true }, { text: money(Number(contract.parentPrice || 0) + Number(f.D.price)), bold: true }],
    ]);
    if (minus) {
      paragraph(doc, "La moins-value est déduite des dernières échéances non encore payées du contrat initial.", { color: INK });
    } else if (f.E?.length) {
      sectionTitle(doc, "Échéancier de la plus-value");
      table(doc, [
        { label: "Échéance", width: 0.16 },
        { label: "Quand", width: 0.5 },
        { label: "%", width: 0.1, align: "right" },
        { label: "Montant HT", width: 0.24, align: "right" },
      ], f.E.map((step, index) => [step.label, f.E.length === 4 ? CONTRACT_WHEN[index] : step.when, pct(step.percent), money(step.amount)]));
      paragraph(doc, "Le solde de la plus-value est payé avec celui du contrat initial, après le PV de fin de chantier sans réserve (ou la levée des réserves).", { color: INK });
    }
    if (f.D.startsOn || f.D.endsOn) paragraph(doc, `Dates d'exécution : ${f.D.startsOn ? `du ${frDate(f.D.startsOn)}` : ""} ${f.D.endsOn ? `au ${frDate(f.D.endsOn)}` : ""}.`, { color: INK });
    paragraph(doc, "Toutes les autres clauses et conditions du contrat initial demeurent inchangées et s'appliquent aux travaux du présent avenant. Factures hors taxes, en autoliquidation de la TVA (article 283-2 nonies du CGI).", { color: INK });
    if (f.annex?.length) {
      sectionTitle(doc, "Descriptif des travaux de l'avenant");
      const rows = [];
      let lot = null;
      for (const line of f.annex) {
        if (line.lotName !== lot) {
          lot = line.lotName;
          rows.push({ group: lot || "Divers" });
        }
        rows.push([{ text: line.label, sub: line.description }, line.unit, qty(line.quantity)]);
      }
      table(doc, [{ label: "Ouvrage", width: 0.7 }, { label: "Unité", width: 0.14 }, { label: "Quantité", width: 0.16, align: "right" }], rows);
    }
    ensureSpace(doc, 190); // titre et cadres de signature jamais séparés
    sectionTitle(doc, "Signatures");
    signatureBoxes(doc, [
      { title: "Pour l'Entrepreneur principal", hint: `${f.A.representative || "Nom, qualité :"}\nDate et signature`, imagePath: sig.company?.imagePath, footer: signatureFooter(sig.company) },
      { title: "Pour le Sous-traitant", hint: `${f.B.representative || "Nom, qualité :"}\nDate et signature précédée de « Lu et approuvé »`, imagePath: sig.st?.imagePath, footer: sig.st ? `Lu et approuvé · ${signatureFooter(sig.st)}` : "" },
    ]);
    certificateSection(doc, {
      label: `Avenant n° ${contract.number} au contrat de sous-traitance ${contract.parentNumber || ""} · ${f.B.name}`,
      signers: [sig.st && { ...sig.st, role: "Le sous-traitant", company }, sig.company && { ...sig.company, role: "L'entrepreneur principal", company }],
    });
    footers(doc, `${legalFooter(company)} · Avenant ${contract.number}${draft ? " · projet" : ""}`);
  });
}

module.exports = { levelColor, quote, grid, purchaseOrder, reception, siteVisit, siteReception, siteReceptionSt, siteSignSheet, siteSignCertificate, stContract, stCompletion, stAcceptance, stAmendment, clean, money };
