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
  const { quote } = ok(await karim.client.post(`/api/dossiers/${dossier.id}/quotes`, {}));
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
  assert.equal((await karim.client.post(`/api/quotes/${quote.id}/sign`, { method: "upload", file: { name: "d.pdf", type: "application/pdf", dataUrl: FAKE_PDF } })).status, 409, "pas de signature non plus");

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
  const signed = ok(await karim.client.post(`/api/quotes/${quote.id}/sign`, { method: "upload", file: { name: "devis-signe.pdf", type: "application/pdf", dataUrl: FAKE_PDF } }));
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
  const { quote } = ok(await admin.post(`/api/dossiers/${dossier.id}/quotes`, {}));
  const line = { lotName: "Peinture", label: "Peinture murs", unit: "m²", quantity: 50, mode: "labor", stScope: "labor", subcontractorId: null, laborCost: 10, laborCostSource: "manual", laborMargin: 45, vatRate: 10 };
  ok(await admin.put(`/api/quotes/${quote.id}`, { lines: [line] }));
  const signed = ok(await admin.post(`/api/quotes/${quote.id}/sign`, { force: true, method: "upload", file: { name: "d.pdf", type: "application/pdf", dataUrl: FAKE_PDF } }));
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
  const { quote } = ok(await admin.post(`/api/dossiers/${dossier.id}/quotes`, {}));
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
  const { quote } = ok(await karim.client.post(`/api/dossiers/${dossier.id}/quotes`, {}));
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
