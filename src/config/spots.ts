/**
 * Sailing spot definitions — multi-sector.
 *
 * A "spot" is a micro-zone within a sector with its own scoring profile,
 * preferred stations/buoys, and wind pattern knowledge. The sector fetches
 * ALL stations; the spot narrows scoring to what matters locally.
 *
 * Rías Baixas — 4 spots in Ría de Vigo (expandable to other Rías):
 * - Cesantes: interior, thermal-dominant, flat water
 * - Bocana: Vigo–Rande narrows, terral wind from ría interior, sheltered water
 * - Centro Ría: mid-ría, virazón territory, moderate wave exposure
 * - Cíes-Ría: exterior, full ocean conditions, swell-critical
 *
 * Embalse — 1 spot (expandable):
 * - Castrelo: reservoir center, thermal WSW dominant
 */

import type { IconId } from '../components/icons/WeatherIcons';

/** Type-safe spot identifiers for exhaustive matching */
export type SpotId = 'cesantes' | 'bocana' | 'centro-ria' | 'cies-ria' | 'lourido' | 'castineiras' | 'vao' | 'lanzada' | 'illa-arousa' | 'limens' | 'castrelo' | 'belesar' | 'velle'
  | 'samil' | 'praia-america' | 'silgar' | 'rodas'
  | 'surf-patos' | 'surf-lanzada' | 'surf-corrubedo' | 'surf-montalvo';

export interface WindPattern {
  name: string;
  /** An afternoon sea breeze. Not named (nor scored) while a front aloft vetoes the breeze
   *  (synopticRegime.ts): on 29-sep a card said «Brisa SW (tardes) activa» under «Entra viento de frente». */
  thermal?: boolean;
  /** Typical direction (degrees from north) */
  direction: number;
  /** Season/timing description */
  season: string;
  /** Short description */
  description: string;
}

/**
 * Hours of the day (Galicia, [from, to)) in which a pattern named for a time of day can be
 * recognised. The name is a promise to whoever reads the card: on 29-sep at 16:00, in a gale,
 * Patos said «Offshore S/SSW (mañanas)», and a matched pattern also adds +15 to the spot's score.
 * The windows are wide on purpose, so a real breeze that lasts until dusk keeps its pattern:
 * the season texts say 12-18h, 13-19h, 14-19h for the afternoons and 6-11h, 7-12h for the mornings.
 */
export const PATTERN_HOURS = { mañanas: [6, 13], tardes: [12, 21] } as const;

export function patternHours(name: string): readonly [number, number] | null {
  if (/\(mañanas\)/i.test(name)) return PATTERN_HOURS.mañanas;
  if (/\(tardes\)/i.test(name)) return PATTERN_HOURS.tardes;
  return null;
}

export interface SpotWebcam {
  /** Display label */
  label: string;
  /** URL to open or embed */
  url: string;
  /** 'image' = static JPG (auto-refresh), 'page' = external page/stream link */
  type: 'image' | 'page';
  /** Provider name */
  source: string;
  /** Compass direction the camera faces (degrees from north). Omitted for a camera that
   *  pans: one fixed figure would state a direction it only holds part of the time. */
  azimuth?: number;
  /** Auto-refresh interval in seconds (only for type='image') */
  refreshInterval?: number;
}

export interface SailingSpot {
  id: SpotId;
  name: string;
  shortName: string;
  /** Icon from WeatherIcons registry */
  icon: IconId;
  center: [number, number]; // [lon, lat]
  radiusKm: number;
  description: string;
  /** What someone has to know before going, shown on the card at all times. The description is prose and
   *  stays off the card: anything about risk or about how far to trust the figure goes here. */
  caution?: string;
  /** Known wind patterns for this spot */
  windPatterns: WindPattern[];
  /** Station IDs to prioritize for scoring (prefixed: aemet_, mg_, mc_, wu_, nt_) */
  preferredStations: string[];
  /** Buoy IDs to prioritize (from RIAS_BUOY_STATIONS) */
  preferredBuoys: number[];
  /** Buoys whose wave height stands for THIS spot's water: hard gate, wave score and the
   *  «Olas» line. Opt-in, each one also in `preferredBuoys`. The only buoy with waves is Cabo
   *  Silleiro, open ocean 50 km out, and the harbour gauges measure port agitation. Before
   *  this the engine took the nearest buoy with any wave: on 15-oct Vao, a beach behind the
   *  Cíes in 4 kt, read «FUERTE» from Silleiro's 2,7 m. */
  waveBuoys?: number[];
  /** Wave relevance for scoring */
  waveRelevance: 'none' | 'moderate' | 'critical';
  /** Whether thermal wind detection applies */
  thermalDetection: boolean;
  /** Whether morning bocana/terral detection applies (E/NE land breeze) */
  bocanaDetection?: boolean;
  /** Safety hard gates */
  hardGates: {
    /** Max wind (kt) before NOGO */
    maxWindKt?: number;
    /** Max significant wave height (m) before NOGO */
    maxWaveHeight?: number;
  };
  /** Wind speed calibration offset (kt). Added to consensus avg to compensate
   *  for amateur station low-mounting bias or exposed locations. Default 0. */
  windCalibrationKt?: number;
  /** Shore shelter by direction: when the consensus wind comes from inside an arc (from -> to,
   *  clockwise, wrapping through north), the spot's water near the shore gets `factor` times the
   *  consensus. For spots where a wind from one side leaves the beach in its lee (the wind is
   *  there, further out). Measured against field reports, never guessed. */
  windShelter?: Array<{ fromDeg: number; toDeg: number; factor: number }>;
  /** Station IDs to EXCLUDE from this spot's scoring even if within radius.
   *  For stations that are fine elsewhere but misrepresent THIS spot (different
   *  microclimate / sheltered). e.g. Liméns excludes Cangas MG. */
  excludeStations?: string[];
  /** Upwind indicator stations — if these show wind in a pattern direction
   *  while the spot is calm, it signals approaching wind (frontal propagation).
   *  NOT used for thermal/bruma patterns (those generate locally).
   *  Format: station IDs from the sector's station pool. */
  upwindStations?: string[];

  /** Webcams near this spot (Phase 1) */
  webcams?: SpotWebcam[];
  /** Nearest IHM tide station ID (from tideClient.ts) for tide summary in popup */
  tideStationId?: string;
  /** MeteoGalicia's id of this beach in their beach forecast (jsonPredPraia), where the spot is one. */
  mgBeachId?: number;

