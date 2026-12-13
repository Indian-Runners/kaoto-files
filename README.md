# kaoto-files

Kaoto (the Apache Camel designer) *inside* NYX, with a worker selector: pick a Camel runner, its route
file opens, you edit it, you save — and the worker reloads the new version.

This repository holds the code of the `/kaoto/files/` page and of the `kaoto_files` container that
serves it. The standalone designer, `/kaoto/`, is another container
(`quay.io/kaotoio/kaoto-app`) and is not covered here.

```
browser ── /kaoto/files/ ──► nginx (session + `kaoto` privilege)
                                ├── Kaoto page + selector (`host/`, build below)
                                ├── /kaoto/files/api/*  → kaoto_files container
                                └── /camel-catalog/*    → kaoto_files container
                                    kaoto_files reads and writes /data/nyx/camels/<worker>/routes/*.camel.yaml
```

## Contents

| Path | Role |
|---|---|
| `server.py` | the `kaoto_files` container: the file API (list, read, write, create from a template) and the static files of the build |
| `Dockerfile` | the `snuids/kaoto-files` image (`python:3.12-alpine` + PyYAML + `web/`) |
| `host/nyx-host.html` | the page served at `/kaoto/files/`: header (worker and file selectors, Reload/Save) and the `#kaoto-editor` container |
| `host/nyx-start.tsx` | the Vite entry: mounts the Kaoto editor and the **host** side of its bridge (`host-bridge`) |
| `host/nyx-host.vite.config.mjs` | the build configuration of that page, run from the KaotoIO/kaoto monorepo |

The files the build produces (`web/`) are not versioned: they are rebuilt below.

## Deep link

`/kaoto/files/?worker=<worker>&file=<file>` selects the worker and the file at boot, which is what the
console links to: a **Kaoto** button on each row of the Camel route monitor, and one in the details
dialog of every Camel process. Both are matched **case-insensitively** — the console names a worker
after its life-sign (`CamelWorker1`) while the route directories are lower case (`camelworker1`) — and
an unknown worker or file falls back to the first entry of the list.

A worker whose routes are still only in Spring XML has no YAML file to open. The page says so instead
of inventing a document: it lists the route ids declared in the worker's `camel-context.xml` and offers
a button that creates the `*.camel.yaml` on save.

## Building the page

The page has to be built **inside the Kaoto monorepo**, not on its own: it imports `../host-bridge` and
`./webview-entry`, which the npm package does not export.

```bash
git clone --depth 1 https://github.com/KaotoIO/kaoto.git && cd kaoto
yarn install                       # ~2 min, 2.7 GB of node_modules
cp <this repo>/host/nyx-host.html packages/ui/
cp <this repo>/host/nyx-host.vite.config.mjs packages/ui/
cp <this repo>/host/nyx-start.tsx packages/ui/src/webview/
cd packages/ui && yarn vite build --config nyx-host.vite.config.mjs
# -> packages/ui/dist-nyxhost/  (NyxKaoto.js + chunks + CSS + nyx-host.html)
```

Then the image:

```bash
mkdir -p ctx/web && cp -r dist-nyxhost/. ctx/web/ && cp ctx/web/nyx-host.html ctx/web/index.html
docker cp <kaoto container>:/opt/app-root/src/camel-catalog ctx/web/camel-catalog   # 422 MB raw
# optional: keep only the Camel Main runtime (166 MB) and filter index.json
cp server.py Dockerfile ctx/
docker build -t snuids/kaoto-files:vX.Y ctx/
```

A change that only touches the page's CSS or HTML does not need the monorepo: the served file is
static (`web/index.html` and `web/nyx-host.html`, same content), so it can be patched in the image and
rebuilt from `server.py` + `Dockerfile` + that `web/` — which is how `v2.3` was produced. Patch
`host/nyx-host.html` **as well**, or the next clean build loses the change.

## On the nginx side

```nginx
location ^~ /kaoto/files/ {  include snippets/kaoto_guard.conf; proxy_pass http://kaoto_files:8099/; }
location ^~ /camel-catalog/ { include snippets/kaoto_guard.conf; proxy_pass http://kaoto_files:8099; }
```

`kaoto_files` has **no authentication** of its own and publishes no port: nginx is the only door. The
guard reads the `nyx_kaoto` cookie — published at login for the accounts that hold the privilege — and
falls back to `nyx_kibananyx`.

## Writing the files

`PUT /api/route?worker=<w>&file=<f>`: the name is validated (`*.camel.yaml` / `*.yaml`), the path is
confined to `/camels`, the YAML must parse as a non-empty list, and the write goes through a temporary
file followed by a `rename` — so Camel's `WatchService` never sees a truncated file. A `GET` on a file
that does not exist answers `404` unless `template=1` is passed, in which case it returns the starter
document the page offers to create.

## Pitfalls (all of them expensive)

1. **`~` in `.scss`**: without `resolve.alias: [{find: /^~/, replacement: ''}]`, PatternFly does not
   compile. And without `css.preprocessorOptions.scss.silenceDeprecations`, the build complains.
2. **`canvasLayoutDirection`** expects `'Horizontal'` (capitalised), not `'horizontal'`. Otherwise the
   bridge answers `Invalid handler response` without saying which handler.
3. **The first document must be an `init`**: a `host:document:setContent` with `reason: 'hostUpdate'`
   as the first exchange gives "The host did not initialize the document".
4. **`resourcesPathPrefix` is empty** when the editor is mounted by hand: Kaoto requests the catalogue
   on `/camel-catalog/index.json` as an absolute path, hence the dedicated `location`. Changing `base`
   is not enough.
5. **`host:document:*` cannot be registered host-side**: those requests originate from the host. The
   valid host-side `onRequest` handlers are the `editor:*` ones.
6. **Restart policy**: the Camel loader exits with code 1 when a route file changes. Without
   `restart: always` on the service, a save from Kaoto **stops the worker** (seen in production on
   `camelworker2`).
7. **The page's CSS must stay scoped to its own header.** A global `button:hover { background: #28303c }`
   (specificity 0,1,1) beats PatternFly's `.pf-v6-c-card__clickable-action { background: 0 0 }` (0,1,0):
   every catalogue tile is a `<button>` laid over its card, so on hover the overlay painted an opaque
   rectangle **over** the title and description — "the catalogue goes black when I hover a component".
   Every rule of the page is therefore prefixed with `header` (fixed in `v2.3`).
8. **The editor fills the frame explicitly.** Kaoto sizes itself in `100vh`, so inside a page with a
   header it overflows by exactly that much and the canvas toolbar (zoom, reset, catalogue) falls below
   the viewport. The shell is given `calc(100vh - 36px)` rather than `100%`: one of its ancestors is
   auto-height, so the percentage resolves to nothing.

## Licence

BSD 2-Clause — see [LICENSE](LICENSE).
