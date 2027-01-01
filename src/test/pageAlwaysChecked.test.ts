/**
 * A new version reaches whoever already had the app at their next visit. On 1-jan-2027, minutes after a deploy, a
 * normal visit still opened the old one: the page went out with no cache header, the browser reused its copy for
 * as long as it saw fit, and the service worker asked through that same copy.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// Node modules through a string variable: the app tsconfig carries no Node types
const [fsModule, urlModule, pathModule] = ['node:fs', 'node:url', 'node:path'];
const { promises: fs } = await import(/* @vite-ignore */ fsModule);
const { fileURLToPath } = await import(/* @vite-ignore */ urlModule);
const path = await import(/* @vite-ignore */ pathModule);
const ROOT: string = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = async (f: string): Promise<string> => (await fs.readFile(path.join(ROOT, f), 'utf8')).replace(/\r\n/g, '\n');
const source = await read('public/sw.js');

type Page = { ok: boolean; body: string; clone: () => Page };
const page = (body: string, ok = true): Page => ({ ok, body, clone: () => page(body, ok) });
type FetchEvent = { request: { url: string; mode: string }; respondWith: (p: Promise<Page>) => void; waitUntil: (p: Promise<unknown>) => void };

let store: Map<string, Page>;
let network: ReturnType<typeof vi.fn>;
let onFetch: (e: FetchEvent) => void;

/** The worker as the browser runs it, over a cache and a network that the test controls. */
beforeEach(() => {
  vi.useFakeTimers();
  store = new Map();
  network = vi.fn();
  const handlers: Record<string, (e: FetchEvent) => void> = {};
  const caches = {
    open: async () => ({ put: async (req: { url: string }, res: Page) => { store.set(req.url, res); } }),
    match: async (req: string | { url: string }) => store.get(typeof req === 'string' ? `https://meteomapgal.com${req}` : req.url),
  };
  const self = {
    location: { href: 'https://meteomapgal.com/sw.js?v=1', origin: 'https://meteomapgal.com' },
    addEventListener: (type: string, fn: (e: FetchEvent) => void) => { handlers[type] = fn; },
  };
  new Function('self', 'caches', 'fetch', source)(self, caches, network);
  onFetch = handlers.fetch;
});
afterEach(() => vi.useRealTimers());

function open(url = 'https://meteomapgal.com/') {
  const background: Promise<unknown>[] = [];
  let answer: Promise<Page> | undefined;
  onFetch({ request: { url, mode: 'navigate' }, respondWith: (p) => { answer = p; }, waitUntil: (p) => { background.push(p); } });
  return { answer: answer!, settled: () => Promise.all(background) };
}

describe('opening the app', () => {
  it('asks the server, not the copy of the browser, and keeps the answer', async () => {
    store.set('https://meteomapgal.com/', page('old'));
    network.mockResolvedValue(page('new'));
    const { answer, settled } = open();
    expect((await answer).body).toBe('new');
    expect(network.mock.calls[0][1]).toEqual({ cache: 'no-cache' });
    await settled();
    expect(store.get('https://meteomapgal.com/')?.body).toBe('new');
  });

  it('without network, the last page that arrived', async () => {
    store.set('https://meteomapgal.com/', page('saved'));
    network.mockRejectedValue(new TypeError('offline'));
    expect((await open().answer).body).toBe('saved');
  });

  it('a link never opened before, without network: the saved start page', async () => {
    store.set('https://meteomapgal.com/', page('saved'));
    network.mockRejectedValue(new TypeError('offline'));
    expect((await open('https://meteomapgal.com/?spot=cesantes').answer).body).toBe('saved');
  });

  it('with a network that does not answer, four seconds and the saved one; the late one is kept', async () => {
    store.set('https://meteomapgal.com/', page('saved'));
    let arrive!: (p: Page) => void;
    network.mockReturnValue(new Promise<Page>((r) => { arrive = r; }));
    const { answer, settled } = open();
    let got: Page | undefined;
    void answer.then((p) => { got = p; });
    await vi.advanceTimersByTimeAsync(3900);
    expect(got).toBeUndefined();
    await vi.advanceTimersByTimeAsync(200);
    expect(got?.body).toBe('saved');
    arrive(page('late'));
    await settled();
    expect(store.get('https://meteomapgal.com/')?.body).toBe('late');
  });

  it('first visit on a slow network, nothing saved: it waits for the page', async () => {
    let arrive!: (p: Page) => void;
    network.mockReturnValue(new Promise<Page>((r) => { arrive = r; }));
    const { answer } = open();
    await vi.advanceTimersByTimeAsync(5000);
    arrive(page('first'));
    expect((await answer).body).toBe('first');
  });

  it('nothing saved and no network: it fails as any page would', async () => {
    network.mockRejectedValue(new TypeError('offline'));
    await expect(open().answer).rejects.toThrow('offline');
  });

  it('an error page is shown, never kept', async () => {
    store.set('https://meteomapgal.com/', page('good'));
    network.mockResolvedValue(page('502', false));
    const { answer, settled } = open();
    expect((await answer).body).toBe('502');
    await settled();
    expect(store.get('https://meteomapgal.com/')?.body).toBe('good');
  });
});

describe('the web server', () => {
  it('tells the browser to ask for the page every time, and nothing about the rest', async () => {
    const conf = await read('nginx.conf');
    expect(conf).toMatch(/map \$sent_http_content_type \$page_cache_control \{\n\s+~\^text\/html\s+"no-cache";\n\s+default\s+"";\n\}/);
    const server = conf.slice(conf.indexOf('server {'), conf.indexOf('location '));
    expect(server).toContain('add_header Cache-Control $page_cache_control;');
    const widget = conf.slice(conf.indexOf('location = /widget.html'));
    expect(widget.slice(0, widget.indexOf('}'))).toContain('add_header Cache-Control "no-cache";');
  });
});
