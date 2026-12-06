"use strict";

// Phase 2 du cahier des charges du 25/11/2026 : budget sous-traitant par lot (§ 6), plancher de
// marge avec validation du patron (§ 5), budget reporté sur le chantier à la signature.

const test = require("node:test");
const assert = require("node:assert/strict");
const P = require("../lib/pricing");
const { startTestServer, loggedInClient } = require("./helpers");

const FAKE_PDF = `data:application/pdf;base64,${Buffer.from("%PDF-1.4\n% devis signé\n").toString("base64")}`;
const ok = (response, status = 200) => {
  assert.equal(response.status, status, JSON.stringify(response.data));
  return response.data;
};

test("tests de contrôle du cahier des charges (§ 12)", () => {
  // « PLAT - Doublage BA13 » : coût 52,62 €/m² → 95,67 € HT/m² à 45 %.
  assert.equal(P.saleFromMargin(52.62, 45), 95.67);
  // Lot à 10 000 € HT, matériaux 1 500 €, commission 5 %, marge 45 % → budget ST max 3 500 €.
  assert.equal(P.lotBudget({ sale: 10000, ownCost: 1500, stCost: 0 }, { targetMargin: 45, commissionRate: 5 }).max, 3500);
});

test("budget ST par lot : exemple du tableau du cahier des charges et mode « tout à une entreprise »", () => {
  const line = (lotName, labor, supply, stCost) => ({ lotName, quantity: 1, mode: "both", stScope: "labor", laborCost: stCost, laborPriceOverride: labor, supplyProCost: supply, supplyPriceOverride: supply });
  const result = P.computeQuote({ commissionRate: 5, lines: [line("Plâtrerie", 7100, 1500, 2600), line("Salle de bain", 6300, 3200, 2100)] }, { targetMargin: 45 });
  const [platrerie, sdb] = result.lots;
  assert.deepEqual([platrerie.sale, platrerie.budget.max, platrerie.budget.stCost, platrerie.budget.remaining, platrerie.budget.status], [8600, 2800, 2600, 200, "ok"]);
  assert.deepEqual([sdb.sale, sdb.budget.max, sdb.budget.stCost, sdb.budget.remaining, sdb.budget.status], [9500, 1550, 2100, -550, "over"]);
  // Tout à une entreprise : le lot qui coince est compensé (ou non) par les autres.
  assert.deepEqual([result.budget.max, result.budget.stCost, result.budget.remaining], [4350, 4700, -350]);
  assert.equal(P.groupBudget(result.lots, ["Plâtrerie"]).remaining, 200);
  // Sans marge visée (rôles qui ne voient pas le budget), aucun budget calculé.
  assert.equal(P.computeQuote({ lines: [line("Plâtrerie", 7100, 1500, 2600)] }).lots[0].budget, undefined);
});

test("fourniture prise par le ST : comptée dans le prix ST, pas dans les matériaux", () => {
  const result = P.computeQuote({ commissionRate: 0, lines: [{ lotName: "Carrelage", quantity: 10, mode: "both", stScope: "both", laborCost: 30, laborMargin: 45, supplyProCost: 20, supplyMargin: 25, supplyPricing: "margin" }] }, { targetMargin: 45 });
  const { budget } = result.lots[0];
  assert.equal(budget.ownCost, 0);
  assert.equal(budget.stCost, 500);
});

