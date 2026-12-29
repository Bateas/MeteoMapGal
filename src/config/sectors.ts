/**
 * Sector definitions — independent geographic monitoring regions.
 *
 * Each sector has its own center, radius, initial viewport, and
 * Meteoclimatic region feeds. Station discovery runs per-sector.
 */

import type { IconId } from '../components/icons/WeatherIcons';

export interface Sector {
  id: string;
  name: string;
  shortName: string;
  icon: IconId;
  center: [number, number];         // [lon, lat]
  radiusKm: number;
  initialView: {
    longitude: number;
    latitude: number;
    zoom: number;
    pitch: number;
    bearing: number;
  };
  /** Meteoclimatic region codes to fetch for this sector */
  meteoclimaticRegions: string[];
  /** Extra points outside the main radius — stations within 8km of these are included */
  extraCoveragePoints?: { name: string; lon: number; lat: number }[];
  /**
   * Coastal sector → enables marine features: buoys, tides,
   * SST, nearshore waves (SWAN), bathymetry, seamarks, nautical charts, upwelling,
   * advective fog, sea breeze. Inland sectors (false) get thermal features instead.
   * Drives all marine-vs-inland gating across the app (use isCoastalSector()).
   */
  coastal: boolean;
  /**
   * A zone opened before it has spots, cameras, buoys or a forecast of its own: the page shows its
   * stations and its official warnings, and says so. Nothing measured for another zone is shown in it.
   */
  beta?: boolean;
  /** Line under the name where zones are listed. */
  blurb: string;
  /** The view of all Galicia at once: every station and every official warning, no zone of its own. */
  whole?: boolean;
  /**
   * What the map must show whole when the zone is chosen: [[west, south], [east, north]]. A fixed
   * zoom fits one screen and cuts another: at zoom 8 a desktop showed Galicia up to A Coruña and
   * left Ferrol, A Mariña and their buoys above the edge. Without it, `initialView` is used.
   */
  bounds?: [[number, number], [number, number]];
}

export const SECTORS: Sector[] = [
  {
    id: 'rias',
    name: 'Rías Baixas',
    shortName: 'Rías',
    icon: 'waves',
    blurb: 'Vigo, Pontevedra y Arousa',
    coastal: true,
    center: [-8.68, 42.30],          // centered between Vigo/Pontevedra/Arousa
    radiusKm: 30,                     // coastal focus — covers 3 Rías without deep interior stations
    initialView: {
      longitude: -8.72,
      latitude: 42.35,
      zoom: 10,
      pitch: 0, // flat 2D — tilt/terrain removed (per-frame GPU cost, no info gain)
      bearing: 0,
    },
    meteoclimaticRegions: ['ESGAL36', 'ESGAL15'],  // Pontevedra + A Coruña (Barbanza/Ribeira)
    extraCoveragePoints: [
      { name: 'Corrubedo',   lon: -9.08, lat: 42.56 },  // 44km — Barbanza coast
      { name: 'Sálvora',     lon: -9.006, lat: 42.471 }, // 33km — Isla Sálvora (MG 10134)
      { name: 'A Guarda',    lon: -8.88, lat: 41.90 },  // 47km — Miño estuary
      { name: 'Vilagarcía',  lon: -8.77, lat: 42.60 },  // 34km — Arousa ría port
      { name: 'Ribeira',     lon: -8.99, lat: 42.56 },  // 39km — Arousa south coast
      { name: 'Muros',       lon: -9.0153, lat: 42.7195 }, // ~45km — Ría de Muros-Noia (Obs. Costeiro)
      { name: 'Vigo Costa', lon: -8.73, lat: 42.22 },  // ~9km — Vigo coastal PWS (WU, Bouzas, Alcabre, Baia)
      { name: 'Baiona',     lon: -8.85, lat: 42.12 },  // ~22km — Baiona/Nigrán coast
      { name: 'Cangas',     lon: -8.79, lat: 42.26 },  // ~12km — O Morrazo peninsula (Cangas, Bueu)
      { name: 'Sanxenxo',   lon: -8.81, lat: 42.40 },  // ~16km — Sanxenxo/Portonovo coast
      { name: 'O Grove',    lon: -8.86, lat: 42.49 },  // ~24km — O Grove/Cambados/Arousa inner ría
      { name: 'V.N. Cerveira', lon: -8.6668, lat: 41.9667 }, // Miño frontera (IPMA Portugal)
      { name: 'Monção',       lon: -8.3833, lat: 42.0667 }, // Miño medio frontera (IPMA Portugal)
      { name: 'Viana do Castelo', lon: -8.8046, lat: 41.6489 }, // Costa norte portuguesa (IPMA)
    ],
  },
  {
    id: 'embalse',
    name: 'Interior sur de Galicia',
    shortName: 'Interior',
    icon: 'sailboat',
    blurb: 'Castrelo, Ourense y el Miño',
    coastal: false,
    center: [-8.1, 42.29],
    radiusKm: 35,
    initialView: {
      longitude: -8.1,
      latitude: 42.29,
      zoom: 11,
      pitch: 0, // flat 2D — tilt/terrain removed (per-frame GPU cost, no info gain)
      bearing: 0, // north up: the -15 came from the tilted 3D view and left the flat map crooked
    },
    meteoclimaticRegions: ['ESGAL32', 'ESGAL36'],
    extraCoveragePoints: [
      { name: 'Lamas de Mouro (Melgaço)', lon: -8.1833, lat: 42.0333 }, // 29km S — frontera lusa inmediata al embalse
      { name: 'Monção', lon: -8.3833, lat: 42.0667 }, // 32km SW — cañón fluvial del Miño
      { name: 'Belesar', lon: -7.712, lat: 42.630 }, // ~50km NE — embalse de Belesar (Miño, Ribeira Sacra)
    ],
    // 35km radius covers Ribadavia (17km), Ourense (20km), San Amaro (15km), Remuño (8km).
    // Altitude matters: embalse ~95m — stations >300m are different wind regimes.
  },
];

