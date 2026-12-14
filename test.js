// Auto-test : node test.js — lance le serveur contre une fausse API TCGdex et vérifie le parcours complet.
const assert = require('assert');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { pickPrice, matches, inQuiet, condition, _db } = require('./server');
{ // pause nocturne (heure de Paris, plage qui passe minuit)
  Object.assign(_db().settings, { quietOn: true, quietStart: 1, quietEnd: 7 });
  assert.ok(inQuiet(new Date('2026-12-13T02:30:00Z')), '3 h 30 à Paris : pause'); assert.ok(!inQuiet(new Date('2026-12-13T09:00:00Z')), '10 h à Paris : actif');
  Object.assign(_db().settings, { quietStart: 23, quietEnd: 6 });
  assert.ok(inQuiet(new Date('2026-12-12T23:30:00Z')), '0 h 30 : pause'); assert.ok(!inQuiet(new Date('2026-12-13T12:00:00Z')));
  _db().settings.quietOn = false; assert.ok(!inQuiet(new Date('2026-12-13T02:30:00Z')), 'pause désactivée');
}

const dra = { name: 'Dracaufeu VMAX', localId: '136', setTotal: 189, variant: 'normal' };
assert.ok(matches(dra, 'Carte Pokémon DRACAUFEU vmax 136/189 FR'));
assert.strictEqual(matches(dra, 'Dracaufeu VMAX ténèbres embrasées'), 'unsure', 'numéro absent : accepté mais à vérifier');
assert.strictEqual(matches(dra, 'Carte pokémon Dracaufeu VMAX svp136'), 'sure');
const ex = { name: 'Dracaufeu EX', localId: '12', setTotal: 106 };
for (const t of ['Dracaufeu ex 161 promo', 'Carte pokémon Dracaufeu ex svp161', 'Dracaufeu Ex PAF 054 destinées de Paldea', 'Dracaufeu EX 12/108']) assert.ok(!matches(ex, t), 'autre carte rejetée : ' + t);
assert.strictEqual(matches(ex, 'Dracaufeu EX 12/106 Étincelles 2014'), 'sure');
assert.ok(!matches(dra, 'Dracaufeu VMAX 020/189'), 'autre numéro = autre carte');
assert.ok(!matches(dra, 'Lot de 10 cartes dont Dracaufeu VMAX'), 'lot exclu');
assert.ok(!matches(dra, 'Dracaufeu VMAX 136/189 reverse'), 'reverse ≠ normale');
assert.ok(matches({ ...dra, variant: 'reverse' }, 'Dracaufeu VMAX reverse 136'));
assert.ok(matches({ name: 'Rayquaza ☆', localId: '107', setTotal: 107 }, 'Rayquaza gold star 107/107 EX Deoxys'));
assert.ok(matches({ name: 'Pikachu', localId: '025' }, 'pikachu 25/165'), 'zéros en tête ignorés');
assert.ok(!matches({ ...dra, nameEn: 'Charizard VMAX' }, 'Charizard VMAX 136/189 Darkness Ablaze'), 'nom anglais seul = carte anglaise, écartée');
assert.ok(matches({ ...dra, nameEn: 'Charizard VMAX' }, 'Charizard VMAX 136/189 version française'), 'nom anglais + mention FR acceptés');
for (const t of ['Dracaufeu VMAX 136/189 anglais', 'Dracaufeu VMAX 136/189 ENG', 'Dracaufeu VMAX 136/189 allemande', 'Dracaufeu VMAX 136/189 italienne', 'Dracaufeu VMAX 136/189 coréenne'])
  assert.ok(!matches(dra, t), 'autre langue écartée : ' + t);
assert.ok(matches({ name: 'Mew ex', nameEn: 'Mew ex', localId: '151', setTotal: 165 }, 'Mew ex 151/165 en très bon état'), '« en » français ne compte pas comme anglais');
assert.ok(!matches(dra, 'Dracaufeu VMAX 136/189 PSA 10'), 'carte gradée exclue');
assert.ok(!matches(dra, 'Carte Pokémon Dracaufeu VMAX - 136/189 - Nova 9,5') && !matches(dra, 'Dracaufeu VMAX 136/189 SFG 9'), 'gradations françaises exclues');

