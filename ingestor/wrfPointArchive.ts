/**
 * MeteoGalicia's WRF at the buoys and spots, archived every 12 h.
 *
 * The MeteoSIX API serves only the current run ("El intervalo temporal solicitado no puede
 * empezar antes del dia actual", code 213): a forecast that is not stored when it is issued is
 * lost. Until 29-sep only one point per sector was archived (forecast_archive, at the sector
 * centre, on land by Redondela). There the day-before WRF did not beat the global models, but a
 * 1 km model sees the shelter of a land point that coarser models do not, so the test was not
 * fair. To judge it where it matters it has to be kept at sea: at the five buoys of the wind
 * model, and at every spot.
 *
 * Rows go to forecast_archive with the point id as the sector ('boya:4272', 'spot:cesantes') and
 * model 'wrf': no schema change. WRF runs twice a day, so every 12 h is enough, and before asking
 * the last archived issue is read from the table, so restarts do not repeat the requests. About
 * 50 points, one after another, twice a day.
 *
 * Since 29-dic-2026 also in the mountains ('monte:*'), most at MeteoGalicia stations above 900 m, with the snow
 * level: from 21-oct to 22-dic fifteen days had precipitation at 1 °C or less up there, and what the model
 * had said of each could not be recovered. The map shows it (snowState.ts).
 */
import { getPool } from './db.js';
import { log } from './logger.js';
import { fetchWrfForecast, isMeteoSixConfigured } from './meteoSixFetcher.js';
import { buildArchiveRows, writeArchiveRows } from './forecastArchive.js';
import { nwpAllPoints, type NwpPoint } from './nwpPreviousLogic.js';

export interface MountainPoint extends NwpPoint {
  name: string;
  altM: number;
  /** Height of the ground in the model there (1 km grid), up to 330 m off the real one: its temperature is for that height. */
  modelAltM: number;
}

/**
 * Where the snow is asked for. First the stations with thermometer and rain gauge, from 981 to 1758 m, where the
 * forecast can be judged. Then summits with no such station within 35 km or well above it: without them
 * the map borrowed the snow of the next range (29-dec: Faro de Avión drawn from Serra do Faro, 41 km away) or
 * drew dots with no flake to say the day, because the only station near stands lower (Soajo, from Xurés).
 */
export const MOUNTAIN_POINTS: readonly MountainPoint[] = [
  { id: 'monte:mg_10131', name: 'Cabeza de Manzaneda', lat: 42.2602, lon: -7.2983, altM: 1758, modelAltM: 1626 },
  { id: 'monte:mg_10130', name: 'Lardeira', lat: 42.3752, lon: -6.7834, altM: 1620, modelAltM: 1451 },
  { id: 'monte:mg_10062', name: 'Ancares', lat: 42.8208, lon: -6.9229, altM: 1364, modelAltM: 1340 },
  { id: 'monte:mg_10201', name: 'Alto do Poio', lat: 42.7123, lon: -7.1257, altM: 1330, modelAltM: 1256 },
  { id: 'monte:mg_10132', name: 'O Cebreiro', lat: 42.7071, lon: -7.0471, altM: 1310, modelAltM: 1036 },
  { id: 'monte:mg_10204', name: 'Casaio', lat: 42.3406, lon: -6.7652, altM: 1280, modelAltM: 1541 },
  { id: 'monte:mg_10115', name: 'Serra do Eixe', lat: 42.3554, lon: -7.0086, altM: 1229, modelAltM: 1153 },
  { id: 'monte:mg_19037', name: 'Corzos', lat: 42.2111, lon: -6.9918, altM: 1217, modelAltM: 1242 },
  { id: 'monte:mg_10119', name: 'Xurés', lat: 41.9036, lon: -7.9719, altM: 1059, modelAltM: 1047 },
  { id: 'monte:mg_10048', name: 'O Invernadeiro', lat: 42.1196, lon: -7.3446, altM: 1026, modelAltM: 1087 },
  { id: 'monte:mg_10117', name: 'San Xoán de Río', lat: 42.3939, lon: -7.2972, altM: 1026, modelAltM: 973 },
  { id: 'monte:mg_19041', name: 'A Mezquita', lat: 42.0175, lon: -7.0489, altM: 1025, modelAltM: 991 },
  { id: 'monte:mg_10122', name: 'Serra do Faro', lat: 42.5798, lon: -7.9331, altM: 991, modelAltM: 895 },
  { id: 'monte:mg_19018', name: 'Fontaneira', lat: 43.0319, lon: -7.1878, altM: 990, modelAltM: 821 },
  { id: 'monte:mg_10057', name: 'Alto do Rodicio', lat: 42.2987, lon: -7.5907, altM: 981, modelAltM: 926 },
  { id: 'monte:faro_avion', name: 'Faro de Avión', lat: 42.300, lon: -8.262, altM: 1155, modelAltM: 1008 },
  { id: 'monte:xistral', name: 'O Xistral', lat: 43.450, lon: -7.530, altM: 1000, modelAltM: 755 },
  { id: 'monte:larouco', name: 'Larouco', lat: 41.880, lon: -7.720, altM: 1525, modelAltM: 1341 },
  { id: 'monte:trevinca', name: 'Pena Trevinca', lat: 42.243, lon: -6.796, altM: 2127, modelAltM: 1932 },
  { id: 'monte:soajo', name: 'Serra do Soajo', lat: 41.9294, lon: -8.2919, altM: 1416, modelAltM: 1285 },
  { id: 'monte:laboreiro', name: 'Serra do Laboreiro', lat: 42.0398, lon: -8.1030, altM: 1336, modelAltM: 1259 },
  { id: 'monte:nevosa', name: 'Pico da Nevosa', lat: 41.8249, lon: -8.0411, altM: 1546, modelAltM: 1405 },
  { id: 'monte:san_mamede', name: 'San Mamede', lat: 42.2112, lon: -7.4996, altM: 1616, modelAltM: 1472 },
  { id: 'monte:courel', name: 'O Courel', lat: 42.6057, lon: -7.0999, altM: 1641, modelAltM: 1310 },
];

