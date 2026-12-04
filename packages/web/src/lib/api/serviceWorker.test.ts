/**
 * The service worker (sw/sw.js) run in a fake worker scope: what it answers,
 * what it leaves to the network, and how a new version drops the old cache.
 * Also registerServiceWorker.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { registerServiceWorker } from './serviceWorker';

const ORIGIN = 'https://tagave.test';
// vite.config.ts sits outside tsconfig's rootDir (src), so it is loaded by a computed path
const CONFIG = '../../../vite.config';
const { pocketChunks } = (await import(/* @vite-ignore */ CONFIG)) as { pocketChunks: (bundle: Record<string, unknown>) => string[] };
const SOURCE = readFileSync(resolve(import.meta.dirname, '../../../sw/sw.js'), 'utf8');

type Listener = (event: unknown) => void;

interface FakeRequest { url: string; method: string; mode: string; headers: Headers }

function req(path: string, init: { mode?: string; method?: string; headers?: Record<string, string> } = {}): FakeRequest {
  return { url: new URL(path, ORIGIN).href, method: init.method ?? 'GET', mode: init.mode ?? 'cors', headers: new Headers(init.headers ?? {}) };
}

const keyOf = (r: FakeRequest | string) => new URL(typeof r === 'string' ? r : r.url, ORIGIN).href;

function html(body: string, status = 200) {
  const r = new Response(body, { status, headers: { 'content-type': 'text/html; charset=utf-8' } });
  Object.defineProperty(r, 'type', { value: 'basic' });
  return r;
}
function js(body: string, status = 200) {
  const r = new Response(body, { status, headers: { 'content-type': 'text/javascript' } });
  Object.defineProperty(r, 'type', { value: 'basic' });
  return r;
}

/** A worker scope with Map-backed caches; `version`, `precache` and `pocket` are what the build writes in front. */
function boot({ version = 'v1', precache = ['/assets/index-a.js'], pocket = [] as string[], stores = new Map<string, Map<string, Response>>() } = {}) {
  const listeners = new Map<string, Listener>();
  const fetch = vi.fn<(r: FakeRequest | Request | string) => Promise<Response>>();
  const open = async (name: string) => {
    if (!stores.has(name)) stores.set(name, new Map());
    const store = stores.get(name)!;
    return {
      match: async (r: FakeRequest | string) => stores.get(name)?.get(keyOf(r))?.clone(),
      put: async (r: FakeRequest | string, res: Response) => { store.set(keyOf(r), res); },
      add: async (r: Request | string) => {
        const res = await fetch(r as Request);
        if (!res.ok) throw new TypeError('bad status');
        store.set(keyOf(typeof r === 'string' ? r : r.url), res);
      },
    };
  };
  const caches = {
    open,
    keys: async () => [...stores.keys()],
    delete: async (name: string) => stores.delete(name),
    match: async (r: FakeRequest | string, opts: { cacheName?: string; ignoreVary?: boolean } = {}) => {
      const res = opts.cacheName ? stores.get(opts.cacheName)?.get(keyOf(r)) : undefined;
      // as the Cache API: a response that varies on a header the request carries (a kept one carried none) does not match
      const varies = (res?.headers.get('vary') ?? '').split(',').map((h) => h.trim()).filter(Boolean);
      if (res && !opts.ignoreVary && typeof r !== 'string' && varies.some((h) => r.headers.has(h))) return undefined;
      return res ? res.clone() : undefined;
    },
  };
  const self = {
    location: new URL(`${ORIGIN}/sw.js`),
    addEventListener: (type: string, fn: Listener) => listeners.set(type, fn),
    skipWaiting: vi.fn(async () => undefined),
    clients: { claim: vi.fn(async () => undefined) },
  };
  const head = `const SW_VERSION = ${JSON.stringify(version)};\nconst SW_PRECACHE = ${JSON.stringify(precache)};\nconst SW_POCKET = ${JSON.stringify(pocket)};\n`;
  // a worker resolves relative URLs against its own location
  const WorkerRequest = function (input: string, init?: RequestInit) { return new Request(new URL(input, ORIGIN), init); };
  new Function('self', 'caches', 'fetch', 'Request', head + SOURCE)(self, caches, fetch, WorkerRequest);

  /** Dispatches a fetch event; resolves to the response, or null when the worker left it to the network. */
  async function onFetch(request: FakeRequest): Promise<Response | null> {
    let answer: Promise<Response> | null = null;
    const waits: Promise<unknown>[] = [];
    listeners.get('fetch')!({ request, respondWith: (p: Promise<Response>) => { answer = p; }, waitUntil: (p: Promise<unknown>) => { waits.push(p); } });
    if (!answer) return null;
    const res = await (answer as Promise<Response>);
    await Promise.all(waits);
    return res;
  }
  async function lifecycle(type: 'install' | 'activate') {
    const waits: Promise<unknown>[] = [];
    listeners.get(type)!({ waitUntil: (p: Promise<unknown>) => { waits.push(p); } });
    await Promise.all(waits);
  }
  async function onMessage(data: unknown) {
    const waits: Promise<unknown>[] = [];
    listeners.get('message')!({ data, waitUntil: (p: Promise<unknown>) => { waits.push(p); } });
    await Promise.all(waits);
  }
  return { fetch, stores, self, onFetch, lifecycle, onMessage };
}