// état : échelle Vinted (champ au nom variable) et mots du titre
assert.deepStrictEqual(condition({ title: 'Dracaufeu', status: 'Bon état' }), { label: 'Bon état', factor: 0.75, from: 'vinted' });
assert.strictEqual(condition({ title: 'Dracaufeu', itemBox: { second: 'Très bon état' } }).factor, 0.9, 'état trouvé dans un sous-objet');
assert.strictEqual(condition({ title: 'Dracaufeu légèrement pliée', status: 'Très bon état' }).factor, 0.45, 'le titre « pliée » prime');
assert.strictEqual(condition({ title: 'Dracaufeu NM sortie de booster', status: 'Très bon état' }).factor, 1, 'mint annoncé dans le titre');
assert.strictEqual(condition({ title: 'Dracaufeu mint', status: 'Satisfaisant' }).factor, 0.5, 'mint contredit par l\'état Vinted : on garde le plus prudent');
assert.strictEqual(condition({ title: 'Dracaufeu' }), null);
const cm = { trend: 10, avg30: 8, avg7: 9, low: 5, 'trend-holo': 40, 'avg30-holo': 35 };
assert.strictEqual(pickPrice(cm).ref, 8, 'normale = moyenne 30 j');
assert.strictEqual(pickPrice(cm, 'reverse').ref, 35, 'reverse = champs -holo');
assert.strictEqual(pickPrice({ trend: 7 }).ref, 7, 'repli sur la tendance');
assert.strictEqual(pickPrice({ trend: 7 }, 'reverse'), null, 'pas de prix reverse inventé');
assert.strictEqual(pickPrice({ avg30: 12, 'avg30-holo': 184 }, 'normal', { normal: false, holo: true, reverse: false }).ref, 184, 'carte holo seule (Gold Star) = champs -holo');
assert.strictEqual(pickPrice({ avg30: 20, 'avg30-holo': 30 }, 'normal', { normal: false, holo: true, reverse: true }).ref, 20, 'holo rare moderne : normale = holo, -holo = reverse');

assert.strictEqual(pickPrice({ avg30: 336, trend: 319, 'avg30-holo': null, 'trend-holo': 0 }, 'normal', { normal: false, holo: true, reverse: false }).ref, 336, 'carte japonaise holo : champs de base');
assert.strictEqual(matches({ name: 'Dracaufeu ex', localId: '201', setTotal: 165, lang: 'ja' }, 'Dracaufeu ex 201/165 japonaise'), 'sure');
assert.ok(!matches({ name: 'Dracaufeu ex', localId: '201', setTotal: 165, lang: 'ja' }, 'Dracaufeu ex 201/165'), 'carte jap : annonce sans mention japonaise rejetée');
assert.ok(!matches({ name: 'Dracaufeu ex', localId: '199', setTotal: 165 }, 'Dracaufeu ex 199/165 JAP'), 'carte FR : annonce japonaise rejetée');
const card = (lang) => ({ id: 'swsh3-136', localId: '136', name: lang === 'fr' ? 'Dracaufeu VMAX' : 'Charizard VMAX', rarity: 'Rare',
  image: lang === 'en' ? 'https://assets.tcgdex.net/en/swsh/swsh3/136' : undefined, set: { name: 'Ténèbres Embrasées', cardCount: { official: 189 } },
  pricing: lang === 'fr' ? {} : { cardmarket: { updated: '2026-12-12', trend: 120.5, avg7: 110, avg30: 100, low: 90, 'avg30-holo': 150 } } });
