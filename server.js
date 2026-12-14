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
// Comptes (créés avec « node user.js add <nom> ») : s'il y en a, chacun se connecte et a sa propre collection.
const USERS_FILE = process.env.USERS_FILE || path.join(__dirname, '.users.json');
const API = process.env.TCGDEX_API || 'https://api.tcgdex.net/v2';
const DATA = process.env.DATA_FILE || path.join(__dirname, 'data.json');
const BACKUPS = path.join(path.dirname(DATA), 'backups');
const REFRESH_HOURS = Math.min(+process.env.REFRESH_HOURS || 12, 500); // setInterval déborde au-delà de ~596 h
const DEAL_TTL_DAYS = +process.env.DEAL_TTL_DAYS || 3; // annonce absente des scans depuis N jours = vendue/retirée

// Frais par défaut (modifiables dans la page) : Vinted 5 % + 0,70 € côté acheteur, Cardmarket 5 % côté vendeur.
const DEFAULT_SETTINGS = { buyFeePct: 5, buyFeeFixed: 0.7, shipIn: 3, sellFeePct: 5, shipOut: 2, scanMinutes: Math.max(+process.env.SCAN_MINUTES || 15, 2), feedOn: false, feedMinutes: 3, quietOn: true, quietStart: 1, quietEnd: 7 };

// ---------- stockage ----------
let db = { cards: {}, deals: [], hidden: [], trades: [], binders: [], settings: { ...DEFAULT_SETTINGS }, lastRefresh: null };
try { db = { ...db, ...JSON.parse(fs.readFileSync(DATA, 'utf8')) }; } catch (e) {
  if (e.code !== 'ENOENT') { console.error('data.json illisible, arrêt pour ne rien écraser :', e.message); process.exit(1); }
}
db.settings = { ...DEFAULT_SETTINGS, ...db.settings };
db.trades ||= [];
db.binders ||= [];
db.users ||= {}; // collections des comptes non administrateurs : { nom: { cards, binders } }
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
  const g = (s, k) => cm[k + s] || null; // 0 = pas de donnée
  const build = (s) => {
    const ref = g(s, 'avg30') ?? g(s, 'trend') ?? g(s, 'avg');
    return ref == null ? null : { ref, trend: g(s, 'trend'), avg30: g(s, 'avg30'), avg7: g(s, 'avg7'), avg1: g(s, 'avg1'), low: g(s, 'low'), updated: cm.updated || null };
  };
  if (variant === 'reverse') return build('-holo'); // jamais de prix reverse inventé
  // Holo seule : la cote est sur « -holo » pour les cartes FR/EN (Gold Star…), sur les champs de base pour les japonaises.
  return holoOnly ? build('-holo') ?? build('') : build('');
}

// Les cartes FR partagent l'id (et le produit Cardmarket) des EN : la fiche EN donne le nom anglais
// (pour trouver les annonces « Charizard ») et sert de repli pour le prix et l'image.
const enCache = new Map(); // shortcut: cache en mémoire, vidé au redémarrage — suffisant pour une collection perso
async function enCard(id) {
  if (!enCache.has(id)) enCache.set(id, tcg('/en/cards/' + encodeURIComponent(id)).catch(() => null));
  return enCache.get(id);
}
// Nom de base d'un Pokémon (FR ou EN) depuis son numéro de Pokédex : le plus court des noms de ses cartes (« Dracaufeu »).
const dexNames = new Map();
async function dexName(lang, dex) {
  const k = lang + dex;
  if (!dexNames.has(k)) dexNames.set(k, tcg(`/${lang}/cards?dexId=eq:${dex}&pagination:itemsPerPage=20`)
    .then((l) => l.map((c) => c.name).sort((a, b) => a.length - b.length)[0] || null).catch(() => null));
  return dexNames.get(k);
}
async function fetchCardJa(id) {
  const ja = await tcg('/ja/cards/' + encodeURIComponent(id));
  const dex = (ja.dexId || [])[0], suffix = (String(ja.name).match(/(ex|EX|GX|VMAX|VSTAR|V|BREAK)$/) || [''])[0];
  const [fr, en] = dex ? await Promise.all([dexName('fr', dex), dexName('en', dex)]) : [null, null];
  return { id: ja.id, lang: 'ja', name: fr ? `${fr}${suffix ? ' ' + suffix : ''}` : ja.name, nameJa: ja.name, nameEn: en ? `${en}${suffix ? ' ' + suffix : ''}` : null,
    localId: ja.localId, rarity: ja.rarity || '', image: (await liveImage(ja.image)) || await pokecardexImage(ja.set?.id, ja.localId, null, 'ja'), setName: ja.set?.name || '', setTotal: ja.set?.cardCount?.official || null,
    variants: ja.variants || null, cm: ja.pricing?.cardmarket || null };
}
async function fetchCard(id, lang = 'fr') {
  if (lang === 'ja') return fetchCardJa(id);
  const fr = await tcg('/fr/cards/' + encodeURIComponent(id));
  const en = await enCard(id);
  return {
    id: fr.id, name: fr.name, nameEn: en?.name || null, localId: fr.localId, rarity: fr.rarity || '',
    image: (await liveImage(fr.image)) || (await liveImage(en?.image)) || await pokecardexImage(fr.set?.id, fr.localId, fr.set?.name), setName: fr.set?.name || '', setTotal: fr.set?.cardCount?.official || null,
    variants: fr.variants || en?.variants || null, cm: fr.pricing?.cardmarket || en?.pricing?.cardmarket || null,
  };
}

// TCGdex donne parfois une URL d'image dont le fichier n'existe pas : on vérifie avant de la garder.
const headOk = (u) => fetch(u, { method: 'HEAD', headers: { 'User-Agent': UA } }).then((r) => r.ok && /image/.test(r.headers.get('content-type') || '')).catch(() => false);
const liveImage = async (base) => (base && (process.env.IMAGE_CHECK === 'off' || (await headOk(base + '/low.webp'))) ? base : null);
// Repli quand TCGdex n'a aucune image : scans FR de Pokécardex, rangés par sigle officiel d'extension (EVO, MEW…) et numéro.
// Pokécardex a ses propres sigles (Légendes Brillantes = SLE, pas SLG), relevés sur sa page des séries (son site bloque les serveurs).
// shortcut: liste figée dans pcdx-sets.json, à compléter si une nouvelle extension manque d'images.
const PCDX_SETS = new Map(Object.entries(JSON.parse(fs.readFileSync(path.join(__dirname, 'pcdx-sets.json'), 'utf8'))));
async function pokecardexImage(setId, localId, setName, lang = 'fr') {
  if (!setId || !localId) return null;
  const nums = new Set([localId, localId.replace(/^0+(?=\d)/, ''), localId.replace(/^[A-Z]+0*(?=\d)/i, '')]);
  // Japonaises : sets_jp/<identifiant TCGdex en majuscules>/<n>.jpg (SV2a → SV2A).
  if (lang === 'ja') { for (const n of nums) { const u = `${PCDX}/sets_jp/${encodeURIComponent(setId.toUpperCase())}/${encodeURIComponent(n)}.jpg?class=hd`; if (await headOk(u)) return u; } return null; }
  const st = await cached('abbr:' + setId, () => tcg('/fr/sets/' + encodeURIComponent(setId)).catch(() => ({})));
  const codes = new Set([PCDX_SETS.get(norm(setName || st.name || '')), st.abbreviation?.official, st.tcgOnline].filter((x) => x && /^[\w-]+$/.test(x)));
  for (const abbr of codes) for (const n of nums) {
    const u = `${PCDX}/sets/${abbr}/FR/${encodeURIComponent(n)}.jpg?class=hd`;
    if (await headOk(u)) return u;
  }
  return null;
}
const PCDX = process.env.PCDX_URL || 'https://pokecardex-scans.b-cdn.net';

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
    for (const card of [db, ...Object.values(db.users)].flatMap((u) => Object.values(u.cards))) {
      try {
        const f = await fetchCard(card.id, card.lang);
        applyPrice(card, pickPrice(f.cm, card.variant, f.variants));
        card.image = f.image || card.image; card.variants = f.variants || card.variants; card.nameEn = f.nameEn || card.nameEn;
      } catch (e) { console.warn('prix', card.key || card.id, e.message); }
      await new Promise((r) => setTimeout(r, 300)); // reste poli avec l'API gratuite
    }
    db.lastRefresh = new Date().toISOString();
    save();
  } finally { refreshing = false; }
}

