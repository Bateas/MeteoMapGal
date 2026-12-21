/**
 * How much of the free wind a station reads, on its card: a bar for the direction blowing now and, folded, the wheel of
 * the eight directions (the one of three designs kept on 21-dec, in both modes). Measured nightly
 * (station_calibration); stations without a comparable measurement show nothing at all.
 */
import { useEffect, useMemo, useState } from 'react';
import { FoldRow } from './Ficha';
import { fetchStationExposure } from '../../api/stationExposureClient';
import type { StationExposureMap } from '../../services/idwInterpolation';
import { exposureView, exposureSentence, exposureLevel, SECTOR_NAMES, type ExposureLevel } from '../../services/stationExposureView';

const LEVEL_WORDS: Record<ExposureLevel | 'none', string> = {
  full: 've casi todo',
  part: 've parte',
  sheltered: 'abrigada',
  none: 'sin medir',
};

/** The wheel in words, for whoever does not see it. */
function wheelWords(sectors: (number | null)[]): string {
  return sectors
    .map((v, i) => (v == null ? null : `con ${SECTOR_NAMES[i]}, ${Math.round(Math.min(1, v) * 100)} %`))
    .filter(Boolean)
    .join('; ');
}

/** Eight sectors as a ring, the share of each shaded; the stroke from the rim marks where the wind comes from now. */
function ExposureWheel({ sectors, dirDeg }: { sectors: (number | null)[]; dirDeg: number | null }) {
  const R = 34;
  const r = 12;
  const pt = (rad: number, deg: number): [string, string] => {
    const a = ((deg - 90) * Math.PI) / 180;
    return [(rad * Math.cos(a)).toFixed(1), (rad * Math.sin(a)).toFixed(1)];
  };
  const at = (rad: number, deg: number) => pt(rad, deg).join(' ');
  return (
    <svg className="gf-expowheel" width="76" height="76" viewBox="-40 -40 80 80" aria-hidden="true">
      {Array.from({ length: 8 }, (_, i) => {
        const v = sectors[i];
        const level = v == null ? 'none' : exposureLevel(v);
        const a0 = i * 45 - 22.5;
        const a1 = i * 45 + 22.5;
        return (
          <path key={i} data-level={level}
            d={`M${at(R, a0)}A${R} ${R} 0 0 1 ${at(R, a1)}L${at(r, a1)}A${r} ${r} 0 0 0 ${at(r, a0)}Z`} />
        );
      })}
      {dirDeg != null && (
        <>
          <line className="gf-expoarrow" x1={pt(31, dirDeg)[0]} y1={pt(31, dirDeg)[1]} x2="0" y2="0" />
          <circle className="gf-expoarrowdot" r="3" />
        </>
      )}
      <text x="0" y="-36.5" textAnchor="middle">N</text>
    </svg>
  );
}

export function StationExposure({ stationId, dirDeg, speedKt, isStale }: {
  stationId: string;
  dirDeg: number | null | undefined;
  speedKt: number | null;
  isStale: boolean;
}) {
  const [map, setMap] = useState<StationExposureMap | null>(null);
  useEffect(() => {
    let alive = true;
    fetchStationExposure().then((m) => { if (alive) setMap(m); });
    return () => { alive = false; };
  }, []);

  const view = useMemo(
    () => exposureView(stationId, map?.get(stationId), dirDeg, speedKt),
    [stationId, map, dirDeg, speedKt],
  );
  if (!view) return null;

  if (view.kind === 'dead') {
    return <div className="gf-note gf-note--block gc-t-alto" style={{ display: 'block' }}>No sigue el viento de la zona.</div>;
  }

  const tag = !isStale && <span className="gf-expotag">Funciona</span>;
  if (view.kind === 'reference') {
    return (
      <div className="gf-expo">
        {tag}
        <p className="gf-exposay">Es una de las estaciones de referencia del viento libre.</p>
      </div>
    );
  }

  const sentence = exposureSentence(view);
  const wheelDir = view.sector != null && dirDeg != null ? dirDeg : null;
  return (
    <>
      <div className="gf-expo">
        {tag}
        <div className="gf-expobar" aria-hidden="true">
          <i data-level={view.level} style={{ width: `${Math.round(view.ratio * 100)}%` }} />
        </div>
        <p className="gf-exposay">{sentence}</p>
      </div>
      <FoldRow icon="compass" title="Cómo ve el viento según de dónde sople">
        <div className="gf-expofold">
          <ExposureWheel sectors={view.sectors} dirDeg={wheelDir} />
          <span className="sr-only">Parte del viento de los cabos que ve: {wheelWords(view.sectors)}.</span>
          <ul className="gf-expolegend" aria-hidden="true">
            {(Object.keys(LEVEL_WORDS) as (ExposureLevel | 'none')[])
              .filter((k) => k !== 'none' || view.sectors.some((v) => v == null))
              .map((k) => (
              <li key={k}><i data-level={k} aria-hidden="true" />{LEVEL_WORDS[k]}</li>
            ))}
          </ul>
        </div>
        <p className="gf-expofoot">Medido por las tardes contra Ons, Sálvora, Cabo Udra y A Lanzada.</p>
      </FoldRow>
    </>
  );
}
