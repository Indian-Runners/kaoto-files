/**
 * Entrée NYX : Kaoto + sélecteur de worker, dans une seule page.
 *
 * L'éditeur Kaoto est monté dans cette page (pas d'iframe) ; le pont hôte/éditeur de Kaoto passe
 * par un transport en mémoire. Le côté hôte répond aux requêtes fichiers du designer en appelant
 * l'API `/kaoto/files/api` (conteneur kaoto_files, derrière le garde nginx).
 */
import { createEventBus, createPostMessageBridge } from '../host-bridge';
import { startKaotoWebview } from './webview-entry';

const API = '/kaoto/files/api';

type Handler = (message: unknown) => void;

function memoryPair() {
  const left = new Set<Handler>();
  const right = new Set<Handler>();
  const side = (mine: Set<Handler>, theirs: Set<Handler>) => ({
    send(message: unknown) {
      for (const h of Array.from(theirs)) h(message);
    },
    onMessage(handler: Handler) {
      mine.add(handler);
      return () => mine.delete(handler);
    },
    dispose() {
      mine.clear();
    },
  });
  return [side(left, right), side(right, left)] as const;
}

const [editorTransport, hostTransport] = memoryPair();

let bus: any = null;
let connected = false;
let initialized = false;
let pending: string | null = null;

const state = { worker: '', file: '', revision: 1, dirty: false, hasYaml: false, xmlRoutes: [] as string[] };
const metadata = new Map<string, unknown>();

const uri = () => `file:///camels/${state.worker}/routes/${state.file}`;
const $ = (id: string) => document.getElementById(id);
const status = (text: string) => {
  const el = $('status');
  if (el) el.textContent = text;
};

function ensureElement(id: string, tag: string, parent: HTMLElement): HTMLElement {
  let el = document.getElementById(id);
  if (!el) {
    el = document.createElement(tag);
    el.id = id;
    parent.appendChild(el);
  }
  return el;
}

/** Un worker dont les routes sont en XML : on l'annonce, on n'invente rien — et on vide
 *  l'editeur, sinon le canvas garde les routes du worker precedent. */
async function explainXml() {
  try {
    await pushToEditor('', initialized ? 'hostUpdate' : 'init');
  } catch (e) {
    status('éditeur : ' + (e as Error).message);
  }
  const header = document.querySelector('header') as HTMLElement;
  const note = ensureElement('xml-note', 'span', header);
  note.textContent = state.xmlRoutes.length
    ? `routes XML (non éditables ici) : ${state.xmlRoutes.join(', ')}`
    : `aucune route YAML pour ${state.worker}`;
  (note as HTMLElement).style.cssText = 'font-size:12px;color:#d7a03a;max-width:420px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap';
  const create = ensureElement('create-yaml', 'button', header) as HTMLButtonElement;
  create.textContent = `Créer ${state.file}`;
  create.onclick = () => void createFromTemplate();
  status('ce worker charge ses routes depuis camel-context.xml');
  paint();
}

function hideXmlNote() {
  document.getElementById('xml-note')?.remove();
  document.getElementById('create-yaml')?.remove();
}

async function createFromTemplate() {
  try {
    const query = `/route?worker=${encodeURIComponent(state.worker)}&file=${encodeURIComponent(state.file)}&template=1`;
    const content = await (await api(query)).text();
    await pushToEditor(content, initialized ? 'hostUpdate' : 'init');
    hideXmlNote();
    state.hasYaml = true;
    status('modèle chargé — Enregistrer créera le fichier');
  } catch (e) {
    status('création impossible : ' + (e as Error).message);
  }
}

function paint() {
  const label = $('dirty');
  if (label) label.textContent = state.dirty ? '● non enregistré' : 'enregistré';
  const name = $('current');
  if (name) name.textContent = state.worker ? `${state.worker} / ${state.file}` : '';
}

async function api(path: string, init?: RequestInit) {
  const response = await fetch(API + path, init);
  if (!response.ok) throw new Error(`${response.status} ${await response.text()}`);
  return response;
}

const readFile = async () =>
  await (
    await api(`/route?worker=${encodeURIComponent(state.worker)}&file=${encodeURIComponent(state.file)}`)
  ).text();

async function writeFile(content: string) {
  await api(`/route?worker=${encodeURIComponent(state.worker)}&file=${encodeURIComponent(state.file)}`, {
    method: 'PUT',
    body: content,
  });
  state.dirty = false;
  paint();
}

async function pushToEditor(content: string, reason: 'init' | 'hostUpdate') {
  if (!connected || !bus) {
    pending = content;
    return;
  }
  pending = null;
  state.revision += 1;
  // Le premier document pousse doit etre un `init` : l'editeur refuse de demarrer sur un
  // `hostUpdate` ("The host did not initialize the document").
  const effective = initialized ? reason : 'init';
  await bus.request('host:document:setContent', {
    reason: effective,
    fileUri: uri(),
    content,
    readonly: false,
  });
  initialized = true;
}

async function show(reason: 'init' | 'hostUpdate' = 'init') {
  if (!state.worker || !state.file) return;
  if (!state.hasYaml) return explainXml();
  try {
    const content = await readFile();
    hideXmlNote();
    await pushToEditor(content, reason);
    state.dirty = false;
    paint();
  } catch (e) {
    const message = (e as Error).message;
    if (message.startsWith('404')) return explainXml();
    status('lecture impossible : ' + message);
  }
}

async function save() {
  try {
    const snapshot: any = await bus?.request('host:document:getContent', null);
    await writeFile(snapshot?.content ?? (await readFile()));
    status('enregistré à ' + new Date().toLocaleTimeString());
  } catch (e) {
    status('enregistrement impossible : ' + (e as Error).message);
  }
}

