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
const BACKUPS = path.join(path.dirname(DATA), 'backups');
const REFRESH_HOURS = Math.min(+process.env.REFRESH_HOURS || 12, 500); // setInterval déborde au-delà de ~596 h
const DEAL_TTL_DAYS = +process.env.DEAL_TTL_DAYS || 3; // annonce absente des scans depuis N jours = vendue/retirée

// Frais par défaut (modifiables dans la page) : Vinted 5 % + 0,70 € côté acheteur, Cardmarket 5 % côté vendeur.
const DEFAULT_SETTINGS = { buyFeePct: 5, buyFeeFixed: 0.7, shipIn: 3, sellFeePct: 5, shipOut: 2 };

// ---------- stockage ----------
let db = { cards: {}, deals: [], hidden: [], trades: [], settings: { ...DEFAULT_SETTINGS }, lastRefresh: null };
try { db = { ...db, ...JSON.parse(fs.readFileSync(DATA, 'utf8')) }; } catch (e) {
  if (e.code !== 'ENOENT') { console.error('data.json illisible, arrêt pour ne rien écraser :', e.message); process.exit(1); }
}
db.settings = { ...DEFAULT_SETTINGS, ...db.settings };
db.trades ||= [];
function save() {
  const tmp = DATA + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(db, null, 1));
  fs.renameSync(tmp, DATA); // écriture atomique : pas de fichier à moitié écrit en cas de crash
}
// Une copie par jour dans backups/, 30 jours gardés.
function backup() {
  if (!fs.existsSync(DATA)) return;
  fs.mkdirSync(BACKUPS, { recursive: true });
  const f = path.join(BACKUPS, `data-${new Date().toLocaleDateString('sv')}.json`);
  if (!fs.existsSync(f)) fs.copyFileSync(DATA, f);
  for (const old of fs.readdirSync(BACKUPS).filter((n) => /^data-\d{4}-\d\d-\d\d\.json$/.test(n)).sort().slice(0, -30))
    fs.unlinkSync(path.join(BACKUPS, old));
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
  return { ref, trend: g('trend'), avg30: g('avg30'), avg7: g('avg7'), avg1: g('avg1'), low: g('low'), updated: cm.updated || null };
}

