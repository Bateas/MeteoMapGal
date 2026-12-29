/**
 * Snow on the relief. White: there is snow on the ground, by the mountain stations, more solid the
 * thicker it is. White dots: it may snow in the next 48 h, bigger where more is expected. Each range carries a
 * flake and the day it starts; closer it says the centimetres, closer still the name and the hour, and a tap
 * opens its card.
 *
 * It draws only when there is something to say, so on most days it costs one small request. Demo links:
 * `?simnieve=real` is 19 to 21-dec-2026 as the stations measured it, `?simnieve=posible` the forecast of 29-dec,
 * and `?simnieve` both.
 */
import { memo, useEffect, useMemo, useState } from 'react';
import { Source, Layer, Marker, useMap, type SourceProps } from 'react-map-gl/maplibre';
import { loadElevationSampler, lngLatToTileXY, type Bbox } from '../../api/demElevation';
import { fetchSnow } from '../../api/snowClient';
import { paintSnow, paintVeil, snowAmounts, snowDepthWords, snowDots, snowMmAt, type SnowGrid, type SnowKind, type SnowPoint, type SnowState } from '../../services/snowField';
import { snowDay, snowLabel, snowMarks } from '../../services/snowMarks';
import { useVisibilityPolling } from '../../hooks/useVisibilityPolling';
import { useSectorStore } from '../../store/sectorStore';
import { resolveStyleId, useMapStyleStore } from '../../store/mapStyleStore';
import { useThemeStore } from '../../store/themeStore';
import { WeatherIcon } from '../icons/WeatherIcons';
import { SnowCard } from './SnowCard';

const POLL_MS = 15 * 60_000;
/** November to April. Out of it nobody asks. */
const SNOW_MONTHS = [10, 11, 0, 1, 2, 3];
/** The zones whose map reaches the mountains with stations. */
const SNOW_SECTORS = ['galicia', 'embalse'];
const ZOOM = 9;
const TILE = 256;
const CELL_M = 226;
const UP = 3;
const AREA: Bbox = { west: -8.6, east: -6.05, south: 41.7, north: 43.75 };

const simMode = (): string | null => (typeof window === 'undefined' ? null : new URLSearchParams(window.location.search).get('simnieve'));

function lonLatOf(px: number, py: number): { lon: number; lat: number } {
  const n = 2 ** ZOOM * TILE;
  return { lon: (px / n) * 360 - 180, lat: (Math.atan(Math.sinh(Math.PI * (1 - (2 * py) / n))) * 180) / Math.PI };
}

interface Ground { grid: SnowGrid; corners: [number, number][] }
let groundOnce: Promise<Ground> | null = null;

/** Heights of the area, read once per page: they do not change and take most of the time. */
function loadGround(): Promise<Ground> {
  groundOnce ??= (async () => {
    const nw = lngLatToTileXY(AREA.west, AREA.north, ZOOM);
    const se = lngLatToTileXY(AREA.east, AREA.south, ZOOM);
    const x0 = Math.floor(nw.x * TILE); const y0 = Math.floor(nw.y * TILE);
    const width = Math.ceil(se.x * TILE) - x0; const height = Math.ceil(se.y * TILE) - y0;
    const at = await loadElevationSampler([AREA], undefined, ZOOM);
    const lon = Float64Array.from({ length: width }, (_, x) => lonLatOf(x0 + x + 0.5, 0).lon);
    const lat = Float64Array.from({ length: height }, (_, y) => lonLatOf(0, y0 + y + 0.5).lat);
    const elev = new Float32Array(width * height);
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) elev[y * width + x] = at(lon[x], lat[y]) ?? NaN;
    const a = lonLatOf(x0, y0); const b = lonLatOf(x0 + width, y0 + height);
    return { grid: { width, height, elev, lon, lat }, corners: [[a.lon, a.lat], [b.lon, a.lat], [b.lon, b.lat], [a.lon, b.lat]] };
  })();
  groundOnce.catch(() => { groundOnce = null; });
  return groundOnce;
}

let pictureSeq = 0;
interface Picture { id: string; canvas: HTMLCanvasElement; corners: [number, number][] }

function newCanvas(w: number, h: number): { canvas: HTMLCanvasElement; ctx: CanvasRenderingContext2D | null } {
  const canvas = document.createElement('canvas');
  canvas.width = w; canvas.height = h;
  return { canvas, ctx: canvas.getContext('2d') };
}

function drawSnow({ grid, corners }: Ground, points: readonly SnowPoint[], kind: SnowKind, dark: boolean): Picture | null {
  const { width, height } = grid;
  const amounts = snowAmounts(grid, points, kind === 'real');
  const small = newCanvas(width, height);
  const { canvas, ctx } = newCanvas(width * UP, height * UP);
  if (!ctx || !small.ctx) return null;
  const rgba = kind === 'real' ? paintSnow(grid, amounts, CELL_M) : paintVeil(grid, amounts, dark ? [214, 228, 255] : [70, 110, 190]);
  small.ctx.putImageData(new ImageData(rgba, width, height), 0, 0);
  ctx.imageSmoothingQuality = 'high';
  // Drawn small and enlarged with smoothing: at one pixel per cell the edge came out in steps.
  ctx.filter = 'blur(1.2px)';
  ctx.drawImage(small.canvas, 0, 0, canvas.width, canvas.height);
  ctx.filter = 'none';
  if (kind === 'possible') {
    ctx.fillStyle = dark ? '#ffffff' : '#2f4f8f';
    for (const d of snowDots(grid, amounts)) { ctx.globalAlpha = (dark ? 0.85 : 0.7) * d.a; ctx.beginPath(); ctx.arc(d.x * UP, d.y * UP, d.r * UP, 0, 2 * Math.PI); ctx.fill(); }
    ctx.globalAlpha = 1;
  }
  return { id: `snow-${kind}-${++pictureSeq}`, canvas, corners };
}

