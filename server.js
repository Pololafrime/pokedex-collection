// Collection Pokémon — serveur sans dépendance (Node 18+).
// Prix : API TCGdex (Cardmarket, EUR). Données : data.json à côté de ce fichier.
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = +process.env.PORT || 3000;
const HOST = process.env.HOST || '127.0.0.1';
const PW_FILE = path.join(__dirname, '.password');
const PASSWORD = process.env.APP_PASSWORD || (fs.existsSync(PW_FILE) ? fs.readFileSync(PW_FILE, 'utf8').trim() : '');
const API = process.env.TCGDEX_API || 'https://api.tcgdex.net/v2';
const DATA = process.env.DATA_FILE || path.join(__dirname, 'data.json');
const REFRESH_HOURS = Math.min(+process.env.REFRESH_HOURS || 12, 500); // setInterval déborde au-delà de ~596 h
const DEAL_TTL_DAYS = +process.env.DEAL_TTL_DAYS || 3; // annonce absente des scans depuis N jours = vendue/retirée

// ---------- stockage ----------
let db = { cards: {}, deals: [], hidden: [], lastRefresh: null };
try { db = { ...db, ...JSON.parse(fs.readFileSync(DATA, 'utf8')) }; } catch (e) {
  if (e.code !== 'ENOENT') { console.error('data.json illisible, arrêt pour ne rien écraser :', e.message); process.exit(1); }
}
function save() {
  const tmp = DATA + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(db, null, 1));
  fs.renameSync(tmp, DATA); // écriture atomique : pas de fichier à moitié écrit en cas de crash
}

// ---------- prix ----------
const tcg = async (p) => {
  const r = await fetch(API + p, { headers: { 'User-Agent': 'pokedex-collection' } });
  if (!r.ok) throw new Error(`TCGdex ${r.status} sur ${p}`);
  return r.json();
};

// Cardmarket : champs sans suffixe = version non brillante, suffixe "-holo" = version brillante.
// Reverse → "-holo". Carte qui n'existe qu'en holo (ex. Gold Star : pas de normale, pas de reverse) → "-holo" aussi,
// sinon on lirait le prix de ventes parasites. Prix de référence = moyenne des ventes 30 j.
function pickPrice(cm, variant = 'normal', variants = null) {
  if (!cm) return null;
  const holoOnly = variants && variants.normal === false && variants.reverse === false;
  const s = variant === 'reverse' || holoOnly ? '-holo' : '';
  const g = (k) => cm[k + s] ?? null;
  const ref = g('avg30') ?? g('trend') ?? g('avg');
  if (ref == null) return null;
  return { ref, trend: g('trend'), avg30: g('avg30'), avg7: g('avg7'), low: g('low'), updated: cm.updated || null };
}

// Les cartes FR partagent l'id (et le produit Cardmarket) des EN : repli sur /en si le FR n'a pas de prix ou d'image.
const enCache = new Map(); // shortcut: cache en mémoire, vidé au redémarrage — suffisant pour une collection perso
async function enCard(id) {
  if (!enCache.has(id)) enCache.set(id, tcg('/en/cards/' + encodeURIComponent(id)).catch(() => null));
  return enCache.get(id);
}
async function fetchCard(id) {
  const fr = await tcg('/fr/cards/' + encodeURIComponent(id));
  const en = !fr.pricing?.cardmarket || !fr.image ? await enCard(id) : null;
  return {
    id: fr.id, name: fr.name, localId: fr.localId, rarity: fr.rarity || '',
    image: fr.image || en?.image || null, setName: fr.set?.name || '', setTotal: fr.set?.cardCount?.official || null,
    variants: fr.variants || en?.variants || null, cm: fr.pricing?.cardmarket || en?.pricing?.cardmarket || null,
  };
}

function applyPrice(card, price) {
  card.price = price;
  if (!price) return;
  const day = new Date().toLocaleDateString('sv'); // AAAA-MM-JJ local
  card.history = (card.history || []).filter((h) => h[0] !== day);
  card.history.push([day, price.ref]);
  card.history = card.history.slice(-180);
}

