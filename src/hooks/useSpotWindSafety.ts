/**
 * useSpotWindSafety — the strong-wind safety alert that covers one spot, while its card is open.
 *
 * Asks the API every 5 min (the ingestor's cycle) only while a card is mounted: the alert is rare
 * and the card is where a push lands. Demo: `?simwind=<spotId>` or `?simwind=<spotId>,peligro`.
 */
import { useCallback, useState } from 'react';
import { useVisibilityPolling } from './useVisibilityPolling';
import { fetchWindSafety } from '../api/windSafetyClient';
import { simulatedWindSafety, windSafetyForSpot, type WindSafetyArea } from '../services/windSafetyCard';

const POLL_MS = 5 * 60_000;

function simParam(): string | null {
  try {
    return typeof window === 'undefined' ? null : new URLSearchParams(window.location.search).get('simwind');
  } catch {
    return null;
  }
}

export function useSpotWindSafety(spotId: string | null | undefined): WindSafetyArea | null {
  const [areas, setAreas] = useState<WindSafetyArea[] | null>(null);
  const poll = useCallback(async () => {
    const sim = simParam();
    setAreas(sim ? simulatedWindSafety(sim, Date.now()) : await fetchWindSafety());
  }, []);
  useVisibilityPolling(poll, POLL_MS, !!spotId);
  return spotId ? windSafetyForSpot(areas, spotId) : null;
}