  // ── Beta / Surf fields ──────────────────────────────────────
  /** Beta flag — spot is experimental, shown with BETA badge */
  beta?: boolean;
  /** Spot category — sailing (default) or surf */
  category?: 'sailing' | 'surf';
  /** Beach compass orientation in degrees (e.g., 315 = NW-facing) — surf spots */
  beachOrientation?: number;
  /** Offshore wind direction(s) in degrees — wind from these dirs cleans waves */
  offshoreWindDir?: number[];
  /** Best swell directions in degrees (e.g., [315, 270] = NW, W) */
  swellDirections?: number[];
  /** Tide preference for surf quality */
  tidePreference?: 'low' | 'mid' | 'high' | 'mid-high' | 'all';
  /** Coastal correction factor for wave height (0.0-1.0). Default 0.85.
   *  Lower = more sheltered (e.g. 0.80 for Patos behind Cíes).
   *  Higher = more exposed (e.g. 0.92 for A Lanzada full Atlantic). */
  coastalFactor?: number;
}

// ── Spot Definitions ──────────────────────────────────────────

export const RIAS_SPOTS: SailingSpot[] = [
  {
    id: 'cesantes',
    mgBeachId: 2089, // Praia de Cesantes
    name: 'Cesantes (fondo de la ría)',
    shortName: 'Cesantes',
    icon: 'sailboat',
    center: [-8.619, 42.307],
    radiusKm: 12,
    description: 'Interior Ría de Vigo, ensenada de San Simón. Agua plana, viento SW tardes en primavera-verano.',
    windPatterns: [
      {
        name: 'Viento SW (tardes)',
        thermal: true,
        direction: 250,
        season: 'Marzo–Octubre, 12-18h',
        description: 'El sol calienta la tierra y entra brisa del SW por la ría. Mejor en días despejados sin norte. Viento estable 8-15kt, agua plana. La mejor sesión del spot.',
      },
      {
        name: 'Norte (componente)',
        direction: 0,
        season: 'Todo el año',
        description: 'Entra por Rande canalizado. Racheado e irregular, complica la navegación. Si hay norte fuerte, el viento SW de tardes no se forma.',
      },
    ],
    // Closest stations to Cesantes (none truly local — valley uncovered).
    // Real wind in Cesantes valley predicted via cesantesCanalizationDetector
    // from the afternoon thermal breeze (sun inland + air-water ΔT), vetoed by rain.
    preferredStations: [
      'mg_10154', // ~2.1km closest, but reads sheltered conditions
      'wu_IREDON16', // ~5.5km Redondela
      'mc_ESGAL3600000036316A', // ~6.7km Vigo-Coia
    ],
    preferredBuoys: [
      1251, // Rande CETMAR (~3km) — key buoy for interior ría
      3221, // Vigo REDMAR (tide/pressure, ~5km)
    ],
    waveRelevance: 'none',
    thermalDetection: true,
    hardGates: { maxWindKt: 30 },
    // Upwind for frontal WSW: Bouzas (mouth of ría) shows wind before interior
    // NOT used for thermal/bruma (local generation, Bouzas stays calm)
    upwindStations: ['mc_ESGAL3600000036209A'], // Vigo Bouzas (12m, boca ría)
    tideStationId: '29', // Vigo
    webcams: [
      {
        label: 'Cesantes (tmkites)',
        url: 'https://www.tmkites.com/playas/cesantes/',
        type: 'page',
        source: 'tmkites',
        azimuth: 270, // Mirando al oeste (ría)
      },
    ],
  },
  {
    id: 'bocana',
    name: 'Bocana (Vigo–Rande)',
    shortName: 'Bocana',
    icon: 'sailboat',
    center: [-8.70, 42.265],
    radiusKm: 10,
    description: 'Estrecho de Rande, entre Vigo y San Simón. Viento de tierra por las mañanas, agua protegida.',
    windPatterns: [
      {
        name: 'Viento de tierra (mañanas)',
        direction: 75,
        season: 'Octubre–Mayo, 6-11h',
        description: 'Por la noche la tierra se enfría y el aire baja hacia la ría. Mejor tras noches despejadas y frías. Viento E/NE suave 5-10kt, se para cuando el sol calienta (~11h).',
      },
      {
        name: 'Norte (componente)',
        direction: 0,
        season: 'Todo el año',
        description: 'Norte canalizado por el estrecho de Rande. Racheado, irregular y frio. Puede ser fuerte con frentes.',
      },
    ],
    // Stations closest to the Rande–Vigo channel
    preferredStations: [
      'mg_14001',               // Porto de Vigo (7m, ON water, avg 10.8kt!) — dominant for in-ría wind
      'mc_ESGAL3600000036209A', // Vigo-Coia (~4km, replaces offline Redondela+Bouzas)
    ],
    preferredBuoys: [
      1251, // Rande CETMAR — directly at Rande narrows
      3221, // Vigo REDMAR (sea level, ~2km)
    ],
    waveRelevance: 'none', // Protected from ocean swell by the ría
    thermalDetection: false,
    bocanaDetection: true, // Morning terral E/NE 6-11AM, validated 14d buoy data
    hardGates: { maxWindKt: 30 },
    tideStationId: '29', // Vigo
    webcams: [
      {
        label: 'Vigo Móvil (Ría)',
        url: 'https://www.g24.gal/-/vigo-mobil-',
        type: 'page',
        source: 'G24',
        azimuth: 315, // Mirando NW (bocana → Cangas)
      },
      {
        // Live 180-degree view of the ria (Samil, O Vao, the bocana), panning. YouTube:
        // shown as a link only, frames are not taken from it.
        label: 'Ría de Vigo 180° (RiadeVigoCam, directo)',
        url: 'https://www.youtube.com/watch?v=6wFjIFTyXTg',
        type: 'page',
        source: 'RiadeVigoCam (YouTube)',
      },
    ],
  },
  {
    id: 'centro-ria',
    name: 'Ría de Vigo (centro)',
    shortName: 'Ría Vigo',
    icon: 'sailboat',
    center: [-8.802807, 42.227813],
    radiusKm: 10,
    description: 'Zona media de la Ría de Vigo, entre Cangas y Bouzas. Brisa SW tardes, viento de tierra mañanas.',
    windPatterns: [
      {
        name: 'Brisa SW (tardes)',
        thermal: true,
        direction: 225,
        season: 'Abril–Septiembre, 12-18h',
        description: 'Brisa marina que entra del SW cuando el sol calienta. Días despejados de primavera y verano. Viento estable 8-15kt. Se potencia hacia el interior (Cesantes).',
      },
      {
        name: 'Viento de tierra (mañanas)',
        direction: 75,
        season: 'Octubre–Mayo, mañanas',
        description: 'El aire frío de tierra baja hacia la ría por las mañanas. Más débil que en el estrecho de Rande al ser zona abierta.',
      },
      {
        name: 'Noroeste (frentes)',
        direction: 330,
        season: 'Otono–Invierno',
        description: 'Viento NW con frentes atlánticos. Puede durar varios días. Mar de fondo y marejadilla dentro de la ría.',
      },
    ],
    preferredStations: [
      'mg_14001',               // Porto de Vigo (7m, ON water, avg 10.8kt!) — best in-ría wind
      // Cangas Meteoclimatic was preferred here until v2.203.6: 0.23-0.64 of the real wind, up to 39 % of the weight.
      'mc_ESGAL3600000036209A', // Vigo Bouzas (~5km S) — costera
    ],
    preferredBuoys: [
      1251, // Rande CETMAR (~8km NE) — humidity/temp for theta-v
      3221, // Vigo REDMAR (sea level, ~3km S) — wind on water
      4273, // Cabo Udra REMPOR (~10km S, wind)
      2248, // Cabo Silleiro REDEXT (~17 km): only for the sea state below, it was already in range
    ],
    // The sea in the middle of the ría (21-oct, user: on a storm day big seas do get in). The gate
    // decides on SWAN at the centre; without SWAN, Silleiro x coastalFactor.
    waveBuoys: [2248],
    // PROVISIONAL, one case: 21-oct 13 h, SWAN 1,2 m here vs 3,4 m at Silleiro from 321° (0,35).
    // Re-fit with more cases and other swell directions (a SW sea enters the ría more).
    coastalFactor: 0.35,
    waveRelevance: 'moderate',
    thermalDetection: true, // Virazon detection via theta-v gradient (Rande buoy + land stations)
    hardGates: { maxWindKt: 30, maxWaveHeight: 2.0 },
    tideStationId: '29', // Vigo
    webcams: [
      {
        label: 'Cangas (MeteoGalicia)',
        url: 'https://www.meteogalicia.gal/datosred/camaras/MeteoGalicia/Cangas/ultima.jpg',
        type: 'image',
        source: 'MeteoGalicia',
        azimuth: 120,
        refreshInterval: 300,
      },
      {
        label: 'Vigo Movil (Ria)',
        url: 'https://www.g24.gal/-/vigo-mobil-',
        type: 'page',
        source: 'G24',
        azimuth: 315,
      },
      {
        // Live 180-degree view of the ria (Samil, O Vao, the bocana), panning. YouTube:
        // shown as a link only, frames are not taken from it.
        label: 'Ría de Vigo 180° (RiadeVigoCam, directo)',
        url: 'https://www.youtube.com/watch?v=6wFjIFTyXTg',
        type: 'page',
        source: 'RiadeVigoCam (YouTube)',
      },
    ],
  },
  {
    id: 'cies-ria',
    name: 'Cíes-Ría (Baiona–Cíes)',
    shortName: 'Cíes-Ría',
    icon: 'sailboat',
    center: [-8.8648, 42.1849],
    // 6 km, not 12: at 12 the sheltered amateur stations of Nigrán, Baiona and Vigo set the
    // consensus. Replayed on five regimes (front S, SW breeze x2, nortada x2): 6 km plus the
    // island station tracks what the island measures; with nortada it does not inflate.
    radiusKm: 6,
    description: 'Entrada de la Ría de Vigo, entre Baiona y las Islas Cíes. Condiciones oceánicas, olas y viento atlántico.',
    windPatterns: [
      {
        name: 'Nortada (verano)',
        direction: 330,
        season: 'Junio–Septiembre, tardes',
        description: 'El viento típico del verano gallego. NW constante 12-20kt por las tardes. Mar de fondo 1-2m. Ideal para vela, kite y windsurf con experiencia.',
      },
      {
        name: 'Suroeste (borrascas)',
        direction: 225,
        season: 'Octubre–Marzo',
        description: 'Viento SW fuerte con borrascas atlánticas. Mar de 2-4m, rachas fuertes. Zona expuesta, solo para expertos con mar grande.',
      },
    ],
    preferredStations: [
      // Illas Cíes (MeteoGalicia), on the island itself. Measured against the buoys it reads
      // 0,96-0,98 of the free wind from S and SW; the previous choice, Meteoclimatic Baiona,
      // 0,39-0,57. With NW the island is in its own lee (0,54): calibration's job, not this one.
      'mg_10125',
    ],
    preferredBuoys: [
      2248, // Cabo Silleiro REDEXT (referencia oceánica, 55km W)
      1253, // A Guarda CETMAR (sur)
      // 1252 Islas Cíes CETMAR: offline since Dec 2025 (enabled: false in buoyClient)
    ],
    waveBuoys: [2248], // the south mouth takes the ocean swell
    // PROVISIONAL, one case: 21-oct 13 h, SWAN 2,1 m at the spot vs 3,4 m at Silleiro from 321°
    // (0,6): the islands shelter the mouth from the NW. Used only when SWAN does not answer.
    coastalFactor: 0.6,
    waveRelevance: 'critical',
    thermalDetection: false,
    hardGates: { maxWindKt: 30, maxWaveHeight: 3.0 },
    tideStationId: '30', // Baiona
    webcams: [
      {
        label: 'Cíes – Rodas (MeteoGalicia)',
        url: 'https://www.meteogalicia.gal/datosred/camaras/MeteoGalicia/Ciesrodas/ultima.jpg',
        type: 'image',
        source: 'MeteoGalicia',
        azimuth: 180,
        refreshInterval: 300,
      },
      {
        label: 'Cíes – Faro Sur',
        url: 'https://www.meteogalicia.gal/datosred/camaras/MeteoGalicia/CiesFaroSur/ultima.jpg',
        type: 'image',
        source: 'MeteoGalicia',
        azimuth: 180,
        refreshInterval: 300,
      },
      {
        label: 'Cíes – Faro Norte (Ría)',
        url: 'https://www.meteogalicia.gal/datosred/camaras/MeteoGalicia/CiesFaroNorte/ultima.jpg',
        type: 'image',
        source: 'MeteoGalicia',
        azimuth: 0,
        refreshInterval: 300,
      },
    ],
  },
  {
    id: 'limens',
    mgBeachId: 2128, // Praia de Liméns
    name: 'Liméns (Cangas)',
    shortName: 'Liméns',
    icon: 'sailboat',
    center: [-8.814309, 42.257539],
    // Radio corto a propósito: Liméns tiene su propio viento (N/NNW canalizado);
    // las estaciones de la ría (Vigo, W) NO lo representan. La referencia (Cabo
    // Udra, ~9km) entra igual por ser preferida.
    radiusKm: 6,
    description: 'Praia de Liméns, Cangas (sur de la ría de Vigo). Kite/windsurf con N-NNW (nortada); W y E no entran (resguardada).',
    windPatterns: [
      {
        name: 'Nortada (N/NNW)',
        direction: 340,
        season: 'Junio–Septiembre, tardes',
        description: 'El viento bueno de Liméns: N/NNW limpio y constante.',
      },
      {
        name: 'Sur (fuerte)',
        direction: 180,
        season: 'Borrascas',
        description: 'Entra fuerte pero incómodo, solo con experiencia.',
      },
    ],
    // Estación de referencia: Cabo Udra MG (mg_10905, cabo expuesto al N, fresca
    // y fiable para N/NNW). Es la que manda — la ría sopla otra cosa.
    preferredStations: ['mg_10905'],
    // Cangas MG (Meteoclimatic, ~2-3km) infravalora todas las direcciones
    // (ratio 0.23-0.64) → fuera. Sigue contando en centro-ria como una estación más, y para la virazón.
    excludeStations: ['mc_ESGAL3600000036940A'],
    preferredBuoys: [
      4273, // Cabo Udra REMPOR (N) — corrobora, pero suele ir 1-2h retrasada
      1252, // Islas Cíes CETMAR — corroboración oceánica / swell
    ],
    waveRelevance: 'moderate',
    thermalDetection: false, // virazón/bocana NO funcionan en Liméns (confirmado local)
    // Cabo Udra (cabo) está más expuesto que la playa de Liméns → lee ~2kt de más. BETA.
    windCalibrationKt: -2,
    hardGates: { maxWindKt: 30, maxWaveHeight: 2.5 },
    beta: true,
    tideStationId: '29', // Vigo
  },
  {
    id: 'lourido',
    name: 'Lourido (Ría de Pontevedra)',
    shortName: 'Lourido',
    icon: 'sailboat',
    center: [-8.679265, 42.420740],
    radiusKm: 10,
    description: 'Playa de Lourido, Ría de Pontevedra. Kite y windsurf. Brisa SW por las tardes en primavera-verano.',
    windPatterns: [
      {
        name: 'Brisa SW (tardes)',
        thermal: true,
        direction: 225,
        season: 'Abril–Octubre, 13-19h',
        description: 'Brisa marina que entra del SW por la ría. Días de sol y calor. Viento estable 10-18kt, ideal para kite y windsurf. La boya de Marín confirma el viento real.',
      },
      {
        name: 'Noroeste (frentes)',
        direction: 330,
        season: 'Otono–Invierno',
        description: 'Viento NW con frentes atlánticos. Marejadilla dentro de la ría, agua revuelta. Puede ser fuerte pero incómodo por las olas cortas.',
      },
    ],
    preferredStations: [
      'mg_14005', // Porto de Marín (4m, ON water!) — 2.9km, best wind source
      // mg_10064 Lourizán (52m, 1.8km) — land station, less representative than water buoys
    ],
    preferredBuoys: [
      3223, // Marín REDMAR (~1.5km S, HAS WIND 11.5kt+) — PRIMARY, closest on water
      4271, // Lourizán REMPOR (~2km SE, has wind)
      4273, // Cabo Udra REMPOR (~15km W, has wind — corroboration)
    ],
    waveRelevance: 'moderate',
    thermalDetection: true, // Same ría thermal/bruma dynamics as Cesantes
    windCalibrationKt: 0, // Marin tide gauge (on the water) and Porto de Marin (4 m) lead the consensus: nothing sheltered to compensate (field truths 25-sep..14-oct)
    // With NW-N-NE-E the wind is cross-shore and the first ~100 m off the beach are in its lee (the
    // reporter, 19-oct). 19 field reports with knots and that direction (1-19 oct): the map read
    // high in 12 and low in none; x0.81, judged leaving one report out, cut the error against the
    // reported range from 1.67 to 0.56 kt and raised the reports inside it from 7 to 11. With S-W it
    // works well and is left alone (4 reports). One observer so far: re-examine as reports arrive.
    windShelter: [{ fromDeg: 300, toDeg: 90, factor: 0.81 }],
    hardGates: { maxWindKt: 30, maxWaveHeight: 2.5 },
    tideStationId: '28', // Marín
    webcams: [
      {
        label: 'Aguete - Marin (MeteoGalicia)',
        url: 'https://www.meteogalicia.gal/datosred/camaras/MeteoGalicia/Aguete2/ultima.jpg',
        type: 'image',
        source: 'MeteoGalicia',
        azimuth: 225,
        refreshInterval: 300,
      },
      {
        label: 'Lourido (KiteGalicia)',
        url: 'https://kitegalicia.com/playas/centro-kg-lourido/',
        type: 'page',
        source: 'KiteGalicia',
        azimuth: 225,
      },
    ],
  },
  {
    id: 'castineiras',
    name: 'Castiñeiras (Ría de Arousa)',
    shortName: 'Castiñeiras',
    icon: 'sailboat',
    center: [-9.001197, 42.528255],
    radiusKm: 15, // Extended from 10 — few stations in area, needs wider net
    description: 'Playa de Castiñeiras, costa norte de la Ría de Arousa. Exposición W/NW, olas y viento atlántico.',
    windPatterns: [
      {
        name: 'Nortada (verano)',
        direction: 330,
        season: 'Junio–Septiembre, tardes',
        description: 'Viento NW del verano gallego. 10-18kt constante por las tardes. Mar de fondo 1-2m. Bueno para surf, kite y windsurf.',
      },
      {
        name: 'Suroeste (borrascas)',
        direction: 225,
        season: 'Otoño–Invierno',
        description: 'Viento SW fuerte con frentes atlánticos. Olas grandes, zona expuesta.',
      },
    ],
    preferredStations: [
      'mg_10134', // Sálvora-Pazo (21m, Ribeira) — 6.3km, EXPOSED promontory, real wind
      // mg_10049 Corrubedo (30m, 3.8km) — EXCLUDED: sheltered behind coast, reads 5kt when ría has 20kt
    ],
    preferredBuoys: [
      1255, // Ribeira CETMAR (~5km, HAS WIND)
      1250, // Cortegada (Arousa) — interior ría reference (no wind, HR/temp only)
    ],
    waveRelevance: 'critical',
    thermalDetection: false,
    hardGates: { maxWindKt: 30, maxWaveHeight: 3.0 },
    tideStationId: '27', // Sanxenxo (closest)
    webcams: [
      {
        label: 'Salvora (MeteoGalicia)',
        url: 'https://www.meteogalicia.gal/datosred/camaras/MeteoGalicia/Salvora/ultima.jpg',
        type: 'image',
        source: 'MeteoGalicia',
        azimuth: 180,
        refreshInterval: 300,
      },
      {
        label: 'Coron - Vilanova (MeteoGalicia)',
        url: 'https://www.meteogalicia.gal/datosred/camaras/MeteoGalicia/Coron/ultima.jpg',
        type: 'image',
        source: 'MeteoGalicia',
        azimuth: 270,
        refreshInterval: 300,
      },
    ],
  },
  {
    id: 'vao',
    mgBeachId: 2070, // Praia O Vao
    name: 'Praia do Vao (Vigo)',
    shortName: 'Vao',
    icon: 'sailboat',
    center: [-8.792616, 42.198600],
    radiusKm: 8,
    description: 'Playa do Vao, sur de Vigo. Urbana y accesible. Exposición SW, protegida parcialmente por las Cíes.',
    windPatterns: [
      {
        name: 'Brisa SW (tardes)',
        thermal: true,
        direction: 225,
        season: 'Abril–Octubre, 13-19h',
        description: 'Brisa marina SW que entra por la boca de la ría. Parcialmente protegida por las Islas Cíes. Viento 8-14kt.',
      },
      {
        name: 'Noroeste (frentes)',
        direction: 330,
        season: 'Otoño–Invierno',
        description: 'Viento NW con frentes. Olas de 1-2m por la exposición parcial al océano.',
      },
    ],
    preferredStations: [
      'mc_ESGAL3600000036209A', // Vigo Centro (~5km N)
      'mc_ESGAL3600000036350C', // Baiona (~10km S)
    ],
    preferredBuoys: [
      3221, // Vigo REDMAR (~5km N)
      2248, // Cabo Silleiro (~20km SW, oceánica)
    ],
    waveRelevance: 'moderate',
    thermalDetection: false,
    hardGates: { maxWindKt: 30, maxWaveHeight: 2.5 },
    tideStationId: '29', // Vigo
    webcams: [
      {
        label: 'Vao – Toralla (HispaCams)',
        url: 'https://www.hispacams.com/webcams/coruxo-playa-de-o-vao-toralla/',
        type: 'page',
        source: 'HispaCams',
        azimuth: 225, // Mirando SW (playa + Toralla)
      },
      {
        // Live 180-degree view of the ria (Samil, O Vao, the bocana), panning. YouTube:
        // shown as a link only, frames are not taken from it.
        label: 'Ría de Vigo 180° (RiadeVigoCam, directo)',
        url: 'https://www.youtube.com/watch?v=6wFjIFTyXTg',
        type: 'page',
        source: 'RiadeVigoCam (YouTube)',
      },
    ],
  },
  {
    id: 'lanzada',
    mgBeachId: 2236, // Praia da Lanzada
    name: 'Praia da Lanzada',
    shortName: 'A Lanzada',
    icon: 'sailboat',
    center: [-8.879528, 42.449269],
    radiusKm: 10,
    description: 'Gran playa oceánica entre O Grove y Sanxenxo. Exposición total al Atlántico. Surf, kite y windsurf con olas.',
    windPatterns: [
      {
        name: 'Nortada (verano)',
        direction: 340,
        season: 'Junio–Septiembre, tardes',
        description: 'Viento N/NW del verano gallego. 12-20kt constante. Mar de fondo 1-3m. La playa referencia para kite y surf en Galicia.',
      },
      {
        name: 'Suroeste (borrascas)',
        direction: 225,
        season: 'Otoño–Invierno',
        description: 'Frentes atlánticos con olas grandes (2-4m) y viento fuerte. Solo para expertos.',
      },
    ],
    preferredStations: [
      'mg_19069', // A Lanzada (9m, O Grove) — 1km! Primary wind source
      'mg_10126', // Ons (121m, Bueu) — 9km, corroboration from west
    ],
    preferredBuoys: [
      4272, // Ons REMPOR (~9km W, HAS WIND — closest buoy with wind)
      4273, // Cabo Udra REMPOR (~13km S, wind+waves)
      1255, // Ribeira CETMAR (~13km N, wind — confirms from north)
    ],
    waveRelevance: 'critical',
    thermalDetection: false,
    hardGates: { maxWindKt: 30, maxWaveHeight: 4.0 },
    tideStationId: '27', // Sanxenxo
  },
  {
    id: 'illa-arousa',
    name: 'Praia do Bao (Illa de Arousa)',
    shortName: 'Illa Arousa',
    icon: 'sailboat',
    center: [-8.860286, 42.545818],
    radiusKm: 8,
    description: 'Playa do Bao en la Illa de Arousa, interior de la Ría de Arousa. Agua plana, brisa térmica por las tardes.',
    windPatterns: [
      {
        name: 'Brisa SW (tardes)',
        thermal: true,
        direction: 225,
        season: 'Abril–Octubre, 13-19h',
        description: 'Brisa marina que entra por la ría. Agua plana protegida por la isla. Ideal para principiantes y windsurf.',
      },
      {
        name: 'Norte (componente)',
        direction: 0,
        season: 'Todo el año',
        description: 'Norte canalizado por la ría. Racheado pero con agua plana.',
      },
    ],
    preferredStations: [
      'mg_10085', // Corón (3m, Vilanova de Arousa) — 5.9km, primary MG source
      'mg_19069', // A Lanzada (9m, O Grove) — 10km, corroboration from south
    ],
    preferredBuoys: [
      1255, // Ribeira CETMAR (~7km W, HAS WIND)
      1250, // Cortegada (Arousa) — interior ría, ~11km N (no wind, HR/temp only)
    ],
    waveRelevance: 'none', // Protected by island
    thermalDetection: true, // Interior ría, similar dynamics
    hardGates: { maxWindKt: 30 },
    tideStationId: '27', // Sanxenxo
  },

  // ── Surf Spots (BETA) ─────────────────────────────────────────
  // Swell-oriented spots. Scoring uses wind data for now;
  // surf-specific scoring (swell + tide + direction) is planned.

  // ── Beaches added on 29-dic-2026 ─────────────────────────────
  // Position from MeteoGalicia's beach list; stations and buoys are the nearest ones with wind, by
  // distance. No named wind pattern: none has been observed here by us, so the spot scores on what
  // is measured and nothing else. In beta until someone who sails or bathes there has checked it.
  {
    id: 'samil',
    mgBeachId: 2074, // Praia de Samil
    name: 'Praia de Samil (Vigo)',
    shortName: 'Samil',
    icon: 'beach',
    center: [-8.77606, 42.2098],
    radiusKm: 8,
    description: 'Playa de Samil, en Vigo. Abierta al oeste, frente a las Cíes.',
    beta: true,
    windPatterns: [],
    preferredStations: [
      'mg_10514', // Vigo-Navia (64 m), 1.7 km
      'mc_ESGAL3600000036209A', // Vigo Centro (15 m), 3.8 km
    ],
    preferredBuoys: [
      3221, // Vigo REDMAR, 5 km
      2248, // Cabo Silleiro, open sea
    ],
    waveRelevance: 'moderate',
    thermalDetection: false,
    hardGates: { maxWindKt: 30, maxWaveHeight: 2.5 },
    tideStationId: '29', // Vigo
  },
  {
    id: 'praia-america',
    mgBeachId: 2056, // Praia América
    name: 'Praia América (Nigrán)',
    shortName: 'Praia América',
    icon: 'beach',
    center: [-8.81792, 42.1358],
    radiusKm: 8,
    description: 'Praia América, en Nigrán, al fondo de la ensenada de Baiona.',
    beta: true,
    windPatterns: [],
    preferredStations: [
      'mg_10515', // Nigrán-Panasco (21 m), 0.9 km
      'mc_ESGAL3600000036350C', // Meteoclimatic station (39 m), 0.8 km
      'mg_10169', // Baiona (3 m), 2.8 km
    ],
    preferredBuoys: [
      1253, // A Guarda, 26 km S
      2248, // Cabo Silleiro, open sea
    ],
    waveRelevance: 'moderate',
    thermalDetection: false,
    hardGates: { maxWindKt: 30, maxWaveHeight: 2.5 },
    tideStationId: '30', // Baiona
  },
  {
    id: 'silgar',
    mgBeachId: 2217, // Praia de Silgar
    name: 'Praia de Silgar (Sanxenxo)',
    shortName: 'Silgar',
    icon: 'beach',
    center: [-8.81196, 42.4012],
    radiusKm: 8,
    description: 'Playa de Silgar, en Sanxenxo, dentro de la ría de Pontevedra. Mira al sur.',
    beta: true,
    windPatterns: [],
    preferredStations: [
      'mg_10129', // Sanxenxo (34 m), 1.1 km
      'mg_10905', // Cabo Udra (44 m), 7.1 km
    ],
    preferredBuoys: [
      4273, // Cabo Udra REMPOR, 7 km
      4272, // Ons REMPOR, 11 km
    ],
    waveRelevance: 'moderate',
    thermalDetection: false,
    hardGates: { maxWindKt: 30, maxWaveHeight: 2.5 },
    tideStationId: '27', // Sanxenxo
  },
  {
    id: 'rodas',
    mgBeachId: 2144, // Praia de Rodas
    name: 'Praia de Rodas (Cíes)',
    shortName: 'Rodas',
    icon: 'beach',
    center: [-8.90253, 42.2234],
    radiusKm: 8,
    description: 'Playa de Rodas, en las islas Cíes. Mira al este, hacia la ría de Vigo.',
    beta: true,
    windPatterns: [],
    preferredStations: [
      'mg_10125', // Illas Cíes (25 m), 1 km
    ],
    preferredBuoys: [
      3221, // Vigo REDMAR, 14 km
      2248, // Cabo Silleiro, open sea
    ],
    waveRelevance: 'moderate',
    thermalDetection: false,
    hardGates: { maxWindKt: 30, maxWaveHeight: 2.5 },
    tideStationId: '29', // Vigo
  },
  {
    id: 'surf-patos',
    mgBeachId: 2061, // Praia de Patos
    name: 'Patos (Surf)',
    shortName: 'Patos',
    icon: 'waves',
    center: [-8.8243, 42.1548],
    radiusKm: 8,
    description: 'Playa NW en Nigrán. Beach break + reef derecha. Mejor con swell NW >1m, marea media-alta, viento S/SSW (offshore).',
    beta: true,
    category: 'surf',
    beachOrientation: 315, // NW-facing
    offshoreWindDir: [180, 200], // S, SSW
    swellDirections: [315, 270], // NW, W
    tidePreference: 'mid-high',
    coastalFactor: 0.45, // Heavily sheltered by Cíes Islands — NW swell barely enters
    windPatterns: [
      {
        name: 'Offshore S/SSW (mañanas)',
        direction: 195,
        season: 'Todo el año, 7-12h',
        description: 'Viento terral de S/SSW limpia las olas. Mañanas suelen ser glass. La mejor condición para surf en Patos.',
      },
      {
        name: 'Onshore NW (tardes)',
        direction: 315,
        season: 'Verano, tardes',
        description: 'Brisa de NW entra por la tarde y destroza las olas. Evitar para surf.',
      },
    ],
    preferredStations: [
      'mc_ESGAL3600000036209A', // Vigo Centro (~10km)
    ],
    preferredBuoys: [
      1252, // Cíes (~15km W) — swell reference
      1253, // A Guarda (~20km S) — swell confirmation
    ],
    waveRelevance: 'critical',
    thermalDetection: false,
    hardGates: { maxWindKt: 25, maxWaveHeight: 4.0 },
    tideStationId: '29', // Vigo. Was '1', which is Pasajes (Guipuzcoa) — the
    // comment said Vigo but the id pointed at the Bay of Biscay, so this spot
    // had been showing the wrong coast's tide table.
    webcams: [
      { label: 'Waira Surf Patos', url: 'https://waira.com/webcam/', type: 'page', source: 'Waira Surf School', azimuth: 300 },
    ],
  },
  {
    id: 'surf-lanzada',
    mgBeachId: 2236, // Praia da Lanzada
    name: 'A Lanzada (Surf)',
    shortName: 'Lanzada Surf',
    icon: 'waves',
    center: [-8.876, 42.448],
    radiusKm: 10,
    description: '2.4km de playa W abierta al Atlántico. Muy consistente. Beach break todos los niveles. Mejor con swell SW/W, viento NE/E (offshore).',
    beta: true,
    category: 'surf',
    beachOrientation: 270, // W-facing
    offshoreWindDir: [45, 90], // NE, E
    swellDirections: [225, 270, 290], // SW, W, WNW
    tidePreference: 'all',
    coastalFactor: 0.75, // Exposed but NW swell arrives at angle to W-facing beach
    windPatterns: [
      {
        name: 'Offshore NE/E (mañanas)',
        direction: 55,
        season: 'Todo el año, 7-12h',
        description: 'Viento de tierra limpia las olas. Mañanas son la mejor ventana. La playa más consistente de Galicia.',
      },
      {
        name: 'Brisa onshore W (tardes)',
        thermal: true,
        direction: 270,
        season: 'Verano, 14-19h',
        description: 'Brisa térmica de W/SW entra por la tarde. Olas se desordenan. La sesión es por la mañana.',
      },
    ],
    preferredStations: [
      'mg_19069', // A Lanzada (9m, O Grove) — 1km! Primary wind source
    ],
    preferredBuoys: [
      4272, // Ons REMPOR (~9km W, HAS WIND — closest buoy)
      4273, // Cabo Udra REMPOR (~13km S) — swell directo enfrente
      2248, // Cabo Silleiro (~58km SW) — referencia oceánica
    ],
    waveBuoys: [2248],
    waveRelevance: 'critical',
    thermalDetection: false,
    hardGates: { maxWindKt: 30, maxWaveHeight: 5.0 },
    tideStationId: '27', // Sanxenxo
    webcams: [
      { label: 'Salvora (MG)', url: 'https://www.meteogalicia.gal/datosred/camaras/MeteoGalicia/Salvora/ultima.jpg', type: 'image', source: 'MeteoGalicia', azimuth: 180, refreshInterval: 300 },
    ],
  },
  // Montalvo, added on 29-dic-2026 with the beaches above. PROVISIONAL, set from the map and not checked
  // on site or against a single session: the way the beach faces, the offshore wind, the swell that gets
  // in and above all the coastal factor (between Patos, behind the Cíes, and the open Lanzada). The hourly
  // surf wave log keeps what comes out of it; correct these from that and from who surfs there.
  {
    id: 'surf-montalvo',
    mgBeachId: 2222, // Praia de Montalvo
    name: 'Montalvo (Surf)',
    shortName: 'Montalvo',
    icon: 'waves',
    center: [-8.84922, 42.3978],
    radiusKm: 8,
    description: 'Playa de Montalvo, en Sanxenxo, abierta al suroeste con la isla de Ons delante.',
    beta: true,
    category: 'surf',
    beachOrientation: 225, // SW-facing (from the map)
    offshoreWindDir: [45, 30], // NE, NNE (from the map)
    swellDirections: [270, 225], // W, SW (from the map)
    coastalFactor: 0.55, // provisional, see above
    windPatterns: [],
    preferredStations: [
      'mg_10129', // Sanxenxo (34 m), 4.2 km
      'mg_10905', // Cabo Udra (44 m), 6.6 km
      'mg_19069', // A Lanzada (9 m), 7 km
    ],
    preferredBuoys: [
      4272, // Ons REMPOR, 8 km
      4273, // Cabo Udra REMPOR, 7 km
    ],
    waveRelevance: 'critical',
    thermalDetection: false,
    hardGates: { maxWindKt: 25, maxWaveHeight: 4.0 },
    tideStationId: '27', // Sanxenxo
  },
  {
    id: 'surf-corrubedo',
    name: 'Corrubedo (Surf)',
    shortName: 'Corrubedo',
    icon: 'waves',
    center: [-9.033, 42.556],
    radiusKm: 15, // Extended from 10 — remote area, few stations
    description: 'Playa NW en parque natural de dunas. Olas potentes, corrientes fuertes. Solo intermedio-avanzado. Mejor con swell NW, viento SE (offshore).',
    caution: 'Olas potentes y corrientes fuertes. Solo nivel intermedio o avanzado.',
    beta: true,
    category: 'surf',
    beachOrientation: 315, // NW-facing
    offshoreWindDir: [135, 180], // SE, S
    swellDirections: [315, 290], // NW, WNW
    tidePreference: 'all',
    coastalFactor: 0.88, // Exposed but dune park with some refraction
    windPatterns: [
      {
        name: 'Offshore SE (mañanas)',
        direction: 135,
        season: 'Todo el año, mañanas',
        description: 'Viento de SE limpia la ola. Corrubedo es potente — no apto para principiantes.',
      },
      {
        name: 'NW dominante',
        direction: 315,
        season: 'Otoño–Invierno',
        description: 'Viento fuerte de NW con mar de fondo grande (2-4m). Onshore pero olas de calidad si el período es largo.',
      },
    ],
    preferredStations: [
      'mg_10049', // Corrubedo (30m, Ribeira) — 0.4km! Primary wind source
      'mg_10134', // Sálvora-Pazo (21m, Ribeira) — 9.7km, corroboration
    ],
    preferredBuoys: [
      1255, // Ribeira CETMAR (~7km E, HAS WIND — closest wind buoy)
      15009, // Muros ObsCosteiro (~14km N, HAS WIND — supplementary)
      2248, // Cabo Silleiro (~58km SW) — deep-water swell reference
    ],
    waveBuoys: [2248],
    waveRelevance: 'critical',
    thermalDetection: false,
    hardGates: { maxWindKt: 25, maxWaveHeight: 5.0 },
    tideStationId: '26', // Vilagarcia (Ria de Arousa). Was '7' = Aviles
    // (Asturias) — same mislabelled-id bug as Patos.
    webcams: [
      { label: 'Corrubedo (MG)', url: 'https://www.meteogalicia.gal/datosred/camaras/MeteoGalicia/Corrubedo/ultima.jpg', type: 'image', source: 'MeteoGalicia', azimuth: 270, refreshInterval: 300 },
    ],
  },
];