let refreshing = false;
async function refreshAll() {
  if (refreshing) return;
  refreshing = true;
  try {
    for (const card of Object.values(db.cards)) {
      try {
        const f = await fetchCard(card.id);
        applyPrice(card, pickPrice(f.cm, card.variant, f.variants));
        card.image = f.image || card.image; card.variants = f.variants || card.variants;
      } catch (e) { console.warn('prix', card.key || card.id, e.message); }
      await new Promise((r) => setTimeout(r, 300)); // reste poli avec l'API gratuite
    }
    db.lastRefresh = new Date().toISOString();
    save();
  } finally { refreshing = false; }
}

// ---------- annonces ----------
const httpsUrl = (u) => typeof u === 'string' && /^https:\/\//.test(u) ? u.slice(0, 600) : null;
function mergeDeals(list, now = Date.now()) {
  const byUrl = new Map(db.deals.map((d) => [d.url, d]));
  let added = 0;
  for (const d of list) {
    if (db.hidden.includes(d.url)) continue;
    const old = byUrl.get(d.url);
    if (old) {
      if (d.price < old.price) old.prevPrice = old.price; // baisse de prix
      Object.assign(old, { ...d, firstSeen: old.firstSeen, prevPrice: old.prevPrice, lastSeen: new Date(now).toISOString() });
    } else {
      byUrl.set(d.url, { ...d, firstSeen: new Date(now).toISOString(), lastSeen: new Date(now).toISOString() });
      added++;
    }
  }
  const limit = now - DEAL_TTL_DAYS * 864e5;
  db.deals = [...byUrl.values()].filter((d) => Date.parse(d.lastSeen) >= limit).slice(-1000);
  return added;
}

// ---------- scan Vinted automatique (API interne du site, comme son propre front) ----------
const VINTED = process.env.VINTED_URL || 'https://www.vinted.fr';
const SCAN_MINUTES = Math.max(+process.env.SCAN_MINUTES || 5, 2);
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const H = { 'User-Agent': UA, 'Accept-Language': 'fr-FR,fr;q=0.9' };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let vintedCookie = null;

async function vintedSession() {
  const r = await fetch(VINTED + '/', { headers: H });
  const raw = r.headers.getSetCookie?.() ?? (r.headers.get('set-cookie') || '').split(/,(?=\s*[\w.-]+=)/);
  vintedCookie = raw.map((c) => c.split(';')[0].trim()).filter(Boolean).join('; ');
  if (!/access_token_web=/.test(vintedCookie)) throw new Error(`Vinted refuse la session (HTTP ${r.status}) — IP du VPS probablement bloquée`);
}
async function vintedSearch(text, priceTo) {
  if (!vintedCookie) await vintedSession();
  const qs = new URLSearchParams({ search_text: text, order: 'newest_first', per_page: '96', ...(priceTo ? { price_to: String(priceTo), currency: 'EUR' } : {}) });
  for (let i = 0; i < 2; i++) {
    const r = await fetch(`${VINTED}/api/v2/catalog/items?${qs}`, { headers: { ...H, Accept: 'application/json', Cookie: vintedCookie } });
    if (r.status === 401 && i === 0) { await vintedSession(); continue; } // session expirée
    if (!r.ok) throw new Error(`Vinted HTTP ${r.status}`);
    return (await r.json()).items || [];
  }
  return [];
}

const norm = (s) => String(s).normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
const NOISE = /\b(lots?|booster|display|etb|coffret|proxy|fake|custom|classeur|pochette|sleeves?|jumbo|figurine|peluche|replique|reproduction)\b/;
// Une annonce correspond à la carte si : tous les mots du nom, pas de bruit, pas un autre numéro, bonne variante.
function matches(card, title) {
  const t = norm(title);
  if (NOISE.test(t)) return false;
  const words = norm(card.name).replace(/[^a-z0-9 ]/g, ' ').split(/\s+/).filter((w) => w.length > 2);
  if (!words.length || !words.every((w) => t.includes(w))) return false;
  const n = parseInt(card.localId, 10), nums = [...t.matchAll(/(\d{1,3})\s*\/\s*\d{1,3}/g)].map((m) => +m[1]);
  if (!isNaN(n) && nums.length && !nums.includes(n)) return false;
  return (card.variant === 'reverse') === /\breverse\b/.test(t);
}
function toDeal(card, it) {
  const price = typeof it.price === 'object' ? +it.price?.amount : +it.price;
  const ref = card.price?.ref;
  return { title: String(it.title || '').slice(0, 200), price, site: 'Vinted', cardKey: card.key || card.id,
    url: httpsUrl(it.url) || `${VINTED}/items/${encodeURIComponent(it.id)}`, image: httpsUrl(it.photo?.url),
    location: '', note: ref && price < ref * 0.2 ? 'prix suspect (contrefaçon ou autre carte ?)' : '' };
}

