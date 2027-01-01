import { create } from 'zustand';
import { devtools } from 'zustand/middleware';
import type { NormalizedStation, NormalizedReading } from '../types/station';
import { MAX_HISTORY_ENTRIES } from '../config/constants';
import { isVisibilityFresh } from '../services/visibilityFreshness';
import { useWeatherSelectionStore } from './weatherSelectionStore';
import { useSectorStore } from './sectorStore';
import { APP_VERSION } from '../config/version';

export type WeatherSource = 'aemet' | 'meteogalicia' | 'meteoclimatic' | 'wunderground' | 'netatmo' | 'skyx' | 'ipma';

export interface SourceStatus {
  lastSuccess: Date | null;
  lastError: Date | null;
  errorMessage: string | null;
  readingCount: number;
  /** How recent its data is (`dataTimeOf`): null = it answered with no reading, absent = nobody said. */
  dataTime?: Date | null;
}

// ── Shallow-compare a reading to detect real changes ────────
// Returns true if the reading has different data from the existing one.
function readingChanged(prev: NormalizedReading | undefined, next: NormalizedReading): boolean {
  if (!prev) return true;
  // Fast path: same timestamp = same data (readings are immutable per fetch)
  if (prev.timestamp.getTime() === next.timestamp.getTime()) return false;
  return true;
}

/** Regional visibility reading (AEMET airports/coastal — independent of active sector).
 *  Used for fog detection across all Galicia regardless of which ría the user is viewing.
 *
 *  CONSUMER CONTRACT: this Map is replaced only on a successful AEMET poll, so
 *  it holds the last known values indefinitely while AEMET is down. Every
 *  consumer MUST gate on `timestamp` (and on distance, when attributing the
 *  reading to a sector) via `services/visibilityFreshness`. */
export interface VisibilityReading {
  stationId: string;
  name: string;
  lat: number;
  lon: number;
  visibility: number; // km — ICAO: <1 = fog, <5 = mist/haze
  timestamp: Date;
  /** Set (METAR only) when the report's present weather is precipitation without fog: the low
   *  visibility is the rain, not fog (6-oct, Santiago 0.8 km in +TSRA). */
  precipitating?: true;
}

interface WeatherState {
  // Data
  stations: NormalizedStation[];
  currentReadings: Map<string, NormalizedReading>;
  readingHistory: Map<string, NormalizedReading[]>;
  /** Regional AEMET visibility (sector-agnostic). Keyed by full stationId (`aemet_1428`). */
  visibilityReadings: Map<string, VisibilityReading>;

  // Epoch counters — increment only when data actually changes.
  // Components can use these for cheap change detection instead of Map references.
  readingsEpoch: number;
  historyEpoch: number;

  // Status
  lastFetchTime: Date | null;
  isLoading: boolean;
  error: string | null;
  sourceFreshness: Map<WeatherSource, SourceStatus>;

  /** True when displaying cached/stale data before fresh fetch completes */
  isUsingCachedData: boolean;

  // Actions
  setStations: (stations: NormalizedStation[]) => void;
  updateReadings: (readings: NormalizedReading[]) => void;
  /** Merge one provider's visibility readings (keys under `prefix`) into the
   *  regional map without touching other providers' entries. Replaces the old
   *  full-refresh setter: with two independent writers (AEMET poll + METAR
   *  poll) a wholesale set from either one would silently erase the other. */
  mergeVisibilityReadings: (readings: VisibilityReading[], prefix: string) => void;
  appendHistory: (readings: NormalizedReading[]) => void;
  setLoading: (loading: boolean) => void;
  setError: (error: string | null) => void;
  pruneHistory: () => void;
  updateSourceStatus: (source: WeatherSource, ok: boolean, count?: number, errorMsg?: string, dataTime?: Date | null) => void;
  /** Persist current readings snapshot to localStorage for offline access */
  cacheSnapshot: () => void;
  /** Load cached readings from localStorage (returns true if cache was loaded) */
  loadFromCache: (sectorId: string) => boolean;
}

// ── Offline cache helpers ────────────────────────────────────
const CACHE_KEY_PREFIX = `meteomap-readings-v${APP_VERSION}-`;
const CACHE_MAX_AGE_MS = 60 * 60 * 1000; // 1 hour — stale beyond this

