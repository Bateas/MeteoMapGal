/**
 * Where there is snow and where it may fall, by the height of the ground: each hour brings some water and the
 * height the snow comes down to, so a slope adds up only the hours in which the level was below it. The points
 * are mountain stations: measured for what is there, forecast for what may come.
 */
export interface SnowPoint {
  id: string;
  name: string;
  lat: number;
  lon: number;
  altM: number;
  /** One entry per hour with precipitation: height the snow comes down to (m) and water (mm). */
  hours: readonly (readonly [levelM: number, mm: number])[];
  /** Under snow now, by its thermometer 10 cm above the ground. */
  ground?: boolean;
  /** Highest reading of that thermometer in the last hours, °C. */
  grassC?: number;
  /** Water fallen as snow there since the ground was last bare, mm. */
  mm?: number;
  /** Forecast hour by hour: time, snow level (m), water (mm). */
  series?: readonly (readonly [string, number, number])[];
}

export interface SnowState { at: string; real: readonly SnowPoint[]; possible: readonly SnowPoint[] }

/** The measured level carries about this much doubt (nov-dec 2026): the change is a band, not a line. */
export const LEVEL_MARGIN_M = 120;
/** A point speaks for the mountains around it. Further out the drawing fades: nothing there measures. */
const REACH_FULL_KM = 22;
const REACH_NONE_KM = 55;
const BIN_M = 20;
const TOP_M = 2300;
/** Water that is worth drawing as snow. */
export const SNOW_MIN_MM = 1;

const KM_LON = 111.3 * Math.cos((42.5 * Math.PI) / 180);
const KM_LAT = 111.3;
/** What fell at a height is best told by the stations near that height: beyond this difference they count little. */
const HEIGHT_SCALE_M = 350;

const smooth = (t: number) => (t <= 0 ? 0 : t >= 1 ? 1 : t * t * (3 - 2 * t));

/** Water that falls as snow at a height near a point, mm. */
export function snowMmAt(point: Pick<SnowPoint, 'hours'>, heightM: number): number {
  let mm = 0;
  for (const [level, p] of point.hours) mm += p * smooth((heightM - level + LEVEL_MARGIN_M) / (2 * LEVEL_MARGIN_M));
  return mm;
}

/** Water as snow at a place, from the points around it, mm. */
export function snowAt(lat: number, lon: number, heightM: number, points: readonly SnowPoint[]): number {
  let sum = 0;
  let weight = 0;
  for (const p of points) {
    const w = Math.exp(-(((heightM - p.altM) / HEIGHT_SCALE_M) ** 2)) / (((lon - p.lon) * KM_LON) ** 2 + ((lat - p.lat) * KM_LAT) ** 2 + 25);
    sum += w * snowMmAt(p, heightM);
    weight += w;
  }
  return weight > 0 ? sum / weight : 0;
}

/** Fresh snow in words. One mm of water is about one cm, less when it is wet: a range, never a figure. */
export function snowDepthWords(mm: number): string | null {
  if (mm < SNOW_MIN_MM) return null;
  if (mm < 3) return '1-3 cm';
  if (mm < 7) return '3-7 cm';
  if (mm < 15) return '7-15 cm';
  // No more steps: near 0 °C the same water makes half the depth, and nobody has measured it there yet.
  return 'más de 15 cm';
}

/** Water as snow (mm) in each cell, and how much of it to draw (0 to 1) by the distance to the stations. */
export interface SnowAmounts { mm: Float32Array; reach: Float32Array }

export interface SnowGrid { width: number; height: number; elev: Float32Array; lon: Float64Array; lat: Float64Array }

/** mm as snow in every cell of the grid (rows north first). NaN elevation = unknown = nothing. */
export function snowAmounts(grid: SnowGrid, points: readonly SnowPoint[], byHeight = false): SnowAmounts {
  const bins = Math.ceil(TOP_M / BIN_M) + 1;
  const tables = points.map((p) => Float32Array.from({ length: bins }, (_, i) => snowMmAt(p, i * BIN_M)));
  // Weight of each point by the difference in height, per height bin.
  const byBin = points.map((p) => Float32Array.from({ length: bins }, (_, i) => (byHeight ? Math.exp(-(((i * BIN_M - p.altM) / HEIGHT_SCALE_M) ** 2)) : 1)));
  const lowest = Math.min(...points.flatMap((p) => p.hours.map(([l]) => l))) - LEVEL_MARGIN_M;
  const mm = new Float32Array(grid.width * grid.height);
  const reach = new Float32Array(grid.width * grid.height);
  for (let y = 0; y < grid.height; y++) {
    for (let x = 0; x < grid.width; x++) {
      const i = y * grid.width + x;
      const z = grid.elev[i];
      if (!(z > lowest)) continue;
      const bin = Math.min(bins - 1, Math.round(z / BIN_M));
      let sum = 0;
      let weight = 0;
      let nearest = Infinity;
      for (let k = 0; k < points.length; k++) {
        const dx = (grid.lon[x] - points[k].lon) * KM_LON;
        const dy = (grid.lat[y] - points[k].lat) * KM_LAT;
        const d2 = dx * dx + dy * dy;
        if (d2 < nearest) nearest = d2;
        const w = byBin[k][bin] / (d2 + 25);
        sum += w * tables[k][bin];
        weight += w;
      }
      reach[i] = 1 - smooth((Math.sqrt(nearest) - REACH_FULL_KM) / (REACH_NONE_KM - REACH_FULL_KM));
      if (weight > 0 && reach[i] > 0) mm[i] = sum / weight;
    }
  }
  return { mm, reach };
}

