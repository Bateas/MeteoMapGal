/**
 * What each poll writes down about a network: that it answered, and how recent its data is. Without the second,
 * an answer with no station in it counted as a network that works.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, cleanup, waitFor } from '@testing-library/react';
import type { HistoryReading } from '../api/historyClient';
import type { NormalizedStation } from '../types/station';

const h = vi.hoisted(() => ({
  stations: [] as unknown[],
  rows: {} as Record<string, unknown[]>,
  poll: null as null | (() => Promise<void>),
}));

vi.mock('./useStations', () => ({ useStations: () => ({ stations: h.stations, retry: () => {} }) }));
vi.mock('./useAutoRefresh', () => ({
  useAutoRefresh: (fn: () => Promise<void>) => { h.poll = fn; return { lastRefresh: null, isPolling: false, forceRefresh: fn }; },
}));
vi.mock('../api/recentReadingsClient', () => ({ fetchRecentReadings: async () => [] }));
vi.mock('../api/meteogaliciaClient', () => ({ fetchLatestForStations: async () => { throw new Error('down'); } }));
vi.mock('../api/aemetFromApi', async (orig) => ({
  ...(await orig<typeof import('../api/aemetFromApi')>()),
  fetchAemetFromApi: async () => { throw new Error('empty'); },
}));
vi.mock('../api/aemetClient', () => ({ fetchAllObservations: async () => [], isAemetRateLimited: () => false, aemetCooldownRemaining: () => 0 }));
vi.mock('../api/historyClient', async (orig) => ({
  ...(await orig<typeof import('../api/historyClient')>()),
  fetchLatestReadings: async (_id: undefined, source: string) => h.rows[source] ?? [],
}));

import { useWeatherData } from './useWeatherData';
import { useWeatherStore } from '../store/weatherStore';
import { sourceSilent } from '../services/sourceNotice';

const station = (id: string, source: NormalizedStation['source']) => ({ id, source, name: id, lat: 42.3, lon: -8.1, altitude: 100 }) as NormalizedStation;
const row = (id: string, minAgo: number) => ({ station_id: id, time: new Date(Date.now() - minAgo * 60_000).toISOString(), temperature: 10 }) as unknown as HistoryReading;
const statusOf = (s: 'aemet' | 'meteogalicia') => useWeatherStore.getState().sourceFreshness.get(s);
const silent = (s: 'aemet' | 'meteogalicia') => sourceSilent(s, statusOf(s), Date.now());

async function poll() {
  renderHook(() => useWeatherData());
  await waitFor(() => expect(h.poll).not.toBeNull());
  await h.poll!();
}

beforeEach(() => {
  h.stations = []; h.rows = {}; h.poll = null;
  useWeatherStore.setState({ sourceFreshness: new Map() });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe('what a poll says of each network', () => {
  it('no AEMET station on the list: AEMET is missing, not «nobody asked»', async () => {
    h.stations = [station('mg_1', 'meteogalicia')];
    h.rows = { meteogalicia: [row('mg_1', 12)] };
    await poll();
    expect(silent('aemet')).toBe(true);
    expect(silent('meteogalicia')).toBe(false);
  });

  it('AEMET answers with nothing for its stations: missing', async () => {
    h.stations = [station('aemet_1701X', 'aemet'), station('mg_1', 'meteogalicia')];
    h.rows = { meteogalicia: [row('mg_1', 12)] };
    await poll();
    expect(statusOf('aemet')).toMatchObject({ readingCount: 0, dataTime: null });
    expect(silent('aemet')).toBe(true);
  });

  it('MeteoGalicia answers with readings an hour old: it answered, and it is missing', async () => {
    h.stations = [1, 2, 3, 4].map((n) => station(`mg_${n}`, 'meteogalicia'));
    h.rows = { meteogalicia: [1, 2, 3, 4].map((n) => row(`mg_${n}`, 60)) };
    await poll();
    expect(statusOf('meteogalicia')?.readingCount).toBe(4);
    expect(silent('meteogalicia')).toBe(true);
  });

  it('no MeteoGalicia station on the list: missing', async () => {
    h.stations = [station('aemet_1701X', 'aemet')];
    await poll();
    expect(silent('meteogalicia')).toBe(true);
  });
});