/** What one cycle asks: the buoys first (the due check reads them), then the spots and the mountains. */
export function wrfArchivePoints(): NwpPoint[] {
  return [...nwpAllPoints(), ...MOUNTAIN_POINTS];
}

export const WRF_POINT_EVERY_MS = 12 * 3_600_000;
/** How often the ingestor asks whether a new archive is due (the table decides). */
export const WRF_POINT_CHECK_MS = 60 * 60_000;
/** Slack so an hourly check that lands a little early does not skip a whole run. */
const DUE_SLACK_MS = 30 * 60_000;
const PAUSE_MS = 1_500;

export function wrfPointArchiveDue(lastIssuedMs: number | null, nowMs: number): boolean {
  return lastIssuedMs == null || nowMs - lastIssuedMs >= WRF_POINT_EVERY_MS - DUE_SLACK_MS;
}

async function lastIssuedMs(): Promise<number | null> {
  const r = await getPool().query<{ t: Date | null }>(
    `SELECT max(issued_at) AS t FROM forecast_archive
      WHERE sector LIKE 'boya:%' AND model = 'wrf' AND issued_at > NOW() - INTERVAL '2 days'`,
  );
  const t = r.rows[0]?.t;
  return t ? new Date(t).getTime() : null;
}

let running = false;

/** Fire-and-forget from index.ts. Never throws; a point that fails is logged and skipped. */
export async function runWrfPointArchive(nowMs = Date.now()): Promise<void> {
  if (running || !isMeteoSixConfigured()) return;
  running = true;
  try {
    if (!wrfPointArchiveDue(await lastIssuedMs(), nowMs)) return;
    const fetchedAt = new Date(nowMs);
    const points = wrfArchivePoints();
    let ok = 0;
    let rows = 0;
    for (const p of points) {
      try {
        const hours = await fetchWrfForecast(p.lat, p.lon);
        rows += await writeArchiveRows(buildArchiveRows(p.id, 'wrf', fetchedAt, hours));
        ok++;
      } catch (err) {
        log.warn(`[WRF puntos] ${p.id}: ${(err as Error).message}`);
      }
      await new Promise((r) => setTimeout(r, PAUSE_MS));
    }
    log.info(`[WRF puntos] ${ok}/${points.length} puntos archivados, ${rows} horas nuevas`);
  } catch (err) {
    log.warn(`[WRF puntos] ciclo fallido: ${(err as Error).message}`);
  } finally {
    running = false;
  }
}