describe('service worker', () => {
  it('loads a page from the network first and keeps the copy for when the network fails', async () => {
    const sw = boot();
    sw.fetch.mockResolvedValueOnce(html('<p>new build</p>'));
    const first = await sw.onFetch(req('/albums/abc', { mode: 'navigate' }));
    expect(await first!.text()).toBe('<p>new build</p>');
    expect(sw.fetch).toHaveBeenCalledTimes(1);

    sw.fetch.mockRejectedValueOnce(new TypeError('offline'));
    const offline = await sw.onFetch(req('/queue', { mode: 'navigate' }));
    expect(await offline!.text()).toBe('<p>new build</p>');
  });

  it('a page load always asks the network, even with a copy kept (a reload after an update gets the new build)', async () => {
    const sw = boot();
    sw.fetch.mockResolvedValueOnce(html('old')).mockResolvedValueOnce(html('new'));
    await sw.onFetch(req('/', { mode: 'navigate' }));
    const res = await sw.onFetch(req('/', { mode: 'navigate' }));
    expect(await res!.text()).toBe('new');
    expect(sw.fetch).toHaveBeenCalledTimes(2);
  });

  it('passes an error page through and does not keep it', async () => {
    const sw = boot();
    sw.fetch.mockResolvedValueOnce(html('good')).mockResolvedValueOnce(html('bad gateway', 502));
    await sw.onFetch(req('/', { mode: 'navigate' }));
    const res = await sw.onFetch(req('/', { mode: 'navigate' }));
    expect(res!.status).toBe(502);
    sw.fetch.mockRejectedValueOnce(new TypeError('offline'));
    expect(await (await sw.onFetch(req('/', { mode: 'navigate' })))!.text()).toBe('good');
  });

  it('with nothing kept, a failed page load fails as it would without a worker', async () => {
    const sw = boot();
    sw.fetch.mockRejectedValueOnce(new TypeError('offline'));
    await expect(sw.onFetch(req('/', { mode: 'navigate' }))).rejects.toThrow('offline');
  });

  it.each([
    ['/api/auth/callback/x', 'navigate'],
    ['/api/v1/player/stream/t1?format=original', 'no-cors'],
    ['/api/v1/me', 'cors'],
    ['/mc/feed', 'navigate'],
    ['/.well-known/openid-configuration', 'navigate'],
    ['/manifest.webmanifest', 'cors'],
    ['/tagave-mark.svg', 'no-cors'],
  ])('leaves %s (%s) to the network', async (path, mode) => {
    const sw = boot();
    expect(await sw.onFetch(req(path, { mode }))).toBeNull();
    expect(sw.fetch).not.toHaveBeenCalled();
  });

  it('leaves other origins, non-GET requests and ranged asset requests to the network', async () => {
    const sw = boot();
    expect(await sw.onFetch({ ...req('/'), url: 'https://cdn.example/x.js' })).toBeNull();
    expect(await sw.onFetch(req('/login', { mode: 'navigate', method: 'POST' }))).toBeNull();
    expect(await sw.onFetch(req('/assets/a.js', { headers: { range: 'bytes=0-1' } }))).toBeNull();
    expect(sw.fetch).not.toHaveBeenCalled();
  });

  it('serves /assets/ from the cache once fetched; a failed one is not kept', async () => {
    const sw = boot();
    sw.fetch.mockResolvedValueOnce(js('chunk'));
    expect(await (await sw.onFetch(req('/assets/Page-x.js')))!.text()).toBe('chunk');
    expect(await (await sw.onFetch(req('/assets/Page-x.js')))!.text()).toBe('chunk');
    expect(sw.fetch).toHaveBeenCalledTimes(1);

    sw.fetch.mockResolvedValueOnce(js('gone', 404)).mockResolvedValueOnce(js('gone', 404));
    expect((await sw.onFetch(req('/assets/Old-y.js')))!.status).toBe(404);
    expect((await sw.onFetch(req('/assets/Old-y.js')))!.status).toBe(404);
    expect(sw.fetch).toHaveBeenCalledTimes(3);
  });

  it('serves a kept asset that varies on Origin to a module request carrying one (vite preview, ALLOWED_ORIGINS)', async () => {
    const sw = boot();
    const varied = js('entry');
    varied.headers.set('vary', 'Origin');
    sw.fetch.mockResolvedValueOnce(html('<!doctype html>')).mockResolvedValueOnce(varied);
    await sw.lifecycle('install');
    const res = await sw.onFetch(req('/assets/index-a.js', { headers: { origin: ORIGIN } }));
    expect(await res!.text()).toBe('entry');
    expect(sw.fetch).toHaveBeenCalledTimes(2); // the shell and the entry file at install, nothing since
  });

  it('install keeps the shell and the entry files, then takes over at once', async () => {
    const sw = boot({ precache: ['/assets/index-a.js', '/assets/missing.js'] });
    sw.fetch.mockImplementation(async (r) => {
      const url = typeof r === 'string' ? r : r.url;
      if (url.endsWith('/missing.js')) return js('', 404);
      return url.endsWith('.js') ? js('entry') : html('shell');
    });
    await sw.lifecycle('install');
    const store = sw.stores.get('tagave-shell-v1')!;
    expect([...store.keys()].sort()).toEqual([`${ORIGIN}/`, `${ORIGIN}/assets/index-a.js`]);
    expect(sw.self.skipWaiting).toHaveBeenCalled();
  });

  it('a new version drops the old version\'s cache and nothing else', async () => {
    const stores = new Map<string, Map<string, Response>>([
      ['tagave-shell-v1', new Map()],
      ['tagave-shell-v2', new Map()],
      ['someone-else', new Map()],
    ]);
    const sw = boot({ version: 'v2', stores });
    await sw.lifecycle('activate');
    expect([...stores.keys()].sort()).toEqual(['someone-else', 'tagave-shell-v2']);
    expect(sw.self.clients.claim).toHaveBeenCalled();
  });
});