const mock = http.createServer((req, res) => {
  res.setHeader('Content-Type', 'application/json');
  if (req.url.startsWith('/fr/cards?name=')) return res.end(JSON.stringify([{ id: 'swsh3-136', localId: '136', name: 'Dracaufeu VMAX' }]));
  if (req.url === '/ja/sets') return res.end(JSON.stringify([{ id: 'SV2a', name: 'ポケモンカード151', cardCount: { official: 165, total: 210 } }]));
  if (req.url === '/ja/sets/SV2a') return res.end(JSON.stringify({ id: 'SV2a', name: 'ポケモンカード151', cards: [{ id: 'SV2a-201', localId: '201', name: 'リザードンex' }] }));
  if (req.url === '/fr/sets') return res.end(JSON.stringify([{ id: 'swsh3', name: 'Ténèbres Embrasées', cardCount: { total: 201, official: 189 } }, { id: 'base1', name: 'Set de Base' }]));
  if (req.url === '/fr/sets/swsh3') return res.end(JSON.stringify({ id: 'swsh3', name: 'Ténèbres Embrasées', cardCount: { official: 189 },
    cards: [{ id: 'swsh3-135', localId: '135', name: 'Noctali' }, { id: 'swsh3-136', localId: '136', name: 'Dracaufeu VMAX', image: 'https://assets.tcgdex.net/fr/swsh/swsh3/136' }] }));
  if (req.url === '/fr/cards' || req.url === '/en/cards') // liste complète pour l'index du flux
    return res.end(JSON.stringify([{ id: 'swsh3-136', localId: '136', name: req.url.startsWith('/fr') ? 'Dracaufeu VMAX' : 'Charizard VMAX' }, { id: 'base1-4', localId: '4', name: 'Dracaufeu' }]));
  if (/^\/catalog\?search_text=pokemon&/.test(req.url)) { // flux : dernières annonces Pokémon
    res.setHeader('Content-Type', 'text/x-component');
    const feed = [{ id: 31, title: 'Carte Pokémon Charizard VMAX 136/189 VF', price: { amount: '40' }, url: '/items/31' },
      { id: 32, title: 'Dracaufeu VMAX 136/189', price: { amount: '99' }, url: '/items/32' },
      { id: 33, title: 'Pikachu 25/165', price: { amount: '1' }, url: '/items/33' },
      { id: 34, title: 'Lot Dracaufeu VMAX 136/189', price: { amount: '5' }, url: '/items/34' },
      { id: 35, title: 'Dracaufeu VMAX 136/200', price: { amount: '5' }, url: '/items/35' }];
    return res.end(feed.map((it, i) => `${i}:{"productItem":${JSON.stringify(it)}}`).join('\n'));
  }
  if (req.url.startsWith('/catalog?')) { // page de recherche Vinted (flux RSC avec des objets productItem)
    global.vintedCalls = (global.vintedCalls || 0) + 1;
    if (global.vintedCalls > 1) global.cookieBack = /datadome=dd1/.test(req.headers.cookie || '');
    res.setHeader('Set-Cookie', ['datadome=dd1; Path=/']);
    const items = [
      ...(global.sold11 ? [] : [{ id: 11, title: 'Dracaufeu VMAX reverse 136/189', price: { amount: '99.0', currencyCode: 'EUR' }, serviceFee: { amount: '5.65' }, url: '/items/11-x', thumbnailUrl: 'https://images1.vinted.net/a.jpg' }]),
      { id: 12, title: 'Lot Dracaufeu VMAX reverse', price: { amount: '20.0' }, url: '/items/12' },
      { id: 13, title: 'Dracaufeu VMAX 136/189', price: { amount: '50' }, url: '/items/13' },
      { id: 21, title: 'Charizard VMAX reverse 136/189 FR', price: { amount: '80' }, url: '/items/21' },
      { id: 22, title: 'Charizard VMAX reverse 136/189', price: { amount: '80' }, url: '/items/22' },
      { id: 23, title: 'Dracaufeu VMAX reverse 136/189 anglaise', price: { amount: '80' }, url: '/items/23' } ];
    res.setHeader('Content-Type', 'text/x-component');
    return res.end(items.map((it, i) => `${i}:["$","div",null,{"productItem":${JSON.stringify(it)}}]`).join('\n'));
  }
  if (req.url === '/fr/cards/swsh3-136') return res.end(JSON.stringify({ ...card('fr'), dexId: [6] }));
  if (req.url === '/ja/cards/SV2a-201') return res.end(JSON.stringify({ id: 'SV2a-201', localId: '201', name: 'リザードンex', dexId: [6], image: 'https://assets.tcgdex.net/ja/SV/SV2a/201',
    set: { name: 'ポケモンカード151', cardCount: { official: 165 } }, variants: { normal: false, holo: true, reverse: false }, pricing: { cardmarket: { avg30: 336.49, trend: 319.19, 'trend-holo': 0 } } }));
  if (req.url.startsWith('/fr/cards?dexId=eq:6')) return res.end(JSON.stringify([{ name: 'Dracaufeu obscur' }, { name: 'Dracaufeu' }]));
  if (req.url.startsWith('/en/cards?dexId=eq:6')) return res.end(JSON.stringify([{ name: 'Charizard' }]));
  if (req.url.startsWith('/ja/cards?dexId=eq:6')) return res.end(JSON.stringify([{ id: 'SV2a-201', localId: '201', name: 'リザードンex' }]));
  if (req.url === '/en/cards/swsh3-136') return res.end(JSON.stringify(card('en')));
  res.statusCode = 404; res.end('{}');
}).listen(0, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'poke-'));
  const env = { ...process.env, PORT: '3917', APP_PASSWORD: 'secret', DATA_FILE: path.join(dir, 'data.json'), TCGDEX_API: `http://127.0.0.1:${mock.address().port}`,
    VINTED_URL: `http://127.0.0.1:${mock.address().port}`, SCAN: 'off', IMAGE_CHECK: 'off' };
  fs.writeFileSync(path.join(dir, 'data.json'), '{}'); // pour que la sauvegarde du jour ait un fichier à copier
  const srv = spawn(process.execPath, [path.join(__dirname, 'server.js')], { env, stdio: 'inherit' });
  await new Promise((r) => setTimeout(r, 600));
  const auth = { Authorization: 'Basic ' + Buffer.from('moi:secret').toString('base64'), 'Content-Type': 'application/json' };
  const call = async (p, body, method = body ? 'POST' : 'GET') => {
    const r = await fetch('http://127.0.0.1:3917' + p, { method, headers: auth, body: body && JSON.stringify(body) });
    return [r.status, await r.json().catch(() => null)];
  };
  try {
    assert.strictEqual((await fetch('http://127.0.0.1:3917/api/state')).status, 401, 'sans mot de passe = refusé');
    let [s, b] = await call('/api/search?q=drac'); assert.ok(b[0].image.includes('/en/'), 'image EN en repli dans la recherche');
    [s, b] = await call('/api/cards', { id: 'swsh3-136' });
    assert.strictEqual(b.price.ref, 100, 'cote = moyenne 30 j, repli sur les prix EN'); assert.strictEqual(b.key, 'swsh3-136'); assert.ok(b.image.includes('/en/'));
    [s, b] = await call('/api/cards', { id: 'swsh3-136', variant: 'reverse' });
    assert.strictEqual(b.key, 'swsh3-136@reverse'); assert.strictEqual(b.price.ref, 150, 'reverse a sa propre cote');
    [s, b] = await call('/api/cards', { id: 'swsh3-136' }); assert.strictEqual(b.qty, 2);
    [s, b] = await call('/api/cards/swsh3-136@reverse', { fav: true, paid: '80', condition: 'EX' }, 'PATCH');
    assert.ok(b.fav && b.paid === 80 && b.condition === 'EX');
    [s] = await call('/api/cards/swsh3-136', { qty: -3 }, 'PATCH'); assert.strictEqual(s, 400);
    [s] = await call('/api/cards', { id: '../etc' }); assert.strictEqual(s, 400);
    [s] = await call('/api/cards', { id: 'swsh3-136', variant: 'gold' }); assert.strictEqual(s, 400);
    [s, b] = await call('/api/watchlist'); assert.strictEqual(b.length, 1); assert.ok(b[0].query.includes('136/189 reverse')); assert.strictEqual(b[0].ref, 150);

    [s] = await call('/api/deals', { deals: [{ title: 'x', price: 5, url: 'javascript:alert(1)' }] }); assert.strictEqual(s, 400);
    const d1 = { title: 'Dracaufeu VMAX reverse', price: 110, url: 'https://www.vinted.fr/items/1', site: 'Vinted', cardKey: 'swsh3-136@reverse' };
    [s, b] = await call('/api/deals', { deals: [d1, { ...d1, url: 'https://www.leboncoin.fr/ad/2', site: 'Leboncoin', price: 140 }] });
    assert.deepStrictEqual([b.count, b.added], [2, 2]);
    [s, b] = await call('/api/deals', { deals: [{ ...d1, price: 95 }] }); assert.deepStrictEqual([b.count, b.added], [2, 0], 'fusion par URL');
    [s, b] = await call('/api/state'); const v = b.deals.find((d) => d.url === d1.url);
    assert.strictEqual(v.price, 95); assert.strictEqual(v.prevPrice, 110, 'baisse de prix retenue');
    [s] = await call('/api/deals/hide', { url: d1.url });
    [s, b] = await call('/api/deals', { deals: [d1] }); assert.deepStrictEqual([b.count, b.added], [1, 0], 'annonce masquée ne revient pas');

    [s, b] = await call('/api/deals', { deals: [{ ...d1, url: 'https://www.vinted.fr/items/77', price: 1 }] }); assert.strictEqual(b.added, 1);
    [s, b] = await call('/api/state'); assert.ok(!b.deals.some((d) => d.url.endsWith('/77')), 'annonce Vinted à 1 € ignorée (appât)');
    [s] = await call('/api/scan', {}); assert.strictEqual(s, 202);
    await new Promise((r) => setTimeout(r, 11000));
    [s, b] = await call('/api/state');
    assert.ok(b.scan.ok, 'scan OK : ' + b.scan.error); assert.strictEqual(b.traffic.searches, 1, 'une seule recherche par carte');
    const v11 = b.deals.find((d) => d.url === 'https://www.vinted.fr/items/11-x');
    assert.ok(v11 && v11.price === 99 && v11.fee === 5.65 && v11.cardKey === 'swsh3-136@reverse' && v11.image, 'annonce Vinted reconnue, frais réels lus');
    assert.ok(!b.deals.some((d) => /items\/1[23]$/.test(d.url)), 'lot et version normale écartés');
    assert.ok(b.deals.some((d) => d.url === 'https://www.vinted.fr/items/21'), 'annonce trouvée via le nom anglais + mention FR');
    assert.ok(!b.deals.some((d) => /items\/2[23]$/.test(d.url)), 'cartes anglaises écartées (nom anglais seul, ou langue citée)');
    [s] = await call('/api/deals', { deals: [{ title: 'Dracaufeu VMAX reverse 020/189', price: 10, url: 'https://www.vinted.fr/items/99', site: 'Vinted', cardKey: 'swsh3-136@reverse' }] });
    global.sold11 = true;
    await call('/api/scan', {}); await new Promise((r) => setTimeout(r, 6500));
    assert.ok(global.cookieBack, 'cookies Vinted renvoyés à la recherche suivante');
    [s, b] = await call('/api/state');
    assert.ok(!b.deals.some((d) => d.url === 'https://www.vinted.fr/items/11-x'), 'annonce vendue retirée au scan suivant');
    assert.ok(!b.deals.some((d) => d.url === 'https://www.vinted.fr/items/99'), 'annonce qui ne passe plus les règles retirée');

    // surveillance sans posséder, cote perso, prix max
    [s, b] = await call('/api/cards', { id: 'swsh3-136', variant: 'reverse', watch: true });
    assert.strictEqual(b.qty, 1, 'déjà possédée : surveiller ne change pas la quantité');
    [s, b] = await call('/api/cards/swsh3-136', { qty: 0, refPerso: '200', maxBuy: 120 }, 'PATCH');
    assert.deepStrictEqual([b.qty, b.refPerso, b.maxBuy], [0, 200, 120]);
    [s] = await call('/api/cards/swsh3-136', { refPerso: -5 }, 'PATCH'); assert.strictEqual(s, 400);
    [s, b] = await call('/api/cards/swsh3-136', { refPerso: '' }, 'PATCH'); assert.strictEqual(b.refPerso, null, 'cote perso effaçable');

    // réglages des frais
    [s, b] = await call('/api/settings', { shipIn: '4.5', scanMinutes: 20 }, 'PATCH'); assert.strictEqual(b.shipIn, 4.5); assert.strictEqual(b.scanMinutes, 20); assert.strictEqual(b.buyFeePct, 5);
    [s] = await call('/api/settings', { scanMinutes: 1 }, 'PATCH'); assert.strictEqual(s, 400, 'intervalle minimum 2 min');
    [s] = await call('/api/settings', { shipIn: '' }, 'PATCH'); assert.strictEqual(s, 400);

    // extensions et classeurs
    [s, b] = await call('/api/sets?q=tenebres'); assert.strictEqual(b[0]?.id, 'swsh3', 'recherche d\'extension sans accents');
    [s, b] = await call('/api/sets/swsh3'); assert.strictEqual(b.cards.length, 2);
    [s, b] = await call('/api/binders', { name: 'Ténèbres', setId: 'swsh3' });
    const bid = b.id; assert.strictEqual(b.cards.length, 2, 'classeur rempli depuis l\'extension');
    [s] = await call('/api/binders', { name: '  ' }); assert.strictEqual(s, 400, 'nom obligatoire');
    [s, b] = await call('/api/binders/' + bid, { add: { id: 'swsh3-136', variant: 'reverse', name: 'Dracaufeu VMAX', localId: '136' } }, 'PATCH'); assert.strictEqual(b.cards.length, 3);
    [s, b] = await call('/api/binders/' + bid, { add: { id: 'swsh3-136', variant: 'reverse' } }, 'PATCH'); assert.strictEqual(b.cards.length, 3, 'pas de doublon');
    [s, b] = await call('/api/binders/' + bid, { remove: 'swsh3-135', name: 'Mon classeur' }, 'PATCH'); assert.deepStrictEqual([b.cards.length, b.name], [2, 'Mon classeur']);
    [s] = await call('/api/binders/' + bid, { add: { id: '../x' } }, 'PATCH'); assert.strictEqual(s, 400);
    [s] = await call('/api/binders/' + bid, {}, 'DELETE'); [s, b] = await call('/api/state'); assert.strictEqual(b.binders.length, 0);

    // import d'un tableur
    const rows = [
      { carte: 'Dracaufeu VMAX', lien: 'https://www.cardmarket.com/fr/Pokemon/Products/Singles/Darkness-Ablaze/Charizard-VMAX-DAA20', type: 'vmax', serie: 'ténèbres embrasées', etat: 'nm', numero: '136/189', langue: 'fr' },
      { carte: 'dracaufeu', lien: 'Dracaufeu ex (sv2a 201)Pokémon Card 151', type: 'sar', serie: '151 sv2a', etat: 'E', numero: '201/165', langue: 'jap' },
      { carte: 'Pikachu', lien: '', type: 'ir', serie: '', etat: 'nm', numero: '136/189', langue: 'fr' },
      { carte: 'feu-perçant', lien: 'https://www.cardmarket.com/fr/Pokemon/Products/Singles/SV-Black-Star-Promos/Gouging-Fire-ex-SVP', type: 'promo', serie: 'sv black star promo', etat: 'nm', numero: 'promo', langue: 'fr' }];
    const runJob = async (commit) => { let [, j] = await call('/api/import', { rows, commit }); for (let k = 0; k < 40; k++) { await new Promise((r) => setTimeout(r, 300)); [, j] = await call('/api/import/' + j.job); if (j.done) return j; } throw new Error('import trop long'); };
    let j = await runJob(false);
    assert.deepStrictEqual(j.results.map((r) => r.status), ['ok', 'ok', 'introuvable', 'introuvable'], 'analyse : ' + JSON.stringify(j.results.map((r) => r.reason)));
    assert.deepStrictEqual([j.results[0].id, j.results[1].id, j.results[1].lang], ['swsh3-136', 'SV2a-201', 'ja']);
    assert.ok(/nom différent/.test(j.results[2].reason), 'nom qui ne colle pas : non importé');
    [s, b] = await call('/api/state'); const before = b.cards['swsh3-136']?.qty || 0; assert.ok(!b.cards['SV2a-201'], 'analyse à blanc : rien ajouté');
    j = await runJob(true);
    [s, b] = await call('/api/state');
    assert.strictEqual(before, 0); assert.strictEqual(b.cards['swsh3-136'].qty, 1, 'carte seulement surveillée : passe à 1 exemplaire');
    j = await runJob(true); [s, b] = await call('/api/state');
    assert.strictEqual(b.cards['swsh3-136'].qty, 1, 'réimport : carte déjà possédée pas comptée en double');
    assert.ok(j.results[0].skipped && !j.results[0].imported);
    assert.deepStrictEqual([b.cards['SV2a-201'].lang, b.cards['SV2a-201'].condition, b.cards['SV2a-201'].price.ref], ['ja', 'EX', 336.49], 'carte japonaise importée avec état et cote');
    await call('/api/cards/SV2a-201', {}, 'DELETE');
    [s] = await call('/api/import', { rows: [] }); assert.strictEqual(s, 400);

    // cartes japonaises
    [s, b] = await call('/api/search?q=drac&lang=ja'); assert.strictEqual(b[0]?.id, 'SV2a-201', 'recherche japonaise par nom français'); assert.strictEqual(b[0].lang, 'ja');
    [s, b] = await call('/api/cards', { id: 'SV2a-201', lang: 'ja', watch: true });
    assert.deepStrictEqual([b.name, b.nameEn, b.nameJa, b.lang, b.price.ref, b.setTotal], ['Dracaufeu ex', 'Charizard ex', 'リザードンex', 'ja', 336.49, 165]);
    [s] = await call('/api/cards', { id: 'SV2a-201', lang: 'de' }); assert.strictEqual(s, 400);
    await call('/api/cards/SV2a-201', {}, 'DELETE');

    // flux : toutes les nouvelles annonces
    [s, b] = await call('/api/settings', { feedOn: true, feedMinutes: 30, quietOn: false }, 'PATCH'); assert.strictEqual(b.feedOn, true);
    await new Promise((r) => setTimeout(r, 3000));
    [s, b] = await call('/api/state');
    assert.ok(b.feed.ok, 'flux OK : ' + b.feed.error);
    assert.deepStrictEqual([b.feed.read, b.feed.identified, b.feed.added], [5, 2, 1], 'flux : 5 lues, 2 reconnues (nom EN compris), 1 rentable');
    const fx = b.deals.find((d) => d.source === 'flux');
    assert.ok(fx && fx.url === 'https://www.vinted.fr/items/31' && fx.card.name === 'Dracaufeu VMAX' && fx.card.price.ref === 100, 'carte du flux identifiée avec sa cote');
    assert.ok(!('feedSeen' in b), 'liste interne du flux non exposée');
    await call('/api/feed', {}); await new Promise((r) => setTimeout(r, 1500));
    [s, b] = await call('/api/state'); assert.strictEqual(b.feed.read, 0, 'annonces déjà lues non retraitées');
    [s] = await call('/api/settings', { feedMinutes: 0 }, 'PATCH'); assert.strictEqual(s, 400);
    [s, b] = await call('/api/settings', { quietOn: true, quietStart: 22, quietEnd: 6 }, 'PATCH'); assert.deepStrictEqual([b.quietOn, b.quietStart, b.quietEnd], [true, 22, 6]);
    [s] = await call('/api/settings', { quietEnd: 24 }, 'PATCH'); assert.strictEqual(s, 400, 'heure invalide refusée');

    // achats / ventes
    [s, b] = await call('/api/trades', { label: 'Dracaufeu VMAX', cardKey: 'swsh3-136', buyPrice: 35.2 });
    const tid = b.id; assert.ok(tid && b.sellPrice === null);
    [s] = await call('/api/trades', { label: '', buyPrice: 3 }); assert.strictEqual(s, 400);
    [s, b] = await call('/api/trades/' + tid, { sellPrice: '48', sellFees: '4.4', sellDate: '2026-12-20' }, 'PATCH');
    assert.strictEqual(+(b.sellPrice - b.sellFees - b.buyPrice).toFixed(2), 8.4);
    [s] = await call('/api/trades/' + tid, {}, 'DELETE'); [s, b] = await call('/api/state'); assert.strictEqual(b.trades.length, 0);
    assert.ok(fs.readdirSync(path.join(dir, 'backups')).some((f) => /^data-\d{4}-\d\d-\d\d\.json$/.test(f)), 'sauvegarde du jour créée');
    for (const f of ['/icon.svg', '/icon-180.png', '/apple-touch-icon.png', '/favicon.ico', '/manifest.webmanifest']) {
      const r = await fetch('http://127.0.0.1:3917' + f); assert.strictEqual(r.status, 200, f + ' sans mot de passe');
    }
    const html = await fetch('http://127.0.0.1:3917/', { headers: auth }); assert.ok((await html.text()).includes('Meilleures marges'));
    console.log('OK : tous les tests passent');
  } finally { srv.kill(); mock.close(); }
});