export type SnowKind = 'real' | 'possible';

const onEdge = (mm: Float32Array, i: number, w: number) => mm[i] >= SNOW_MIN_MM
  && (mm[i - 1] < SNOW_MIN_MM || mm[i + 1] < SNOW_MIN_MM || mm[i - w] < SNOW_MIN_MM || mm[i + w] < SNOW_MIN_MM);

/** Snow that is there: white with the shape of the mountain, one pixel per cell. */
export function paintSnow(grid: SnowGrid, { mm, reach }: SnowAmounts, cellM: number): Uint8ClampedArray<ArrayBuffer> {
  const { width: w, height: h, elev } = grid;
  const rgba = new Uint8ClampedArray(w * h * 4);
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const i = y * w + x;
      const v = mm[i];
      if (v < SNOW_MIN_MM * 0.6) continue;
      // Light from the north-west, like the relief under it.
      const slope = ((elev[i + 1] - elev[i - 1]) + (elev[i + w] - elev[i - w])) / (2 * cellM);
      const lit = Math.max(0, Math.min(1, 0.62 - slope * 1.1));
      const edge = onEdge(mm, i, w);
      // A thin cover lets the ground through; from some 18 cm on it is solid white.
      const solid = smooth((v - SNOW_MIN_MM) / 17);
      rgba.set(edge
        ? [37, 99, 235, (110 + 90 * solid) * reach[i]]
        : [150 + 105 * lit, 184 + 71 * lit, 228 + 27 * lit, 255 * (0.3 + 0.7 * solid) * reach[i]], i * 4);
    }
  }
  return rgba;
}

export interface SnowDot { x: number; y: number; r: number; a: number }

/**
 * Snow that may come: dots, bigger where more is expected. Not a colour: the blues of the map already
 * mean rain. Positions are cells of the grid, shaken a little so they do not read as a mesh.
 */
export function snowDots(grid: SnowGrid, { mm, reach }: SnowAmounts, stepCells = 5): SnowDot[] {
  const dots: SnowDot[] = [];
  for (let gy = 0; gy * stepCells < grid.height; gy++) {
    for (let gx = 0; gx * stepCells < grid.width; gx++) {
      const h1 = Math.abs(Math.sin(gx * 127.1 + gy * 311.7) * 43758.5453) % 1;
      const h2 = Math.abs(Math.sin(gx * 269.5 + gy * 183.3) * 43758.5453) % 1;
      const x = Math.min(grid.width - 1, (gx + h1) * stepCells);
      const y = Math.min(grid.height - 1, (gy + h2) * stepCells);
      const i = Math.floor(y) * grid.width + Math.floor(x);
      if (mm[i] >= SNOW_MIN_MM && reach[i] > 0.12) dots.push({ x, y, r: (0.34 + 1.2 * smooth(mm[i] / 15)) * (0.4 + 0.6 * reach[i]), a: reach[i] });
    }
  }
  return dots;
}

/** The breath of white under the dots, so the area reads as one from far. */
export function paintVeil(grid: SnowGrid, { mm, reach }: SnowAmounts, rgb: readonly [number, number, number]): Uint8ClampedArray<ArrayBuffer> {
  const rgba = new Uint8ClampedArray(grid.width * grid.height * 4);
  for (let i = 0; i < mm.length; i++) {
    if (mm[i] < SNOW_MIN_MM * 0.5) continue;
    rgba.set([...rgb, 255 * (0.3 * smooth(mm[i] / 10) + 0.12 * smooth((mm[i] - SNOW_MIN_MM * 0.5) / 0.8)) * reach[i]], i * 4);
  }
  return rgba;
}
