# kaoto-files

Kaoto (Apache Camel designer) *dans* NYX, avec un sélecteur de worker : on choisit un runner Camel,
son fichier de routes s'affiche, on l'édite, on enregistre — et le worker recharge la nouvelle
version.

Ce dépôt est le code de la page `/kaoto/files/` et du conteneur `kaoto_files` qui la sert. Le
designer seul, `/kaoto/`, est un autre conteneur (`quay.io/kaotoio/kaoto-app`), non concerné ici.

```
navigateur ── /kaoto/files/ ──► nginx (session + privilège `kaoto`)
                                    ├── page Kaoto + sélecteur (`host/`, build ci-dessous)
                                    ├── /kaoto/files/api/*  → conteneur kaoto_files
                                    └── /camel-catalog/*    → conteneur kaoto_files
                                        kaoto_files lit/écrit /data/nyx/camels/<worker>/routes/*.camel.yaml
```

## Contenu

| Chemin | Rôle |
|---|---|
| `server.py` | le conteneur `kaoto_files` : API fichiers (lister, lire, écrire) + fichiers statiques du build |
| `Dockerfile` | image `snuids/kaoto-files` (`python:3.12-alpine` + PyYAML + `web/`) |
| `host/nyx-host.html` | la page servie à `/kaoto/files/` : en-tête (sélecteur worker/fichier, Charger/Enregistrer) et conteneur `#kaoto-editor` |
| `host/nyx-start.tsx` | entrée Vite : monte l'éditeur Kaoto et le côté **hôte** de son pont (`host-bridge`) |
| `host/nyx-host.vite.config.mjs` | config du build de cette page depuis le monorepo KaotoIO/kaoto |

Les fichiers produits par le build (`web/`) ne sont pas versionnés : ils se reconstruisent ci-dessous.

## Construire la page

La page doit être construite **dans le monorepo Kaoto**, pas à part : elle importe `../host-bridge`
et `./webview-entry`, qui ne sont pas exportés par le paquet npm.

```bash
git clone --depth 1 https://github.com/KaotoIO/kaoto.git && cd kaoto
yarn install                       # ~2 min, 2,7 Go de node_modules
cp <ce repo>/host/nyx-host.html packages/ui/
cp <ce repo>/host/nyx-host.vite.config.mjs packages/ui/
cp <ce repo>/host/nyx-start.tsx packages/ui/src/webview/
cd packages/ui && yarn vite build --config nyx-host.vite.config.mjs
# -> packages/ui/dist-nyxhost/  (NyxKaoto.js + chunks + CSS + nyx-host.html)
```

Puis l'image :

```bash
mkdir -p ctx/web && cp -r dist-nyxhost/. ctx/web/ && cp ctx/web/nyx-host.html ctx/web/index.html
docker cp <conteneur kaoto>:/opt/app-root/src/camel-catalog ctx/web/camel-catalog   # 422 Mo bruts
# optionnel : ne garder que le runtime Camel Main (166 Mo), et filtrer index.json
cp server.py Dockerfile ctx/
docker build -t snuids/kaoto-files:vX.Y ctx/
```

Une modification qui ne touche que le CSS ou le HTML de la page n'a pas besoin du monorepo : le
fichier servi est statique (`web/index.html` et `web/nyx-host.html`, même contenu), donc on peut le
corriger dans l'image et reconstruire avec `server.py` + `Dockerfile` + ce `web/` — c'est ainsi que
`v2.3` a été produite. Le corriger **aussi** dans `host/nyx-host.html`, sinon le prochain build propre
le perd.

## Côté nginx

```nginx
location ^~ /kaoto/files/ {  include snippets/kaoto_guard.conf; proxy_pass http://kaoto_files:8099/; }
location ^~ /camel-catalog/ { include snippets/kaoto_guard.conf; proxy_pass http://kaoto_files:8099; }
```

`kaoto_files` n'a **aucune authentification** et ne publie aucun port : nginx est la seule porte.

## Écriture des fichiers

`PUT /api/route?worker=<w>&file=<f>` : nom validé (`*.camel.yaml` / `*.yaml`), chemin confiné à
`/camels`, YAML qui parse en liste non vide, écriture par fichier temporaire + `rename` — le
`WatchService` de Camel ne voit jamais un fichier tronqué.

## Pièges rencontrés (tous coûteux)

1. **`~` dans les `.scss`** : sans `resolve.alias: [{find: /^~/, replacement: ''}]`, PatternFly ne
   compile pas. Et sans `css.preprocessorOptions.scss.silenceDeprecations`, le build râle.
2. **`canvasLayoutDirection`** attend `'Horizontal'` (majuscule), pas `'horizontal'`. Sinon le pont
   répond `Invalid handler response` sans dire lequel.
3. **Le premier document doit être un `init`** : un `host:document:setContent` avec
   `reason: 'hostUpdate'` en premier donne « The host did not initialize the document ».
4. **`resourcesPathPrefix` est vide** quand on monte l'éditeur soi-même : Kaoto demande le catalogue
   sur `/camel-catalog/index.json` en absolu, d'où la `location` dédiée. Changer `base` ne suffit pas.
5. **`host:document:*` ne s'enregistre pas côté hôte** : ces requêtes partent de l'hôte. Les
   `onRequest` valides côté hôte sont les `editor:*`.
6. **Politique de redémarrage** : le chargeur Camel sort en code 1 quand un fichier de routes change.
   Sans `restart: always` sur le service, un enregistrement depuis Kaoto **arrête le worker**
   (constaté en production sur `camelworker2`).
7. **Le CSS de cette page doit rester scopé à son propre en-tête.** Une règle globale
   `button:hover { background: #28303c }` (spécificité 0,1,1) bat
   `.pf-v6-c-card__clickable-action { background: 0 0 }` de PatternFly (0,1,0) : chaque tuile du
   catalogue Kaoto est un `<button>` posé en overlay, donc au survol l'overlay peignait un rectangle
   opaque **sur** le titre et la description — « le catalogue devient noir quand je passe sur un
   composant ». Toutes les règles de la page sont donc préfixées par `header` (corrigé en `v2.3`).

## Licence

BSD 2-Clause — voir [LICENSE](LICENSE).