// ---------- extensions ----------
const setCache = new Map(); // « lang » → liste des extensions, « lang:id » → extension avec ses cartes ; 24 h
async function cached(key, load) {
  const hit = setCache.get(key);
  if (hit && Date.now() - hit.at < 864e5) return hit.v;
  const v = await load(); setCache.set(key, { v, at: Date.now() }); return v;
}
const LANGS = ['fr', 'ja'];
const setsOf = (lang) => cached(lang, () => tcg(`/${lang}/sets`));
const setOf = (lang, id) => cached(lang + ':' + id, async () => {
  const st = await tcg(`/${lang}/sets/${encodeURIComponent(id)}`);
  return { id: st.id, name: st.name, lang, logo: st.logo || null, cardCount: st.cardCount || null,
    cards: (st.cards || []).map((c) => ({ id: c.id, localId: c.localId, name: c.name, image: c.image || null })) };
});
const ownedKey = (c) => keyOf(c.id, c.variant);

// ---------- import d'un tableur (cellules Excel collées) ----------
const COND = { nm: 'NM', m: 'M', mint: 'M', e: 'EX', ex: 'EX', g: 'GD', gd: 'GD', lp: 'LP', p: 'PO', po: 'PO', poor: 'PO', pl: 'PL' };
const PROMO_SET = { SVP: 'svp', SWSH: 'swshp', BW: 'bwp', XY: 'xyp', SM: 'smp' };
const compact = (x) => norm(x ?? '').replace(/[^a-z0-9]/g, '');
const sameNum = (a, b, promo = false) => {
  const x = compact(a).replace(/^0+(?=\d)/, ''), y = compact(b).replace(/^0+(?=\d)/, '');
  if (x === y) return true;
  // Promos : TCGdex numérote « BW74 », « SWSH144 »… alors que le tableur peut dire 74 ou 144.
  return promo && /^\d+$/.test(y) && x.replace(/^[a-z]+0*/, '') === y;
};
const nameOk = (row, card) => { const w = nameWords(row); const c = compact(card); return w.length > 0 && w.every((x) => c.includes(compact(x))); };

// Lit une ligne du tableur : langue, version, état, et tout indice d'extension/numéro (lien Cardmarket, « (sv2a 201) », « 109/108 », SVP053…).
function parseImportRow(r) {
  const lien = String(r.lien ?? '').trim(), numero = String(r.numero ?? '').trim();
  const out = { name: String(r.carte ?? '').trim(), lang: /jap|\bjp\b/i.test(r.langue ?? '') ? 'ja' : 'fr', variant: /reverse/i.test(r.type ?? '') ? 'reverse' : 'normal',
    condition: COND[compact(r.etat)] || 'NM', serie: String(r.serie ?? ''), code: null, num: null, total: null, promo: null };
  const mn = numero.match(/^([A-Za-z]*\d+[a-z]?)\s*\/\s*([A-Za-z]*\d+)/);
  if (mn) [out.num, out.total] = [mn[1], mn[2]];
  const paren = lien.match(/\(([A-Za-z0-9]+)\s+([A-Za-z]*\d+[a-z]?)\)/); // « Dracaufeu ex (sv2a 201) »
  const tok = (lien.split('?')[0].split('/').pop() || '').split('-').pop(); // « sv2a200 », « SVP053 », « DEX109 »
  if (paren) { out.code = paren[1]; out.num ||= paren[2]; }
  else if (out.lang === 'ja' && /^[A-Za-z]+\d*[A-Za-z]?\d{3}$/.test(tok)) { out.code = tok.slice(0, -3); out.num = tok.slice(-3); } // le lien Cardmarket fait foi
  out.urlNum = (tok.match(/(\d+)$/) || [])[1] || null; // dernier recours si le numéro tapé est faux
  const mp = tok.match(/(SVP|SWSH|BW|XY|SM)(\d+)$/i);
  if (!mn && mp) { out.promo = PROMO_SET[mp[1].toUpperCase()]; out.num ||= mp[2]; }
  else if (!mn && !out.code && /promo|black ?star/i.test(out.serie)) { // « xy black star promo » : extension promo de l'époque
    const s = compact(out.serie);
    out.promo = /swsh|epee/.test(s) ? 'swshp' : /sv|ecarlate/.test(s) ? 'svp' : /xy/.test(s) ? 'xyp' : /sm|soleil/.test(s) ? 'smp' : /bw|noir/.test(s) ? 'bwp' : null;
  }
  if (!out.num && /^\d+$/.test(numero)) out.num = numero;
  return out;
}
async function resolveImportRow(r) {
  const p = parseImportRow(r);
  if (!p.num) return { ...p, status: 'introuvable', reason: 'pas de numéro de carte' };
  let sets = [];
  const all = await setsOf(p.lang);
  if (/celebration/i.test(norm(p.serie))) sets = all.filter((x) => /celebration/.test(norm(x.name))); // réimpressions ≠ originaux
  else if (p.code) sets = all.filter((x) => compact(x.id) === compact(p.code));
  else if (p.promo) sets = all.filter((x) => x.id === p.promo);
  else if (p.total && /^\d+$/.test(p.total)) sets = all.filter((x) => +x.cardCount?.official === +p.total);
  if (!sets.length && p.serie) sets = all.filter((x) => compact(x.name) && (compact(p.serie).includes(compact(x.name)) || compact(x.name).includes(compact(p.serie))));
  const look = async (num) => {
    const out = [];
    for (const st of sets.slice(0, 25)) {
      const full = await setOf(p.lang, st.id).catch(() => null);
      for (const c of full?.cards || []) if (sameNum(c.localId, num, !!p.promo)) out.push({ ...c, setName: full.name, setId: full.id });
    }
    return out;
  };
  let found = await look(p.num);
  // Carte FR dont le nom ne colle pas au numéro tapé : on réessaie avec le numéro du lien Cardmarket (faute de frappe fréquente).
  if (p.lang === 'fr' && p.urlNum && !sameNum(p.urlNum, p.num) && !found.some((c) => nameOk(p.name, c.name))) {
    const alt = await look(p.urlNum);
    if (alt.some((c) => nameOk(p.name, c.name))) { found = alt; p.num = p.urlNum; }
  }
  if (!found.length) return { ...p, status: 'introuvable', reason: sets.length ? 'numéro absent de l\'extension' : 'extension non reconnue' };
  // Cartes FR : le nom du tableur départage (les cartes japonaises ont leur nom en japonais, l'extension + le numéro suffisent).
  const named = p.lang === 'ja' ? found : found.filter((c) => nameOk(p.name, c.name));
  const pool = named.length ? named : found;
  const bySerie = pool.filter((c) => p.serie && compact(p.serie).includes(compact(c.setName)));
  const pick = (bySerie.length ? bySerie : pool)[0];
  if (p.lang === 'fr' && !named.length) // jamais d'import sur un nom qui ne colle pas
    return { ...p, status: 'introuvable', reason: `nom différent (trouvé : ${found.slice(0, 2).map((c) => `${c.name}, ${c.setName}`).join(' / ')})` };
  const status = pool.length > 1 && !bySerie.length && !p.code && !p.promo ? 'à vérifier' : 'ok';
  return { ...p, status, reason: status === 'ok' ? '' : 'plusieurs extensions possibles : ' + pool.slice(0, 3).map((c) => c.setName).join(' / '),
    id: pick.id, cardName: pick.name, setName: pick.setName, localId: pick.localId, image: pick.image };
}
const importJobs = new Map();
async function runImport(job, rows, commit, D = db) {
  const already = new Set(Object.keys(D.cards).filter((k) => D.cards[k].qty > 0)); // présentes avant l'import : jamais comptées en double
  for (const [i, r] of rows.entries()) {
    let res;
    try { res = await resolveImportRow(r); } catch (e) { res = { status: 'erreur', reason: e.message }; }
    res.i = i + 1;
    if (commit && res.id && res.status === 'ok') { // les lignes « à vérifier » restent à ajouter à la main
      try {
        const key = keyOf(res.id, res.variant), ex = D.cards[key];
        if (already.has(key)) { res.reason = 'déjà dans ta collection : quantité inchangée'; res.skipped = true; }
        else if (ex) ex.qty = Math.max(ex.qty, 0) + 1;
        else {
          const { cm, ...f } = await fetchCard(res.id, res.lang);
          const card = { ...f, key, variant: res.variant, lang: res.lang, price: null, qty: 1, fav: false, paid: null, refPerso: null, maxBuy: null, condition: res.condition, added: new Date().toISOString() };
          applyPrice(card, pickPrice(cm, res.variant, f.variants));
          D.cards[key] = card;
          await sleep(150); // reste poli avec l'API gratuite
        }
        res.imported = !res.skipped;
      } catch (e) { res.status = 'erreur'; res.reason = e.message; }
    }
    job.results.push(res); job.n = i + 1;
  }
  if (commit) save();
  job.done = true;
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
  // Annonces Vinted à 1 € ou moins : appâts (prix réel annoncé en message, enchères pour scalpers), jamais de vraies affaires.
  db.deals = [...byUrl.values()].filter((d) => Date.parse(d.lastSeen) >= limit && !(d.site === 'Vinted' && d.price <= 1)).slice(-1000);
  return added;
}