export const EMBALSE_SPOTS: SailingSpot[] = [
  {
    id: 'castrelo',
    name: 'Castrelo de Miño (Embalse)',
    shortName: 'Castrelo',
    icon: 'sailboat',
    center: [-8.1087, 42.2991],
    radiusKm: 15,
    description: 'Embalse de Castrelo de Miño, valle del Miño. Agua dulce y plana. Viento SW por las tardes con sol.',
    windPatterns: [
      {
        name: 'Viento SW (tardes)',
        thermal: true,
        direction: 250,
        season: 'Marzo–Octubre, 14-19h',
        description: 'El sol calienta el valle y entra viento del SW. Mejor con temperaturas altas, cielo despejado y sin norte. Viento constante 8-15kt, agua plana. Los mejores días del embalse.',
      },
      // El norte no es un solo viento aqui, y meterlo todo en una entrada
      // borraba la distincion que mas importa navegando. El embalse no tiene
      // un eje sino dos: el tramo de abajo (Santa Cristina - Parque Nautico)
      // corre WSW-ENE, y pasado Barral el agua se curva hacia el N-NE camino
      // de A Groba. Una direccion que caiga en uno de esos dos pasillos entra
      // limpia; la que no, tiene que cruzar el relieve de la orilla norte.
      // Conocimiento de campo del usuario, coherente con la orografia del
      // mapa. NO esta medido: cuando haya tardes suficientes se puede
      // comprobar comparando la variabilidad de racha por sector.
      {
        name: 'Nordeste',
        direction: 45,
        season: 'Todo el año',
        description: 'Entra alineado con el tramo medio del embalse, con recorrido largo sobre agua y poca orografia por delante. De las direcciones mas limpias y regulares aqui.',
      },
      {
        name: 'Noroeste',
        direction: 315,
        season: 'Todo el año',
        description: 'Baja por el brazo alto del embalse, que esta orientado N-S. Zona amplia y despejada: tambien entra bien y suele ser mas constante que el norte puro.',
      },
      {
        name: 'Norte puro',
        direction: 0,
        season: 'Todo el año',
        description: 'El problematico. No sigue ninguno de los dos ejes del embalse y tiene que cruzar el relieve de la orilla norte, que a veces divide el flujo: por un lado acelera y por el otro deja estela. Resultado racheado e irregular, y con norte fuerte el SW de tardes no llega a formarse. Frio en invierno.',
      },
    ],
    preferredStations: [
      'skyx_SKY100',  // SkyX at reservoir edge (~3km) — best source, NO direction
      // Ribadavia is 1701X, 1.7km away, and it is the very station the thermal
      // engine was validated on (1,412 daily records). This slot used to hold
      // 1484C under the comment "Ribadavia (~5km)" — but 1484C is Pontevedra
      // Mourente, 44.5km away on the far side of the divide and in a coastal
      // regime: it shows up in the Rías shelter audit correlating with the Vigo
      // buoy. Preferred stations bypass the radius filter in BOTH engines, so
      // the spot's 15km radius never caught it, and with SkyX silent since late
      // July it was the reservoir's ONLY live reference. A valid id with a
      // comment naming somewhere else — the same shape of bug as a surf spot
      // pointing at a tide table from another coast.
      'aemet_1701X',  // Ribadavia (~1.7km) — has direction, closest AEMET
      // aemet_1496 (Ourense 15km) REMOVED — different valley, penalizes scoring
    ],
    preferredBuoys: [], // No buoys in freshwater reservoir
    waveRelevance: 'none',
    thermalDetection: true,
    hardGates: { maxWindKt: 30 },
    // The own ESP32-CAM (/webcam/castrelo.jpg) is off: its last photo is from 1-apr-2026 and the popup
    // showed it with no age as if it were live. Back only when it uploads again, with its age shown.
    webcams: [
      { label: 'Ribadavia N-120 (DGT)', url: 'https://etraffic.dgt.es/camarasEtraffic/1187.jpg', type: 'image', source: 'DGT', azimuth: 270, refreshInterval: 600 },
      { label: 'Barbantes A-52 (DGT)', url: 'https://etraffic.dgt.es/camarasEtraffic/557.jpg', type: 'image', source: 'DGT', azimuth: 180, refreshInterval: 600 },
    ],
  },
  {
    // Spot en prueba (21-oct), pedido para un observador que navega alli: sus reportes son
    // la verdad que dira si estas dos estaciones sirven. Ninguna mide el agua. San Fiz es
    // agraria, anemometro a 2 m en la ladera (391 m, el agua esta a ~330 m): lee bajo y
    // racheado (19 h de muestra: media 2-4 kt, racha hasta 13). O Saviñao (AEMET) esta en la
    // meseta a 560 m y solo da un dato por hora. Sin termica ni patrones: no hay nada medido
    // aqui que los sostenga, y las reglas de Castrelo no se trasladan a un canon.
    id: 'belesar',
    name: 'Embalse de Belesar (Miño)',
    shortName: 'Belesar',
    icon: 'sailboat',
    center: [-7.712, 42.630],
    radiusKm: 8,
    description: 'Embalse de Belesar, cañón del Miño en la Ribeira Sacra. Spot en prueba: el viento sale de una estación en la ladera (San Fiz, con el anemómetro a 2 m del suelo) y de O Saviñao en la meseta; ninguna mide sobre el agua.',
    caution: 'Spot en prueba: el viento sale de una estación en la ladera (San Fiz, con el anemómetro a 2 m del suelo) y de O Saviñao en la meseta; ninguna mide sobre el agua.',
    windPatterns: [],
    preferredStations: [
      'mg_19021',     // San Fiz (MeteoGalicia agro, 1,8 km, 2 m)
      'aemet_1535I',  // O Saviñao (AEMET, 0,8 km, 560 m, horaria)
    ],
    preferredBuoys: [],
    waveRelevance: 'none',
    thermalDetection: false,
    hardGates: { maxWindKt: 30 },
    beta: true,
  },
  {
    // Spot en prueba (11-nov). Embalse de Velle, en el Miño, aguas arriba de
    // la ciudad de Ourense. Ninguna estacion mide sobre el agua: las dos con viento mas cercanas
    // estan en la ciudad. Ourense-Estacions (2,3 km, 139 m, cada 10 min) lee bajo entre
    // edificios (48 h de muestra: media 1 kt, racha hasta 10); Ourense de AEMET (3,8 km) da un
    // dato por hora. Sin termica ni patrones: no hay nada medido aqui que los sostenga, y las
    // reglas de Castrelo no se trasladan sin verdades de campo.
    id: 'velle',
    name: 'Embalse de Velle (Miño)',
    shortName: 'Velle',
    icon: 'sailboat',
    center: [-7.851020, 42.358982],
    radiusKm: 6,
    description: 'Embalse de Velle, en el Miño junto a Ourense. Spot en prueba: el viento sale de dos estaciones de la ciudad (Ourense-Estacións y Ourense de AEMET); ninguna mide sobre el agua.',
    caution: 'Spot en prueba: el viento sale de dos estaciones de la ciudad (Ourense-Estacións y Ourense de AEMET); ninguna mide sobre el agua.',
    windPatterns: [],
    preferredStations: [
      'mg_10155',     // Ourense-Estacions (MeteoGalicia, 2,3 km, 139 m, 10 min)
      'aemet_1690A',  // Ourense (AEMET, 3,8 km, 146 m, horaria)
    ],
    preferredBuoys: [],
    waveRelevance: 'none',
    thermalDetection: false,
    hardGates: { maxWindKt: 30 },
    beta: true,
  },
];