/** The id of the view of all Galicia at once. */
export const WHOLE_SECTOR_ID = 'galicia';

/**
 * The rest of Galicia, zone by zone, open in beta: stations and official warnings, no spots yet.
 * Kept OUT of SECTORS on purpose: the server and everything that scores, forecasts or watches a zone
 * loop over SECTORS, and a zone enters that list only when it has spots and a forecast of its own.
 */
export const BETA_SECTORS: Sector[] = [
  {
    // Everything at once. It costs no request: the readings already come for all Galicia, and a
    // zone only decides what is drawn. Spots and forecast stay in each zone.
    id: WHOLE_SECTOR_ID,
    name: 'Toda Galicia',
    shortName: 'Galicia',
    icon: 'map',
    blurb: 'Estaciones, boyas, cámaras y avisos oficiales',
    coastal: true,
    beta: true,
    whole: true,
    center: [-7.95, 42.80],
    radiusKm: 135,
    initialView: { longitude: -8.05, latitude: 42.97, zoom: 7, pitch: 0, bearing: 0 },
    // From the Miño to Estaca de Bares and its buoy offshore, from the Silleiro buoy to the Bierzo border.
    bounds: [[-9.50, 41.80], [-6.70, 44.18]],
    meteoclimaticRegions: ['ESGAL15', 'ESGAL27', 'ESGAL32', 'ESGAL36'],
  },
  // Circles are a first cut by navigation area; the official warning zones are the limits to keep.
  {
    // From the north shore of Arousa to Monte Louro
    id: 'muros',
    name: 'Muros-Noia y Barbanza',
    shortName: 'Muros-Noia',
    icon: 'waves',
    blurb: 'Ría de Muros, Noia y Barbanza',
    coastal: true,
    beta: true,
    center: [-8.98, 42.75],
    radiusKm: 22,
    initialView: { longitude: -8.98, latitude: 42.75, zoom: 10.5, pitch: 0, bearing: 0 },
    meteoclimaticRegions: ['ESGAL15'],
  },
  {
    // Fisterra, Camariñas, Laxe, Razo-Baldaio
    id: 'morte',
    name: 'Costa da Morte',
    shortName: 'C. da Morte',
    icon: 'waves',
    blurb: 'De Fisterra a Malpica',
    coastal: true,
    beta: true,
    center: [-9.05, 43.1],
    radiusKm: 32,
    initialView: { longitude: -9.05, latitude: 43.1, zoom: 10, pitch: 0, bearing: 0 },
    meteoclimaticRegions: ['ESGAL15'],
  },
  {
    // A Coruña, Betanzos, Ares, Ferrol, Doniños, Pantín
    id: 'artabro',
    name: 'Golfo Ártabro y Ferrolterra',
    shortName: 'Ártabro',
    icon: 'waves',
    blurb: 'A Coruña, Sada, Ares, Ferrol y Cedeira',
    coastal: true,
    beta: true,
    center: [-8.3, 43.45],
    radiusKm: 36, // reaches Cedeira and Punta Candieira, as the name of the zone says
    initialView: { longitude: -8.3, latitude: 43.45, zoom: 10, pitch: 0, bearing: 0 },
    meteoclimaticRegions: ['ESGAL15'],
  },
  {
    // Ortigueira, Viveiro, Burela, Foz, Ribadeo
    id: 'marina',
    name: 'A Mariña',
    shortName: 'A Mariña',
    icon: 'waves',
    blurb: 'De Ortegal a Ribadeo',
    coastal: true,
    beta: true,
    center: [-7.45, 43.62],
    radiusKm: 38,
    initialView: { longitude: -7.45, latitude: 43.62, zoom: 9.8, pitch: 0, bearing: 0 },
    meteoclimaticRegions: ['ESGAL27', 'ESGAL15'],
  },
  {
    // Wide on purpose; may be split once it has spots
    id: 'norte',
    name: 'Interior norte de Galicia',
    shortName: 'Interior N',
    icon: 'mountain',
    blurb: 'Lugo, Terra Chá, Belesar y Santiago',
    coastal: false,
    beta: true,
    center: [-7.85, 42.98],
    radiusKm: 52,
    initialView: { longitude: -7.85, latitude: 42.98, zoom: 9.2, pitch: 0, bearing: 0 },
    meteoclimaticRegions: ['ESGAL27', 'ESGAL15'],
  },
];