// ---------- scan Vinted automatique (API interne du site, comme son propre front) ----------
const VINTED = process.env.VINTED_URL || 'https://www.vinted.fr';
const PAGE_SIZE = 96; // annonces par page de recherche Vinted (moins = liste complète)
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const H = { 'User-Agent': UA, 'Accept-Language': 'fr-FR,fr;q=0.9', 'Accept-Encoding': 'gzip, deflate, br' };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Proxy (résidentiel/ISP) pour Vinted : http://user:pass@hôte:port dans VINTED_PROXY ou le fichier .vinted-proxy (jamais exposé par l'API).
const PROXY_FILE = path.join(__dirname, '.vinted-proxy');
const proxyUrl = () => process.env.VINTED_PROXY || (fs.existsSync(PROXY_FILE) ? fs.readFileSync(PROXY_FILE, 'utf8').trim() : '');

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
const CURL_JAR = path.join(path.dirname(DATA), '.vinted-cookies.txt');
function curlBin() {
  try {
    const w = fs.readdirSync(CI_DIR).filter((n) => /^curl_chrome\d+$/.test(n)).sort((a, b) => parseInt(a.slice(11)) - parseInt(b.slice(11)));
    return w.length ? path.join(CI_DIR, w.at(-1)) : null;
  } catch { return null; }
}
function curlGet(bin, target, headers) {
  return new Promise((ok, ko) => {
    const hf = path.join(require('os').tmpdir(), `vinted-h-${process.pid}-${crypto.randomUUID()}`);
    // -L : suivre les redirections comme un navigateur ; -b/-c : cookies gérés par curl, conservés pendant les redirections.
    const args = ['-s', '--compressed', '-L', '--max-redirs', '5', '-b', CURL_JAR, '-c', CURL_JAR, '-D', hf, '-w', '\n__SIZE__%{size_download}', '--max-time', '30'];
    if (proxyUrl()) args.push('-x', proxyUrl());
    // Le script curl_chromeNNN envoie déjà les en-têtes de Chrome (User-Agent, sec-ch-ua…) : n'ajouter que le contexte.
    for (const k of ['Referer', 'RSC']) if (headers[k]) args.push('-H', `${k}: ${headers[k]}`);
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
let vq = Promise.resolve();
function vget(target, headers) { const p = vq.then(() => vgetNow(target, headers)); vq = p.catch(() => {}); return p; }
async function vgetNow(target, headers) {
  const b = curlBin();
  if (b) { const r = await curlGet(b, target, headers); countBytes(r.bytes); return r; }
  // Client Node de secours : redirections et cookies gérés ici.
  let url = target, r;
  for (let i = 0; i < 6; i++) {
    r = await httpGet(url, { ...headers, Cookie: cookieHeader() });
    countBytes(r.bytes); keepCookies(r);
    if (!(r.status >= 300 && r.status < 400 && r.headers.location)) break;
    url = new URL(r.headers.location, url).href;
  }
  return r;
}

// En-têtes d'une vraie navigation Chrome : sans eux, l'anti-robot de Vinted refuse la page d'accueil même depuis une IP résidentielle.
const NAV = { ...H, Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
  'Sec-Ch-Ua': '"Chromium";v="131", "Google Chrome";v="131", "Not_A Brand";v="24"', 'Sec-Ch-Ua-Mobile': '?0', 'Sec-Ch-Ua-Platform': '"macOS"',
  'Sec-Fetch-Dest': 'document', 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Site': 'none', 'Sec-Fetch-User': '?1', 'Upgrade-Insecure-Requests': '1' };
// Quelle protection a refusé ? (aide à choisir la parade)
const blocker = (r) => {
  if (r.status >= 300 && r.status < 400) return `redirection vers ${String(r.headers.location || '?').slice(0, 80)}`;
  const t = r.text.slice(0, 5000);
  return /captcha-delivery|geo\.captcha|datadome/i.test(t) ? 'DataDome' : /just a moment|cf-chl|challenge-platform/i.test(t) ? 'Cloudflare' : 'inconnue';
};

// Cookies renvoyés par Vinted/Cloudflare, réutilisés d'une recherche à l'autre comme le ferait un navigateur.
const jar = new Map();
const keepCookies = (r) => {
  for (const c of [].concat(r.headers['set-cookie'] || [])) { const kv = c.split(';')[0], i = kv.indexOf('='); if (i > 0) jar.set(kv.slice(0, i).trim(), kv.slice(i + 1).trim()); }
};
const cookieHeader = () => [...jar].map(([k, v]) => `${k}=${v}`).join('; ');

// Le catalogue Vinted n'a plus d'API JSON publique (/api/v2/catalog/items répond 404 depuis fin 2026) :
// les annonces arrivent dans la page, en flux React Server Components. On y lit les objets « productItem ».
function flightText(text) {
  if (!/<html/i.test(text.slice(0, 2000))) return text; // réponse RSC brute
  let out = '';
  for (const m of text.matchAll(/self\.__next_f\.push\(\[1,"((?:[^"\\]|\\.)*)"\]\)/g)) { try { out += JSON.parse('"' + m[1] + '"'); } catch {} }
  return out;
}
function objectAt(s, start) { // objet JSON équilibré qui commence à s[start] === '{'
  let depth = 0, inStr = false;
  for (let i = start; i < s.length; i++) {
    const ch = s[i];
    if (inStr) { if (ch === '\\') i++; else if (ch === '"') inStr = false; }
    else if (ch === '"') inStr = true;
    else if (ch === '{') depth++;
    else if (ch === '}' && --depth === 0) return s.slice(start, i + 1);
  }
  return null;
}
function parseCatalog(text) {
  const s = flightText(text), items = new Map();
  for (const m of s.matchAll(/"productItem":\{/g)) {
    try { const it = JSON.parse(objectAt(s, m.index + m[0].length - 1)); if (it?.id != null && !items.has(it.id)) items.set(it.id, it); } catch {}
  }
  return [...items.values()];
}
async function vintedSearch(text, priceTo) {
  const qs = new URLSearchParams({ search_text: text, order: 'newest_first', ...(priceTo ? { price_to: String(priceTo), currency: 'EUR' } : {}) });
  // Page HTML classique : compressée (~550 Ko), alors que la variante RSC arrive non compressée (~2,5 Mo de proxy).
  const r = await vget(`${VINTED}/catalog?${qs}`, { ...NAV, Referer: VINTED + '/catalog' });
  if (r.status !== 200) throw new Error(`Vinted HTTP ${r.status} (${blocker(r)})${proxyUrl() ? '' : ' — IP du VPS bloquée : configure un proxy'}`);
  db.traffic.searches = (db.traffic.searches || 0) + 1;
  return parseCatalog(r.text);
}

const norm = (s) => String(s).normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
// Bruit : lots, produits scellés, faux, et cartes gradées (leur prix n'a rien à voir avec la cote d'une carte brute).
const NOISE = /\b(lots?|booster|display|etb|coffret|proxy|fake|custom|classeur|pochette|sleeves?|jumbo|figurine|peluche|replique|reproduction|psa|pca|cgc|bgs|nova|sfg|ccc|collect ?aura|gradee?s?|graded|slab)\b/;
const JP = /\b(jap|japs|japon|japonaise?s?|japanese|jp|jpn)\b/;
// Autres langues que FR/JP : la cote Cardmarket est la même, mais une carte anglaise ou allemande n'est pas ce que tu cherches.
const OTHER_LANG = /\b(anglaises?|anglais|english|eng|uk|us|allemande?s?|german|deutsch|ger|italienne?s?|italian|italiano|ita|espagnole?s?|spanish|espanol|esp|portugaise?s?|portugues|coreenne?s?|korean|kor|chinoise?s?|chinese|chn|simplified|traditional|neerlandaise?s?|dutch|polonaise?s?|polish|russe|thai|indonesienne?s?)\b/;
const FR_MARK = /\b(fr|fra|francaise?s?|vf|version francaise)\b/;
const hasName = (t, n) => { const w = nameWords(n); return w.length > 0 && w.every((x) => t.includes(x)); };
// Langue de l'annonce : rejet si une autre langue est citée ; si seul le nom anglais apparaît, il faut une mention FR (sinon c'est une carte anglaise).
const langOk = (t, card, ja) => !OTHER_LANG.test(t) && (ja || hasName(t, card.name) || FR_MARK.test(t));
const nameWords = (name) => norm(name || '').replace(/[^a-z0-9 ]/g, ' ').split(/\s+/).filter((w) => w.length > 2);
// Une annonce correspond si : tous les mots du nom FR ou EN, pas de bruit, bonne variante, et aucun AUTRE numéro de carte.
// Renvoie false (rejet), 'sure' (numéro présent et identique) ou 'unsure' (aucun numéro dans le titre : à vérifier).
function matches(card, title) {
  const t = norm(title);
  if (NOISE.test(t)) return false;
  const okName = [card.name, card.nameEn].some((n) => hasName(t, n));
  if (!okName || !langOk(t, card, card.lang === 'ja') || (card.variant === 'reverse') !== /\breverse\b/.test(t)) return false;
  if ((card.lang === 'ja') !== JP.test(t)) return false; // carte japonaise ⇔ annonce qui le précise (prix différents)
  const n = parseInt(card.localId, 10);
  if (isNaN(n)) return 'unsure';
  for (const m of t.matchAll(/(\d{1,3})\s*\/\s*(\d{1,3})(?!\d)/g)) // « 12/106 » : numéro et total de l'extension doivent coller
    if (+m[1] !== n || (card.setTotal && +m[2] !== +card.setTotal)) return false;
  const nums = [...t.matchAll(/(?<!\d)(\d{1,3})(?!\d)/g)].map((m) => +m[1]); // « svp161 », « 054 »… (les années à 4 chiffres sont ignorées)
  if (!nums.length) return 'unsure';
  return nums.includes(n) ? 'sure' : false;
}
// ---------- état de la carte ----------
// Vinted ne donne qu'une échelle générique (pensée pour les vêtements) ; le titre précise souvent mieux.
// Coefficients appliqués à la cote (prix moyen toutes ventes) pour estimer la revente, d'après les écarts habituels sur Cardmarket.
const VINTED_STATES = [[/^neuf (avec|sans) etiquette$/, 'Neuf', 1], [/^tres bon etat$/, 'Très bon état', 0.9], [/^bon etat$/, 'Bon état', 0.75], [/^satisfaisant$/, 'Satisfaisant', 0.5]];
const COND_BAD = /\b(abimee?s?|abime|pliee?s?|plie|pli|dechiree?s?|tachee?s?|taches?|rayee?s?|rayures?|jouee?s?|played|lp|mp|hp|poor|damaged|usee?s?|blanchiment|whitening|creased?|cornee?s?)\b/;
const COND_MINT = /\b(mint|nm|near mint|parfait etat|sortie? (du |de )?booster|jamais jouee?)\b/;
function vintedState(o, depth = 0) { // le champ d'état n'a pas de nom stable dans la page : on cherche la valeur
  if (typeof o === 'string') { const t = norm(o).trim(); const m = VINTED_STATES.find(([re]) => re.test(t)); return m && [m[1], m[2]]; }
  if (!o || typeof o !== 'object' || depth > 4) return null;
  for (const v of Object.values(o)) { const r = vintedState(v, depth + 1); if (r) return r; }
  return null;
}
function condition(it) {
  const t = norm(it.title || ''), st = vintedState({ ...it, title: undefined });
  if (COND_BAD.test(t)) return { label: 'Abîmée', factor: 0.45, from: 'titre' };
  if (COND_MINT.test(t) && (!st || st[1] >= 0.9)) return { label: 'Mint', factor: 1, from: 'titre' };
  return st ? { label: st[0], factor: st[1], from: 'vinted' } : null;
}

function toDeal(card, it) {
  const amt = (x) => (x == null ? NaN : +(typeof x === 'object' ? x.amount : x));
  const price = amt(it.price), fee = amt(it.serviceFee), ref = cote(card);
  const rel = typeof it.url === 'string' && it.url.startsWith('/') ? 'https://www.vinted.fr' + it.url : null;
  return { title: String(it.title || '').slice(0, 200), price, fee: Number.isFinite(fee) ? fee : null, site: 'Vinted', cardKey: card.key || card.id,
    url: httpsUrl(it.url) || rel || `https://www.vinted.fr/items/${encodeURIComponent(it.id)}`, image: httpsUrl(it.thumbnailUrl || it.photo?.url),
    location: '', suspect: !!(ref && price < ref * 0.2), note: '', cond: condition(it) };
}

let scanTimer = null, scanning = false;
async function scanCard(c) {
  // Une recherche par carte (nom FR) : le trafic du proxy dépend du nombre de recherches, pas du nombre d'annonces.
  const ref = cote(c), priceTo = Math.ceil(Math.max(ref ? ref * 1.5 : 0, c.maxBuy || 0)) || null;
  const items = await vintedSearch(`pokemon ${c.name.replace(/[☆★]/g, '')}${c.variant === 'reverse' ? ' reverse' : ''}`, priceTo);
  const deals = items.map((it) => [it, matches(c, it.title)]).filter(([, m]) => m).map(([it, m]) => ({ ...toDeal(c, it), unsure: m === 'unsure' })).filter((d) => d.price >= 0);
  const added = mergeDeals(deals);
  // Les annonces déjà connues repassent par les règles actuelles (règles durcies, nom ou variante modifiés…).
  db.deals = db.deals.filter((d) => d.site !== 'Vinted' || d.cardKey !== (c.key || c.id) || matches(c, d.title));
  // Liste complète (pas tronquée) : une annonce Vinted de cette carte absente des résultats est vendue ou retirée.
  if (items.length < PAGE_SIZE) {
    const seen = new Set(deals.map((d) => d.url));
    db.deals = db.deals.filter((d) => d.site !== 'Vinted' || d.cardKey !== (c.key || c.id) || seen.has(d.url));
  }
  await sleep(3000 + Math.random() * 2000); // rythme humain entre deux recherches
  return added;
}
async function scanVinted(force = false) {
  if (scanning) return;
  scanning = true; clearTimeout(scanTimer);
  if (!force && inQuiet()) { // pause nocturne : on repasse dans 10 min
    db.scan = { ...(db.scan || {}), paused: true, nextRun: new Date(Date.now() + 6e5).toISOString() };
    scanning = false; scanTimer = setTimeout(scanVinted, 6e5); return;
  }
  const favs = Object.values(db.cards).filter((c) => c.fav);
  const st = db.scan = { ...(db.scan || {}), paused: false, lastRun: new Date().toISOString(), favs: favs.length };
  let added = 0;
  try {
    for (const c of favs) added += await scanCard(c);
    Object.assign(st, { ok: true, error: null, backoff: 1, added });
    db.dealsScannedAt = st.lastRun;
  } catch (e) {
    jar.clear(); try { fs.unlinkSync(CURL_JAR); } catch {} // repartir d'une session neuve
    Object.assign(st, { ok: false, error: e.message, backoff: Math.min((st.backoff || 1) * 2, 12) }); // ralentit si bloqué
    console.warn('scan Vinted', e.message);
  }
  const wait = db.settings.scanMinutes * st.backoff * 6e4 * (0.8 + Math.random() * 0.4);
  st.nextRun = new Date(Date.now() + wait).toISOString();
  save();
  scanning = false;
  scanTimer = setTimeout(scanVinted, wait);
}

// ---------- flux : toutes les nouvelles annonces Pokémon ----------
// Index local de toutes les cartes (TCGdex FR + EN, appel direct sans proxy), rafraîchi chaque jour : numéro → cartes.
let cardIndex = null, cardIndexAt = 0;
async function getIndex() {
  if (cardIndex && Date.now() - cardIndexAt < 864e5) return cardIndex;
  const [fr, en] = await Promise.all([tcg('/fr/cards'), tcg('/en/cards').catch(() => [])]);
  const enName = new Map(en.map((c) => [c.id, c.name]));
  const idx = new Map();
  for (const c of fr) {
    const n = parseInt(c.localId, 10); if (isNaN(n)) continue;
    if (!idx.has(n)) idx.set(n, []);
    idx.get(n).push({ id: c.id, name: c.name, nameEn: enName.get(c.id) || null });
  }
  cardIndex = idx; cardIndexAt = Date.now();
  return idx;
}
const fullCache = new Map(); // id → fiche complète (prix compris), 12 h
async function fullCard(id) {
  const hit = fullCache.get(id);
  if (hit && Date.now() - hit.at < 432e5) return hit.card;
  const card = await fetchCard(id);
  fullCache.set(id, { card, at: Date.now() });
  if (fullCache.size > 5000) fullCache.delete(fullCache.keys().next().value);
  return card;
}
// Identifie la carte d'une annonce : il faut un « numéro/total » ET le nom (FR ou EN) dans le titre.
async function identify(title) {
  const t = norm(title);
  if (NOISE.test(t) || JP.test(t)) return null; // shortcut: flux limité aux cartes FR/EN, à étendre aux japonaises si besoin
  const idx = await getIndex();
  for (const m of t.matchAll(/(?<!\d)(\d{1,3})\s*\/\s*(\d{1,3})(?!\d)/g)) {
    const n = +m[1], total = +m[2];
    const named = (idx.get(n) || []).filter((c) => [c.name, c.nameEn].some((x) => hasName(t, x)) && langOk(t, c, false));
    const found = [];
    for (const c of named.slice(0, 8)) { const f = await fullCard(c.id).catch(() => null); if (f && +f.setTotal === total) found.push(f); }
    if (found.length) {
      const f = found[0], variant = /\breverse\b/.test(t) ? 'reverse' : 'normal', price = pickPrice(f.cm, variant, f.variants);
      if (!price) return null;
      return { id: f.id, key: keyOf(f.id, variant), variant, name: f.name, nameEn: f.nameEn, localId: f.localId, setName: f.setName,
        setTotal: f.setTotal, image: f.image, price, unsure: found.length > 1 }; // plusieurs rééditions possibles
    }
  }
  return null;
}
// Pause nocturne : pas de scan automatique entre quietStart et quietEnd (heure de Paris), pour économiser le proxy.
const TZ = process.env.TZ_NAME || 'Europe/Paris';
function inQuiet(now = new Date()) {
  const { quietOn, quietStart: a, quietEnd: b } = db.settings;
  if (!quietOn || a === b) return false;
  const h = +new Intl.DateTimeFormat('en-GB', { timeZone: TZ, hour: 'numeric', hourCycle: 'h23' }).formatToParts(now).find((x) => x.type === 'hour').value;
  return a < b ? h >= a && h < b : h >= a || h < b;
}
const netMargin = (ref, price, fee, factor = 1) => { const s = db.settings; return ref * factor * (1 - s.sellFeePct / 100) - s.shipOut - (price + (fee ?? price * s.buyFeePct / 100 + s.buyFeeFixed) + s.shipIn); };

let feedTimer = null, feeding = false;
async function scanFeed(force = false) {
  if (feeding) return;
  feeding = true; clearTimeout(feedTimer);
  const st = db.feed = { ...(db.feed || {}) };
  try {
    st.paused = !force && inQuiet();
    if (!db.settings.feedOn || st.paused) { if (!db.settings.feedOn) st.ok = null; return; }
    st.lastRun = new Date().toISOString();
    const seen = new Set(db.feedSeen || []);
    const items = await vintedSearch('pokemon', null);
    const fresh = items.filter((it) => !seen.has(String(it.id)));
    // Aucune annonce déjà vue dans la page : des annonces ont pu passer entre deux lectures → intervalle trop long.
    st.saturated = seen.size > 0 && fresh.length === items.length && items.length >= PAGE_SIZE;
    let identified = 0, kept = [];
    for (const it of fresh) {
      const card = await identify(String(it.title || '')).catch(() => null);
      if (!card) continue;
      identified++;
      const d = toDeal({ ...card, key: card.key }, it);
      if (netMargin(card.price.ref, d.price, d.fee, d.cond?.factor) > 0) kept.push({ ...d, source: 'flux', unsure: card.unsure, card });
    }
    const added = mergeDeals(kept);
    db.feedSeen = [...items.map((it) => String(it.id)), ...db.feedSeen || []].filter((v, i, a) => a.indexOf(v) === i).slice(0, 3000);
    Object.assign(st, { ok: true, error: null, backoff: 1, read: fresh.length, identified, added });
    st.totals = { read: (st.totals?.read || 0) + fresh.length, identified: (st.totals?.identified || 0) + identified, added: (st.totals?.added || 0) + added };
  } catch (e) {
    jar.clear(); try { fs.unlinkSync(CURL_JAR); } catch {}
    Object.assign(st, { ok: false, error: e.message, backoff: Math.min((st.backoff || 1) * 2, 12) });
    console.warn('flux Vinted', e.message);
  } finally {
    const wait = db.settings.feedMinutes * (st.backoff || 1) * 6e4 * (0.85 + Math.random() * 0.3);
    st.nextRun = db.settings.feedOn ? new Date(Date.now() + (st.paused ? 6e5 : wait)).toISOString() : null;
    // Les annonces du flux ne sont vues qu'une fois : elles expirent au bout de 24 h.
    db.deals = db.deals.filter((d) => d.source !== 'flux' || Date.now() - Date.parse(d.firstSeen) < 864e5);
    save();
    feeding = false;
    feedTimer = setTimeout(scanFeed, !db.settings.feedOn ? 6e4 : st.paused ? 6e5 : wait);
  }
}

// ---------- HTTP ----------
const send =(res, code, body, type = 'application/json; charset=utf-8') => {
  res.writeHead(code, { 'Content-Type': type, 'X-Content-Type-Options': 'nosniff' });
  res.end(type.startsWith('application/json') ? JSON.stringify(body) : body);
};
const readBody = (req) => new Promise((ok, ko) => {
  let s = '';
  req.on('data', (c) => { s += c; if (s.length > 2e6) { ko(new Error('trop gros')); req.destroy(); } });
  req.on('end', () => { try { ok(s ? JSON.parse(s) : {}); } catch { ko(new Error('JSON invalide')); } });
});
// ---------- comptes ----------
const users = () => { try { return JSON.parse(fs.readFileSync(USERS_FILE, 'utf8')); } catch { return null; } }; // relu à chaque requête : un compte ajouté marche sans redémarrer
const SECRET_FILE = path.join(path.dirname(USERS_FILE), '.session-secret');
let secret = null;
const getSecret = () => {
  if (!secret) { if (!fs.existsSync(SECRET_FILE)) fs.writeFileSync(SECRET_FILE, crypto.randomBytes(32).toString('hex'), { mode: 0o600 }); secret = fs.readFileSync(SECRET_FILE, 'utf8').trim(); }
  return secret;
};
const sign = (v) => crypto.createHmac('sha256', getSecret()).update(v).digest('base64url');
const makeToken = (name) => { const v = Buffer.from(JSON.stringify([name, Date.now() + SESSION_HOURS * 36e5])).toString('base64url'); return v + '.' + sign(v); };
const cookie = (req, k) => (req.headers.cookie || '').split(/;\s*/).map((x) => x.split('=')).find(([n]) => n === k)?.[1];
function sessionUser(req, U) {
  const [v, sig] = String(cookie(req, 'sid') || '').split('.');
  if (!v || !sig || sig.length !== 43 || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(sign(v)))) return null;
  try { const [name, exp] = JSON.parse(Buffer.from(v, 'base64url').toString()); return exp > Date.now() && exp <= Date.now() + SESSION_HOURS * 36e5 + 6e4 && U[name] ? { name, admin: !!U[name].admin } : null; } catch { return null; }
}
// Connexion redemandée à chaque visite : cookie de session (effacé à la fermeture du navigateur) et jeton valable 12 h au plus.
const SESSION_HOURS = 12;
const setSession = (req, res, name) => res.setHeader('Set-Cookie', `sid=${makeToken(name)}; Path=/; HttpOnly; SameSite=Lax${req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : ''}`);
const hashPassword = (pass) => { const salt = crypto.randomBytes(16); return { salt: salt.toString('hex'), hash: crypto.scryptSync(String(pass), salt, 64).toString('hex') }; }; // même format que user.js
const checkPassword = (u, pass) => !!u && crypto.timingSafeEqual(crypto.scryptSync(String(pass), Buffer.from(u.salt, 'hex'), 64), Buffer.from(u.hash, 'hex'));
// Qui fait la requête : compte connecté, ou administrateur implicite quand aucun compte n'existe (ancien fonctionnement).
const whoIs = (req) => { const U = users(); return U && Object.keys(U).length ? sessionUser(req, U) : authOk(req) ? { name: null, admin: true } : null; };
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
  const U = users(), accounts = !!(U && Object.keys(U).length);
  if (accounts && sp === '/login' && req.method === 'GET') return send(res, 200, fs.readFileSync(path.join(__dirname, 'public', 'connexion.html')), 'text/html; charset=utf-8');
  if (accounts && sp === '/api/login' && req.method === 'POST') {
    const b = await readBody(req), name = str(b.name, 40).trim().toLowerCase();
    if (!checkPassword(U[name], b.password)) { await sleep(800); console.log('connexion refusée', name, 'depuis', who(req)); return send(res, 401, { error: 'identifiant ou mot de passe incorrect' }); }
    setSession(req, res, name);
    return send(res, 200, { ok: true });
  }
  if (sp === '/api/logout') { res.setHeader('Set-Cookie', 'sid=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0'); return send(res, 200, { ok: true }); }
  const me = whoIs(req);
  if (!me) {
    if (accounts) { if (sp.startsWith('/api/')) return send(res, 401, { error: 'connexion requise' }); res.writeHead(302, { Location: '/login' }); return res.end(); }
    res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="Collection Pokemon"' });
    return res.end('Mot de passe requis');
  }
  // L'administrateur garde les données d'origine (annonces, scans, réglages) ; les autres comptes n'ont que leur collection et leurs classeurs.
  const D = me.admin ? db : (db.users[me.name] ||= { cards: {}, binders: [] });
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;
  const GUEST_OK = /^\/(index\.html)?$|^\/api\/(state|search|cards|sets|binders|import)(\/|$)/;
  if (!me.admin && !GUEST_OK.test(p)) return send(res, 403, { error: 'réservé au compte principal' });

  if (req.method === 'GET' && (p === '/' || p === '/index.html'))
    return send(res, 200, fs.readFileSync(INDEX), 'text/html; charset=utf-8');

  if (req.method === 'GET' && p === '/api/state')
    return send(res, 200, me.admin ? { ...db, users: undefined, feedSeen: undefined, refreshing, scanning, feeding, proxy: !!proxyUrl(), engine: engine(), me }
      : { cards: D.cards, binders: D.binders, deals: [], trades: [], settings: db.settings, lastRefresh: db.lastRefresh, refreshing, me });

  // Liste surveillée (favoris), aussi utilisable par un scan externe.
  if (req.method === 'GET' && p === '/api/watchlist')
    return send(res, 200, Object.values(db.cards).filter((c) => c.fav).map((c) => ({
      cardKey: c.key || c.id, name: c.name, nameEn: c.nameEn || null, number: c.localId + (c.setTotal ? '/' + c.setTotal : ''), set: c.setName,
      variant: c.variant || 'normal', ref: cote(c), maxBuy: c.maxBuy ?? null,
      query: `pokemon ${c.name} ${c.localId}${c.setTotal ? '/' + c.setTotal : ''}${c.variant === 'reverse' ? ' reverse' : ''}`,
    })));

  if (req.method === 'GET' && p === '/api/search' && url.searchParams.get('lang') === 'ja') {
    // Nom tapé en français → numéro(s) de Pokédex → cartes japonaises de ce Pokémon. Un identifiant (« SV2a-201 ») marche aussi.
    const q = (url.searchParams.get('q') || '').trim();
    if (q.length < 2) return send(res, 200, []);
    if (/^[A-Za-z0-9.]+-[A-Za-z0-9]+$/.test(q)) { const c = await tcg('/ja/cards/' + encodeURIComponent(q)).catch(() => null); return send(res, 200, c ? [{ id: c.id, name: c.name, localId: c.localId, image: c.image || null, lang: 'ja' }] : []); }
    const fr = (await tcg('/fr/cards?name=' + encodeURIComponent(q) + '&pagination:itemsPerPage=5')).slice(0, 4);
    const dex = new Set();
    for (const c of fr) { const d = await tcg('/fr/cards/' + encodeURIComponent(c.id)).catch(() => null); for (const x of d?.dexId || []) dex.add(x); if (dex.size >= 2) break; }
    const out = [];
    for (const d of dex) for (const c of await tcg(`/ja/cards?dexId=eq:${d}`).catch(() => [])) out.push({ id: c.id, name: c.name, localId: c.localId, image: c.image || null, lang: 'ja' });
    return send(res, 200, out.slice(0, 60));
  }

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
    const { id, variant = 'normal', watch = false, lang = 'fr' } = await readBody(req);
    if (typeof id !== 'string' || !/^[\w.\-]+$/.test(id)) return send(res, 400, { error: 'id invalide' });
    if (!['fr', 'ja'].includes(lang)) return send(res, 400, { error: 'langue invalide' });
    if (!['normal', 'reverse'].includes(variant)) return send(res, 400, { error: 'variante invalide' });
    const key = keyOf(id, variant);
    const ex = D.cards[key];
    if (ex) { if (watch) ex.fav = true; else ex.qty++; save(); return send(res, 200, ex); }
    const { cm, ...f } = await fetchCard(id, lang);
    const card = { ...f, key, variant, lang, price: null, qty: watch ? 0 : 1, fav: !!watch, paid: null, refPerso: null, maxBuy: null,
      condition: 'NM', added: new Date().toISOString() };
    applyPrice(card, pickPrice(cm, variant, f.variants));
    D.cards[key] = card; save();
    return send(res, 200, card);
  }

  const m = p.match(/^\/api\/cards\/([\w.\-@]+)$/);
  if (m && req.method === 'PATCH') {
    const card = D.cards[m[1]];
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
    console.log('suppression carte', m[1], 'par', me.name || who(req)); // trace dans journalctl : l'appli est ouverte à tous
    delete D.cards[m[1]]; save(); return send(res, 200, { ok: true });
  }

  // Comptes gérés depuis le site (réservé à l'admin ; sans compte, le premier créé devient l'admin et reste connecté).
  if (req.method === 'GET' && p === '/api/users') return send(res, 200, Object.entries(U || {}).map(([name, u]) => ({ name, admin: !!u.admin })));
  if (req.method === 'POST' && p === '/api/users') {
    const b = await readBody(req), name = str(b.name, 40).trim().toLowerCase(), pass = String(b.password || '');
    if (!/^[a-z0-9._-]{2,40}$/.test(name)) return send(res, 400, { error: 'identifiant : 2 à 40 lettres, chiffres, . _ -' });
    if (pass.length < 6) return send(res, 400, { error: 'mot de passe : 6 caractères minimum' });
    const all = U || {}, first = !Object.keys(all).length;
    all[name] = { ...hashPassword(pass), admin: first || !!all[name]?.admin };
    fs.writeFileSync(USERS_FILE, JSON.stringify(all, null, 1), { mode: 0o600 });
    console.log('compte', first ? 'administrateur créé' : 'enregistré', name, 'par', me.name || who(req));
    if (first) setSession(req, res, name); // sinon le créateur serait bloqué dehors
    return send(res, 200, { ok: true, name, admin: all[name].admin, first });
  }
  const um = p.match(/^\/api\/users\/([^/]+)$/);
  if (req.method === 'DELETE' && um) {
    const name = decodeURIComponent(um[1]);
    if (name === me.name || U?.[name]?.admin) return send(res, 400, { error: 'impossible de supprimer le compte administrateur' });
    if (U?.[name]) { delete U[name]; fs.writeFileSync(USERS_FILE, JSON.stringify(U, null, 1), { mode: 0o600 }); console.log('compte supprimé', name, 'par', me.name); }
    return send(res, 200, { ok: true });
  }
  if (req.method === 'GET' && p === '/api/image-check') { // diagnostic des images d'une carte
    const id = url.searchParams.get('id') || '', fr = await tcg('/fr/cards/' + encodeURIComponent(id)).catch((e) => ({ error: e.message }));
    const st = fr.set ? await tcg('/fr/sets/' + encodeURIComponent(fr.set.id)).catch(() => ({})) : {};
    return send(res, 200, { image: fr.image, live: await liveImage(fr.image), set: fr.set, abbr: st.abbreviation, tcgOnline: st.tcgOnline,
      pcdxCode: PCDX_SETS.get(norm(fr.set?.name || '')), pcdx: await pokecardexImage(fr.set?.id, fr.localId, fr.set?.name), error: fr.error });
  }
  if (req.method === 'POST' && p === '/api/refresh') { refreshAll(); return send(res, 202, { started: true }); }

  // Extensions : recherche par nom, puis toutes les cartes d'une extension.
  if (req.method === 'GET' && p === '/api/sets') {
    const lang = url.searchParams.get('lang') === 'ja' ? 'ja' : 'fr', q = norm(url.searchParams.get('q') || '').trim();
    if (q.length < 1) return send(res, 200, []);
    const list = (await setsOf(lang)).filter((x) => norm(x.name).includes(q) || norm(x.id) === q);
    return send(res, 200, list.slice(0, 40).map((x) => ({ id: x.id, name: x.name, logo: x.logo || null, symbol: x.symbol || null, cardCount: x.cardCount || null, lang })));
  }
  const sm = p.match(/^\/api\/sets\/([\w.\-]+)$/);
  if (req.method === 'GET' && sm) return send(res, 200, await setOf(url.searchParams.get('lang') === 'ja' ? 'ja' : 'fr', sm[1]));

  // Import d'un tableur : analyse à blanc (commit: false) ou import ; tâche de fond suivie par son identifiant.
  if (req.method === 'POST' && p === '/api/import') {
    const b = await readBody(req);
    if (!Array.isArray(b.rows) || !b.rows.length || b.rows.length > 2000) return send(res, 400, { error: 'aucune ligne à importer' });
    const job = { id: crypto.randomUUID(), n: 0, total: b.rows.length, results: [], done: false, commit: !!b.commit };
    importJobs.set(job.id, job);
    if (importJobs.size > 20) importJobs.delete(importJobs.keys().next().value);
    runImport(job, b.rows.map((r) => (r && typeof r === 'object' ? r : {})), !!b.commit, D).catch((e) => { job.error = e.message; job.done = true; });
    return send(res, 202, { job: job.id, total: job.total });
  }
  const im = p.match(/^\/api\/import\/([\w-]+)$/);
  if (req.method === 'GET' && im) { const job = importJobs.get(im[1]); return job ? send(res, 200, job) : send(res, 404, { error: 'import inconnu' }); }

  // Classeurs personnalisés : vides, ou remplis avec toutes les cartes d'une extension.
  if (req.method === 'POST' && p === '/api/binders') {
    const b = await readBody(req), lang = b.lang === 'ja' ? 'ja' : 'fr';
    let cards = [];
    if (b.setId) {
      if (!/^[\w.\-]+$/.test(String(b.setId))) return send(res, 400, { error: 'extension invalide' });
      cards = (await setOf(lang, b.setId)).cards.map((c) => ({ ...c, lang, variant: 'normal' }));
    }
    const name = str(b.name, 80).trim();
    if (!name) return send(res, 400, { error: 'nom du classeur obligatoire' });
    const binder = { id: crypto.randomUUID(), name, setId: b.setId || null, lang, cards, created: new Date().toISOString() };
    D.binders.push(binder); save();
    return send(res, 200, binder);
  }
  const bm = p.match(/^\/api\/binders\/([\w-]+)$/);
  if (bm && req.method === 'PATCH') {
    const binder = D.binders.find((x) => x.id === bm[1]);
    if (!binder) return send(res, 404, { error: 'classeur inconnu' });
    const b = await readBody(req);
    if ('name' in b) { const n = str(b.name, 80).trim(); if (!n) return send(res, 400, { error: 'nom vide' }); binder.name = n; }
    if (b.add) {
      const a = b.add;
      if (typeof a.id !== 'string' || !/^[\w.\-]+$/.test(a.id)) return send(res, 400, { error: 'carte invalide' });
      const c = { id: a.id, lang: a.lang === 'ja' ? 'ja' : 'fr', variant: a.variant === 'reverse' ? 'reverse' : 'normal', name: str(a.name, 80), localId: str(a.localId, 12), image: httpsUrl(a.image) };
      if (!binder.cards.some((x) => ownedKey(x) === ownedKey(c))) binder.cards.push(c);
    }
    if (b.remove) binder.cards = binder.cards.filter((x) => ownedKey(x) !== b.remove);
    save();
    return send(res, 200, binder);
  }
  if (bm && req.method === 'DELETE') {
    console.log('suppression classeur', bm[1], 'par', me.name || who(req));
    D.binders = D.binders.filter((x) => x.id !== bm[1]); save(); return send(res, 200, { ok: true });
  }

  // Réglages des frais pour la marge nette.
  if (req.method === 'PATCH' && p === '/api/settings') {
    const b = await readBody(req);
    for (const k of Object.keys(DEFAULT_SETTINGS)) if (k in b) {
      if (k === 'feedOn' || k === 'quietOn') { db.settings[k] = b[k] === true || b[k] === 'on' || b[k] === 'true'; continue; }
      if (k === 'quietStart' || k === 'quietEnd') { const h = num(b[k]); if (!Number.isInteger(h) || h < 0 || h > 23) return send(res, 400, { error: k + ' invalide' }); db.settings[k] = h; continue; }
      const v = money(b[k]); if (v == null || v > 1000 || (k === 'scanMinutes' && v < 2) || (k === 'feedMinutes' && v < 1)) return send(res, 400, { error: k + ' invalide' }); db.settings[k] = v;
    }
    save();
    if ('feedOn' in b || 'feedMinutes' in b) { clearTimeout(feedTimer); feedTimer = setTimeout(scanFeed, 1000); } // appliquer tout de suite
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

  if (req.method === 'POST' && p === '/api/scan') { scanVinted(true); return send(res, 202, { started: true }); } // manuel : même la nuit
  if (req.method === 'POST' && p === '/api/feed') { scanFeed(true); return send(res, 202, { started: true }); }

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
  if (!PASSWORD && !users()) console.warn('Aucun mot de passe : appli accessible à tous (APP_PASSWORD ou .password pour en remettre un).');
  http.createServer((req, res) => handle(req, res).catch((e) => { console.error(e); send(res, 502, { error: e.message }); }))
    .listen(PORT, HOST, () => console.log(`Collection Pokémon sur http://${HOST}:${PORT}`));
  const stale = Object.values(db.cards).some((c) => (c.price && c.price.ref == null) || c.nameEn === undefined); // données d'une version précédente
  const due = stale || !db.lastRefresh || Date.now() - Date.parse(db.lastRefresh) > REFRESH_HOURS * 36e5;
  if (due) setTimeout(refreshAll, 5000);
  setInterval(refreshAll, REFRESH_HOURS * 36e5);
  if (process.env.SCAN !== 'off') { scanTimer = setTimeout(scanVinted, 15000); feedTimer = setTimeout(scanFeed, 25000); }
  backup(); setInterval(backup, 36e5);
}

module.exports = { condition, parseImportRow, pickPrice, applyPrice, mergeDeals, matches, parseCatalog, identify, inQuiet, _db: () => db };