describe('service worker, pocket screens', () => {
  const pocket = ['/assets/CollectionPage-x.js', '/assets/reader-y.wasm'];
  const answer = async (r: FakeRequest | Request | string) => {
    const url = typeof r === 'string' ? r : r.url;
    return url.endsWith('.wasm') ? js('wasm') : js('chunk');
  };

  it('pocket-warm caches every pocket file', async () => {
    const sw = boot({ pocket });
    sw.fetch.mockImplementation(answer);
    await sw.onMessage({ type: 'pocket-warm' });
    expect([...sw.stores.get('tagave-shell-v1')!.keys()].sort()).toEqual(pocket.map((p) => `${ORIGIN}${p}`));
  });

  it('a second pocket-warm fetches nothing already cached', async () => {
    const sw = boot({ pocket });
    sw.fetch.mockImplementation(answer);
    await sw.onMessage({ type: 'pocket-warm' });
    expect(sw.fetch).toHaveBeenCalledTimes(2);
    await sw.onMessage({ type: 'pocket-warm' });
    expect(sw.fetch).toHaveBeenCalledTimes(2);
  });

  it('a file that fails does not stop the others', async () => {
    const sw = boot({ pocket });
    sw.fetch.mockImplementation(async (r) => ((typeof r === 'string' ? r : r.url).endsWith('.js') ? js('', 404) : js('wasm')));
    await sw.onMessage({ type: 'pocket-warm' });
    expect([...sw.stores.get('tagave-shell-v1')!.keys()]).toEqual([`${ORIGIN}/assets/reader-y.wasm`]);
  });

  it('an unknown message caches nothing', async () => {
    const sw = boot({ pocket });
    sw.fetch.mockImplementation(answer);
    await sw.onMessage({ type: 'something-else' });
    await sw.onMessage(undefined);
    expect(sw.fetch).not.toHaveBeenCalled();
  });

  it('/api requests are still left to the network', async () => {
    const sw = boot({ pocket });
    expect(await sw.onFetch(req('/api/v1/pocket/index', { mode: 'cors' }))).toBeNull();
    expect(sw.fetch).not.toHaveBeenCalled();
  });
});

