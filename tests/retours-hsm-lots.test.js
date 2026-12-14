// Retours HSM du 14/12 (Hans) : regroupement des lignes de devis sur la fiche chantier.
// Tous les lots du chantier sont proposés, un nom existant (casse et accents ignorés) n'est jamais
// recréé, plusieurs lignes se déplacent d'un coup, deux lots en double se fusionnent sans rien perdre,
// et les lots d'un avenant rejoignent ceux du chantier qui portent le même nom.
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const crypto = require('node:crypto');

function app() {
  const nodes = new Map();
  const document = { querySelector: (selector) => { if (!nodes.has(selector)) nodes.set(selector, { textContent: '', innerHTML: '', value: '', appendChild() {} }); return nodes.get(selector); }, createElement: () => ({}) };
  const context = vm.createContext({ window: { location: { protocol: 'file:' }, NovaQuoteParser: require('../quote-parser') }, document,
    localStorage: { getItem: () => null, setItem() {} }, structuredClone, Intl, Date, crypto, console, setTimeout, clearTimeout,
    alert: (message) => context.alerts.push(message), alerts: [] });
  vm.runInContext(fs.readFileSync(require.resolve('../app.js'), 'utf8').replace(/initApp\(\);\s*$/, ''), context);
  vm.runInContext('state = structuredClone(defaultState); renderAll = () => {};', context);
  return { context, run: (code) => JSON.parse(JSON.stringify(vm.runInContext(code, context))) };
}

const line = (label, amount, lot) => `{label:'${label}', amount:${amount}, lot:'${lot}'}`;

test('import : « GROS OEUVRE » et « Gros oeuvre » du même devis forment un seul lot', () => {
  const { run } = app();
  const lots = run(`buildLotsFromExtractedLines([${line('Dalle', 1000, 'GROS OEUVRE')}, ${line('Linteau', 200, 'Gros oeuvre')}, ${line('Prise', 50, 'Électricité')}, ${line('Tableau', 80, 'electricite')}])
    .map((lot) => [lot.name, lot.sale, lot.extractedLines.map((item) => item.lot)])`);
  assert.deepEqual(lots, [['GROS OEUVRE', 1200, ['GROS OEUVRE', 'GROS OEUVRE']], ['Électricité', 130, ['Électricité', 'Électricité']]]);
});

test('une ligne d’avenant rejoint le lot existant du devis initial, sans créer de doublon', () => {
  const { run } = app();
  const result = run(`const p = {id:'p', lots:[
      {id:'base', name:'Plomberie', sale:3000, extractedLines:[${line('Douche', 3000, 'Plomberie')}]},
      {id:'av', name:'plomberie ', amendmentId:'a1', sale:500, extractedLines:[${line('WC', 500, 'plomberie ')}]}]};
    state.projects = [p]; state.activeProjectId = 'p';
    const moved = moveDetailLines(p, [{lotId:'av', index:0}], 'Plomberie');
    [moved, p.lots.map((lot) => [lot.id, lot.name, lot.sale, lot.extractedLines.length])]`);
  assert.deepEqual(result, [1, [['base', 'Plomberie', 3500, 2]]]);
});

test('plusieurs lignes de lots différents se déplacent d’un coup vers un nouveau lot, puis vers le même', () => {
  const { run } = app();
  const result = run(`const p = {id:'p', lots:[
      {id:'cave', name:'CAVE', sale:1500, material:200, extractedLines:[${line('Marche 1', 400, 'CAVE')}, ${line('Mur', 1000, 'CAVE')}, ${line('Marche 2', 100, 'CAVE')}]},
      {id:'rdc', name:'RDC', sale:300, extractedLines:[${line('Marche 3', 300, 'RDC')}]}]};
    state.projects = [p]; state.activeProjectId = 'p';
    const first = moveDetailLines(p, [{lotId:'cave', index:0}, {lotId:'cave', index:2}, {lotId:'rdc', index:0}], 'Escalier');
    const again = moveDetailLines(p, [{lotId:'cave', index:0}], 'escalier');
    [first, again, p.lots.map((lot) => [lot.name, lot.sale, lot.extractedLines.map((item) => item.label)])]`);
  // RDC vidé et sans coût : retiré. CAVE garde ses matériaux (200 €) : conservé même vide.
  assert.deepEqual(result, [3, 1, [['CAVE', 0, []], ['Escalier', 1800, ['Marche 1', 'Marche 2', 'Marche 3', 'Mur']]]]);
});

test('un lot vidé qui a un avancement ou un sous-traitant n’est jamais retiré', () => {
  const { run } = app();
  const result = run(`const p = {id:'p', lots:[
      {id:'a', name:'A', sale:100, progress:40, extractedLines:[${line('x', 100, 'A')}]},
      {id:'b', name:'B', sale:100, subcontractorId:'st1', extractedLines:[${line('y', 100, 'B')}]}]};
    moveDetailLines(p, [{lotId:'a', index:0}, {lotId:'b', index:0}], 'C');
    p.lots.map((lot) => lot.name)`);
  assert.deepEqual(result, ['A', 'B', 'C']);
});

