/**
 * Banner of the networks that give no data, below the header and only when one is missing.
 *
 * The reader sees fewer stations on the map and cannot know why; this says whose they are. What decides is the
 * age of the data (`services/sourceNotice.ts`), not whether our server answers. It goes away on its own when the
 * network comes back, and once closed it stays closed unless another network drops.
 */

import { memo, useMemo, useState } from 'react';
import { useWeatherStore, type WeatherSource } from '../../store/weatherStore';
import { sourceSilent } from '../../services/sourceNotice';

/**
 * The networks that fill the map. Not here: Weather Underground (silent since October 2026, no news to anybody),
 * SkyX (one station) and IPMA (Portugal).
 */
const MAP_NETWORKS: [source: WeatherSource, name: string][] = [
  ['aemet', 'AEMET'],
  ['meteogalicia', 'MeteoGalicia'],
  ['meteoclimatic', 'Meteoclimatic'],
  ['netatmo', 'Netatmo'],
];

/** One of these missing is enough for the banner; of the others, two. */
const MAIN_NETWORKS: readonly WeatherSource[] = ['aemet', 'meteogalicia'];

export const SourceStatusBanner = memo(function SourceStatusBanner() {
  const [closedFor, setClosedFor] = useState<readonly WeatherSource[]>([]);
  const sourceFreshness = useWeatherStore((s) => s.sourceFreshness);

  // Looked at again with every poll: each one leaves a new map of sources
  const missing = useMemo(
    () => MAP_NETWORKS.filter(([source]) => sourceSilent(source, sourceFreshness.get(source), Date.now())),
    [sourceFreshness],
  );

  const worthSaying = missing.length >= 2 || missing.some(([source]) => MAIN_NETWORKS.includes(source));
  if (!worthSaying || missing.every(([source]) => closedFor.includes(source))) return null;

  // By name: a count says nothing to someone who does not know how many there are
  const names = missing.map(([, name]) => name);
  const list = names.length > 1 ? `${names.slice(0, -1).join(', ')} y ${names[names.length - 1]}` : names[0];

  return (
    <div className="g-theme gc-notice" role="alert" aria-live="polite">
      <span className="gc-dot gc-t-alto" />
      <span className="gc-notice-text">
        <b>{`Faltan datos de ${list}`}</b>
        <span className="gc-note">Ves menos estaciones</span>
      </span>
      <button type="button" onClick={() => setClosedFor(missing.map(([source]) => source))} className="gc-btn gc-btn--plain gc-btn--icon" aria-label="Cerrar aviso">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" aria-hidden="true">
          <path d="M18 6 6 18M6 6l12 12" />
        </svg>
      </button>
    </div>
  );
});
