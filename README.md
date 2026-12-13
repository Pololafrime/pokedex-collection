# Ma collection Pokémon

Ta collection de cartes (en français), avec la cote Cardmarket actualisée automatiquement, tes favoris, et des liens Leboncoin / Vinted plafonnés à un pourcentage de la cote. Aucune dépendance : il suffit de Node.js 18 ou plus récent.

- Prix : API gratuite TCGdex (cote Cardmarket en €, actualisée chaque jour par Cardmarket). Le serveur relit les prix toutes les 12 h et garde un point d'historique par jour.
- Données : un seul fichier `data.json` à côté de `server.js`. **Sauvegarde-le.**
- Mot de passe optionnel (`APP_PASSWORD`) : sans lui, l'appli est ouverte à tous.

## Tester en local

```bash
APP_PASSWORD=monmotdepasse node server.js
# puis ouvre http://127.0.0.1:3000
node test.js && node test-proxy.js   # auto-tests
```

## Installer sur le VPS (Debian/Ubuntu)

```bash
# 1. Node.js (si absent)
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo bash - && sudo apt install -y nodejs

# 2. Récupérer le code (dépôt GitHub)
cd /opt && sudo git clone https://github.com/Pololafrime/pokedex-collection.git
# Déjà installé avant ? Garde tes données : sudo cp /opt/ANCIEN-DOSSIER/data.json /opt/pokedex-collection/

# 3. Service systemd
sudo tee /etc/systemd/system/pokedex.service >/dev/null <<'EOF'
[Unit]
Description=Collection Pokemon
After=network.target

[Service]
WorkingDirectory=/opt/pokedex-collection
ExecStart=/usr/bin/node server.js
Environment=APP_PASSWORD=CHANGE-MOI-mot-de-passe-long
Environment=PORT=3000
Restart=always
User=www-data

[Install]
WantedBy=multi-user.target
EOF
sudo chown -R www-data /opt/pokedex-collection
sudo systemctl enable --now pokedex
```

Mises à jour ensuite : bouton « Mettre à jour l'appli » dans la page (git pull + redémarrage automatique par systemd).

Le serveur n'écoute que sur `127.0.0.1` : on l'expose en HTTPS via nginx (indispensable, sinon le mot de passe circule en clair).

```bash
sudo apt install -y nginx certbot python3-certbot-nginx
sudo tee /etc/nginx/sites-available/pokedex >/dev/null <<'EOF'
server {
  server_name pokemon.mondomaine.fr;
  location / { proxy_pass http://127.0.0.1:3000; proxy_set_header Host $host; }
}
EOF
sudo ln -s /etc/nginx/sites-available/pokedex /etc/nginx/sites-enabled/
sudo nginx -t && sudo systemctl reload nginx
sudo certbot --nginx -d pokemon.mondomaine.fr
```

## Variables

