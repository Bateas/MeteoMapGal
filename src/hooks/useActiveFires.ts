/**
 * useActiveFires — poll NASA FIRMS hotspots every 30 minutes.
 * Mounted lazy from DeferredHooks (3s after page load).
 *
 * Why 30min cadence: VIIRS satellite passes Galicia ~4-6 times/day and the
 * ingestor stores them once an hour, so a tighter interval would just read
 * the same rows. Visibility-aware so background tabs idle.
 *
 * The store keeps raw hotspot detections. Grouping them into FIRES happens in
 * `selectFireClusters`, which memoises on the stored array so every surface
 * (ticker, map markers, smoke) works off one identical cluster list. Clustering
 * per-surface instead would let them drift apart silently.
 */

import { useCallback } from 'react';
import { fetchActiveFires, fetchFireAttribution, type FirmsFetchResult } from '../api/firmsClient';
import type { FireWithAttribution } from '../types/fire';
import { fetchFireEvents, type FireEvent } from '../api/fireEventsClient';
import { useFireStore } from '../store/fireStore';
import { useVisibilityPolling } from './useVisibilityPolling';

const POLL_INTERVAL = 30 * 60_000; // 30 min

interface FireSetters {
  setFires: (fires: FirmsFetchResult['fires']) => void;
  setAttribution: (links: Map<string, FireWithAttribution>) => void;
  setEvents: (events: FireEvent[]) => void;
}

/**
 * Stores what was answered and leaves the rest as it was. A null is «the server did not answer», and
 * a passing error must not take the fires off the map, the ticker and the smoke: before, it did,
 * because «could not ask» came back as an empty list. What stays on screen ages by its own time
 * (see fireClustering: a detection stops counting as active after 6 hours).
 */
export function storeFireAnswers(
  set: FireSetters,
  result: FirmsFetchResult | null,
  strikeLinks: Map<string, FireWithAttribution> | null,
  events: FireEvent[] | null,
): void {
  if (result) set.setFires(result.fires);
  if (strikeLinks) set.setAttribution(strikeLinks);
  if (events) set.setEvents(events);
}

export function useActiveFires() {
  const setFires = useFireStore((s) => s.setFires);
  const setAttribution = useFireStore((s) => s.setAttribution);
  const setEvents = useFireStore((s) => s.setEvents);

  const fetch = useCallback(async () => {
    // Fires come from what our server stored (the live FIRMS proxy only if
    // that cannot answer); the lightning attribution from our own history.
    // Kept independent so a database hiccup costs the story behind the fire,
    // never the fire itself.
    const [result, attribution, events] = await Promise.all([
      fetchActiveFires(1), // last 24h
      // 3 days: a strike can smoulder 7-18h before the satellite sees the
      // fire, and yesterday's hotspots are still on the map.
      fetchFireAttribution(3),
      // 7 days: EFFIS keeps revising an event's burnt area for days after it
      // starts, and a fire that ran this week still explains today's haze.
      fetchFireEvents(7),
    ]);
    storeFireAnswers({ setFires, setAttribution, setEvents }, result, attribution, events);
  }, [setFires, setAttribution, setEvents]);

  useVisibilityPolling(fetch, POLL_INTERVAL, true, 12_000); // 12s stagger to spread startup load
}
