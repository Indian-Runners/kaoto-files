#!/usr/bin/env python3
"""Selecteur de routes Camel pour NYX — sert une page + une petite API fichiers.

Derriere nginx (`/kaoto/files/`), qui porte le controle de session et le privilege `kaoto` :
ce service ne fait AUCUNE authentification et ne doit pas etre joignable directement.

Endpoints (prefixe retire par nginx) :
  GET  /                  page de selection
  GET  /api/workers       {"workers":[{"worker":"camelworker2","files":["x.camel.yaml"]}]}
  GET  /api/route?worker=<w>&file=<f>   le YAML en text/plain
  PUT  /api/route?worker=<w>&file=<f>   ecrit le YAML (valide avant d'ecrire)
"""
import json
import os
import re
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlparse, parse_qs

ROOT = Path(os.environ.get("CAMELS_DIR", "/camels"))
WEB = Path(os.environ.get("WEB_DIR", "/web"))
NAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]*\.(camel\.yaml|yaml)$")
WORKER_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]*$")
MAX_BYTES = 512 * 1024

try:
    import yaml  # PyYAML, pour refuser un fichier qui ne parse pas
except Exception:  # pragma: no cover
    yaml = None

TEMPLATE = """# {worker} - nouveau fichier de routes (Kaoto).
# Le fichier n'existait pas : Enregistrer le creera. Le worker le chargera au prochain
# redemarrage (le chargeur surveille ce repertoire).
- route:
    id: {worker}-new
    from:
      uri: "timer:{worker}"
      parameters:
        period: 10000
      steps:
        - to:
            uri: "log:{worker}"
"""

PAGE = """<!doctype html>
<html lang="fr"><head><meta charset="utf-8"><title>Routes Camel — NYX</title>
<style>
 body{font:14px/1.4 system-ui,sans-serif;margin:0;background:#0f1116;color:#e6e6e6}
 header{display:flex;gap:.6rem;align-items:center;padding:.7rem 1rem;background:#171a21;border-bottom:1px solid #262b36}
 select,button{font:inherit;padding:.35rem .5rem;border-radius:6px;border:1px solid #39404e;background:#1e232d;color:#e6e6e6}
 button{cursor:pointer}button:hover{background:#28303c}
 main{display:grid;grid-template-columns:1fr 1fr;gap:1rem;padding:1rem}
 textarea{width:100%;height:calc(100vh - 9rem);font:12px/1.5 ui-monospace,monospace;background:#12151c;color:#dfe6f2;border:1px solid #262b36;border-radius:8px;padding:.6rem}
 #status{font-size:12px;color:#8b95a7}
 a{color:#7cc4ff}
</style></head><body>
<header>
  <strong>Routes Camel</strong>
  <select id="worker"></select><select id="file"></select>
  <button id="load">Charger</button><button id="save">Enregistrer</button>
  <a href="/kaoto/" target="_blank">Ouvrir Kaoto ↗</a>
  <span id="status"></span>
</header>
<main>
  <textarea id="yaml" spellcheck="false" placeholder="Choisis un worker puis Charge"></textarea>
  <div>
    <p><strong>Mode d'emploi</strong></p>
    <ol>
      <li>Choisis le worker et le fichier, puis <em>Charger</em>.</li>
      <li>Colle le YAML dans Kaoto (bouton <em>Import</em>) ou édite-le ici.</li>
      <li>Après édition dans Kaoto, colle le YAML exporté ici et <em>Enregistrer</em>.</li>
      <li>Le worker redémarre seul : le chargeur surveille le répertoire <code>routes/</code>.</li>
    </ol>
    <p id="meta"></p>
  </div>
</main>
<script>
const S = "/kaoto/files";
async function j(u, o){const r=await fetch(u,o); if(!r.ok) throw new Error(r.status+" "+(await r.text())); return r;}
async function workers(){
  const d = await (await j(S+"/api/workers")).json();
  window.__w = d.workers;
  const w = document.getElementById("worker");
  w.innerHTML = d.workers.map(x=>`<option>${x.worker}</option>`).join("");
  const f = document.getElementById("file");
  const cur = d.workers.find(x=>x.worker===w.value) || d.workers[0];
  const opts = (c) => (c && c.files.length ? c.files : [`${w.value}.camel.yaml`]).map(x=>`<option>${x}</option>`).join("");
  f.innerHTML = opts(cur);
  w.onchange = () => { const c=d.workers.find(x=>x.worker===w.value); f.innerHTML=opts(c); };
}
async function load(){
  const w=document.getElementById("worker").value, f=document.getElementById("file").value;
  const r = await j(`${S}/api/route?worker=${encodeURIComponent(w)}&file=${encodeURIComponent(f)}`);
  document.getElementById("yaml").value = await r.text();
  document.getElementById("status").textContent = "chargé " + new Date().toLocaleTimeString();
}
async function save(){
  const w=document.getElementById("worker").value, f=document.getElementById("file").value;
  const body=document.getElementById("yaml").value;
  await j(`${S}/api/route?worker=${encodeURIComponent(w)}&file=${encodeURIComponent(f)}`,{method:"PUT",body});
  document.getElementById("status").textContent = "enregistré " + new Date().toLocaleTimeString();
}
document.getElementById("load").onclick = () => load().catch(e=>document.getElementById("status").textContent = "erreur: "+e.message);
document.getElementById("save").onclick = () => save().catch(e=>document.getElementById("status").textContent = "erreur: "+e.message);
workers().catch(e=>document.getElementById("status").textContent = "erreur: "+e.message);
</script></body></html>
"""


ROUTE_ID_RE = re.compile(r"<route\b[^>]*\bid\s*=\s*\"([^\"]+)\"")