test("plancher de marge : le commercial demande, le patron valide, le budget reste réservé au patron et part sur le chantier", async (t) => {
  const server = await startTestServer({ stateJson: { projects: [], subcontractors: [], suppliers: [], library: [] } });
  t.after(() => server.close());
  const admin = (await loggedInClient(server, { email: "patron@test.fr" })).client;
  const karim = await loggedInClient(server, { email: "karim@test.fr", role: "commercial", name: "Karim" });
  await server.app.db.query("UPDATE users SET commission_rate = 5 WHERE email = 'karim@test.fr'");

  const { dossier } = ok(await karim.client.post("/api/dossiers", { clientName: "M. LEROY", commercialId: karim.user.id }));
  const { quote } = ok(await karim.client.post(`/api/dossiers/${dossier.id}/quotes`, { executionDelay: "3 semaines" }));
  // Ligne posée au prix de la bibliothèque (45 %) ; la commerciale accorde une remise par le prix de vente :
  // 60 € au lieu de 95,67 € → 12,3 % de marge − 5 % de commission = 7,3 %, sous le minimum de 15 %.
  const line = { lotName: "Plâtrerie", label: "Doublage BA13", unit: "m²", quantity: 100, mode: "labor", stScope: "none", laborCost: 52.62, laborCostSource: "manual", laborMargin: 45, vatRate: 10 };
  ok(await admin.put(`/api/quotes/${quote.id}`, { lines: [line] }));
  const [seen] = ok(await karim.client.get(`/api/quotes/${quote.id}`)).quote.lines;
  assert.equal(seen.laborCost, undefined, "la commerciale ne voit pas les coûts");
  const saved = ok(await karim.client.put(`/api/quotes/${quote.id}`, { lines: [{ ...seen, unitPrice: 60, exceptionReason: "Client prescripteur" }] })).quote;
  assert.equal(saved.computed.lines[0].unitPrice, 60);
  assert.deepEqual(saved.computed.gauge, { level: "bad" }, "jauge rouge, sans montant");
  assert.equal(saved.computed.netRate, undefined);
  assert.equal(saved.computed.budget, undefined, "budget ST en € : jamais envoyé au commercial");
  assert.equal(saved.computed.lots[0].budget, undefined);
  const stored = ok(await admin.get(`/api/quotes/${quote.id}`)).quote.lines[0];
  assert.equal(stored.laborCost, 52.62, "le coût caché n'est pas effacé par l'enregistrement de la commerciale");
  assert.equal(stored.laborPriceOverride, 60);

  const blocked = await karim.client.post(`/api/quotes/${quote.id}/send`);
  assert.equal(blocked.status, 409);
  assert.match(blocked.data.error, /validation du patron/);
  assert.equal((await karim.client.post(`/api/quotes/${quote.id}/sign`, { reducedVatCertified: true, method: "upload", file: { name: "d.pdf", type: "application/pdf", dataUrl: FAKE_PDF } })).status, 409, "pas de signature non plus");

  assert.equal((await karim.client.post(`/api/quotes/${quote.id}/margin-approval`, { reason: "" })).status, 400, "motif obligatoire");
  const requested = ok(await karim.client.post(`/api/quotes/${quote.id}/margin-approval`, { reason: "Chantier vitrine, client prescripteur" })).quote;
  assert.equal(requested.marginApproval.status, "requested");
  assert.equal((await karim.client.post(`/api/quotes/${quote.id}/send`)).status, 409, "en attente : toujours bloqué");
  assert.equal((await karim.client.post(`/api/quotes/${quote.id}/margin-approval/decide`, { approve: true })).status, 403, "seul le patron valide");

  const pending = ok(await admin.get("/api/reports/margin-approvals")).approvals;
  assert.equal(pending.length, 1);
  assert.equal(pending[0].reason, "Chantier vitrine, client prescripteur");

  const adminView = ok(await admin.get(`/api/quotes/${quote.id}`)).quote;
  assert.equal(adminView.computed.targetMargin, 45);
  assert.ok(adminView.computed.lots[0].budget, "le patron voit le budget ST");

  const approved = ok(await admin.post(`/api/quotes/${quote.id}/margin-approval/decide`, { approve: true, note: "OK pour cette fois" })).quote;
  assert.equal(approved.marginApproval.status, "approved");
  assert.equal(ok(await karim.client.post(`/api/quotes/${quote.id}/send`)).quote.status, "sent");

  const month = new Date().toISOString().slice(0, 7);
  const report = ok(await admin.get(`/api/reports/exceptions?month=${month}`)).report;
  const item = report.items.find((entry) => entry.kind === "margin");
  assert.ok(item, "la validation apparaît dans les exceptions");
  assert.match(item.reason, /Chantier vitrine/);
  // La remise (95,67 € → 60 € sur 100 m²) est chiffrée une fois, sur la ligne ; la validation de marge ne s'y ajoute pas.
  assert.equal(report.items.filter((entry) => entry.kind !== "margin").length, 1);
  assert.equal(report.lostMargin, 3567);

  // Signature : le budget ST du lot est reporté sur le chantier.
  const signed = ok(await karim.client.post(`/api/quotes/${quote.id}/sign`, { reducedVatCertified: true, method: "upload", file: { name: "devis-signe.pdf", type: "application/pdf", dataUrl: FAKE_PDF } }));
  assert.ok(signed.chantier?.projectId);
  const state = ok(await admin.get("/api/state"));
  const project = (state.data || state.state?.data || state).projects.find((p) => p.id === signed.chantier.projectId);
  const lot = project.lots[0];
  const expected = P.computeQuote({ commissionRate: 5, lines: [stored] }, { targetMargin: 45 }).lots[0].budget.max;
  assert.equal(lot.stBudget, expected);
  assert.equal(lot.targetMargin, 45);
  assert.equal(lot.laborType, "employee", "main-d'œuvre interne : lot « Salarié »");
});

test("chantier : un lot confié à un ST pas encore choisi est « Sous-traitant », pas « Salarié »", async (t) => {
  const server = await startTestServer({ stateJson: { projects: [], subcontractors: [], suppliers: [], library: [] } });
  t.after(() => server.close());
  const admin = (await loggedInClient(server, { email: "patron@test.fr" })).client;
  const { dossier } = ok(await admin.post("/api/dossiers", { clientName: "M. BLANC" }));
  const { quote } = ok(await admin.post(`/api/dossiers/${dossier.id}/quotes`, { executionDelay: "3 semaines" }));
  const line = { lotName: "Peinture", label: "Peinture murs", unit: "m²", quantity: 50, mode: "labor", stScope: "labor", subcontractorId: null, laborCost: 10, laborCostSource: "manual", laborMargin: 45, vatRate: 10 };
  ok(await admin.put(`/api/quotes/${quote.id}`, { lines: [line] }));
  const signed = ok(await admin.post(`/api/quotes/${quote.id}/sign`, { reducedVatCertified: true, force: true, method: "upload", file: { name: "d.pdf", type: "application/pdf", dataUrl: FAKE_PDF } }));
  const state = ok(await admin.get("/api/state"));
  const project = (state.data || state.state?.data || state).projects.find((p) => p.id === signed.chantier.projectId);
  assert.equal(project.lots[0].laborType, "subcontractor");
  assert.equal(project.lots[0].subcontractorId, "");
});