describe('pocketChunks', () => {
  const chunk = (fileName: string, facadeModuleId: string | null, imports: string[] = [], css: string[] = []) =>
    [fileName, { type: 'chunk', fileName, facadeModuleId, imports, isEntry: false, viteMetadata: { importedCss: new Set(css) } }] as const;

  it('picks the pocket screens, what they import, their CSS and the wasm files', () => {
    const bundle = Object.fromEntries([
      chunk('assets/index-a.js', '/src/main.tsx', ['assets/CollectionPage-b.js']),
      chunk('assets/CollectionPage-b.js', '/p/src/features/collection/CollectionPage.tsx', ['assets/shared-c.js'], ['assets/CollectionPage-b.css']),
      chunk('assets/shared-c.js', null),
      chunk('assets/SearchModal-d.js', '/p/src/app/shell/SearchModal.tsx'),
      chunk('assets/barcodeDetect-e.js', '/p/src/lib/offline/barcodeDetect.ts'),
      chunk('assets/Settings-f.js', '/p/src/features/settings/SettingsPage.tsx'),
      ['assets/reader-g.wasm', { type: 'asset', fileName: 'assets/reader-g.wasm', source: new Uint8Array() }],
      ['assets/logo-h.svg', { type: 'asset', fileName: 'assets/logo-h.svg', source: '' }],
    ]);
    expect(pocketChunks(bundle)).toEqual([
      '/assets/CollectionPage-b.css',
      '/assets/CollectionPage-b.js',
      '/assets/SearchModal-d.js',
      '/assets/barcodeDetect-e.js',
      '/assets/reader-g.wasm',
      '/assets/shared-c.js',
    ]);
  });

  it('keeps the barcode reader the scanner loads on demand (zxing-wasm/reader)', () => {
    const bundle = Object.fromEntries([
      chunk('assets/reader-k.js', '/w/node_modules/.pnpm/zxing-wasm@3.1.8/node_modules/zxing-wasm/dist/es/reader/index.js', ['assets/share-l.js']),
      chunk('assets/share-l.js', null),
      chunk('assets/full-m.js', '/w/node_modules/.pnpm/zxing-wasm@3.1.8/node_modules/zxing-wasm/dist/es/full/index.js'),
    ]);
    expect(pocketChunks(bundle)).toEqual(['/assets/reader-k.js', '/assets/share-l.js']);
  });

  it('is empty for a bundle with none of them', () => {
    expect(pocketChunks({})).toEqual([]);
  });
});

describe('registerServiceWorker', () => {
  it('registers /sw.js at the root in a built bundle, once the page has loaded', () => {
    const register = vi.fn(async () => ({}) as ServiceWorkerRegistration);
    const container = { register } as unknown as ServiceWorkerContainer;
    vi.stubGlobal('document', { readyState: 'complete' });
    try {
      expect(registerServiceWorker({ enabled: true, container })).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }
    expect(register).toHaveBeenCalledWith('/sw.js', { scope: '/' });
  });

  it('does nothing in vite dev or without service workers (plain http on a LAN)', () => {
    const register = vi.fn();
    expect(registerServiceWorker({ enabled: false, container: { register } as unknown as ServiceWorkerContainer })).toBe(false);
    expect(registerServiceWorker({ enabled: true, container: undefined })).toBe(false);
    expect(register).not.toHaveBeenCalled();
  });
});