def xml_routes(worker_dir):
    """Ids des routes declarees dans le camel-context.xml, dans l'ordre du fichier.

    Kaoto n'ouvre que du YAML : pour un worker dont les routes vivent encore en XML, la page
    doit annoncer ce qui tourne reellement plutot que d'inventer un document."""
    context = worker_dir / "camel-context.xml"
    try:
        text = context.read_text(encoding="utf-8", errors="replace")
    except OSError:
        return []
    return ROUTE_ID_RE.findall(text)


def workers():
    out = []
    if not ROOT.is_dir():
        return out
    for d in sorted(ROOT.iterdir()):
        # Un worker = un repertoire qui porte son camel-context.xml. Il apparait meme sans
        # routes/ : c'est ainsi qu'on cree la premiere route YAML d'un worker encore en XML.
        if not d.is_dir() or not WORKER_RE.match(d.name):
            continue
        if not (d / "camel-context.xml").is_file() and not (d / "routes").is_dir():
            continue
        routes = d / "routes"
        files = []
        if routes.is_dir():
            files = sorted(p.name for p in routes.iterdir() if p.is_file() and NAME_RE.match(p.name))
        out.append({"worker": d.name, "files": files,
                    "xmlRoutes": [] if files else xml_routes(d)})
    return out


def resolve(worker, name):
    if not WORKER_RE.match(worker or "") or not NAME_RE.match(name or ""):
        return None
    path = (ROOT / worker / "routes" / name).resolve()
    try:
        path.relative_to(ROOT.resolve())
    except ValueError:
        return None
    return path


class Handler(BaseHTTPRequestHandler):
    server_version = "nyx-kaoto-files/1.0"

    def _send(self, code, body, ctype="application/json"):
        data = body.encode() if isinstance(body, str) else body
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        u = urlparse(self.path)
        if u.path == "/kaoto" :
            return self._send(200, PAGE, "text/html; charset=utf-8")
        if u.path in ("/", "/index.html"):
            index = WEB / "index.html"
            if index.is_file():  # build Kaoto + selecteur (si present dans l'image)
                return self._send(200, index.read_bytes(), "text/html; charset=utf-8")
            return self._send(200, PAGE, "text/html; charset=utf-8")
        if u.path == "/api/workers":
            return self._send(200, json.dumps({"workers": workers()}))
        if u.path == "/api/route":
            q = parse_qs(u.query)
            path = resolve((q.get("worker") or [""])[0], (q.get("file") or [""])[0])
            if path is None:
                return self._send(404, json.dumps({"error": "not found"}))
            if not path.is_file():
                # Pas de fichier : on ne fabrique un document de depart que si l'appelant le
                # demande (`template=1`). Servir un modele d'office faisait afficher dans Kaoto
                # des routes qui n'existent pas, a la place de celles du camel-context.xml.
                worker = (q.get("worker") or [""])[0]
                if (q.get("template") or [""])[0] != "1" or not (ROOT / worker).is_dir():
                    return self._send(404, json.dumps({"error": "no yaml file", "worker": worker}))
                return self._send(200, TEMPLATE.format(worker=worker), "text/plain; charset=utf-8")
            return self._send(200, path.read_text(encoding="utf-8"), "text/plain; charset=utf-8")
        # fichiers statiques du build (JS, CSS, assets)
        if WEB.is_dir():
            target = (WEB / u.path.lstrip("/")).resolve()
            try:
                target.relative_to(WEB.resolve())
            except ValueError:
                return self._send(403, json.dumps({"error": "hors racine"}))
            if target.is_file():
                ctype = {
                    ".js": "text/javascript; charset=utf-8",
                    ".css": "text/css; charset=utf-8",
                    ".svg": "image/svg+xml",
                    ".json": "application/json",
                    ".woff2": "font/woff2",
                    ".png": "image/png",
                    ".map": "application/json",
                }.get(target.suffix, "application/octet-stream")
                return self._send(200, target.read_bytes(), ctype)
        self._send(404, json.dumps({"error": "not found"}))

    def do_PUT(self):
        u = urlparse(self.path)
        if u.path != "/api/route":
            return self._send(404, json.dumps({"error": "not found"}))
        q = parse_qs(u.query)
        worker, name = (q.get("worker") or [""])[0], (q.get("file") or [""])[0]
        path = resolve(worker, name)
        if path is None:
            return self._send(400, json.dumps({"error": "nom invalide"}))
        length = int(self.headers.get("Content-Length") or 0)
        if length <= 0 or length > MAX_BYTES:
            return self._send(413, json.dumps({"error": "taille invalide"}))
        body = self.rfile.read(length).decode("utf-8", "replace")
        if yaml is not None:
            try:
                parsed = yaml.safe_load(body)
            except Exception as e:
                return self._send(400, json.dumps({"error": "YAML invalide: %s" % e}))
            if not isinstance(parsed, list) or not parsed:
                return self._send(400, json.dumps({"error": "un fichier de routes est une liste non vide"}))
        path.parent.mkdir(parents=True, exist_ok=True)
        tmp = path.with_suffix(path.suffix + ".tmp")
        tmp.write_text(body, encoding="utf-8")
        os.replace(tmp, path)  # atomique : le WatchService ne voit jamais un fichier tronque
        print("saved %s (%d o)" % (path, len(body)), flush=True)
        self._send(200, json.dumps({"ok": True, "file": str(path), "at": time.time()}))


if __name__ == "__main__":
    port = int(os.environ.get("PORT", "8099"))
    print("nyx-kaoto-files on :%d, camels root %s" % (port, ROOT), flush=True)
    ThreadingHTTPServer(("0.0.0.0", port), Handler).serve_forever()