test('fusion de deux lots en double : lignes, montants, commandes et trace gardés', () => {
  const { run } = app();
  const result = run(`const p = {id:'p', supplyOrders:[{category:'Gros oeuvre'}], lots:[
      {id:'maj', name:'GROS OEUVRE', sale:1000, material:100, labor:200, commercialRate:10, extractedLines:[${line('Dalle', 1000, 'GROS OEUVRE')}]},
      {id:'min', name:'Gros oeuvre', sale:500, material:50, other:20, commercialRate:0, subcontractorId:'st1', laborType:'subcontractor', extractedLines:[${line('Linteau', 500, 'Gros oeuvre')}]}]};
    state.projects = [p];
    const problem = mergeProjectLots(p, p.lots[1], p.lots[0]);
    const lot = p.lots[0];
    [problem, p.lots.length, lot.sale, lot.material, lot.labor, lot.other, lot.commercial, lot.subcontractorId, lot.extractedLines.map((item) => item.lot), lot.mergedFrom.map((item) => [item.id, item.name, item.sale, item.lines]), p.supplyOrders[0].category]`);
  assert.deepEqual(result, ['', 1, 1500, 150, 200, 20, 100, 'st1', ['GROS OEUVRE', 'GROS OEUVRE'], [['min', 'Gros oeuvre', 500, 1]], 'GROS OEUVRE']);
});

test('fusion refusée si les sous-traitants ou les avancements diffèrent : rien ne bouge', () => {
  const { run } = app();
  const result = run(`state.subcontractors = [{id:'st1', companyName:'Alpha'}, {id:'st2', companyName:'Beta'}];
    const p = {id:'p', lots:[{id:'a', name:'Peinture', sale:100, subcontractorId:'st1'}, {id:'b', name:'PEINTURE', sale:200, subcontractorId:'st2'},
      {id:'c', name:'Sols', sale:100, progress:40}, {id:'d', name:'SOLS', sale:100, progress:10}]};
    const before = JSON.stringify(p);
    [mergeProjectLots(p, p.lots[1], p.lots[0]), mergeProjectLots(p, p.lots[2], p.lots[3]), JSON.stringify(p) === before]`);
  assert.match(result[0], /Alpha et Beta|Beta et Alpha/);
  assert.match(result[1], /40 %.*10 %/);
  assert.equal(result[2], true);
});

test('avenant importé : sa remise et ses lots rejoignent ceux du chantier (plus de « Remise commerciale » en double)', () => {
  const { run } = app();
  const result = run(`state.projects = [{id:'p', name:'QUENEAU', documents:[], lots:[
      {id:'plb', name:'Plomberie', sale:3000, extractedLines:[${line('Douche', 3000, 'Plomberie')}]},
      {id:'rem', name:'Remise commerciale', sale:-90, extractedLines:[${line('Remise 3%', -90, 'Remise commerciale')}]}]}];
    state.pendingImport = {mode:'amendment', targetProjectId:'p', fileName:'avenant.pdf', detectedTotal:1450, totalVerified:true,
      lines:[${line('Lavabo', 1500, 'PLOMBERIE')}, ${line('Remise', -50, 'Remise commerciale')}, ${line('Fenêtre', 0, 'Menuiserie')}]};
    validatePendingImport();
    const p = state.projects[0];
    [p.lots.map((lot) => [lot.name, lot.sale, lot.extractedLines.length, Boolean(lot.amendmentId)]), p.amendments.map((a) => a.amount),
     p.lots[0].extractedLines[1].amendmentId === p.amendments[0].id]`);
  assert.deepEqual(result, [[['Plomberie', 4500, 2, false], ['Remise commerciale', -140, 2, false], ['Menuiserie', 0, 1, true]], [1450], true]);
});

test('listes de lots : tous les lots du chantier, sans doublon de casse ni d’accent', () => {
  const { run } = app();
  const html = run(`lotOptions('Gros oeuvre', ['GROS OEUVRE', 'Gros oeuvre', 'Électricité', 'electricite', 'Remise commerciale'])`);
  const own = html.match(/<optgroup label="Lots de ce chantier">(.*?)<\/optgroup>/)[1];
  assert.deepEqual([...own.matchAll(/value="([^"]+)"/g)].map((match) => match[1]), ['Gros oeuvre', 'Électricité', 'Remise commerciale']);
  const others = html.match(/<optgroup label="Autres lots">(.*?)<\/optgroup>/)[1];
  assert.doesNotMatch(others, /value="(Gros oeuvre|Remise commerciale)"/);
});
