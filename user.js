// Gestion des comptes : node user.js add <nom> [--admin] | node user.js del <nom> | node user.js list
// Le mot de passe est demandé au clavier (jamais en argument, pour ne pas finir dans l'historique du shell).
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const readline = require('readline');

const FILE = process.env.USERS_FILE || path.join(__dirname, '.users.json');
const read = () => { try { return JSON.parse(fs.readFileSync(FILE, 'utf8')); } catch { return {}; } };
const write = (u) => fs.writeFileSync(FILE, JSON.stringify(u, null, 1), { mode: 0o600 });
const [cmd, rawName, flag] = process.argv.slice(2);
const name = String(rawName || '').trim().toLowerCase();

function ask(q) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
  rl._writeToOutput = (s) => rl.output.write(s.startsWith(q) ? s : s.includes('\n') ? '\n' : ''); // masque la saisie
  return new Promise((ok) => rl.question(q, (a) => { rl.close(); ok(a); }));
}

(async () => {
  const u = read();
  if (cmd === 'list') return console.log(Object.entries(u).map(([n, x]) => n + (x.admin ? ' (admin)' : '')).join('\n') || 'aucun compte');
  if (!/^[a-z0-9._-]{2,40}$/.test(name)) { console.error('Usage : node user.js add <nom> [--admin] | del <nom> | list  (nom : lettres, chiffres, . _ -)'); process.exit(1); }
  if (cmd === 'del') { delete u[name]; write(u); return console.log('Compte supprimé :', name, '(sa collection reste dans data.json)'); }
  if (cmd !== 'add') { console.error('Commande inconnue :', cmd); process.exit(1); }
  const pass = process.stdin.isTTY ? await ask('Mot de passe pour ' + name + ' : ') : fs.readFileSync(0, 'utf8').trim();
  if (pass.length < 6) { console.error('Mot de passe trop court (6 caractères minimum).'); process.exit(1); }
  if (process.stdin.isTTY && (await ask('Encore une fois : ')) !== pass) { console.error('Les deux saisies ne correspondent pas.'); process.exit(1); }
  const salt = crypto.randomBytes(16);
  const isAdmin = flag === '--admin' || !!u[name]?.admin || !Object.keys(u).length; // le premier compte est l'administrateur ; changer son mot de passe le garde admin
  u[name] = { salt: salt.toString('hex'), hash: crypto.scryptSync(pass, salt, 64).toString('hex'), admin: isAdmin };
  write(u);
  console.log(`Compte ${name} ${isAdmin ? 'administrateur ' : ''}enregistré.`);
})();