/** Every zone the visitor can choose: the full ones first, then the ones in beta. */
export const ALL_SECTORS: Sector[] = [...SECTORS, ...BETA_SECTORS];

export const DEFAULT_SECTOR_ID = 'embalse';

const SECTOR_BY_ID = new Map(ALL_SECTORS.map((s) => [s.id, s]));

/**
 * True when the sector is coastal (marine features apply). Single source of
 * truth derived from the `coastal` flag on the Sector config — replaces the
 * old hardcoded `sectorId === 'rias'` checks so new coastal sectors
 * (e.g. Coruña-Ferrol, Norte de Portugal) inherit all marine features.
 */
export function isCoastalSector(sectorId: string | null | undefined): boolean {
  if (sectorId == null) return false;
  const sector = SECTOR_BY_ID.get(sectorId);
  // A zone in beta gets no marine feature yet: the buoys, tide gauges and wave points the page
  // knows are those of the Rías Baixas, and would be shown as this zone's. The view of all
  // Galicia does: there they are drawn where they are, as part of the whole.
  return sector != null && sector.coastal && (sector.beta !== true || sector.whole === true);
}

/** The sector with this id, or undefined. */
export function sectorById(sectorId: string | null | undefined): Sector | undefined {
  return sectorId == null ? undefined : SECTOR_BY_ID.get(sectorId);
}

/**
 * True when the zone is open in beta: stations and official warnings only. Everything the page holds
 * for a full zone (spots, cameras, buoys, tides, forecast, its detectors) belongs to Rías Baixas or to
 * the inland south and must not be shown as this zone's.
 */
export function isBetaSector(sectorId: string | null | undefined): boolean {
  return sectorById(sectorId)?.beta === true;
}

/** Zones as the chooser lists them: all Galicia, the sea, then inland; inside each, as declared. */
export function sectorGroups(): { label: string; sectors: Sector[] }[] {
  return [
    { label: 'Galicia', sectors: ALL_SECTORS.filter((s) => s.whole) },
    { label: 'Costa', sectors: ALL_SECTORS.filter((s) => s.coastal && !s.whole) },
    { label: 'Interior', sectors: ALL_SECTORS.filter((s) => !s.coastal && !s.whole) },
  ];
}