/** All spots from both sectors */
export const ALL_SPOTS: SailingSpot[] = [...RIAS_SPOTS, ...EMBALSE_SPOTS];

/** The MeteoGalicia beaches our spots name: the only ones the server asks their beach forecast for. */
export const MG_BEACH_IDS: ReadonlySet<number> = new Set(
  ALL_SPOTS.map((s) => s.mgBeachId).filter((id): id is number => id != null),
);

/**
 * Spots that are actual BEACHES (sand you sit on / swim from) — eligible for
 * the casual "¿buen día de playa?" verdict. EXCLUDES open-water spots that
 * live in the middle of the ría (centro-ria, bocana, cíes-ría channel) where
 * "beach day" makes no sense. Surf spots ARE beaches (Patos/Lanzada/Corrubedo
 * are all sand). If a future surf spot is on rock, leave it out here.
 * NOT a SailingSpot field on purpose — it's a single auditable list.
 */
export const BEACH_SPOT_IDS = new Set<string>([
  'cesantes',     // Praia de Cesantes
  'lourido',      // Praia de Lourido
  'vao',          // Praia do Vao
  'lanzada',      // Praia da Lanzada
  'illa-arousa',  // Praia do Bao (Illa de Arousa)
  'castineiras',  // Praia de Castiñeiras
  'limens',       // Praia de Liméns (Cangas)
  'surf-patos',
  'surf-lanzada',
  'surf-corrubedo',
  'samil',
  'praia-america',
  'silgar',
  'rodas',
  'surf-montalvo',
]);