test("le patron envoie sous le minimum : validation enregistrée d'office ; une marge qui baisse ensuite redemande la validation", async (t) => {
  const server = await startTestServer({ stateJson: { projects: [], subcontractors: [], suppliers: [], library: [] } });
  t.after(() => server.close());
  const admin = (await loggedInClient(server, { email: "patron@test.fr" })).client;
  const karim = await loggedInClient(server, { email: "karim@test.fr", role: "commercial", name: "Karim" });

  const { dossier } = ok(await admin.post("/api/dossiers", { clientName: "Mme ROUX", commercialId: karim.user.id }));
  const { quote } = ok(await admin.post(`/api/dossiers/${dossier.id}/quotes`, { executionDelay: "3 semaines" }));
  const line = { lotName: "Peinture", label: "Peinture murs", unit: "m²", quantity: 50, mode: "labor", stScope: "none", laborCost: 10, laborCostSource: "manual", laborMargin: 12, vatRate: 10 };
  ok(await admin.put(`/api/quotes/${quote.id}`, { lines: [line] }));
  const sent = ok(await admin.post(`/api/quotes/${quote.id}/send`)).quote;
  assert.equal(sent.status, "sent");
  assert.equal(sent.marginApproval.status, "approved");
  assert.equal(sent.marginApproval.decidedByName, "Admin Test");

  // Nouvelle version (copie) : la validation ne suit pas, et une marge plus basse doit être revalidée.
  const draft = ok(await karim.client.post(`/api/quotes/${quote.id}/new-version`)).quote;
  assert.equal(draft.marginApproval, null);
  // Remise par le prix de vente (11,36 € à 12 % de marge) : 11,20 € puis 10,90 €.
  ok(await karim.client.put(`/api/quotes/${draft.id}`, { lines: [{ ...draft.lines[0], unitPrice: 11.2, exceptionReason: "Remise" }] }));
  ok(await karim.client.post(`/api/quotes/${draft.id}/margin-approval`, { reason: "Remise demandée" }));
  ok(await admin.post(`/api/quotes/${draft.id}/margin-approval/decide`, { approve: true }));
  ok(await karim.client.put(`/api/quotes/${draft.id}`, { lines: [{ ...draft.lines[0], unitPrice: 10.9, exceptionReason: "Remise" }] }));
  const lower = await karim.client.post(`/api/quotes/${draft.id}/send`);
  assert.equal(lower.status, 409);
  assert.match(lower.data.error, /a baissé depuis la validation/);
});

test("commerciale : jauge seule — bibliothèque au prix de vente, pas de sous-traitants ni d'export, coûts conservés", async (t) => {
  const server = await startTestServer({ stateJson: { projects: [], subcontractors: [], suppliers: [], library: [] } });
  t.after(() => server.close());
  const admin = (await loggedInClient(server, { email: "patron@test.fr" })).client;
  const karim = await loggedInClient(server, { email: "karim@test.fr", role: "commercial", name: "Karim" });
  const { lot } = ok(await admin.post("/api/library/lots", { name: "Peinture" }));
  const { item } = ok(await admin.post("/api/library/items", { lotId: lot.id, code: "PEI-01", label: "Peinture murs", unit: "m²", laborCost: 10 }));

  const [seen] = ok(await karim.client.get("/api/library/items")).items;
  assert.equal(seen.laborCost, undefined);
  assert.equal(seen.salePrice, 18.18, "10 € de coût à 45 % de marge");
  assert.equal(ok(await karim.client.get(`/api/library/items/${item.id}`)).item.laborCost, undefined);
  assert.equal((await karim.client.get("/api/library/export.csv")).status, 403, "le fichier contient les coûts");
  assert.equal((await karim.client.get("/api/st")).status, 403, "prix ST = coûts");
  assert.equal((await karim.client.get(`/api/library/items/${item.id}/compare`)).status, 403);
  assert.equal(ok(await admin.get("/api/library/items")).items[0].laborCost, 10, "le patron voit toujours les coûts");

  const { dossier } = ok(await karim.client.post("/api/dossiers", { clientName: "Mme PETIT", commercialId: karim.user.id }));
  const { quote } = ok(await karim.client.post(`/api/dossiers/${dossier.id}/quotes`, { executionDelay: "3 semaines" }));
  const added = ok(await karim.client.post(`/api/quotes/${quote.id}/lines-from-library`, { itemIds: [item.id] })).quote;
  assert.equal(added.lines[0].laborCost, undefined);
  assert.deepEqual(added.computed.gauge, { level: "ok" });
  // Quantité changée par la commerciale : le coût caché reste en base.
  ok(await karim.client.put(`/api/quotes/${quote.id}`, { lines: [{ ...added.lines[0], quantity: 20 }] }));
  const [stored] = ok(await admin.get(`/api/quotes/${quote.id}`)).quote.lines;
  assert.equal(stored.laborCost, 10);
  assert.equal(stored.quantity, 20);
  assert.equal(stored.laborPriceOverride, null, "pas de remise : pas de prix forcé");
});