// Les cartes FR partagent l'id (et le produit Cardmarket) des EN : la fiche EN donne le nom anglais
// (pour trouver les annonces « Charizard ») et sert de repli pour le prix et l'image.
const enCache = new Map(); // shortcut: cache en mémoire, vidé au redémarrage — suffisant pour une collection perso
async function enCard(id) {
  if (!enCache.has(id)) enCache.set(id, tcg('/en/cards/' + encodeURIComponent(id)).catch(() => null));
  return enCache.get(id);
}
async function fetchCard(id) {
  const fr = await tcg('/fr/cards/' + encodeURIComponent(id));
  const en = await enCard(id);
  return {
    id: fr.id, name: fr.name, nameEn: en?.name || null, localId: fr.localId, rarity: fr.rarity || '',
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
  card.history = card.history.slice(-365);
}
const cote = (c) => c?.refPerso ?? c?.price?.ref ?? null;

let refreshing = false;
async function refreshAll() {
  if (refreshing) return;
  refreshing = true;
  try {
    for (const card of Object.values(db.cards)) {
      try {
        const f = await fetchCard(card.id);
        applyPrice(card, pickPrice(f.cm, card.variant, f.variants));
        card.image = f.image || card.image; card.variants = f.variants || card.variants; card.nameEn = f.nameEn || card.nameEn;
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
const PER_PAGE = 40; // les plus récentes suffisent avec un scan toutes les 5 min, et ça économise le trafic du proxy
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const H = { 'User-Agent': UA, 'Accept-Language': 'fr-FR,fr;q=0.9', 'Accept-Encoding': 'gzip, deflate, br' };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Proxy (résidentiel/ISP) pour Vinted : http://user:pass@hôte:port dans VINTED_PROXY ou le fichier .vinted-proxy (jamais exposé par l'API).
const PROXY_FILE = path.join(__dirname, '.vinted-proxy');
const proxyUrl = () => process.env.VINTED_PROXY || (fs.existsSync(PROXY_FILE) ? fs.readFileSync(PROXY_FILE, 'utf8').trim() : '');
let vintedCookie = null;

// GET sans dépendance : en direct, ou via tunnel CONNECT si un proxy est configuré. Réponse décompressée.
function httpGet(target, headers) {
  const zlib = require('zlib');
  const u = new URL(target), secure = u.protocol === 'https:', mod = secure ? require('https') : http;
  const px = proxyUrl() ? new URL(proxyUrl()) : null;
  return new Promise((ok, ko) => {
    const go = (socket) => {
      const req = mod.request({ host: u.hostname, port: u.port || (secure ? 443 : 80), path: u.pathname + u.search, headers, servername: u.hostname,
        ...(socket ? { createConnection: () => socket, agent: false } : {}), timeout: 30000 }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const raw = Buffer.concat(chunks), enc = res.headers['content-encoding'];
          try {
            const body = enc === 'gzip' ? zlib.gunzipSync(raw) : enc === 'br' ? zlib.brotliDecompressSync(raw) : enc === 'deflate' ? zlib.inflateSync(raw) : raw;
            ok({ status: res.statusCode, headers: res.headers, bytes: raw.length, text: body.toString('utf8') });
          } catch (e) { ko(new Error('réponse illisible : ' + e.message)); }
        });
      });
      req.on('timeout', () => req.destroy(new Error('délai dépassé')));
      req.on('error', ko);
      req.end();
    };
    if (!px) return go(null);
    const auth = px.username ? { 'Proxy-Authorization': 'Basic ' + Buffer.from(decodeURIComponent(px.username) + ':' + decodeURIComponent(px.password)).toString('base64') } : {};
    const port = u.port || (secure ? 443 : 80);
    const c = http.request({ host: px.hostname, port: px.port || 80, method: 'CONNECT', path: `${u.hostname}:${port}`, headers: { Host: `${u.hostname}:${port}`, ...auth }, timeout: 30000 });
    c.on('connect', (res, socket) => res.statusCode === 200 ? go(socket) : (socket.destroy(), ko(new Error(`proxy refusé (HTTP ${res.statusCode}) — identifiants ou crédit épuisé ?`))));
    c.on('timeout', () => c.destroy(new Error('proxy : délai dépassé')));
    c.on('error', (e) => ko(new Error('proxy injoignable : ' + e.message)));
    c.end();
  });
}
// Trafic consommé ce mois (pour suivre le coût d'un proxy facturé au Go).
function countBytes(n) {
  const month = new Date().toLocaleDateString('sv').slice(0, 7);
  const t = db.traffic && db.traffic.month === month ? db.traffic : (db.traffic = { month, bytes: 0 });
  t.bytes += n;
}
// curl-impersonate (connexion TLS/HTTP2 identique à Chrome) : passe Cloudflare là où Node est reconnu. Utilisé s'il est installé.
const CI_DIR = process.env.CURL_IMPERSONATE_DIR || '/opt/curl-impersonate';
function curlBin() {
  try {
    const w = fs.readdirSync(CI_DIR).filter((n) => /^curl_chrome\d+$/.test(n)).sort((a, b) => parseInt(a.slice(11)) - parseInt(b.slice(11)));
    return w.length ? path.join(CI_DIR, w.at(-1)) : null;
  } catch { return null; }
}
function curlGet(bin, target, headers) {
  return new Promise((ok, ko) => {
    const hf = path.join(require('os').tmpdir(), `vinted-h-${process.pid}-${crypto.randomUUID()}`);
    const args = ['-s', '--compressed', '-D', hf, '-w', '\n__SIZE__%{size_download}', '--max-time', '30'];
    if (proxyUrl()) args.push('-x', proxyUrl());
    // Le script curl_chromeNNN envoie déjà les en-têtes de Chrome (User-Agent, sec-ch-ua…) : n'ajouter que la session.
    for (const k of ['Cookie', 'Referer']) if (headers[k]) args.push('-H', `${k}: ${headers[k]}`);
    args.push(target);
    require('child_process').execFile(bin, args, { maxBuffer: 20e6, encoding: 'utf8' }, (err, stdout) => {
      let hdr = '';
      try { hdr = fs.readFileSync(hf, 'utf8'); fs.unlinkSync(hf); } catch {}
      if (err) return ko(new Error('curl-impersonate : ' + err.message.replace(proxyUrl() || '\0', '[proxy]').slice(0, 200)));
      const m = stdout.match(/\n__SIZE__(\d+)$/), text = m ? stdout.slice(0, m.index) : stdout;
      const last = hdr.split(/\r?\n\r?\n/).filter((b) => /^HTTP\//.test(b)).at(-1) || ''; // le dernier bloc (après le CONNECT du proxy)
      const out = {};
      for (const line of last.split(/\r?\n/).slice(1)) {
        const i = line.indexOf(':'); if (i < 1) continue;
        const k = line.slice(0, i).toLowerCase(), v = line.slice(i + 1).trim();
        if (k === 'set-cookie') (out[k] ||= []).push(v); else out[k] = v;
      }
      ok({ status: +(last.match(/^HTTP\/[\d.]+ (\d+)/) || [])[1] || 0, headers: out, bytes: (m ? +m[1] : text.length) + hdr.length, text });
    });
  });
}
const engine = () => { const b = curlBin(); return b ? path.basename(b) : 'node'; };
async function vget(target, headers) {
  const b = curlBin();
  const r = b ? await curlGet(b, target, headers) : await httpGet(target, headers);
  countBytes(r.bytes); return r;
}

// En-têtes d'une vraie navigation Chrome : sans eux, l'anti-robot de Vinted refuse la page d'accueil même depuis une IP résidentielle.
const NAV = { ...H, Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
  'Sec-Ch-Ua': '"Chromium";v="131", "Google Chrome";v="131", "Not_A Brand";v="24"', 'Sec-Ch-Ua-Mobile': '?0', 'Sec-Ch-Ua-Platform': '"macOS"',
  'Sec-Fetch-Dest': 'document', 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Site': 'none', 'Sec-Fetch-User': '?1', 'Upgrade-Insecure-Requests': '1' };
const API_H = { 'Sec-Ch-Ua': NAV['Sec-Ch-Ua'], 'Sec-Ch-Ua-Mobile': '?0', 'Sec-Ch-Ua-Platform': '"macOS"', 'Sec-Fetch-Dest': 'empty', 'Sec-Fetch-Mode': 'cors', 'Sec-Fetch-Site': 'same-origin' };
// Quelle protection a refusé ? (aide à choisir la parade)
const blocker = (r) => /datadome/i.test(JSON.stringify(r.headers) + r.text.slice(0, 3000)) ? 'DataDome'
  : /cloudflare|cf-ray|just a moment/i.test(JSON.stringify(r.headers) + r.text.slice(0, 3000)) ? 'Cloudflare' : 'inconnue';

async function vintedSession() {
  const r = await vget(VINTED + '/', NAV);
  const raw = [].concat(r.headers['set-cookie'] || []);
  vintedCookie = raw.map((c) => c.split(';')[0].trim()).filter(Boolean).join('; ');
  if (!/access_token_web=/.test(vintedCookie))
    throw new Error(`Vinted refuse la session (HTTP ${r.status}, protection ${blocker(r)}) — ${proxyUrl() ? 'même via le proxy' : 'IP du VPS bloquée : configure un proxy'}`);
}
async function vintedSearch(text, priceTo) {
  if (!vintedCookie) await vintedSession();
  const qs = new URLSearchParams({ search_text: text, order: 'newest_first', per_page: String(PER_PAGE), ...(priceTo ? { price_to: String(priceTo), currency: 'EUR' } : {}) });
  for (let i = 0; i < 2; i++) {
    const r = await vget(`${VINTED}/api/v2/catalog/items?${qs}`, { ...H, ...API_H, Accept: 'application/json, text/plain, */*', Referer: VINTED + '/catalog', Cookie: vintedCookie });
    if (r.status === 401 && i === 0) { await vintedSession(); continue; } // session expirée
    if (r.status !== 200) throw new Error(`Vinted HTTP ${r.status} (protection ${blocker(r)})`);
    return JSON.parse(r.text).items || [];
  }
  return [];
}

const norm = (s) => String(s).normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
// Bruit : lots, produits scellés, faux, et cartes gradées (leur prix n'a rien à voir avec la cote d'une carte brute).
const NOISE = /\b(lots?|booster|display|etb|coffret|proxy|fake|custom|classeur|pochette|sleeves?|jumbo|figurine|peluche|replique|reproduction|psa|pca|cgc|bgs|gradee?s?|graded|slab)\b/;
const nameWords = (name) => norm(name || '').replace(/[^a-z0-9 ]/g, ' ').split(/\s+/).filter((w) => w.length > 2);
// Une annonce correspond si : tous les mots du nom FR ou EN, pas de bruit, pas un autre numéro, bonne variante.
function matches(card, title) {
  const t = norm(title);
  if (NOISE.test(t)) return false;
  const okName = [card.name, card.nameEn].some((n) => { const w = nameWords(n); return w.length && w.every((x) => t.includes(x)); });
  if (!okName) return false;
  const n = parseInt(card.localId, 10), nums = [...t.matchAll(/(\d{1,3})\s*\/\s*\d{1,3}/g)].map((m) => +m[1]);
  if (!isNaN(n) && nums.length && !nums.includes(n)) return false;
  return (card.variant === 'reverse') === /\breverse\b/.test(t);
}
function toDeal(card, it) {
  const price = typeof it.price === 'object' ? +it.price?.amount : +it.price;
  const ref = cote(card);
  return { title: String(it.title || '').slice(0, 200), price, site: 'Vinted', cardKey: card.key || card.id,
    url: httpsUrl(it.url) || `${VINTED}/items/${encodeURIComponent(it.id)}`, image: httpsUrl(it.photo?.url),
    location: '', suspect: !!(ref && price < ref * 0.2), note: '' };
}

let scanTimer = null, scanning = false;
async function scanCard(c) {
  const q = (n) => `pokemon ${n.replace(/[☆★]/g, '')}${c.variant === 'reverse' ? ' reverse' : ''}`;
  const names = [...new Set([c.name, c.nameEn].filter(Boolean))];
  const ref = cote(c), priceTo = Math.ceil(Math.max(ref ? ref * 1.5 : 0, c.maxBuy || 0)) || null;
  let all = [], complete = true;
  for (const n of names) {
    const items = await vintedSearch(q(n), priceTo);
    if (items.length >= PER_PAGE) complete = false;
    all = all.concat(items);
    await sleep(3000 + Math.random() * 2000); // rythme humain entre deux recherches
  }
  const deals = [...new Map(all.filter((it) => matches(c, it.title)).map((it) => [String(it.id), toDeal(c, it)])).values()].filter((d) => d.price >= 0);
  const added = mergeDeals(deals);
  // Liste complète (pas tronquée) : une annonce Vinted de cette carte absente des résultats est vendue ou retirée.
  if (complete) {
    const seen = new Set(deals.map((d) => d.url));
    db.deals = db.deals.filter((d) => d.site !== 'Vinted' || d.cardKey !== (c.key || c.id) || seen.has(d.url));
  }
  return added;
}
async function scanVinted() {
  if (scanning) return;
  scanning = true; clearTimeout(scanTimer);
  const favs = Object.values(db.cards).filter((c) => c.fav);
  const st = db.scan = { ...(db.scan || {}), lastRun: new Date().toISOString(), favs: favs.length };
  let added = 0;
  try {
    for (const c of favs) added += await scanCard(c);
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
const money = (v) => { const n = num(v); return n === undefined || (n != null && (n < 0 || n > 1e7)) ? undefined : n; };
const git = (args) => new Promise((ok, ko) => require('child_process').execFile('git', args, { cwd: __dirname, timeout: 60000 },
  (err, stdout, stderr) => err ? ko(new Error((stderr || err.message).trim().slice(0, 500))) : ok(stdout.trim())));
const keyOf = (id, variant) => variant === 'reverse' ? id + '@reverse' : id;
const who = (req) => req.headers['x-forwarded-for'] || req.socket.remoteAddress;
const str = (v, n) => String(v ?? '').slice(0, n);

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
    return send(res, 200, { ...db, refreshing, scanning, proxy: !!proxyUrl(), engine: engine() });

  // Liste surveillée (favoris), aussi utilisable par un scan externe.
  if (req.method === 'GET' && p === '/api/watchlist')
    return send(res, 200, Object.values(db.cards).filter((c) => c.fav).map((c) => ({
      cardKey: c.key || c.id, name: c.name, nameEn: c.nameEn || null, number: c.localId + (c.setTotal ? '/' + c.setTotal : ''), set: c.setName,
      variant: c.variant || 'normal', ref: cote(c), maxBuy: c.maxBuy ?? null,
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

  // Ajout : à la collection (qté +1) ou seulement en surveillance (watch: qté 0, favori).
  if (req.method === 'POST' && p === '/api/cards') {
    const { id, variant = 'normal', watch = false } = await readBody(req);
    if (typeof id !== 'string' || !/^[\w.\-]+$/.test(id)) return send(res, 400, { error: 'id invalide' });
    if (!['normal', 'reverse'].includes(variant)) return send(res, 400, { error: 'variante invalide' });
    const key = keyOf(id, variant);
    const ex = db.cards[key];
    if (ex) { if (watch) ex.fav = true; else ex.qty++; save(); return send(res, 200, ex); }
    const { cm, ...f } = await fetchCard(id);
    const card = { ...f, key, variant, price: null, qty: watch ? 0 : 1, fav: !!watch, paid: null, refPerso: null, maxBuy: null,
      condition: 'NM', added: new Date().toISOString() };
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
    if ('qty' in b) { const q = Math.round(num(b.qty)); if (!(q >= 0 && q <= 999)) return send(res, 400, { error: 'quantité invalide' }); card.qty = q; }
    for (const k of ['paid', 'refPerso', 'maxBuy']) if (k in b) {
      const v = money(b[k]); if (v === undefined) return send(res, 400, { error: k + ' invalide' }); card[k] = v;
    }
    if ('condition' in b) { if (!['M', 'NM', 'EX', 'GD', 'LP', 'PL', 'PO'].includes(b.condition)) return send(res, 400, { error: 'état invalide' }); card.condition = b.condition; }
    save();
    return send(res, 200, card);
  }
  if (m && req.method === 'DELETE') {
    console.log('suppression carte', m[1], 'par', who(req)); // trace dans journalctl : l'appli est ouverte à tous
    delete db.cards[m[1]]; save(); return send(res, 200, { ok: true });
  }

  if (req.method === 'POST' && p === '/api/refresh') { refreshAll(); return send(res, 202, { started: true }); }

  // Réglages des frais pour la marge nette.
  if (req.method === 'PATCH' && p === '/api/settings') {
    const b = await readBody(req);
    for (const k of Object.keys(DEFAULT_SETTINGS)) if (k in b) {
      const v = money(b[k]); if (v == null || v > 1000) return send(res, 400, { error: k + ' invalide' }); db.settings[k] = v;
    }
    save();
    return send(res, 200, db.settings);
  }

  // Achats / ventes : suivi du bénéfice réel.
  if (req.method === 'POST' && p === '/api/trades') {
    const b = await readBody(req);
    const buyPrice = money(b.buyPrice);
    if (!(buyPrice >= 0) || !str(b.label, 1)) return send(res, 400, { error: 'libellé et prix d\'achat obligatoires' });
    const t = { id: crypto.randomUUID(), label: str(b.label, 200), cardKey: db.cards[b.cardKey] ? b.cardKey : null, buyPrice,
      buyDate: str(b.buyDate || new Date().toLocaleDateString('sv'), 10), url: httpsUrl(b.url), sellPrice: null, sellFees: null, sellDate: null, note: str(b.note, 300) };
    db.trades.unshift(t); save();
    return send(res, 200, t);
  }
  const tm = p.match(/^\/api\/trades\/([\w-]+)$/);
  if (tm && req.method === 'PATCH') {
    const t = db.trades.find((x) => x.id === tm[1]);
    if (!t) return send(res, 404, { error: 'transaction inconnue' });
    const b = await readBody(req);
    for (const k of ['buyPrice', 'sellPrice', 'sellFees']) if (k in b) {
      const v = money(b[k]); if (v === undefined) return send(res, 400, { error: k + ' invalide' }); t[k] = v;
    }
    for (const k of ['buyDate', 'sellDate']) if (k in b) t[k] = b[k] ? str(b[k], 10) : null;
    for (const k of ['label', 'note']) if (k in b) t[k] = str(b[k], k === 'label' ? 200 : 300);
    save();
    return send(res, 200, t);
  }
  if (tm && req.method === 'DELETE') {
    console.log('suppression transaction', tm[1], 'par', who(req));
    db.trades = db.trades.filter((x) => x.id !== tm[1]); save(); return send(res, 200, { ok: true });
  }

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

  // Résultats de scan externes (Leboncoin à la main, etc.) : fusionnés avec les annonces déjà connues (par URL).
  if (req.method === 'POST' && p === '/api/deals') {
    const b = await readBody(req);
    if (!Array.isArray(b.deals)) return send(res, 400, { error: 'deals doit être une liste' });
    const clean = [];
    for (const d of b.deals.slice(0, 1000)) {
      const price = num(d.price), u = httpsUrl(d.url);
      if (typeof d.title !== 'string' || !(price >= 0) || !u)
        return send(res, 400, { error: 'annonce invalide : ' + JSON.stringify(d).slice(0, 120) });
      const cardKey = d.cardKey ?? d.cardId, c = typeof cardKey === 'string' ? db.cards[cardKey] : null;
      clean.push({ title: d.title.slice(0, 200), price, url: u, site: str(d.site, 30), cardKey: c ? cardKey : null,
        image: httpsUrl(d.image), location: str(d.location, 80), note: str(d.note, 300), suspect: !!(cote(c) && price < cote(c) * 0.2) });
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
  const stale = Object.values(db.cards).some((c) => (c.price && c.price.ref == null) || c.nameEn === undefined); // données d'une version précédente
  const due = stale || !db.lastRefresh || Date.now() - Date.parse(db.lastRefresh) > REFRESH_HOURS * 36e5;
  if (due) setTimeout(refreshAll, 5000);
  setInterval(refreshAll, REFRESH_HOURS * 36e5);
  if (process.env.SCAN !== 'off') scanTimer = setTimeout(scanVinted, 15000);
  backup(); setInterval(backup, 36e5);
}

module.exports = { pickPrice, applyPrice, mergeDeals, matches, _db: () => db };
