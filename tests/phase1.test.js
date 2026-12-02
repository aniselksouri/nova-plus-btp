"use strict";

// Phase 1 du cahier des charges du 25/11/2026 : navigation sans écriture, suppression réservée
// à l'administrateur, corbeille des chantiers.

const test = require("node:test");
const assert = require("node:assert/strict");
const { startTestServer, loggedInClient } = require("./helpers");

const sampleState = () => ({
  activeView: "dashboard",
  activeProjectId: "p1",
  settings: { targetMargin: 45, redThreshold: 15 },
  projects: [
    { id: "p1", name: "ESSIR", client: "Zakaria Essir", archived: false, lots: [{ name: "Plâtrerie", sale: 8600 }], invoices: [{ id: "f1", label: "Acompte" }] },
    { id: "p2", name: "COQUART", archived: false, lots: [], invoices: [] },
  ],
  library: [],
  subcontractors: [],
  suppliers: [],
});

const put = (client, data, version) => client.put("/api/state", data, { headers: { "X-Nova-State-Version": String(version) } });

test("changer d'écran ou de chantier actif ne crée aucune version, même depuis un poste en retard", async (t) => {
  const server = await startTestServer();
  t.after(() => server.close());
  const { client } = await loggedInClient(server);
  assert.equal((await put(client, sampleState(), 0)).data.version, 1);

  const navigation = { ...sampleState(), activeView: "calendar", activeProjectId: "p2", calendarMonth: "2026-12" };
  const same = await put(client, navigation, 1);
  assert.equal(same.status, 200);
  assert.equal(same.data.version, 1, "pas de nouvelle version pour un simple changement d'écran");
  assert.equal(same.data.unchanged, true);

  // Un autre poste enregistre une vraie modification (v2) ; le premier, resté en v1, change juste d'écran.
  const edited = sampleState();
  edited.projects[1].name = "COQUART (rénovation)";
  assert.equal((await put(client, edited, 1)).data.version, 2);
  const staleNavigation = await put(client, { ...edited, activeView: "billing" }, 1);
  assert.equal(staleNavigation.status, 200, "aucun conflit : le contenu est déjà celui du serveur");
  assert.equal(staleNavigation.data.version, 2);

  // Une vraie modification depuis un poste en retard reste refusée.
  const stale = sampleState();
  stale.projects[0].name = "ESSIR modifié";
  assert.equal((await put(client, stale, 1)).status, 409);
  const [{ n }] = await server.app.db.query("SELECT count(*)::int AS n FROM app_state_history");
  assert.equal(n, 2);
});

test("seul l'administrateur supprime un chantier ; les autres archivent, rien n'est effacé", async (t) => {
  const server = await startTestServer();
  t.after(() => server.close());
  const admin = await loggedInClient(server);
  await put(admin.client, sampleState(), 0);
  const assistant = await loggedInClient(server, { email: "assistante@hsm.test", role: "secretariat", name: "Assistante" });
  const commercial = await loggedInClient(server, { email: "pauline@hsm.test", role: "direction_commerciale", name: "Pauline" });

  for (const { client } of [assistant, commercial]) {
    const removed = sampleState();
    removed.projects = removed.projects.filter((p) => p.id !== "p1");
    const refused = await put(client, removed, 1);
    assert.equal(refused.status, 403);
    assert.equal(refused.data.code, "delete_forbidden");
  }
  const current = await admin.client.get("/api/state");
  assert.equal(current.data.projects.length, 2, "ESSIR est toujours là");
  const rejections = await server.app.db.query("SELECT reason FROM state_rejections ORDER BY id");
  assert.deepEqual(rejections.map((r) => r.reason), ["delete_forbidden", "delete_forbidden"], "les envois refusés sont conservés");

  const archived = sampleState();
  archived.projects[0].archived = true;
  assert.equal((await put(commercial.client, archived, 1)).status, 200, "archiver reste possible pour tous");
});

test("corbeille : un chantier supprimé par l'administrateur est copié puis restauré à l'identique", async (t) => {
  const server = await startTestServer();
  t.after(() => server.close());
  const { client } = await loggedInClient(server);
  await put(client, sampleState(), 0);

  const removed = sampleState();
  removed.projects = removed.projects.filter((p) => p.id !== "p1");
  assert.equal((await put(client, removed, 1)).status, 200);

  const trash = await client.get("/api/admin/state/trash");
  assert.equal(trash.status, 200);
  assert.equal(trash.data.items.length, 1);
  const [item] = trash.data.items;
  assert.equal(item.name, "ESSIR");
  assert.equal(item.client, "Zakaria Essir");
  assert.equal(item.lots, 1);
  assert.equal(item.invoices, 1);

  const restored = await client.post(`/api/admin/state/trash/${item.id}/restore`, {});
  assert.equal(restored.status, 200);
  assert.equal(restored.data.version, 3);
  const current = await client.get("/api/state");
  const essir = current.data.projects.find((p) => p.id === "p1");
  assert.deepEqual(essir, sampleState().projects[0], "chantier restauré à l'identique");

  assert.equal((await client.post(`/api/admin/state/trash/${item.id}/restore`, {})).status, 409, "pas de double restauration");
  assert.equal((await client.get("/api/admin/state/trash")).data.items.length, 0);

  const assistant = await loggedInClient(server, { email: "assistante@hsm.test", role: "secretariat", name: "Assistante" });
  assert.equal((await assistant.client.get("/api/admin/state/trash")).status, 403);
});