test("attribution des lots aux ST (§ 6) : l'assistante prépare, le patron valide, bon de commande et dépassement dans les exceptions", async (t) => {
  const server = await startTestServer({ stateJson: { projects: [], subcontractors: [], suppliers: [], library: [] } });
  t.after(() => server.close());
  const admin = (await loggedInClient(server, { email: "patron@test.fr" })).client;
  const assistante = (await loggedInClient(server, { email: "assistante@test.fr", role: "secretariat", name: "Lina" })).client;
  const karim = await loggedInClient(server, { email: "karim@test.fr", role: "commercial", name: "Karim" });
  await server.app.db.query("UPDATE users SET commission_rate = 5 WHERE email = 'karim@test.fr'");
  const platrier = ok(await admin.post("/api/st", { name: "Plâtrerie du Nord", lots: ["Plâtrerie"] })).subcontractor;
  const plombier = ok(await admin.post("/api/st", { name: "Bains Express", lots: ["Salle de bain"] })).subcontractor;

  // Exemple du cahier des charges : Plâtrerie 8 600 € (matériaux 1 500 €), Salle de bain 9 500 € (3 200 €).
  const { dossier } = ok(await karim.client.post("/api/dossiers", { clientName: "Mme ROUX", commercialId: karim.user.id }));
  const { quote } = ok(await karim.client.post(`/api/dossiers/${dossier.id}/quotes`, { executionDelay: "3 semaines" }));
  const line = (lotName, labor, supply, stCost, subcontractorId = null) => ({ lotName, label: `Travaux ${lotName}`, unit: "forfait", quantity: 1, mode: "both", stScope: "labor", subcontractorId, laborCost: stCost, laborCostSource: "manual", laborPriceOverride: labor, supplyProCost: supply, supplyPriceOverride: supply, exceptionReason: "Forfait négocié", vatRate: 10 });
  ok(await admin.put(`/api/quotes/${quote.id}`, { lines: [line("Plâtrerie", 7100, 1500, 2600, platrier.id), line("Salle de bain", 6300, 3200, 2100)] }));
  const signed = ok(await admin.post(`/api/quotes/${quote.id}/sign`, { reducedVatCertified: true, force: true, method: "upload", file: { name: "d.pdf", type: "application/pdf", dataUrl: FAKE_PDF } }));
  assert.equal(signed.orders.length, 1, "bon automatique du plâtrier choisi sur la ligne");

  // La commerciale n'attribue pas et ne voit ni attributions ni bons.
  assert.equal((await karim.client.post(`/api/quotes/${quote.id}/assignments`, { lots: ["Plâtrerie"], subcontractorId: platrier.id, price: 2600 })).status, 403);
  assert.equal(ok(await karim.client.get(`/api/quotes/${quote.id}`)).quote.stAssignments, undefined);

  // L'assistante prépare : dans le budget pour la plâtrerie, sans voir le montant du budget.
  const preview = ok(await assistante.post(`/api/quotes/${quote.id}/assignments/preview`, { lots: ["Plâtrerie"], scope: "labor", price: 2600 })).preview;
  assert.deepEqual(preview, { budget: null, remaining: null, over: false });
  let seen = ok(await assistante.post(`/api/quotes/${quote.id}/assignments`, { lots: ["Plâtrerie"], subcontractorId: platrier.id, scope: "labor", price: 2600 })).quote;
  assert.equal(seen.stAssignments[0].status, "pending");
  assert.equal(seen.stAssignments[0].budget, null, "budget ST réservé au patron");
  // Salle de bain à 2 100 € : au-dessus du budget de 1 550 € → motif obligatoire.
  assert.equal(ok(await assistante.post(`/api/quotes/${quote.id}/assignments/preview`, { lots: ["Salle de bain"], scope: "labor", price: 2100 })).preview.over, true);
  assert.equal((await assistante.post(`/api/quotes/${quote.id}/assignments`, { lots: ["Salle de bain"], subcontractorId: plombier.id, price: 2100 })).status, 400);
  seen = ok(await assistante.post(`/api/quotes/${quote.id}/assignments`, { lots: ["Salle de bain"], subcontractorId: plombier.id, price: 2100, reason: "Seul dispo en janvier" })).quote;
  assert.equal((await assistante.post(`/api/quotes/${quote.id}/assignments`, { lots: ["Plâtrerie"], subcontractorId: plombier.id, price: 100 })).status, 409, "lot déjà pris");
  assert.equal((await assistante.post(`/api/assignments/${seen.stAssignments[0].id}/decide`, { approve: true })).status, 403, "seul le patron valide");

  // Le patron voit les deux demandes, avec le budget.
  const pending = ok(await admin.get("/api/reports/margin-approvals")).approvals.filter((item) => item.kind === "assignment");
  assert.deepEqual(pending.map((item) => [item.lots[0], item.price, item.budget]), [["Plâtrerie", 2600, 2800], ["Salle de bain", 2100, 1550]]);

  // Validation de la plâtrerie : bon de commande au prix convenu, échéancier ST 30/30/30/10, sans prix client ;
  // le bon automatique du même lot est remplacé.
  let full = ok(await admin.post(`/api/assignments/${pending[0].assignmentId}/decide`, { approve: true })).quote;
  const platrerie = full.stAssignments.find((item) => item.lots.includes("Plâtrerie"));
  assert.equal(platrerie.status, "validated");
  assert.deepEqual([platrerie.budget, platrerie.overrun, platrerie.over], [2800, -200, false]);
  const orders = full.purchaseOrders;
  assert.equal(orders.length, 1, "le bon automatique remplacé n'apparaît plus");
  assert.equal(orders[0].id, platrerie.purchaseOrderId);
  assert.equal(Number(orders[0].total), 2600);
  assert.deepEqual(orders[0].schedule.map((step) => step.amount), [780, 780, 780, 260]);
  assert.equal(orders[0].schedule[3].label, "Solde après PV de fin de chantier");
  assert.equal(orders[0].lines[0].total, 2600);
  assert.equal(JSON.stringify(orders[0].lines).includes("7100"), false, "aucun prix de vente client sur le bon");
  const pdf = await admin.get(`/api/orders/${orders[0].id}/pdf`);
  assert.equal(pdf.status, 409, "ST sans documents : bon bloqué tant que décennale, Kbis, URSSAF manquent");

  // Refus de la salle de bain, puis le patron attribue lui-même au-dessus du budget, avec motif.
  full = ok(await admin.post(`/api/assignments/${pending[1].assignmentId}/decide`, { approve: false, note: "Trop cher" })).quote;
  assert.equal(full.stAssignments.find((item) => item.id === pending[1].assignmentId).status, "refused");
  assert.equal((await admin.post(`/api/quotes/${quote.id}/assignments`, { lots: ["Salle de bain"], subcontractorId: plombier.id, price: 2100 })).status, 400, "motif obligatoire, même pour le patron");
  full = ok(await admin.post(`/api/quotes/${quote.id}/assignments`, { lots: ["Salle de bain"], subcontractorId: plombier.id, price: 2100, reason: "Urgence client" })).quote;
  const sdb = full.stAssignments.find((item) => item.status === "validated" && item.lots.includes("Salle de bain"));
  assert.deepEqual([sdb.budget, sdb.overrun, sdb.over], [1550, 550, true]);
  const report = ok(await admin.get(`/api/reports/exceptions?month=${new Date().toISOString().slice(0, 7)}`)).report;
  const overrun = report.items.find((item) => item.kind === "st_budget");
  assert.deepEqual([overrun.reference, overrun.actual, overrun.diffTotal, overrun.reason, overrun.subcontractorName], [1550, 2100, 550, "Urgence client", "Bains Express"]);
  assert.ok(report.lostMargin >= 550);

  // Annulation : le bon est annulé, le lot redevient libre.
  full = ok(await admin.post(`/api/assignments/${sdb.id}/cancel`, {})).quote;
  assert.equal(full.purchaseOrders.length, 1);
  ok(await assistante.post(`/api/quotes/${quote.id}/assignments`, { lots: ["Salle de bain"], subcontractorId: plombier.id, price: 1500 }));
});