let scanTimer = null, scanning = false;
async function scanVinted() {
  if (scanning) return;
  scanning = true; clearTimeout(scanTimer);
  const favs = Object.values(db.cards).filter((c) => c.fav);
  const st = db.scan = { ...(db.scan || {}), lastRun: new Date().toISOString(), favs: favs.length };
  let added = 0;
  try {
    for (const c of favs) {
      const q = `pokemon ${c.name.replace(/[☆★]/g, '')}${c.variant === 'reverse' ? ' reverse' : ''}`;
      const items = await vintedSearch(q, c.price?.ref ? Math.ceil(c.price.ref * 1.5) : null);
      added += mergeDeals(items.filter((it) => matches(c, it.title)).map((it) => toDeal(c, it)).filter((d) => d.price >= 0));
      await sleep(3000 + Math.random() * 2000); // rythme humain entre deux recherches
    }
    Object.assign(st, { ok: true, error: null, backoff: 1, added });
    db.dealsScannedAt = st.lastRun;
  } catch (e) {
    vintedCookie = null;
    Object.assign(st, { ok: false, error: e.message, backoff: Math.min((st.backoff || 1) * 2, 12) }); // ralentit si bloqué
    console.warn('scan Vinted', e.message);
  }
  const wait = SCAN_MINUTES * st.backoff * 6e4 * (0.8 + Math.random() * 0.4);
  st.nextRun = new Date(Date.now() + wait).toISOString();
  save();
  scanning = false;
  scanTimer = setTimeout(scanVinted, wait);
}

// ---------- HTTP ----------
const send = (res, code, body, type = 'application/json; charset=utf-8') => {
  res.writeHead(code, { 'Content-Type': type, 'X-Content-Type-Options': 'nosniff' });
  res.end(type.startsWith('application/json') ? JSON.stringify(body) : body);
};
const readBody = (req) => new Promise((ok, ko) => {
  let s = '';
  req.on('data', (c) => { s += c; if (s.length > 2e6) { ko(new Error('trop gros')); req.destroy(); } });
  req.on('end', () => { try { ok(s ? JSON.parse(s) : {}); } catch { ko(new Error('JSON invalide')); } });
});
const authOk = (req) => {
  if (!PASSWORD) return true; // pas de mot de passe défini = appli ouverte (choix assumé)
  const [, b64] = (req.headers.authorization || '').split(' ');
  const pass = Buffer.from(b64 || '', 'base64').toString().split(':').slice(1).join(':');
  const a = crypto.createHash('sha256').update(pass).digest();
  const b = crypto.createHash('sha256').update(PASSWORD).digest();
  return crypto.timingSafeEqual(a, b);
};
const num = (v) => (v === '' || v == null ? null : Number.isFinite(+v) ? +v : undefined);
const git = (args) => new Promise((ok, ko) => require('child_process').execFile('git', args, { cwd: __dirname, timeout: 60000 },
  (err, stdout, stderr) => err ? ko(new Error((stderr || err.message).trim().slice(0, 500))) : ok(stdout.trim())));
const keyOf =(id, variant) => variant === 'reverse' ? id + '@reverse' : id;

const INDEX = path.join(__dirname, 'public', 'index.html');

