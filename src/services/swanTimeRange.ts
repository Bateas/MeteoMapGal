/**
 * How far ahead the wave model has data, read from its WMS GetCapabilities.
 *
 * 20-dic: the run in force ended 37 h ahead while the slider went to +48 h. The hours past the end
 * answer 400, the tile breaker takes the layer down, and the slider went with it: there was no way
 * back short of turning the layer off and on. The slider now stops at the last hour the model has.
 */

/** Latest instant in the layer's time dimension (WMS 1.3.0 `Dimension` or 1.1.1 `Extent`), or null. */
export function modelTimeEndMs(capabilitiesXml: string): number | null {
  const m = capabilitiesXml.match(/<(?:Dimension|Extent)\s+name="time"[^>]*>([^<]*)</i);
  if (!m) return null;
  let end = -Infinity;
  for (const item of m[1].split(',')) {
    const parts = item.trim().split('/');
    // «start/end/period» or a single instant
    const iso = parts.length >= 2 ? parts[1] : parts[0];
    const t = Date.parse(iso.trim());
    if (Number.isFinite(t) && t > end) end = t;
  }
  return Number.isFinite(end) ? end : null;
}

/**
 * Last whole hour offset (from the start of the current hour) the model covers, capped at `max`.
 * Null when it cannot be read, so the caller keeps its own limit.
 */
export function lastModelHour(capabilitiesXml: string, nowMs: number, max: number): number | null {
  const end = modelTimeEndMs(capabilitiesXml);
  if (end == null) return null;
  const hourStart = Math.floor(nowMs / 3_600_000) * 3_600_000;
  const h = Math.floor((end - hourStart) / 3_600_000);
  return Math.max(0, Math.min(max, h));
}