test("mentions du devis (§ 5) : délai d'exécution obligatoire, attestation du client pour la TVA réduite", async (t) => {
  const server = await startTestServer({ stateJson: { projects: [], subcontractors: [], suppliers: [], library: [] } });
  t.after(() => server.close());
  const admin = (await loggedInClient(server, { email: "patron@test.fr" })).client;
  const PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
  const { dossier } = ok(await admin.post("/api/dossiers", { clientName: "Mme ROUX" }));
  const { quote } = ok(await admin.post(`/api/dossiers/${dossier.id}/quotes`, {}));
  const line = (lotName, vatRate) => ({ lotName, label: `Travaux ${lotName}`, unit: "u", quantity: 1, mode: "labor", stScope: "none", laborCost: 100, laborCostSource: "manual", laborMargin: 45, vatRate });
  ok(await admin.put(`/api/quotes/${quote.id}`, { lines: [line("Isolation", 5.5), line("Peinture", 10), line("Cuisine", 20)] }));

  // Sans délai d'exécution ni date de début : ni envoi ni signature sur place.
  const blocked = await admin.post(`/api/quotes/${quote.id}/send`);
  assert.equal(blocked.status, 400);
  assert.equal(blocked.data.code, "mentions_missing");
  const q = ok(await admin.put(`/api/quotes/${quote.id}`, { executionDelay: "4 semaines à compter du démarrage" })).quote;
  assert.equal(q.executionDelay, "4 semaines à compter du démarrage");
  ok(await admin.post(`/api/quotes/${quote.id}/send`));
  const pdf = await admin.get(`/api/quotes/${quote.id}/pdf`);
  assert.equal(pdf.status, 200);

  // TVA 5,5 % et 10 % : le client coche l'attestation, sinon la signature est refusée.
  const refused = await admin.post(`/api/quotes/${quote.id}/sign`, { signatureImage: PNG, signerName: "Mme Roux", accepted: true, force: true });
  assert.equal(refused.status, 400);
  assert.equal(refused.data.code, "reduced_vat_attestation");
  const signed = ok(await admin.post(`/api/quotes/${quote.id}/sign`, { signatureImage: PNG, signerName: "Mme Roux", accepted: true, force: true, reducedVatCertified: true })).quote;
  assert.equal(signed.status, "signed");
  assert.deepEqual(signed.signature.reducedVat, { rates: [5.5, 10], certified: true });

  // Nouvelle version d'un devis : le délai d'exécution suit.
  const { quote: other } = ok(await admin.post(`/api/dossiers/${dossier.id}/quotes`, { executionDelay: "2 semaines" }));
  ok(await admin.put(`/api/quotes/${other.id}`, { lines: [line("Cuisine", 20)] }));
  ok(await admin.post(`/api/quotes/${other.id}/send`));
  const v2 = ok(await admin.post(`/api/quotes/${other.id}/new-version`)).quote;
  assert.equal(v2.executionDelay, "2 semaines");
});

