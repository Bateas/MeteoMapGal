import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { mgBeachLogRow, loggedBeaches } from './mgBeachLog';
import type { BeachForecast } from '../src/services/mgBeach';

const NOON = Date.parse('2026-12-29T11:00:00Z');
const slots = (n: number) => ({ morning: n, afternoon: n, night: n });
const forecast = (updatedAt: number | null): BeachForecast => ({
  id: 2236, name: 'Praia da Lanzada', updatedAt,
  days: [
    { date: '2026-12-29', sea: { morning: 1, afternoon: 2, night: 3 }, rainPct: slots(5), waterC: 14, tMinC: 9, tMaxC: 16, uvMax: 1 },
    { date: '2026-12-30', sea: slots(2), rainPct: slots(55), waterC: 14, tMinC: 8, tMaxC: 14, uvMax: 1 },
  ],
});

describe('MeteoGalicia beach forecast log', () => {
  it('notes today\'s line, and whether it had been updated today', () => {
    expect(mgBeachLogRow(forecast(null), NOON)).toEqual({
      day: '2026-12-29', beachId: 2236, updated: false, updatedAtMs: null,
      seaMorning: 1, seaAfternoon: 2, seaNight: 3, waterC: 14, uvMax: 1,
    });
    const at = Date.parse('2026-12-29T11:10:00Z');
    expect(mgBeachLogRow(forecast(at), NOON)).toMatchObject({ updated: true, updatedAtMs: at });
  });

  it('an update of yesterday is not an update of today', () => {
    expect(mgBeachLogRow(forecast(Date.parse('2026-12-28T11:10:00Z')), NOON)).toMatchObject({ updated: false, updatedAtMs: null });
  });

  it('no line for today, no row', () => {
    expect(mgBeachLogRow(forecast(null), NOON + 5 * 86_400_000)).toBeNull();
  });

  it('asks each beach once, however many spots name it', () => {
    const b = loggedBeaches();
    expect(new Set(b.map((x) => x.beachId)).size).toBe(b.length);
    expect(b.length).toBeGreaterThanOrEqual(5);
    expect(b.length).toBeLessThanOrEqual(12); // a request each, every four hours: keep it a handful
  });

  it('the table exists in the schema with the columns the insert names and the grants it needs', () => {
    const sql = fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8');
    const table = sql.match(/CREATE TABLE IF NOT EXISTS mg_beach_log \(([\s\S]*?)\n\);/);
    expect(table).not.toBeNull();
    for (const col of ['day', 'beach_id', 'updated', 'spot_id', 'first_seen', 'last_seen', 'updated_at', 'sea_morning', 'sea_afternoon', 'sea_night', 'water_c', 'uv_max']) {
      expect(table![1], col).toMatch(new RegExp(`\\n\\s+${col}\\s`));
    }
    expect(table![1]).toContain('PRIMARY KEY (day, beach_id, updated)');
    expect(sql).toContain('GRANT SELECT, INSERT, UPDATE ON mg_beach_log TO meteomap_app;');
  });
});
