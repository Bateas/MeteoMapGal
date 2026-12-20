/**
 * The strong-wind safety alert of now (/api/v1/safety/wind): the same areas the ingestor sends as
 * a push and to Telegram. Null when the API does not answer: the card then says nothing, as it did
 * before the alert existed, and never «no hay viento fuerte».
 */
import type { WindSafetyArea } from '../services/windSafetyCard';

export async function fetchWindSafety(): Promise<WindSafetyArea[] | null> {
  try {
    const res = await fetch('/api/v1/safety/wind', { signal: AbortSignal.timeout(10_000) });
    if (!res.ok) return null;
    const body = (await res.json()) as { areas?: WindSafetyArea[] };
    return Array.isArray(body.areas) ? body.areas : null;
  } catch {
    return null;
  }
}
