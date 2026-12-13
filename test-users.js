// Auto-test des comptes : node test-users.js — un admin, un invité avec sa propre collection.
const assert = require('assert');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFileSync } = require('child_process');

const card = { id: 'base1-4', localId: '4', name: 'Dracaufeu', set: { id: 'base1', name: 'Set de Base', cardCount: { official: 102 } }, variants: { normal: true }, pricing: { cardmarket: { avg30: 300 } } };
const mock = http.createServer((req, res) => {
  res.setHeader('Content-Type', 'application/json');
  if (/^\/(fr|en)\/cards\/base1-4$/.test(req.url)) return res.end(JSON.stringify(card));
  if (req.url === '/fr/sets/base1') return res.end(JSON.stringify({ id: 'base1', abbreviation: { official: 'BAS' } }));
  if (req.url === '/sets/BS/FR/4.jpg?class=hd') { res.setHeader('Content-Type', 'image/jpeg'); return res.end(); }
  res.statusCode = 404; res.end('{}');
}).listen(0, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'poke-u-'));
  const USERS_FILE = path.join(dir, '.users.json');
  const add = (n, pw, admin) => execFileSync(process.execPath, [path.join(__dirname, 'user.js'), 'add', n, ...(admin ? ['--admin'] : [])], { input: pw, env: { ...process.env, USERS_FILE } });
  add('Sylvain', 'motdepasse1'); add('frere', 'motdepasse2');
  const U = JSON.parse(fs.readFileSync(USERS_FILE, 'utf8'));
  assert.ok(U.sylvain.admin && !U.frere.admin, 'premier compte = admin, nom en minuscules');
  add('sylvain', 'nouveau123'); assert.ok(JSON.parse(fs.readFileSync(USERS_FILE, 'utf8')).sylvain.admin, 'changer le mot de passe garde admin');

  const env = { ...process.env, PORT: '3918', USERS_FILE, DATA_FILE: path.join(dir, 'data.json'), TCGDEX_API: `http://127.0.0.1:${mock.address().port}`, SCAN: 'off', PCDX_URL: `http://127.0.0.1:${mock.address().port}` };
  const srv = spawn(process.execPath, [path.join(__dirname, 'server.js')], { env, stdio: 'inherit' });
  await new Promise((r) => setTimeout(r, 600));
  const B = 'http://127.0.0.1:3918';
  const login = async (name, password) => { const r = await fetch(B + '/api/login', { method: 'POST', body: JSON.stringify({ name, password }) }); return r.ok ? r.headers.get('set-cookie').split(';')[0] : r.status; };
  const call = async (ck, p, body, method = body ? 'POST' : 'GET') => { const r = await fetch(B + p, { method, headers: { Cookie: ck }, body: body && JSON.stringify(body) }); return [r.status, await r.json().catch(() => null)]; };
  try {
    assert.strictEqual((await fetch(B + '/api/state')).status, 401, 'API sans connexion refusée');
    const home = await fetch(B + '/', { redirect: 'manual' }); assert.strictEqual(home.status, 302); assert.strictEqual(home.headers.get('location'), '/login');
    assert.strictEqual((await fetch(B + '/login')).status, 200);
    assert.strictEqual((await fetch(B + '/icon.svg')).status, 200, 'icônes toujours publiques');
    assert.strictEqual(await login('sylvain', 'motdepasse1'), 401, 'ancien mot de passe refusé');
    assert.strictEqual(await login('frere', 'faux'), 401);
    assert.strictEqual((await call('sid=abc.def', '/api/state'))[0], 401, 'cookie forgé refusé');
    const adm = await login('Sylvain', 'nouveau123'), fr = await login('frere', 'motdepasse2');

    let [s, b] = await call(adm, '/api/state'); assert.ok(b.me.admin && b.me.name === 'sylvain' && !b.users);
    [s] = await call(adm, '/api/cards', { id: 'base1-4' }); assert.strictEqual(s, 200);
    [s, b] = await call(fr, '/api/state'); assert.ok(!b.me.admin); assert.deepStrictEqual(b.cards, {}, 'le frère ne voit pas la collection de Sylvain');
    [s, b] = await call(fr, '/api/cards', { id: 'base1-4' }); assert.strictEqual(b.price.ref, 300); assert.ok(b.image.endsWith('/sets/BS/FR/4.jpg?class=hd'), 'image Pokécardex en repli : ' + b.image);
    [s, b] = await call(fr, '/api/cards/base1-4', { qty: 3 }, 'PATCH'); assert.strictEqual(b.qty, 3);
    [s, b] = await call(fr, '/api/binders', { name: 'Mon classeur' }); assert.strictEqual(s, 200);
    [s, b] = await call(adm, '/api/state'); assert.strictEqual(b.cards['base1-4'].qty, 1, 'collection de Sylvain intacte'); assert.strictEqual(b.binders.length, 0);
    [s, b] = await call(fr, '/api/state'); assert.strictEqual(b.cards['base1-4'].qty, 3); assert.strictEqual(b.binders.length, 1); assert.deepStrictEqual(b.deals, []);
    for (const [p, body] of [['/api/scan', {}], ['/api/settings', {}], ['/api/trades', {}], ['/api/update', {}], ['/api/watchlist']])
      assert.strictEqual((await call(fr, p, body, body ? (p === '/api/settings' ? 'PATCH' : 'POST') : 'GET'))[0], 403, 'réservé à l\'admin : ' + p);
    [s] = await call(fr, '/api/cards/base1-4', null, 'DELETE'); assert.strictEqual(s, 200);
    [s, b] = await call(adm, '/api/state'); assert.ok(b.cards['base1-4'], 'suppression du frère sans effet sur Sylvain');
    const d = JSON.parse(fs.readFileSync(env.DATA_FILE, 'utf8')); assert.ok(d.users.frere.binders.length === 1);
    // gestion des comptes depuis le site
    [s, b] = await call(adm, '/api/users', { name: 'cousin', password: 'abcdef12' }); assert.ok(s === 200 && !b.admin && !b.first);
    assert.ok(await login('cousin', 'abcdef12') !== 401, 'compte créé depuis le site utilisable');
    assert.strictEqual((await call(fr, '/api/users', { name: 'pirate', password: 'abcdef12' }))[0], 403, 'un invité ne crée pas de compte');
    assert.strictEqual((await call(adm, '/api/users/sylvain', null, 'DELETE'))[0], 400, "l'admin ne se supprime pas");
    [s] = await call(adm, '/api/users/cousin', null, 'DELETE'); assert.strictEqual(await login('cousin', 'abcdef12'), 401);
    console.log('OK : comptes, sessions, collections séparées, routes réservées');
  } finally { srv.kill(); }
  // Premier compte créé depuis le site (aucun compte) : devient admin et reste connecté.
  const U2 = path.join(dir, 'vide.json');
  const srv2 = spawn(process.execPath, [path.join(__dirname, 'server.js')], { env: { ...env, USERS_FILE: U2, PORT: '3919', DATA_FILE: path.join(dir, 'd2.json') }, stdio: 'inherit' });
  await new Promise((r) => setTimeout(r, 600));
  try {
    const B2 = 'http://127.0.0.1:3919';
    assert.strictEqual((await fetch(B2 + '/api/state')).status, 200, 'sans compte : site ouvert');
    const r = await fetch(B2 + '/api/users', { method: 'POST', body: JSON.stringify({ name: 'Sylvain', password: 'secret12' }) });
    const j = await r.json(); assert.ok(j.first && j.admin);
    const ck = r.headers.get('set-cookie').split(';')[0];
    assert.strictEqual((await fetch(B2 + '/api/state')).status, 401, 'ensuite, connexion obligatoire');
    assert.ok((await (await fetch(B2 + '/api/state', { headers: { Cookie: ck } })).json()).me.admin, 'le créateur reste connecté en admin');
    console.log('OK : premier compte créé depuis le site');
  } finally { srv2.kill(); mock.close(); }
});