test("contrat de sous-traitance (§ 7) : généré à l'attribution, fiche A à E, envoi bloqué tant qu'elle est incomplète ou que les documents sont périmés", async (t) => {
  const server = await startTestServer({ stateJson: { projects: [], subcontractors: [], suppliers: [], library: [] } });
  t.after(() => server.close());
  const admin = (await loggedInClient(server, { email: "patron@test.fr" })).client;
  const assistante = (await loggedInClient(server, { email: "assistante@test.fr", role: "secretariat", name: "Lina" })).client;
  const karim = await loggedInClient(server, { email: "karim@test.fr", role: "commercial", name: "Karim" });
  const st = ok(await admin.post("/api/st", { name: "Plâtrerie du Nord", lots: ["Plâtrerie"], siret: "12345678900011", address: "3 rue Nationale, 59000 Lille" })).subcontractor;
  const { dossier } = ok(await admin.post("/api/dossiers", { clientName: "M. PETIT", clientAddress: "1 rue Haute, 59500 Douai", siteAddress: "5 rue Basse, 59500 Douai" }));
  const { quote } = ok(await admin.post(`/api/dossiers/${dossier.id}/quotes`, { executionDelay: "3 semaines" }));
  const line = { lotName: "Plâtrerie", label: "Cloison 72/48", description: "Deux faces BA13", unit: "m²", quantity: 40, mode: "both", stScope: "labor", laborCost: 22, laborCostSource: "manual", laborMargin: 45, supplyProCost: 10, supplyMargin: 25, vatRate: 20 };
  ok(await admin.put(`/api/quotes/${quote.id}`, { lines: [line], workStartOn: "2027-02-01" }));
  ok(await admin.post(`/api/quotes/${quote.id}/sign`, { force: true, method: "upload", file: { name: "d.pdf", type: "application/pdf", dataUrl: FAKE_PDF } }));
  let q = ok(await admin.post(`/api/quotes/${quote.id}/assignments`, { lots: ["Plâtrerie"], subcontractorId: st.id, scope: "labor", price: 700 })).quote;
  const assignment = q.stAssignments[0];
  assert.equal(assignment.status, "validated");
  assert.match(assignment.contractNumber, /^CST-\d{4}-\d{3}-01$/);
  assert.equal(assignment.contractStatus, "draft");

  // La commerciale n'a pas accès aux contrats ST.
  assert.equal((await karim.client.get(`/api/contracts/${assignment.contractId}`)).status, 403);
  let contract = ok(await assistante.get(`/api/contracts/${assignment.contractId}`)).contract;
  assert.equal(contract.fiche.C.siteAddress, "5 rue Basse, 59500 Douai");
  assert.equal(contract.fiche.D.scopeLabel, "Pose seule");
  assert.equal(contract.fiche.D.price, 700);
  assert.equal(contract.startsOn, "2027-02-01", "début repris du devis");
  assert.deepEqual(contract.fiche.E.map((step) => step.amount), [210, 210, 210, 70]);
  assert.deepEqual(contract.fiche.annex.map((item) => [item.label, item.quantity]), [["Cloison 72/48", 40]]);
  assert.equal(JSON.stringify(contract.fiche).includes("unitPrice"), false, "aucun prix client");
  assert.ok(contract.missing.includes("Entreprise : représentant légal"));
  assert.ok(contract.missing.includes("Date de fin des travaux"));
  assert.equal(contract.compliance.blocked, true, "documents du ST manquants");
  const pdf = await assistante.get(`/api/contracts/${contract.id}/pdf`);
  assert.equal(pdf.status, 200);

  // Envoi refusé : documents manquants, puis fiche incomplète.
  assert.equal((await assistante.post(`/api/contracts/${contract.id}/sent`)).data.code, "st_documents");
  ok(await admin.post(`/api/st/${st.id}/documents`, { kind: "decennale", expiresOn: "2099-12-31", insurer: "SMABTP", policyNumber: "D-42" }));
  ok(await admin.post(`/api/st/${st.id}/documents`, { kind: "rc_pro", expiresOn: "2099-12-31", insurer: "SMABTP", policyNumber: "RC-7" }));
  ok(await admin.post(`/api/st/${st.id}/documents`, { kind: "urssaf", issuedOn: "2026-11-20" }));
  ok(await admin.post(`/api/st/${st.id}/documents`, { kind: "kbis" }));
  assert.equal((await assistante.post(`/api/contracts/${contract.id}/sent`)).data.code, "contract_incomplete");
  ok(await admin.put("/api/admin/company", { name: "Rénov Nord", legalForm: "SAS", capital: "10 000 €", siret: "98765432100019", rcsCity: "Douai", representative: "Otto Martin, président", address: { line: "2 place d'Armes", postalCode: "59500", city: "Douai" } }));
  ok(await admin.post("/api/st", { ...st, legalForm: "SARL", representative: "Paul Nord, gérant" }));
  contract = ok(await assistante.put(`/api/contracts/${contract.id}`, { endsOn: "2027-02-20" })).contract;
  assert.deepEqual(contract.missing, []);
  assert.equal(contract.fiche.A.siren, "SIREN 987654321 · RCS Douai");
  assert.match(contract.fiche.B.decennale, /SMABTP, police n° D-42/);
  assert.equal(contract.fiche.B.urssaf, "délivrée le 20/11/2026");
  assert.equal((await assistante.post(`/api/contracts/${contract.id}/signed`, { file: { name: "c.pdf", type: "application/pdf", dataUrl: FAKE_PDF } })).status, 409, "envoyer avant de déposer le signé");
  contract = ok(await assistante.post(`/api/contracts/${contract.id}/sent`)).contract;
  assert.equal(contract.status, "sent");
  // La fiche est figée à l'envoi : un changement de la fiche ST ne la modifie plus.
  ok(await admin.post("/api/st", { ...st, legalForm: "SAS", representative: "Autre" }));
  assert.equal(ok(await admin.get(`/api/contracts/${contract.id}`)).contract.fiche.B.legalForm, "SARL");
  assert.equal((await assistante.put(`/api/contracts/${contract.id}`, { endsOn: "2027-03-01" })).status, 409);
  // Contrat envoyé : l'attribution ne s'annule plus.
  assert.equal((await admin.post(`/api/assignments/${assignment.id}/cancel`)).status, 409);
  contract = ok(await assistante.post(`/api/contracts/${contract.id}/signed`, { file: { name: "c.pdf", type: "application/pdf", dataUrl: FAKE_PDF } })).contract;
  assert.equal(contract.status, "signed");
  contract = ok(await assistante.post(`/api/contracts/${contract.id}/client-acceptance`, { file: { name: "a1.pdf", type: "application/pdf", dataUrl: FAKE_PDF } })).contract;
  assert.ok(contract.clientAcceptedAt);
  // Rangé dans la fiche ST.
  const list = ok(await admin.get(`/api/st/${st.id}/contracts`)).contracts;
  assert.deepEqual(list.map((item) => [item.number, item.status]), [[contract.number, "signed"]]);
  q = ok(await admin.get(`/api/quotes/${quote.id}`)).quote;
  assert.equal(q.stAssignments[0].contractStatus, "signed");

  // PV de fin de chantier (annexe 2) : avec réserves, le solde reste bloqué jusqu'à leur levée écrite.
  assert.equal(contract.completionStatus, "none");
  assert.equal((await assistante.get(`/api/contracts/${contract.id}/completion-pdf`)).status, 200);
  assert.equal((await assistante.post(`/api/contracts/${contract.id}/completion`, { visitOn: "2026-11-30", reserves: [] })).status, 400, "PV signé obligatoire");
  assert.equal((await assistante.post(`/api/contracts/${contract.id}/completion`, { visitOn: "2099-01-01", file: { name: "pv.pdf", type: "application/pdf", dataUrl: FAKE_PDF } })).status, 400, "visite dans le futur");
  contract = ok(await assistante.post(`/api/contracts/${contract.id}/completion`, { visitOn: "2026-11-30", reserves: [{ item: "Cloison séjour", reserve: "Joint fissuré" }, { item: "", reserve: "" }], file: { name: "pv.pdf", type: "application/pdf", dataUrl: FAKE_PDF } })).contract;
  assert.equal(contract.completionStatus, "reserves");
  assert.deepEqual(contract.completion.reserves, [{ item: "Cloison séjour", reserve: "Joint fissuré", dueOn: "2026-12-15" }], "à défaut, levée sous 15 jours");
  assert.equal(contract.balanceUnlockedAt, null);
  assert.equal((await assistante.post(`/api/contracts/${contract.id}/completion`, { visitOn: "2026-11-30", file: { name: "pv.pdf", type: "application/pdf", dataUrl: FAKE_PDF } })).status, 409, "un seul PV");
  assert.equal((await assistante.post(`/api/contracts/${contract.id}/reserves-lifted`, { liftedOn: "2026-11-01", file: { name: "l.pdf", type: "application/pdf", dataUrl: FAKE_PDF } })).status, 400, "levée avant la visite");
  contract = ok(await assistante.post(`/api/contracts/${contract.id}/reserves-lifted`, { liftedOn: "2026-12-01", file: { name: "l.pdf", type: "application/pdf", dataUrl: FAKE_PDF } })).contract;
  assert.equal(contract.completionStatus, "clear");
  assert.ok(contract.balanceUnlockedAt);
  assert.equal(contract.completion.liftedOn, "2026-12-01");
  assert.equal((await assistante.get(`/api/contracts/${contract.id}/completion-pdf`)).status, 200);
  assert.equal((await karim.client.post(`/api/contracts/${contract.id}/reserves-lifted`, {})).status, 403);
});

