/**
 * The survey (POST /api/v1/opina) is anonymous, so the web server logs it without the
 * visitor's address: an exact location with its own access_log lines in formats that
 * carry no $remote_addr nor the Cloudflare header. Requests and status codes are still
 * logged (no `access_log off`), and the JSON keeps the same keys for the parser.
 */
import { describe, it, expect } from 'vitest';

const [fsModule, urlModule, pathModule] = ['node:fs', 'node:url', 'node:path'];
const { promises: fs } = await import(/* @vite-ignore */ fsModule);
const { fileURLToPath } = await import(/* @vite-ignore */ urlModule);
const path = await import(/* @vite-ignore */ pathModule);

const ROOT: string = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const conf: string = await fs.readFile(path.join(ROOT, 'nginx.conf'), 'utf8');

function block(start: string): string {
  const i = conf.indexOf(start);
  if (i < 0) return '';
  let depth = 0;
  for (let j = conf.indexOf('{', i); j < conf.length; j++) {
    if (conf[j] === '{') depth++;
    if (conf[j] === '}' && --depth === 0) return conf.slice(i, j + 1);
  }
  return '';
}

function format(name: string): string {
  const m = conf.match(new RegExp(`log_format ${name}\\b[^;]*;`));
  return m ? m[0] : '';
}

describe('survey log without address', () => {
  const loc = block('location = /api/v1/opina');

  it('has its own exact location', () => {
    expect(loc).not.toBe('');
  });

  it('logs to both files, with formats that carry no address', () => {
    const logs = [...loc.matchAll(/access_log\s+(\S+)\s+(\S+);/g)].map((m) => m[2]);
    expect(logs.sort()).toEqual(['combined_noip', 'loki_noip']);
    expect(loc).not.toMatch(/access_log\s+off/);
    for (const f of logs) {
      const text = format(f);
      expect(text).not.toBe('');
      expect(text).not.toMatch(/\$remote_addr|\$http_cf_connecting_ip|\$http_x_forwarded_for|\$proxy_add_x_forwarded_for/);
    }
  });

  it('keeps the JSON keys of the usual monitoring line', () => {
    const keys = (s: string) => [...s.matchAll(/"(\w+)":/g)].map((m) => m[1]);
    expect(keys(format('loki_noip'))).toEqual(keys(format('loki')));
  });

  it('still reaches the API like the rest of /api/v1/', () => {
    const api = block('location /api/v1/ ');
    for (const line of ['proxy_pass http://127.0.0.1:3001;', 'proxy_hide_header Access-Control-Allow-Origin;', 'limit_req zone=api_limit']) {
      expect(api).toContain(line);
      expect(loc).toContain(line);
    }
  });
});