| Variable | Défaut | Rôle |
|---|---|---|
| `APP_PASSWORD` | (aucun) | Mot de passe d'accès, optionnel (ou fichier `.password`). Sans lui, l'appli est ouverte à tous |
| `PORT` / `HOST` | `3000` / `127.0.0.1` | Écoute |
| `REFRESH_HOURS` | `12` | Fréquence d'actualisation des prix |
| `DATA_FILE` | `./data.json` | Emplacement des données |
| `SCAN_MINUTES` | `5` | Intervalle du scan Vinted automatique (doublé à chaque échec, jusqu'à ×12) |
| `SCAN` | (actif) | `off` pour couper le scan Vinted |
| `CURL_IMPERSONATE_DIR` | `/opt/curl-impersonate` | Dossier de curl-impersonate : s'il contient un script `curl_chromeNNN`, les requêtes Vinted l'utilisent (empreinte Chrome, passe Cloudflare) |
| `VINTED_PROXY` | (aucun) | Proxy pour Vinted, `http://login:motdepasse@hôte:port` — ou fichier `.vinted-proxy` (non versionné), relu à chaque scan |

## Achat-revente

- **Marge nette** : chaque annonce affiche ce qu'elle rapporte vraiment (frais Vinted 5 % + 0,70 €, port, commission Cardmarket 5 %), réglable dans « Réglages des frais ». Le top 3 est classé par marge en €, sans les prix suspects.
- **Surveillance** : « Surveiller » suit une carte sans la posséder (quantité 0). Cote perso et prix d'achat max par carte.
- **Achats / ventes** : bouton « Acheté » sur une annonce, puis « Vendu… » ; bénéfice et rendement réels.
- **Flux** (Réglages des frais → « Flux : toutes les nouvelles annonces ») : lit les dernières annonces Pokémon de Vinted toutes les N minutes, reconnaît la carte d'après le titre (nom FR/EN + « numéro/total », index TCGdex), calcule la marge et garde les annonces rentables (badge FLUX, expirent au bout de 24 h). Compte ~0,7 Mo de proxy par lecture.
- **Cartes japonaises** : « + Ajouter » → Japonaise, recherche par nom français (ou identifiant, ex. SV2a-201). Cote Cardmarket de l'édition japonaise ; sur Vinted, seules les annonces qui précisent « jap/japonaise/JP » comptent (et inversement pour les cartes FR).
- **Pause la nuit** (Réglages, par défaut 1 h → 7 h, heure de Paris) : aucun scan automatique, « Scanner maintenant » reste possible.
- **Classeurs** (onglet Classeurs) : classeurs personnalisés, vides ou remplis depuis une extension, en pages de 9 pochettes ; les cartes manquantes sont grisées (boutons Ajouter / Suivre). « Explorer une extension » affiche toutes les cartes d'une extension par son nom.
- **Import d'un tableur** (Collection → Importer) : coller des cellules Excel avec la ligne de titres ; cartes reconnues par lien Cardmarket, code « (sv2a 201) », numéro « 109/108 » ou code promo. Analyse à blanc d'abord ; seules les lignes OK sont importées.
- **Sauvegardes** : copie quotidienne de `data.json` dans `backups/` (30 jours). Les suppressions sont tracées dans `journalctl -u pokedex`.

## Bons plans (Leboncoin / Vinted)

Le serveur scanne **Vinted** tout seul toutes les ~5 min pour chaque favori (API interne du site ; contraire à ses conditions d'utilisation, l'IP du VPS peut être bloquée — l'état s'affiche dans l'onglet Annonces). Leboncoin bloque les serveurs : pas de scan automatique.
- **Onglet Favoris** : un clic ouvre la recherche Leboncoin ou Vinted, avec un prix max fixé à X % de la cote.
- **Onglet Annonces** : Claude scanne tes favoris (liste sur `/api/watchlist`) et envoie les annonces trouvées sur `/api/deals`. Elles sont fusionnées par URL, avec l'écart par rapport à la cote (moyenne 30 j) et les baisses de prix ; une annonce absente des scans depuis 3 jours disparaît. Envoi manuel possible :

```bash
curl -u moi:MOTDEPASSE -H 'Content-Type: application/json' \
  -d '{"deals":[{"title":"Dracaufeu VMAX 136/189","price":70,"url":"https://www.vinted.fr/items/…","site":"Vinted","cardKey":"swsh3-136"}]}' \
  https://pokemon.mondomaine.fr/api/deals
```

## Comptes (partager l'appli)

Depuis le site : bouton « Comptes » en haut (le premier compte créé devient administrateur). Ou sur le VPS :

```
node user.js add sylvain      # premier compte = administrateur (annonces, scans, réglages)
node user.js add frere        # autre compte : sa propre collection et ses classeurs
node user.js list
node user.js del frere
```

Le mot de passe est demandé au clavier. Dès qu'un compte existe, tout le monde doit se connecter (`/login`).
Pas besoin de redémarrer. Les comptes sont dans `.users.json`, les collections des autres comptes dans `data.json` (clé `users`).
