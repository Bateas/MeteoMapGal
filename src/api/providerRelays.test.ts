/**
 * The web server relays to Meteoclimatic, SkyX, the IHM tide service and the
 * CESGA SWAN server only the paths the map asks for (nginx.conf: a prefix
 * location that answers 404 plus `location ~ ^/x-api/(...)$`). Open, each prefix
 * relayed ANY path of the provider from our address (external review, 27-nov).
 *
 * Reads each allowed pattern from nginx.conf and every path of those providers
 * in the web code, and checks each one is allowed (a new feature that forgets
 * the list would 404 only in production) and that anything else is not.
 */
import { describe, it, expect } from 'vitest';
import { METEOCLIMATIC_REGIONS } from '../types/meteoclimatic';
import { SECTORS } from '../config/sectors';

// Node modules through a string variable: the app tsconfig carries no Node types.
const [fsModule, urlModule, pathModule] = ['node:fs', 'node:url', 'node:path'];
const { promises: fs } = await import(/* @vite-ignore */ fsModule);
const { fileURLToPath } = await import(/* @vite-ignore */ urlModule);
const path = await import(/* @vite-ignore */ pathModule);

const ROOT: string = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const RELAYS = ['meteoclimatic', 'skyx', 'ihm', 'swan'] as const;

interface DirEntry { name: string; isDirectory(): boolean }

async function sourceFiles(dir: string): Promise<string[]> {
  const out: string[] = [];
  const entries: DirEntry[] = await fs.readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await sourceFiles(p)));
    else if (/\.(ts|tsx)$/.test(entry.name) && !/\.test\.(ts|tsx)$/.test(entry.name)) out.push(p);
  }
  return out;
}

const conf = async (): Promise<string> =>
  (await fs.readFile(path.join(ROOT, 'nginx.conf'), 'utf8')).replace(/\r\n/g, '\n');

async function allowedPattern(name: string): Promise<RegExp> {
  const m = (await conf()).match(new RegExp(`location ~ (\\^/${name}-api/\\S+\\$) \\{`));
  if (!m) throw new Error(`no ${name} location in nginx.conf`);
  return new RegExp(m[1]);
}

/** Every path of the four providers the web code can send, as `/x-api/<path>`. */
async function pathsInCode(): Promise<Map<string, Set<string>>> {
  const found = new Map<string, Set<string>>(RELAYS.map((r) => [r, new Set<string>()]));
  const regions = new Set<string>([...METEOCLIMATIC_REGIONS, ...SECTORS.flatMap((s) => s.meteoclimaticRegions ?? [])]);
  for (const file of await sourceFiles(path.join(ROOT, 'src'))) {
    let text: string = await fs.readFile(file, 'utf8');
    const sn = text.match(/const SKYX_SN = '([^']+)'/);
    if (sn) text = text.replace(/\$\{SKYX_SN\}/g, sn[1]);
    text = text.replace(/\$\{IHM_BASE\}/g, '/ihm-api');
    for (const m of text.matchAll(/\/(meteoclimatic|skyx|ihm|swan)-api\/([A-Za-z0-9_./-]*)(\$\{region\})?/g)) {
      if (!m[2] && !m[3]) continue;
      const set = found.get(m[1])!;
      if (m[3]) for (const r of regions) set.add(`/${m[1]}-api/${m[2]}${r}`);
      else set.add(`/${m[1]}-api/${m[2]}`);
    }
  }
  return found;
}