function sourceOf(p: Picture): SourceProps {
  // Runtime-only source type, like the rain picture: not in the style spec union.
  return { type: 'canvas', canvas: p.canvas, coordinates: p.corners, animate: false } as unknown as SourceProps;
}

const MARK_GAP_KM = [22, 12, 5];

export const SnowOverlay = memo(function SnowOverlay() {
  const sim = useMemo(simMode, []);
  const sectorId = useSectorStore((s) => s.activeSector.id);
  const asks = sim === null && SNOW_SECTORS.includes(sectorId) && SNOW_MONTHS.includes(new Date().getMonth());
  const [state, setState] = useState<SnowState | null>(null);
  const [pictures, setPictures] = useState<Picture[]>([]);
  const [openId, setOpenId] = useState<string | null>(null);
  const [near, setNear] = useState(0);
  const { current: mapRef } = useMap();
  const styleChoice = useMapStyleStore((s) => s.activeStyleId);
  const theme = useThemeStore((s) => s.theme);
  const dark = resolveStyleId(styleChoice, theme) === 'dark';
  const shown = sim !== null || SNOW_SECTORS.includes(sectorId);

  useVisibilityPolling(async () => {
    const s = await fetchSnow();
    // A failed look keeps the last answer: the snow does not melt because a request did not arrive.
    if (s) setState(s);
  }, POLL_MS, asks, 4_000);

  useEffect(() => {
    if (sim === null) return;
    let live = true;
    void import('../../services/snowSimData.json').then((m) => {
      const all = m.default as unknown as SnowState;
      if (live) setState({ at: all.at, real: sim === 'posible' ? [] : all.real, possible: sim === 'real' ? [] : all.possible });
    });
    return () => { live = false; };
  }, [sim]);

  const marks = useMemo(() => (state && shown ? snowMarks(state, MARK_GAP_KM[near]) : []), [state, shown, near]);
  const any = marks.length > 0;

  useEffect(() => {
    if (!state || !any) { setPictures([]); return; }
    let live = true;
    void loadGround().then((ground) => {
      if (!live) return;
      const kinds: [SnowKind, readonly SnowPoint[]][] = [
        ['possible', state.possible.some((p) => snowDepthWords(snowMmAt(p, p.altM))) ? state.possible : []],
        ['real', state.real.some((p) => p.ground) ? state.real : []],
      ];
      setPictures(kinds.flatMap(([kind, points]) => (points.length ? [drawSnow(ground, points, kind, dark)] : [])).filter((p): p is Picture => p != null));
    }).catch(() => { /* no heights, no picture: the marks still say it */ });
    return () => { live = false; };
  }, [state, any, dark]);

  // Far: a flake. Closer: the centimetres. Close: the name as well. It changes in steps, so moving the map
  // does not redraw the marks on every frame.
  useEffect(() => {
    const map = mapRef?.getMap();
    if (!map || !any) return;
    const read = () => { const z = map.getZoom(); setNear(z >= 9.6 ? 2 : z >= 8.6 ? 1 : 0); };
    read();
    map.on('zoom', read);
    return () => { map.off('zoom', read); };
  }, [mapRef, any]);

  if (!any || !state) return null;
  // The demo links show a day of their own; everything else is told from the present.
  const now = sim !== null ? Date.parse(state.at) : Date.now();
  const open = marks.find((m) => `${m.kind}:${m.point.id}` === openId);
  return (
    <>
      {pictures.map((p) => (
        <Source key={p.id} id={p.id} {...sourceOf(p)}>
          <Layer id={p.id} type="raster" paint={{ 'raster-opacity': 1, 'raster-resampling': 'linear', 'raster-fade-duration': 0 }} />
        </Source>
      ))}
      {marks.map((mark) => {
        const { point, kind, words, from } = mark;
        const real = kind === 'real';
        const label = snowLabel(mark, near, now);
        const ink = real ? '#ffffff' : '#1d4ed8';
        return (
          <Marker key={`${kind}:${point.id}`} longitude={point.lon} latitude={point.lat} anchor="bottom" style={{ zIndex: 22 }}>
            <button
              type="button"
              onClick={(e) => { e.stopPropagation(); setOpenId(`${kind}:${point.id}`); }}
              aria-label={real ? `${point.name}: nieve en el suelo${words ? `, ${words}` : ''}` : `${point.name}: puede dejar ${words} de nieve${from ? `, ${snowDay(from, now)}` : ''}`}
              style={{
                display: 'flex', alignItems: 'center', gap: 4, borderRadius: 999, fontSize: 11, fontWeight: 600, lineHeight: 1, whiteSpace: 'nowrap', cursor: 'pointer',
                padding: label ? '4px 8px' : 4, background: real ? '#1d4ed8' : '#ffffff', color: ink, border: real ? '1.5px solid #ffffff' : '1.5px dashed #1d4ed8',
              }}
            >
              <WeatherIcon id="snowflake" size={13} />
              {label && <span>{label}</span>}
            </button>
          </Marker>
        );
      })}
      {open && <SnowCard key={openId} mark={open} onClose={() => setOpenId(null)} />}
    </>
  );
});