test("conformité ST (§ 10) : alertes à 30 jours, blocage après expiration, vigilance à 5 000 € HT, documents archivés et jamais effacés", async (t) => {
  const server = await startTestServer({ stateJson: { projects: [], subcontractors: [], suppliers: [], library: [] } });
  t.after(() => server.close());
  const admin = (await loggedInClient(server, { email: "patron@test.fr" })).client;
  const karim = await loggedInClient(server, { email: "karim@test.fr", role: "commercial", name: "Karim" });
  const soon = new Date(Date.now() + 10 * 86400000).toISOString().slice(0, 10);
  const past = new Date(Date.now() - 2 * 86400000).toISOString().slice(0, 10);
  const full = async (name, docs) => {
    const st = ok(await admin.post("/api/st", { name, lots: ["Plâtrerie"], email: `${name.split(" ")[0].toLowerCase()}@st.fr` })).subcontractor;
    for (const doc of docs) ok(await admin.post(`/api/st/${st.id}/documents`, doc));
    return st;
  };
  const okDocs = [{ kind: "decennale", expiresOn: "2099-12-31" }, { kind: "kbis" }, { kind: "urssaf" }];
  const calme = await full("Calme SARL", [...okDocs, { kind: "rc_pro", expiresOn: "2099-12-31" }]);
  const bientot = await full("Bientôt SAS", [{ kind: "decennale", expiresOn: soon }, { kind: "kbis" }, { kind: "urssaf" }]);
  const rc = await full("RC Périmée", [...okDocs, { kind: "rc_pro", expiresOn: past }]);
  await full("Sans papiers", []);

  assert.equal((await karim.client.get("/api/compliance/st")).status, 403);
  let alerts = ok(await admin.get("/api/compliance/st")).alerts;
  assert.deepEqual(alerts.map((alert) => [alert.name, alert.blocked]), [["RC Périmée", true], ["Bientôt SAS", false]], "un ST sans contrat ni document n'encombre pas la liste");
  assert.equal(ok(await admin.get(`/api/st/${rc.id}`)).subcontractor.compliance.blocked, true, "RC pro expirée = bloquant");
  assert.equal(ok(await admin.get(`/api/st/${calme.id}`)).subcontractor.compliance.ok, true);
  assert.equal(alerts[1].issues[0].level, "expiring");
  assert.equal(alerts[1].issues[0].expiresOn, soon);

  // Contrat de 6 000 € HT : l'attestation de vigilance devient à redemander dès qu'elle approche de l'échéance.
  await server.app.db.query("UPDATE subcontractor_documents SET expires_on = $2 WHERE subcontractor_id = $1 AND kind = 'urssaf'", [calme.id, soon]);
  const [quoteRow] = await server.app.db.query("INSERT INTO dossiers (client_name) VALUES ('M. TEST') RETURNING id");
  const [q] = await server.app.db.query("INSERT INTO quotes (dossier_id, number, schedule) VALUES ($1, '2026-999', '[]') RETURNING id", [quoteRow.id]);
  await server.app.db.query("INSERT INTO st_contracts (number, quote_id, subcontractor_id, price) VALUES ('CST-2026-999-01', $1, $2, 6000)", [q.id, calme.id]);
  alerts = ok(await admin.get("/api/compliance/st")).alerts;
  const calmeAlert = alerts.find((alert) => alert.name === "Calme SARL");
  assert.deepEqual([calmeAlert.vigilanceRequired, calmeAlert.urssafToRequest, calmeAlert.activeContracts, calmeAlert.activeAmount], [true, true, 1, 6000]);

  // La validité de 6 mois de l'attestation de vigilance court depuis sa délivrance, pas depuis son dépôt.
  const old = new Date(Date.now() - 170 * 86400000).toISOString().slice(0, 10);
  const vigilance = ok(await admin.post(`/api/st/${calme.id}/documents`, { kind: "urssaf", issuedOn: old })).document;
  const expected = new Date(`${old}T12:00:00Z`);
  expected.setUTCMonth(expected.getUTCMonth() + 6);
  assert.equal(vigilance.expiresOn, expected.toISOString().slice(0, 10));
  assert.equal((await admin.post(`/api/st/${calme.id}/documents`, { kind: "kbis", issuedOn: "2099-01-01" })).status, 400);

  // Retirer un document l'archive : il sort de la fiche mais reste en base avec son fichier.
  const doc = ok(await admin.get(`/api/st/${rc.id}`)).subcontractor.documents.find((item) => item.kind === "rc_pro");
  ok(await admin.del(`/api/st/documents/${doc.id}`));
  assert.equal(ok(await admin.get(`/api/st/${rc.id}`)).subcontractor.documents.some((item) => item.id === doc.id), false);
  const [kept] = await server.app.db.query("SELECT archived_at FROM subcontractor_documents WHERE id = $1", [doc.id]);
  assert.ok(kept.archived_at, "document conservé, marqué archivé");
  assert.equal((await admin.del(`/api/st/documents/${doc.id}`)).status, 404);
});