describe('provider relay allowlists', () => {
  it('let through every path the map uses', async () => {
    const found = await pathsInCode();
    for (const name of RELAYS) {
      const allowed = await allowedPattern(name);
      const paths = found.get(name)!;
      expect(paths.size, name).toBeGreaterThanOrEqual(1);   // a scan that finds nothing proves nothing
      for (const p of paths) expect(p, p).toMatch(allowed);
    }
  });

  it('refuse the root and any other path', async () => {
    for (const name of RELAYS) {
      const allowed = await allowedPattern(name);
      for (const p of ['', 'robots.txt', 'sonda/inventada', '../etc/passwd']) {
        expect(`/${name}-api/${p}`).not.toMatch(allowed);
      }
    }
    expect('/skyx-api/api/v1/pub/device/last/report/OTHER').not.toMatch(await allowedPattern('skyx'));
    expect('/meteoclimatic-api/feed/xml/ESGAL36/x').not.toMatch(await allowedPattern('meteoclimatic'));
  });

  it('every deploy compares the installed site with the repo, changed or not', async () => {
    const script: string = (await fs.readFile(path.join(ROOT, 'tools', 'meteomap-update.sh'), 'utf8')).replace(/\r\n/g, '\n');
    expect(script).toContain('SITE_CONF=/etc/nginx/sites-available/meteomapgal');
    expect(script).toContain(`! cmp -s <(tr -d '\\r' < "$REPO/nginx.conf") <(tr -d '\\r' < "$SITE_CONF")`);
    // Outside the "nginx.conf changed" reminder: drift without a repo change is the case it is for.
    const changedBlock = script.slice(script.indexOf('if [ "$NGINX_CHANGED" = true ]'));
    expect(changedBlock.slice(0, changedBlock.indexOf('\nfi\n'))).not.toContain('SITE_CONF');
  });

  it('the prefix only answers 404 and no prefix location relays', async () => {
    const text = await conf();
    for (const name of RELAYS) {
      expect(text).toMatch(new RegExp(`location /${name}-api/ \\{\\n\\s+return 404;\\n\\s+\\}`));
    }
    // A proxy_pass with a path part cannot live in a regex location, so every relay
    // is a host-only proxy_pass after a rewrite.
    for (const m of text.matchAll(/location ~ \^\/(\w+)-api\/[^\n]*\{([\s\S]*?)\n {4}\}/g)) {
      // `/$1? break` also drops the query string (SkyX, which takes none).
      expect(m[2], m[1]).toMatch(new RegExp(`rewrite \\^/${m[1]}-api/\\(\\.\\*\\)\\$ /\\$1\\?? break;`));
      expect(m[2], m[1]).toMatch(/proxy_pass https:\/\/[a-z0-9.-]+;/);
    }
  });
});

describe('SkyX relay: nobody can use our server to call SkyX', () => {
  const skyxBlock = async (): Promise<string> => {
    const text = await conf();
    const start = text.indexOf('location ~ ^/skyx-api/');
    expect(start).toBeGreaterThan(-1);
    return text.slice(start, text.indexOf('\n    }', start));
  };

  it('only GET reaches the provider', async () => {
    expect(await skyxBlock()).toMatch(/limit_except GET \{ deny all; \}/);
  });

  it('the query string is dropped and the cache key ignores it, so ?x= cannot skip the cache', async () => {
    const block = await skyxBlock();
    expect(block).toMatch(/rewrite \^\/skyx-api\/\(\.\*\)\$ \/\$1\? break;/);
    expect(block).not.toMatch(/proxy_cache_key "\$request_uri"/);
    expect(block).toMatch(/proxy_cache_key "skyx\$uri"/);
  });
});

describe('Meteoclimatic relay: nobody can use our server to call the provider', () => {
  const block = async (): Promise<string> => {
    const text = await conf();
    const start = text.indexOf('location ~ ^/meteoclimatic-api/');
    expect(start).toBeGreaterThan(-1);
    return text.slice(start, text.indexOf('\n    }', start));
  };

  it('only the feeds the map and the sectors read, no other region code', async () => {
    const allowed = await allowedPattern('meteoclimatic');
    const regions = new Set<string>([...METEOCLIMATIC_REGIONS, ...SECTORS.flatMap((s) => s.meteoclimaticRegions ?? [])]);
    for (const r of regions) expect(`/meteoclimatic-api/feed/xml/${r}`).toMatch(allowed);
    for (const r of ['ESGAL99', 'ESMAD28', 'X', 'ESGAL320']) expect(`/meteoclimatic-api/feed/xml/${r}`).not.toMatch(allowed);
  });

  it('only GET, and the query string cannot skip the cache', async () => {
    const b = await block();
    expect(b).toMatch(/limit_except GET \{ deny all; \}/);
    expect(b).toMatch(/rewrite \^\/meteoclimatic-api\/\(\.\*\)\$ \/\$1\? break;/);
    expect(b).not.toMatch(/proxy_cache_key "\$request_uri"/);
    expect(b).toMatch(/proxy_cache_key "meteoclimatic\$uri"/);
  });
});
