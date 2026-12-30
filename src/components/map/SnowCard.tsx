/**
 * Card of a summit or a pass with snow, or with snow coming. The graph answers the question of a day like
 * that: when the snow level comes down past this place.
 */
import { useId, useState } from 'react';
import { Ficha, Note } from './Ficha';
import { ALL_WEBCAMS } from '../../config/webcams';
import { sunHour } from '../../services/localTime';
import type { SnowPoint } from '../../services/snowField';
import { hourOf, part, snowSpan, type SnowMark } from '../../services/snowMarks';

const metres = (v: number) => `${Math.round(v / 10) * 10}`.replace(/\B(?=(\d{3})+$)/g, '.');
const decimal = (v: number) => v.toFixed(1).replace('.', ',').replace(/^-0,0$/, '0,0');

/** MeteoGalicia's camera at the place, if there is one within walking distance. */
function cameraOf(p: SnowPoint) {
  return ALL_WEBCAMS.find((c) => c.source === 'meteogalicia' && Math.hypot((c.lon - p.lon) * 82, (c.lat - p.lat) * 111) < 3);
}

function LevelGraph({ point }: { point: SnowPoint }) {
  const s = point.series ?? [];
  if (s.length < 2) return null;
  const W = 320; const H = 132; const L = 38; const B = 16;
  const top = Math.max(2000, point.altM + 300, ...s.map(([, m]) => Math.min(m, 2600)));
  const low = Math.min(point.altM, ...s.map(([, m]) => m)) - 250;
  const x = (i: number) => L + (i / (s.length - 1)) * (W - L - 4);
  const y = (m: number) => 4 + ((top - Math.min(top, m)) / (top - low)) * (H - B - 4);
  const line = s.map(([, m], i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)} ${y(m).toFixed(1)}`).join('');
  const barW = Math.max(2, (W - L - 4) / s.length - 1);
  const bar = (mm: number) => Math.min(34, mm * 12 + 3);
  return (
    <svg viewBox={`0 0 ${W} ${H}`} width="100%" role="img" aria-label={`Altura a la que baja la nieve, hora a hora, y ${point.name} a ${metres(point.altM)} metros`} style={{ display: 'block' }}>
      <path d={`${line}L${x(s.length - 1)} 4L${x(0)} 4Z`} fill="#60a5fa" opacity={0.22} />
      {s.map(([t, m, mm], i) => mm >= 0.1 && (
        <rect key={t} x={x(i) - barW / 2} width={barW} y={H - B - bar(mm)} height={bar(mm)} rx={1} fill={m <= point.altM ? '#3b82f6' : '#94a3b8'} />
      ))}
      <path d={line} fill="none" stroke="#3b82f6" strokeWidth={2} strokeLinejoin="round" />
      <line x1={L} x2={W - 4} y1={y(point.altM)} y2={y(point.altM)} stroke="currentColor" strokeWidth={1.2} strokeDasharray="4 3" />
      <text x={W - 4} y={y(point.altM) - 4} textAnchor="end" fontSize={10} fontWeight={600} fill="currentColor">{point.name}, {metres(point.altM)} m</text>
      {[500, 1000, 1500, 2000].filter((m) => m > low && m < top).map((m) => <text key={m} x={L - 5} y={y(m) + 3} textAnchor="end" fontSize={9} fill="currentColor" opacity={0.7}>{metres(m)}</text>)}
      {s.map(([t], i) => hourOf(t) === 0 && <text key={t} x={x(i)} y={H - 4} fontSize={9} fill="currentColor" opacity={0.7} textAnchor="middle">{part(t, { weekday: 'short' })} {part(t, { day: 'numeric' })}</text>)}
    </svg>
  );
}

export function SnowCard({ mark, onClose }: { mark: SnowMark; onClose: () => void }) {
  const { point, kind, words } = mark;
  const titleId = useId();
  const [noPhoto, setNoPhoto] = useState(false);
  const snowing = (point.series ?? []).filter(([, m, mm]) => mm >= 0.1 && m <= point.altM);
  const cam = cameraOf(point);
  const sun = sunHour();
  return (
    <Ficha longitude={point.lon} latitude={point.lat} onClose={onClose} titleId={titleId} mapClickKey={`${kind}:${point.id}`}>
      <div className="gf-head">
        <div className="gf-titles">
          <h2 id={titleId} className="gf-name">{point.name}</h2>
          <div className="gf-sub">{metres(point.altM)} m de altitud</div>
        </div>
      </div>
      {kind === 'possible' ? (
        <>
          <Note icon="snowflake" tone="riesgo">
            <b>Puede dejar {words} de nieve</b>{snowing.length > 1 ? `, ${snowSpan(snowing[0][0], snowing[snowing.length - 1][0])}` : ''}
          </Note>
          <LevelGraph point={point} />
          <p className="gf-credit">Línea azul: altura a la que baja la nieve. Barras azules: horas en que aquí caería nieve; grises, agua. Calculado con la temperatura y la humedad del modelo WRF de MeteoGalicia.</p>
        </>
      ) : (
        <Note icon="snowflake" tone="riesgo">
          <b>Nieve en el suelo{words ? `, ${words}` : ''}</b>{point.grassC != null ? `: a 10 cm de altura no pasa de ${decimal(point.grassC)} °C` : ''}
        </Note>
      )}
      {cam && !noPhoto && sun > 7.5 && sun < 17 && (
        <>
          <img src={cam.imageUrl.replace('https://www.meteogalicia.gal/', '/meteogalicia-api/')} alt={`Cámara de ${cam.name}`} className="gf-photo" onError={() => setNoPhoto(true)} />
          <p className="gf-credit">Cámara de MeteoGalicia, ahora.</p>
        </>
      )}
    </Ficha>
  );
}