// Auto-purge offline cache from older app versions
try {
  for (let i = localStorage.length - 1; i >= 0; i--) {
    const key = localStorage.key(i);
    if (key?.startsWith('meteomap-readings-') && !key.startsWith(CACHE_KEY_PREFIX)) {
      localStorage.removeItem(key);
    }
  }
} catch {
  // Ignore
}

// ── PERF: Throttle cacheSnapshot to avoid serializing 90+ station readings
// on every updateReadings() call (~5 sources × 5min = 5 calls per cycle).
// Instead, cache at most every 2s.
let _cacheSnapshotTimer: ReturnType<typeof setTimeout> | null = null;
function scheduleCacheSnapshot(fn: () => void): void {
  if (_cacheSnapshotTimer !== null) return; // already scheduled
  _cacheSnapshotTimer = setTimeout(() => {
    _cacheSnapshotTimer = null;
    fn();
  }, 2_000); // 2 seconds
}

interface CachedSnapshot {
  stations: NormalizedStation[];
  readings: Array<{ stationId: string; data: NormalizedReading }>;
  savedAt: number; // epoch ms
}

function serializeReadings(
  stations: NormalizedStation[],
  readings: Map<string, NormalizedReading>,
): string {
  const snapshot: CachedSnapshot = {
    stations,
    readings: [...readings.entries()].map(([id, r]) => ({
      stationId: id,
      data: { ...r, timestamp: r.timestamp as unknown as Date },
    })),
    savedAt: Date.now(),
  };
  return JSON.stringify(snapshot, (_key, val) =>
    val instanceof Date ? val.toISOString() : val,
  );
}

function deserializeReadings(json: string): CachedSnapshot | null {
  try {
    const raw = JSON.parse(json) as CachedSnapshot;
    // Revive Date objects
    for (const entry of raw.readings) {
      entry.data.timestamp = new Date(entry.data.timestamp as unknown as string);
    }
    return raw;
  } catch {
    return null;
  }
}