test("recherche SIRET (§ 7) : raison sociale, forme, adresse et dirigeant depuis l'annuaire des entreprises", async () => {
  const { createContracts } = require("../lib/contracts");
  const contracts = createContracts(null, { auth: {}, company: {}, fileStore: {}, subcontractors: {}, pdf: {} });
  const admin = { id: "u", role: "admin" };
  const fake = async (url) => {
    assert.match(url, /recherche-entreprises\.api\.gouv\.fr\/search\?q=12345678900011/);
    return { ok: true, json: async () => ({ results: [{ nom_raison_sociale: "PLATRERIE DU NORD", nature_juridique: "5499", siege: { adresse: "1 RUE A 59000 LILLE" }, matching_etablissements: [{ siret: "12345678900011", adresse: "3 RUE NATIONALE 59000 LILLE", etat_administratif: "A" }], dirigeants: [{ type_dirigeant: "personne physique", nom: "nord", prenoms: "paul andré", qualite: "Gérant" }] }] }) };
  };
  const found = await contracts.siretLookup("123 456 789 00011", admin, fake);
  assert.deepEqual(found, { siret: "12345678900011", name: "PLATRERIE DU NORD", legalForm: "SARL", address: "3 RUE NATIONALE 59000 LILLE", representative: "Paul NORD, gérant", active: true });
  await assert.rejects(contracts.siretLookup("123", admin, fake), /14 chiffres/);
  await assert.rejects(contracts.siretLookup("12345678900011", { id: "c", role: "commercial" }, fake));
  await assert.rejects(contracts.siretLookup("12345678900011", admin, async () => { throw new Error("réseau"); }), /injoignable/);
});
