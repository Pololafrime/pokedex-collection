// Auto-test : node test.js — lance le serveur contre une fausse API TCGdex et vérifie le parcours complet.
const assert = require('assert');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { pickPrice } = require('./server');

const cm = { trend: 10, avg30: 8, avg7: 9, low: 5, 'trend-holo': 40, 'avg30-holo': 35 };
assert.strictEqual(pickPrice(cm).ref, 8, 'normale = moyenne 30 j');
assert.strictEqual(pickPrice(cm, 'reverse').ref, 35, 'reverse = champs -holo');
assert.strictEqual(pickPrice({ trend: 7 }).ref, 7, 'repli sur la tendance');
assert.strictEqual(pickPrice({ trend: 7 }, 'reverse'), null, 'pas de prix reverse inventé');
assert.strictEqual(pickPrice({ avg30: 12, 'avg30-holo': 184 }, 'normal', { normal: false, holo: true, reverse: false }).ref, 184, 'carte holo seule (Gold Star) = champs -holo');
assert.strictEqual(pickPrice({ avg30: 20, 'avg30-holo': 30 }, 'normal', { normal: false, holo: true, reverse: true }).ref, 20, 'holo rare moderne : normale = holo, -holo = reverse');

const card = (lang) => ({ id: 'swsh3-136', localId: '136', name: lang === 'fr' ? 'Dracaufeu VMAX' : 'Charizard VMAX', rarity: 'Rare',
  image: lang === 'en' ? 'https://assets.tcgdex.net/en/swsh/swsh3/136' : undefined, set: { name: 'Ténèbres Embrasées', cardCount: { official: 189 } },
  pricing: lang === 'fr' ? {} : { cardmarket: { updated: '2026-12-12', trend: 120.5, avg7: 110, avg30: 100, low: 90, 'avg30-holo': 150 } } });
const mock = http.createServer((req, res) => {
  res.setHeader('Content-Type', 'application/json');
  if (req.url.startsWith('/fr/cards?name=')) return res.end(JSON.stringify([{ id: 'swsh3-136', localId: '136', name: 'Dracaufeu VMAX' }]));
  if (req.url === '/fr/cards/swsh3-136') return res.end(JSON.stringify(card('fr')));
  if (req.url === '/en/cards/swsh3-136') return res.end(JSON.stringify(card('en')));
  res.statusCode = 404; res.end('{}');
}).listen(0, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'poke-'));
  const env = { ...process.env, PORT: '3917', APP_PASSWORD: 'secret', DATA_FILE: path.join(dir, 'data.json'), TCGDEX_API: `http://127.0.0.1:${mock.address().port}` };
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

    const html = await fetch('http://127.0.0.1:3917/', { headers: auth }); assert.ok((await html.text()).includes('Meilleures annonces'));
    console.log('OK : tous les tests passent');
  } finally { srv.kill(); mock.close(); }
});