/** True if the spot is a beach (sand), eligible for the beach-day verdict. */
export function isBeachSpot(spotId: string): boolean {
  return BEACH_SPOT_IDS.has(spotId);
}

/**
 * The tide station whose line a spot card shows («Próxima marea», «Marea N cm más alta de lo previsto»),
 * or undefined when the card has no tide block: no spot open, a spot without one, a user pin.
 * The card and the strip above the map both ask here, so they can never both say the same line.
 */
export function cardTideStation(spotId: string): string | undefined {
  if (!spotId) return undefined;
  return ALL_SPOTS.find((s) => s.id === spotId)?.tideStationId;
}

/** Get spots for a specific sector */
export function getSpotsForSector(sectorId: string): SailingSpot[] {
  if (sectorId === 'rias') return RIAS_SPOTS;
  if (sectorId === 'embalse') return EMBALSE_SPOTS;
  return [];
}

/**
 * Whether a selected spot may stay open in this sector. Empty means nothing selected (true); a spot of
 * another sector is a leftover, for example the one remembered from the last visit (P3 review, 19-nov).
 */
export function spotFitsSector(spotId: string, sectorId: string): boolean {
  return spotId === '' || getSpotsForSector(sectorId).some((s) => s.id === spotId);
}

export const DEFAULT_SPOT_ID = 'cesantes';