test("sous-traitants : fiche unique, chaque sous-traitant du module est proposé sur les lots de chantier", async (t) => {
  const server = await startTestServer();
  t.after(() => server.close());
  const { client } = await loggedInClient(server);
  const initial = sampleState();
  initial.subcontractors = [{ id: "st-ancien", companyName: "Plâtrerie Nord", trade: "Plâtrerie", maxProjects: 1, documents: {} }];
  initial.projects[0].lots[0].subcontractorId = "st-ancien";
  await put(client, initial, 0);

  // Les anciens sont repris dans le module (une seule fois), puis un nouveau est créé dans le module.
  const listed = await client.get("/api/st");
  assert.equal(listed.status, 200);
  const old = listed.data.subcontractors.find((st) => st.name === "Plâtrerie Nord");
  assert.ok(old);
  const created = await client.post("/api/st", { name: "Élec Sud", lots: ["Électricité"] });
  assert.equal(created.status, 200);

  let state = (await client.get("/api/state")).data;
  const added = state.subcontractors.find((st) => st.companyName === "Élec Sud");
  assert.ok(added, "le nouveau sous-traitant est sélectionnable dans les chantiers");
  assert.equal(added.id, `nova-st-${created.data.subcontractor.id}`);
  assert.equal(added.trade, "Électricité");
  assert.equal(state.subcontractors.length, 2);

  // Renommage dans le module : repris dans les chantiers, sans doublon ni suppression.
  await client.post("/api/st", { ...old, name: "Plâtrerie du Nord", lots: old.lots });
  state = (await client.get("/api/state")).data;
  assert.deepEqual(state.subcontractors.map((st) => st.companyName).sort(), ["Plâtrerie du Nord", "Élec Sud"]);
  assert.equal((await client.get("/api/st")).data.subcontractors.length, 2, "aucun doublon dans le module");

  // La fiche montre les chantiers où il est affecté.
  const fiche = await client.get(`/api/st/${old.id}`);
  assert.equal(fiche.data.subcontractor.chantiers.length, 1);
  assert.equal(fiche.data.subcontractor.chantiers[0].name, "ESSIR");
  assert.equal(fiche.data.subcontractor.chantiers[0].lots[0].name, "Plâtrerie");
  assert.equal(state.projects.length, 2, "aucun chantier touché");
});

test("bibliothèque : codes longs, prix en € interdit dans les textes, historique des prix, à vérifier et inactifs", async (t) => {
  const server = await startTestServer();
  t.after(() => server.close());
  const { client } = await loggedInClient(server);
  const longA = "PLAT - Fourniture et pose d'un doublage BA13 (isolant minéral) - Épaisseur finie 14 cm";
  const longB = "PLAT - Fourniture et pose d'un doublage BA13 (isolant synthétique) - Épaisseur finie 10 cm";
  const csv = [
    "﻿Code;Code lot;Lot;Libellé;Description;Unité;Coût ST;Fournisseur;Référence fournisseur;Prix public;Prix pro;Marge prestation;Marge fourniture;TVA",
    "PLAT - Doublage BA13;PLAT;Plâtrerie - Isolation;Doublage BA13;Pose sur rails;m²;52,62;;;;;45,00;;",
    `${longA};PLAT;Plâtrerie - Isolation;Doublage minéral;Laine de verre;m²;65,00;;;;;65,52;;`,
    `${longB};PLAT;Plâtrerie - Isolation;Doublage synthétique;Polyuréthane;m²;65,00;;;;;45,00;;`,
  ].join("\n");
  const preview = await client.post("/api/library/import", { csv });
  assert.equal(preview.data.report.errors.length, 0, "les codes de plus de 40 caractères ne se confondent plus");
  const applied = await client.post("/api/library/import", { csv, apply: true });
  assert.equal(applied.data.report.created, 3);
  const { items } = (await client.get("/api/library/items")).data;
  const ba13 = items.find((item) => item.code === "PLAT - DOUBLAGE BA13");
  assert.ok(items.some((item) => item.code === longA.toUpperCase()));

  // Contrôle du cahier des charges : coût 52,62 à 45 % → 95,67 € HT.
  const pricing = require("../lib/pricing");
  assert.equal(pricing.saleFromMargin(52.62, 45), 95.67);

  // Un prix écrit dans le texte est refusé (il sortirait sur le devis).
  const refused = await client.post("/api/library/items", { ...ba13, description: "Pose sur rails, ancien prix 48,50 € HT" });
  assert.equal(refused.status, 400);
  assert.equal(refused.data.code, "price_in_text");
  const badCsv = `${csv.split("\n")[0]}\nX-1;PLAT;Plâtrerie - Isolation;Cloison 30 euros;;m²;10;;;;;;;`;
  assert.equal((await client.post("/api/library/import", { csv: badCsv })).data.report.errors.length, 1);

  // Hausse de prix : datée, ancienne et nouvelle valeur ; à vérifier ; inactif sans suppression.
  const updated = await client.post("/api/library/items", { ...ba13, laborCost: 55.1, toReview: true, reviewNote: "Unité à confirmer", archived: true });
  assert.equal(updated.status, 200);
  const fiche = (await client.get(`/api/library/items/${ba13.id}`)).data.item;
  const change = fiche.priceHistory.find((h) => h.field === "labor_cost" && h.source === "saisie");
  assert.deepEqual([change.oldValue, change.newValue], [52.62, 55.1]);
  assert.equal(fiche.toReview, true);
  assert.equal(fiche.reviewNote, "Unité à confirmer");
  assert.equal((await client.get("/api/library/items")).data.items.length, 2, "inactif : retiré des listes de devis");
  const review = (await client.get("/api/library/items?archived=1&review=1")).data.items;
  assert.deepEqual(review.map((item) => item.code), ["PLAT - DOUBLAGE BA13"]);
});
