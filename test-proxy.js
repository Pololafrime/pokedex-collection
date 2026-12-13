// Auto-test du passage par proxy : faux Vinted en HTTPS (certificat local, réponses gzip) derrière un proxy CONNECT avec mot de passe.
const assert = require('assert');
const http = require('http');
const https = require('https');
const net = require('net');
const zlib = require('zlib');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawn } = require('child_process');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pokeproxy-'));
const key = path.join(dir, 'key.pem'), cert = path.join(dir, 'cert.pem');
execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert, '-days', '1', '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost'], { stdio: 'ignore' });

const vinted = https.createServer({ key: fs.readFileSync(key), cert: fs.readFileSync(cert) }, (req, res) => {
  if (req.url.startsWith('/catalog?') && !/vsid=1/.test(req.headers.cookie || '')) { // 1re visite : redirection qui pose un cookie
    res.writeHead(307, { Location: req.url + '&search_id=1', 'Set-Cookie': 'vsid=1; Path=/' }); return res.end();
  }
  if (req.url.startsWith('/catalog?')) { // page HTML (flux RSC échappé dans self.__next_f.push), compressée
    const flight = '3:["$","div",null,{"productItem":' + JSON.stringify({ id: 7, title: 'Dracaufeu VMAX 136/189', price: { amount: '60' }, url: '/items/7' }) + '}]';
    res.writeHead(200, { 'Content-Type': 'text/html', 'Content-Encoding': 'gzip' });
    return res.end(zlib.gzipSync('<!DOCTYPE html><html><body><script>self.__next_f.push([1,' + JSON.stringify(flight) + '])</script></body></html>'));
  }
  res.statusCode = 401; res.end('{}');
});
let tunnels = 0, refused = 0;
const proxy = http.createServer().on('connect', (req, sock, head) => {
  if (req.headers['proxy-authorization'] !== 'Basic ' + Buffer.from('jean:s3cret').toString('base64')) { refused++; return sock.end('HTTP/1.1 407 Proxy Authentication Required\r\n\r\n'); }
  tunnels++;
  const [h, p] = req.url.split(':');
  const up = net.connect(+p, h === 'localhost' ? '127.0.0.1' : h, () => { sock.write('HTTP/1.1 200 Connection Established\r\n\r\n'); up.write(head); up.pipe(sock); sock.pipe(up); });
  up.on('error', () => sock.destroy());
});
const tcg = http.createServer((req, res) => {
  res.setHeader('Content-Type', 'application/json');
  const card = { id: 'swsh3-136', localId: '136', name: 'Dracaufeu VMAX', set: { name: 'X', cardCount: { official: 189 } }, pricing: { cardmarket: { avg30: 100 } } };
  if (req.url === '/fr/cards/swsh3-136' || req.url === '/en/cards/swsh3-136') return res.end(JSON.stringify(card));
  res.statusCode = 404; res.end('{}');
});

Promise.all([vinted, proxy, tcg].map((s) => new Promise((r) => s.listen(0, '127.0.0.1', r)))).then(async () => {
  const run = async (proxyPass, port, extra = {}) => {
    const env = { ...process.env, PORT: String(port), DATA_FILE: path.join(dir, `d${port}.json`), SCAN: 'off', NODE_EXTRA_CA_CERTS: cert,
      TCGDEX_API: `http://127.0.0.1:${tcg.address().port}`, VINTED_URL: `https://localhost:${vinted.address().port}`,
      VINTED_PROXY: `http://jean:${proxyPass}@127.0.0.1:${proxy.address().port}`, CURL_IMPERSONATE_DIR: path.join(dir, 'none'), ...extra };
    const srv = spawn(process.execPath, [path.join(__dirname, 'server.js')], { env, stdio: 'ignore' });
    await new Promise((r) => setTimeout(r, 600));
    const call = (p, body, method = body ? 'POST' : 'GET') => fetch(`http://127.0.0.1:${port}${p}`, { method, headers: { 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) }).then((r) => r.json());
    try {
      await call('/api/cards', { id: 'swsh3-136', watch: true });
      await call('/api/scan', {});
      await new Promise((r) => setTimeout(r, 6000));
      const s = await call('/api/state');
      assert.ok(!JSON.stringify(s).includes(proxyPass), 'le mot de passe du proxy ne sort jamais dans l\'API');
      return s;
    } finally { srv.kill(); }
  };
  try {
    let s = await run('s3cret', 3931);
    assert.ok(s.proxy && s.scan.ok, 'scan via proxy : ' + s.scan.error);
    assert.ok(tunnels >= 1, 'requêtes passées par le tunnel CONNECT');
    assert.strictEqual(s.deals[0]?.price, 60, 'réponse gzip décodée');
    assert.ok(s.traffic.bytes > 0, 'trafic compté');
    s = await run('mauvais', 3932);
    assert.ok(!s.scan.ok && /proxy refusé \(HTTP 407\)/.test(s.scan.error), 'erreur claire si le proxy refuse : ' + s.scan.error);
    // curl-impersonate simulé par le curl du système (même interface que les scripts curl_chromeNNN)
    const ci = path.join(dir, 'ci'); fs.mkdirSync(ci);
    fs.writeFileSync(path.join(ci, 'curl_chrome999'), '#!/bin/sh\necho "$@" >> "$CI_LOG"\nexec curl --cacert "$TEST_CA" "$@"\n', { mode: 0o755 });
    const log = path.join(dir, 'ci.log'), before = tunnels;
    s = await run('s3cret', 3933, { CURL_IMPERSONATE_DIR: ci, TEST_CA: cert, CI_LOG: log, NO_PROXY: '', no_proxy: '' });
    assert.strictEqual(s.engine, 'curl_chrome999', 'curl-impersonate détecté');
    assert.ok(s.scan.ok, 'scan via curl-impersonate : ' + s.scan.error);
    assert.strictEqual(s.deals[0]?.price, 60, 'annonce lue via curl-impersonate');
    assert.ok(tunnels > before && fs.readFileSync(log, 'utf8').includes('-x'), 'curl passe bien par le proxy');
    s = await run('mauvais', 3934, { CURL_IMPERSONATE_DIR: ci, TEST_CA: cert, CI_LOG: log, NO_PROXY: '', no_proxy: '' });
    assert.ok(!s.scan.ok && !s.scan.error.includes('mauvais'), 'mot de passe du proxy masqué dans les erreurs : ' + s.scan.error);
    console.log('OK : proxy testé');
  } finally { [vinted, proxy, tcg].forEach((x) => x.close()); }
}).catch((e) => { console.error(e); process.exit(1); });