// Icônes servies sans mot de passe : l'iPhone et Android les récupèrent sans identifiants pour les raccourcis.
const STATIC = { '/icon.svg': 'image/svg+xml', '/icon-180.png': 'image/png', '/icon-192.png': 'image/png', '/icon-512.png': 'image/png',
  '/manifest.webmanifest': 'application/manifest+json', '/favicon.ico': 'image/png', '/apple-touch-icon.png': 'image/png' };
const STATIC_FILE = { '/favicon.ico': '/icon-192.png', '/apple-touch-icon.png': '/icon-180.png' };

async function handle(req, res) {
  const sp = req.url.split('?')[0];
  if (req.method === 'GET' && STATIC[sp]) {
    res.writeHead(200, { 'Content-Type': STATIC[sp], 'Cache-Control': 'public, max-age=86400' });
    return res.end(fs.readFileSync(path.join(__dirname, 'public', STATIC_FILE[sp] || sp)));
  }
  if (!authOk(req)) {
    res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="Collection Pokemon"' });
    return res.end('Mot de passe requis');
  }
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;

  if (req.method === 'GET' && (p === '/' || p === '/index.html'))
    return send(res, 200, fs.readFileSync(INDEX), 'text/html; charset=utf-8');

  if (req.method === 'GET' && p === '/api/state')
    return send(res, 200, { ...db, refreshing, scanning });

  // Liste à scanner (favoris) : utilisée par le scan planifié de Claude.
  if (req.method === 'GET' && p === '/api/watchlist')
    return send(res, 200, Object.values(db.cards).filter((c) => c.fav).map((c) => ({
      cardKey: c.key || c.id, name: c.name, number: c.localId + (c.setTotal ? '/' + c.setTotal : ''), set: c.setName,
      variant: c.variant || 'normal', ref: c.price?.ref ?? null,
      query: `pokemon ${c.name} ${c.localId}${c.setTotal ? '/' + c.setTotal : ''}${c.variant === 'reverse' ? ' reverse' : ''}`,
    })));

  if (req.method === 'GET' && p === '/api/search') {
    const q = (url.searchParams.get('q') || '').trim();
    if (q.length < 2) return send(res, 200, []);
    const list = await tcg('/fr/cards?name=' + encodeURIComponent(q) + '&pagination:itemsPerPage=40');
    const out = list.map((c) => ({ id: c.id, name: c.name, localId: c.localId, image: c.image || null }));
    const missing = out.filter((c) => !c.image);
    for (let i = 0; i < missing.length; i += 8) // par lots de 8 pour rester poli avec l'API
      await Promise.all(missing.slice(i, i + 8).map(async (c) => { c.image = (await enCard(c.id))?.image || null; }));
    return send(res, 200, out);
  }

  if (req.method === 'POST' && p === '/api/cards') {
    const { id, variant = 'normal' } = await readBody(req);
    if (typeof id !== 'string' || !/^[\w.\-]+$/.test(id)) return send(res, 400, { error: 'id invalide' });
    if (!['normal', 'reverse'].includes(variant)) return send(res, 400, { error: 'variante invalide' });
    const key = keyOf(id, variant);
    if (db.cards[key]) { db.cards[key].qty++; save(); return send(res, 200, db.cards[key]); }
    const { cm, ...f } = await fetchCard(id);
    const card = { ...f, key, variant, price: null, qty: 1, fav: false, paid: null, condition: 'NM', added: new Date().toISOString() };
    applyPrice(card, pickPrice(cm, variant, f.variants));
    db.cards[key] = card; save();
    return send(res, 200, card);
  }

  const m = p.match(/^\/api\/cards\/([\w.\-@]+)$/);
  if (m && req.method === 'PATCH') {
    const card = db.cards[m[1]];
    if (!card) return send(res, 404, { error: 'carte inconnue' });
    const b = await readBody(req);
    if ('fav' in b) card.fav = !!b.fav;
    if ('qty' in b) { const q = Math.round(num(b.qty)); if (!(q >= 1 && q <= 999)) return send(res, 400, { error: 'quantité invalide' }); card.qty = q; }
    if ('paid' in b) { const v = num(b.paid); if (v === undefined || v < 0) return send(res, 400, { error: 'prix payé invalide' }); card.paid = v; }
    if ('condition' in b) { if (!['M', 'NM', 'EX', 'GD', 'LP', 'PL', 'PO'].includes(b.condition)) return send(res, 400, { error: 'état invalide' }); card.condition = b.condition; }
    save();
    return send(res, 200, card);
  }
  if (m && req.method === 'DELETE') { delete db.cards[m[1]]; save(); return send(res, 200, { ok: true }); }

  if (req.method === 'POST' && p === '/api/refresh') { refreshAll(); return send(res, 202, { started: true }); }

  // Mise à jour : git pull du dépôt cloné, puis arrêt — systemd (Restart=always) relance la nouvelle version.
  if (req.method === 'GET' && p === '/api/version')
    return send(res, 200, { version: await git(['log', '-1', '--format=%h · %cd', '--date=format:%d/%m %H:%M']).catch(() => 'hors git') });
  if (req.method === 'POST' && p === '/api/update') {
    try {
      const out = await git(['pull', '--ff-only']);
      send(res, 200, { ok: true, output: out, restarting: !/Already up to date|Déjà à jour/i.test(out) });
      if (!/Already up to date|Déjà à jour/i.test(out)) setTimeout(() => process.exit(0), 500);
    } catch (e) { send(res, 500, { error: 'git pull a échoué : ' + e.message }); }
    return;
  }

  // Résultats de scan Leboncoin/Vinted : fusionnés avec les annonces déjà connues (par URL).
  if (req.method === 'POST' && p === '/api/deals') {
    const b = await readBody(req);
    if (!Array.isArray(b.deals)) return send(res, 400, { error: 'deals doit être une liste' });
    const clean = [];
    for (const d of b.deals.slice(0, 1000)) {
      const price = num(d.price), u = httpsUrl(d.url);
      if (typeof d.title !== 'string' || !(price >= 0) || !u)
        return send(res, 400, { error: 'annonce invalide : ' + JSON.stringify(d).slice(0, 120) });
      const cardKey = d.cardKey ?? d.cardId;
      clean.push({ title: d.title.slice(0, 200), price, url: u, site: String(d.site || '').slice(0, 30),
        cardKey: typeof cardKey === 'string' && db.cards[cardKey] ? cardKey : null,
        image: httpsUrl(d.image), location: String(d.location || '').slice(0, 80), note: String(d.note || '').slice(0, 300) });
    }
    const added = mergeDeals(clean);
    db.dealsScannedAt = new Date().toISOString();
    save();
    return send(res, 200, { count: db.deals.length, added });
  }

  if (req.method === 'POST' && p === '/api/scan') { scanVinted(); return send(res, 202, { started: true }); }

  if (req.method === 'POST' && p === '/api/deals/hide') {
    const u = httpsUrl((await readBody(req)).url);
    if (!u) return send(res, 400, { error: 'url invalide' });
    db.hidden = [...db.hidden.filter((x) => x !== u), u].slice(-2000);
    db.deals = db.deals.filter((d) => d.url !== u);
    save();
    return send(res, 200, { ok: true });
  }

  send(res, 404, { error: 'introuvable' });
}

if (require.main === module) {
  if (!PASSWORD) console.warn('Aucun mot de passe : appli accessible à tous (APP_PASSWORD ou .password pour en remettre un).');
  http.createServer((req, res) => handle(req, res).catch((e) => { console.error(e); send(res, 502, { error: e.message }); }))
    .listen(PORT, HOST, () => console.log(`Collection Pokémon sur http://${HOST}:${PORT}`));
  const stale = Object.values(db.cards).some((c) => c.price && c.price.ref == null); // données d'avant la v2 des prix
  const due = stale || !db.lastRefresh || Date.now() - Date.parse(db.lastRefresh) > REFRESH_HOURS * 36e5;
  if (due) setTimeout(refreshAll, 5000);
  setInterval(refreshAll, REFRESH_HOURS * 36e5);
  if (process.env.SCAN !== 'off') scanTimer = setTimeout(scanVinted, 15000);
}

module.exports = { pickPrice, applyPrice, mergeDeals, matches, _db: () => db };
