/**
 * A wrong path under /api/v1 answers a plain 404. It used to append every route of the API, so
 * anyone probing one wrong path got the whole map (external review, 27-nov). The handler lives in
 * the request switch of api.ts, which needs a database to run, so this reads the source.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const API = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'api.ts'), 'utf8');

describe('API 404', () => {
  it('does not list the routes', () => {
    expect(API).not.toMatch(/Available endpoints/i);
    expect(API).not.toMatch(/error\([^)]*Object\.keys\(routes\)/s);
  });

  it('answers a plain Not found for an unknown route', () => {
    const branch = API.slice(API.indexOf('const handler = routes[pathname];'));
    expect(branch).toMatch(/^const handler = routes\[pathname\];\s*\n\s*if \(!handler\) \{[\s\S]*?error\(res, 'Not found', 404, origin\);/);
  });
});