export const useWeatherStore = create<WeatherState>()(devtools((set, get) => ({
  stations: [],
  currentReadings: new Map(),
  readingHistory: new Map(),
  visibilityReadings: new Map(),
  readingsEpoch: 0,
  historyEpoch: 0,
  lastFetchTime: null,
  isLoading: false,
  error: null,
  sourceFreshness: new Map(),
  isUsingCachedData: false,

  setStations: (stations) => {
    if (stations.length === 0) {
      // Sector switch: flush any pending snapshot for the old sector before clearing
      if (_cacheSnapshotTimer !== null) {
        clearTimeout(_cacheSnapshotTimer);
        _cacheSnapshotTimer = null;
        get().cacheSnapshot();
      }
      set({
        stations,
        currentReadings: new Map(),
        readingHistory: new Map(),
        readingsEpoch: 0,
        historyEpoch: 0,
        sourceFreshness: new Map(),
      }, undefined, 'setStations/reset');
      // Reset selection state in the dedicated selection store
      useWeatherSelectionStore.getState().resetSelection();
    } else {
      set({ stations }, undefined, 'setStations');
    }
  },

  updateReadings: (readings) => {
    // ── PERF: Skip entirely if nothing to update ──
    if (readings.length === 0) {
      set({ lastFetchTime: new Date() }, undefined, 'updateReadings/empty');
      return;
    }

    const { currentReadings, readingHistory, readingsEpoch } = get();

    // ── PERF: Only create new Maps if at least one reading actually changed ──
    // First pass: detect changes without allocating new Maps
    let hasChanges = false;
    for (const reading of readings) {
      if (readingChanged(currentReadings.get(reading.stationId), reading)) {
        hasChanges = true;
        break;
      }
    }

    if (!hasChanges) {
      // Readings are identical — only update fetch timestamp, no Map mutation.
      // The sources answered and said the same as the saved copy: the copy is confirmed, so it is
      // no longer «saved data after a failed update». Without this a second visit within minutes
      // kept saying the update had failed when it had not.
      set({ lastFetchTime: new Date(), isUsingCachedData: false }, undefined, 'updateReadings/noChange');
      return;
    }

    // ── Something changed: create new Maps (mutate-then-set pattern) ──
    const newCurrent = new Map(currentReadings);
    const newHistory = new Map(readingHistory);
    let historyChanged = false;

    for (const reading of readings) {
      newCurrent.set(reading.stationId, reading);

      // Append to history, dedup by timestamp.
      //
      // A NEW array every time, never a push into the existing one. Cloning the
      // Map is not enough on its own: a component that selects one station's
      // history gets the inner array back, and Zustand compares what the
      // selector returned. Mutating in place leaves that reference identical
      // forever, so the component never re-renders however many readings
      // arrive — it keeps whatever it saw when it mounted.
      //
      // That is what kept the popup sparkline blank. It needs three points and
      // renders nothing below that, so a popup opened on a fresh page load read
      // an empty history and then never learned the history had filled. Closing
      // and reopening the popup "fixed" it, which is the shape of a stale
      // reference rather than of missing data.
      const prev = newHistory.get(reading.stationId) ?? [];
      const exists = prev.some(
        (h) => h.timestamp.getTime() === reading.timestamp.getTime()
      );
      if (!exists) {
        const next = prev.length >= MAX_HISTORY_ENTRIES
          ? [...prev.slice(prev.length - MAX_HISTORY_ENTRIES + 1), reading]
          : [...prev, reading];
        newHistory.set(reading.stationId, next);
        historyChanged = true;
      }
    }

    const { historyEpoch } = get();
    set({
      currentReadings: newCurrent,
      ...(historyChanged ? { readingHistory: newHistory, historyEpoch: historyEpoch + 1 } : {}),
      readingsEpoch: readingsEpoch + 1,
      lastFetchTime: new Date(),
      isUsingCachedData: false,
    }, undefined, 'updateReadings');

    // Auto-cache after successful fresh update (throttled — at most every 30s)
    scheduleCacheSnapshot(() => get().cacheSnapshot());
  },

  mergeVisibilityReadings: (readings, prefix) => {
    const prev = get().visibilityReadings;

    // Keep every entry from OTHER providers untouched; the incoming batch
    // is authoritative only for its own prefix (its stale entries clear).
    const next = new Map<string, VisibilityReading>();
    for (const [id, r] of prev) {
      if (!id.startsWith(prefix)) next.set(id, r);
    }

    // Drop readings that are already stale on arrival (a provider occasionally
    // serves an old batch). This does NOT replace the read-time gate in the
    // consumers — a batch stored fresh here goes stale in place with no
    // further store update to announce it.
    const now = Date.now();
    for (const r of readings) {
      // A wrong-prefix entry would escape its writer's future refreshes and
      // linger forever — refuse cross-provider contamination outright.
      if (!r.stationId.startsWith(prefix)) continue;
      if (!isVisibilityFresh(r, now)) continue;
      next.set(r.stationId, r);
    }

    // Publish only on real change: consumers key off the Map reference, so a
    // no-op set would needlessly re-run every halo/alert subscriber.
    if (next.size === prev.size) {
      let identical = true;
      for (const [id, r] of next) {
        const p = prev.get(id);
        if (!p || p.visibility !== r.visibility || p.timestamp.getTime() !== r.timestamp.getTime()) {
          identical = false;
          break;
        }
      }
      if (identical) return;
    }
    set({ visibilityReadings: next }, undefined, 'mergeVisibilityReadings');
  },

  // Append readings to history only (for model/interpolated data like Open-Meteo).
  // Never touches currentReadings — real-time station data stays untouched.
  appendHistory: (readings) => {
    if (readings.length === 0) return;

    const { readingHistory } = get();
    const newHistory = new Map(readingHistory);
    let changed = false;

    // New array per append, for the reason spelled out at length in
    // updateReadings above. This function had the same in-place push and
    // splice, seventy lines below that explanation — and it matters more here
    // than there, because this is the path that loads history from the backend
    // on startup. That is precisely the batch that would fill a sparkline
    // immediately instead of making it wait a quarter of an hour for live
    // polls; mutated in place, it arrived and nothing noticed.
    // This batch is the stored past and can land after the first live polls, so the result is
    // kept in time order (the trend detectors and charts read the array in order).
    const byStation = new Map<string, NormalizedReading[]>();
    for (const reading of readings) {
      const list = byStation.get(reading.stationId);
      if (list) list.push(reading); else byStation.set(reading.stationId, [reading]);
    }
    for (const [stationId, incoming] of byStation) {
      const prev = newHistory.get(stationId) ?? [];
      const seen = new Set(prev.map((h) => h.timestamp.getTime()));
      const fresh = incoming.filter((r) => {
        const t = r.timestamp.getTime();
        if (seen.has(t)) return false;
        seen.add(t);
        return true;
      });
      if (fresh.length === 0) continue;
      const merged = [...prev, ...fresh].sort((a, b) => a.timestamp.getTime() - b.timestamp.getTime());
      newHistory.set(stationId, merged.length > MAX_HISTORY_ENTRIES ? merged.slice(merged.length - MAX_HISTORY_ENTRIES) : merged);
      changed = true;
    }

    if (changed) {
      set({ readingHistory: newHistory }, undefined, 'appendHistory');
    }
  },

  setLoading: (isLoading) => set({ isLoading }, undefined, 'setLoading'),
  setError: (error) => set({ error }, undefined, 'setError'),

  pruneHistory: () => {
    const { readingHistory } = get();
    const cutoff = Date.now() - 48 * 60 * 60 * 1000; // 48h ago (matches MAX_HISTORY_ENTRIES)
    const newHistory = new Map<string, NormalizedReading[]>();
    let pruned = 0;
    for (const [id, entries] of readingHistory) {
      const fresh = entries.filter((r) => r.timestamp.getTime() > cutoff);
      if (fresh.length > 0) newHistory.set(id, fresh);
      pruned += entries.length - fresh.length;
    }
    if (pruned > 0) {
      set({ readingHistory: newHistory }, undefined, 'pruneHistory');
    }
  },

  updateSourceStatus: (source, ok, count = 0, errorMsg, dataTime) => {
    const { sourceFreshness } = get();
    const newMap = new Map(sourceFreshness);
    const prev = newMap.get(source) ?? { lastSuccess: null, lastError: null, errorMessage: null, readingCount: 0 };
    if (ok) {
      newMap.set(source, { ...prev, lastSuccess: new Date(), readingCount: count, lastError: prev.lastError, errorMessage: null, dataTime });
    } else {
      newMap.set(source, { ...prev, lastError: new Date(), errorMessage: errorMsg ?? 'Error' });
    }
    set({ sourceFreshness: newMap }, undefined, 'updateSourceStatus');
  },
  // ── Offline cache ─────────────────────────────────────────
  cacheSnapshot: () => {
    const { stations, currentReadings } = get();
    if (stations.length === 0 || currentReadings.size === 0) return;
    try {
      const sectorId = useSectorStore.getState().activeSector?.id ?? 'embalse';
      const key = CACHE_KEY_PREFIX + sectorId;
      localStorage.setItem(key, serializeReadings(stations, currentReadings));
    } catch {
      // localStorage full or unavailable — ignore silently
    }
  },

  loadFromCache: (sectorId: string) => {
    try {
      const key = CACHE_KEY_PREFIX + sectorId;
      const raw = localStorage.getItem(key);
      if (!raw) return false;

      const snapshot = deserializeReadings(raw);
      if (!snapshot) return false;

      // Skip if cache is too old (>1h)
      if (Date.now() - snapshot.savedAt > CACHE_MAX_AGE_MS) {
        localStorage.removeItem(key);
        return false;
      }

      const cachedReadings = new Map<string, NormalizedReading>();
      for (const entry of snapshot.readings) {
        cachedReadings.set(entry.stationId, entry.data);
      }

      set({
        stations: snapshot.stations,
        currentReadings: cachedReadings,
        lastFetchTime: new Date(snapshot.savedAt),
        isUsingCachedData: true,
      }, undefined, 'loadFromCache');

      return true;
    } catch {
      return false;
    }
  },
}), { name: 'WeatherStore' }));

// Re-export selection store for discoverability
export { useWeatherSelectionStore } from './weatherSelectionStore';
