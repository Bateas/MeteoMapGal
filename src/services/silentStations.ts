/**
 * The stations a spot leans on (its preferredStations) that have gone silent. 19-dic: Illas Cíes
 * was silent 6 h and O Viso 9 h, and the spot cards went on as if nothing. Same threshold and words
 * as the silent buoys (silentLabel, 3 h), so a network that is only late does not trigger it.
 * Only stations the map knows and that measure wind.
 */
import type { NormalizedStation, NormalizedReading } from '../types/station';
import { silentLabel } from './buoyUtils';
import { titleCaseStation } from './spotScoringEngine';

export interface SilentStation { id: string; name: string; label: string }

export function silentPreferredStations(
  preferredIds: readonly string[] | undefined,
  stations: readonly NormalizedStation[],
  readings: ReadonlyMap<string, NormalizedReading>,
  nowMs = Date.now(),
): SilentStation[] {
  const out: SilentStation[] = [];
  for (const id of preferredIds ?? []) {
    const st = stations.find((s) => s.id === id);
    if (!st || st.tempOnly) continue;
    const label = silentLabel(readings.get(id)?.timestamp ?? null, nowMs);
    if (label != null) out.push({ id, name: titleCaseStation(st.name), label });
  }
  return out;
}