function filesOf(workers: { worker: string; files: string[] }[], name: string): string[] {
  const found = workers.find((x) => x.worker === name);
  return found && found.files.length ? found.files : [`${name}.camel.yaml`];
}

async function selectWorker(
  workers: { worker: string; files: string[]; xmlRoutes?: string[] }[],
  name: string,
  file?: string,
) {
  state.worker = name;
  const found = workers.find((x) => x.worker === name);
  state.hasYaml = Boolean(found && found.files.length);
  state.xmlRoutes = found?.xmlRoutes ?? [];
  const files = filesOf(workers, name);
  const wanted = file ? files.find((f) => f.toLowerCase() === file.toLowerCase()) : undefined;
  state.file = wanted || files[0];
  const f = $('file') as HTMLSelectElement;
  f.innerHTML = files.map((x) => `<option>${x}</option>`).join('');
  f.value = state.file;
  await show('hostUpdate');
}

async function boot() {
  const workers: { worker: string; files: string[]; xmlRoutes?: string[] }[] = (await (await api('/workers')).json()).workers;
  const w = $('worker') as HTMLSelectElement;
  w.innerHTML = workers.map((x) => `<option>${x.worker}</option>`).join('');
  w.onchange = () => void selectWorker(workers, w.value);
  ($('file') as HTMLSelectElement).onchange = () => {
    state.file = ($('file') as HTMLSelectElement).value;
    void show('hostUpdate');
  };
  $('save')!.onclick = () => void save();
  $('reload')!.onclick = () => void show('hostUpdate');
  // Deep link: the console's route table opens `/kaoto/files/?worker=X&file=Y`, so the designer
  // lands on the worker that row belongs to instead of the first one in the list. An unknown
  // worker or file falls back to the normal default.
  // The console names the worker after its life-sign (`CamelWorker2`) while the directories are
  // lower case (`camelworker2`), so the match ignores case on both the worker and the file.
  const query = new URLSearchParams(location.search);
  const wantedWorker = query.get('worker');
  const wantedFile = query.get('file') || undefined;
  const match = wantedWorker
    ? workers.find((x) => x.worker.toLowerCase() === wantedWorker.toLowerCase())
    : undefined;
  if (match) {
    (w as HTMLSelectElement).value = match.worker;
    return selectWorker(workers, match.worker, wantedFile);
  }
  // premier worker qui a deja un fichier de routes : ouvrir un 404 au demarrage ne sert a rien
  const first = workers.find((x) => x.files.length) ?? workers[0];
  if (first) await selectWorker(workers, first.worker);
}

async function main() {
  startKaotoWebview(() => editorTransport as never);

  bus = createEventBus({ role: 'host', onError: (e: Error) => console.error('kaoto bus:', e) });
  const bridge = createPostMessageBridge({
    bus,
    transport: hostTransport as never,
    handshakeTimeoutMs: null,
    onClose: (e: Error) => status('pont fermé : ' + e.message),
  });

  bus.onRequest('editor:resource:getContent', async () => {
    try {
      return { content: await readFile() };
    } catch {
      return { content: null };
    }
  });
  bus.onRequest('editor:resource:save', async (payload: any) => {
    await writeFile(String(payload?.content ?? ''));
    return null;
  });
  bus.onRequest('editor:resource:exists', async () => ({ exists: true }));
  bus.onRequest('editor:resource:delete', async () => ({ success: false }));
  bus.onRequest('editor:resource:getByType', async () => ({ resources: [] }));
  bus.onRequest('editor:file:pick', async () => ({ selection: uri() }));
  bus.onRequest('editor:settings:get', async () => ({
    settings: {
      catalogUrl: '',
      runtimeCatalogName: '',
      testingCatalogName: '',
      nodeLabel: 'description',
      nodeToolbarTrigger: 'onHover',
      colorScheme: 'auto',
      rest: { apicurioRegistryUrl: '', customMediaTypes: [] },
      canvasLayoutDirection: 'Horizontal',
    } as never,
    settingsVersion: 1,
  }));
  bus.onRequest('editor:metadata:get', async (payload: any) => ({
    value: (metadata.get(payload?.key) ?? null) as never,
  }));
  bus.onRequest('editor:metadata:set', async (payload: any) => {
    metadata.set(payload?.key, payload?.value);
    return null;
  });
  bus.onRequest('editor:suggestions:get', async () => ({ suggestions: [] }));
  bus.onRequest('editor:maven:getRuntimeInfo', async () => ({ runtimeInfo: null }));
  bus.onRequest('editor:testReport:get', async () => ({ report: null }));

  bus.on('editor:document:changed', (snapshot: any) => {
    state.revision = snapshot?.revision ?? state.revision;
    state.dirty = true;
    paint();
  });
  bus.on('editor:validation:updated', (payload: any) => {
    const errors = (payload?.notifications ?? []).filter((n: any) => n.severity === 'error').length;
    status(errors ? `${errors} erreur(s) de validation` : 'validé');
  });
  bus.on('editor:notification:raised', (payload: any) => status(payload?.message ?? ''));
  bus.on('editor:ready', () => void (pending !== null ? pushToEditor(pending, 'init') : show('init')));

  await bridge.connect();
  connected = true;
  status('pont connecté');
  if (pending !== null) await pushToEditor(pending, 'init');
  else if (!state.worker) await boot();
  paint();
}

void main()
  .then(() => {
    if (!state.worker) void boot();
  })
  .catch((e) => status('pont : ' + e.message));
