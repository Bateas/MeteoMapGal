/**
 * MeteoGalicia webcam definitions — sourced from official JSON API.
 * API: https://servizos.meteogalicia.gal/mgrss/observacion/jsonCamaras.action
 *
 * Image URL pattern:
 *   https://www.meteogalicia.gal/datosred/camaras/MeteoGalicia/{dir}/ultima.jpg
 *
 * Webcams are displayed as triangle markers on the map, rotated by azimuth.
 * Vision IA (Ollama/SmolVLM2) processes images in background for Beaufort estimation.
 */

import type { SpotId } from './spots';
import { WHOLE_SECTOR_ID, sectorById } from './sectors';

export interface WebcamStation {
  id: string;
  name: string;
  source: 'meteogalicia' | 'dgt';
  lat: number;
  lon: number;
  /** Camera viewing direction in degrees from north. Unset = not known: drawn without a direction. */
  azimuth?: number;
  /** Direct URL to latest image (JPG, auto-refreshed by MG) */
  imageUrl: string;
  /** Refresh interval in seconds */
  refreshInterval: number;
  /** Which sector this camera is relevant for */
  sector: 'rias' | 'embalse' | 'all';
  /** Nearest sailing spot (for cross-reference in popup) */
  nearestSpotId?: SpotId;
  /** Province */
  province: string;
  /** Municipality */
  concello: string;
  /** Optional: what this camera is useful for (fog detection, wind validation) */
  purpose?: string;
  /**
   * Cameras on the same mast share a site and count ONCE as fog evidence: they share the
   * humidity on the glass, the low sun and the hour, so two of them are not two independent
   * readings. Unset = the camera is its own site.
   */
  site?: string;
  /**
   * Ground altitude of the camera (m), only where a MeteoGalicia station stands beside it (within
   * ~10 m) and gives it. Unset = not known. A camera high up can sit inside a low cloud deck while the
   * water below is clear (Castrove, 515 m, on 11-oct), so above SEA_FOG_CAMERA_MAX_ALT_M it does not
   * count as sea fog evidence.
   */
  altitudeM?: number;
  /**
   * Its fog verdicts are not evidence: the glass mists over, seen in the field twice (30-sep, 11-oct).
   * Measured 1-ago to 12-oct: fog in 12.4 % of its daytime verdicts, three times any other sea-level
   * camera, 77 % of them with no other site seeing it. Re-check with the camera audit before lifting.
   */
  fogUnreliable?: true;
}

const MG_IMG_BASE = 'https://www.meteogalicia.gal/datosred/camaras/MeteoGalicia';
// DGT traffic cameras: one fixed image, refreshed every few minutes. The host moved from
// `infocar.dgt.es/etraffic/data/camaras/` (302 to an HTML page) to this one.
const DGT_IMG_BASE = 'https://etraffic.dgt.es/camarasEtraffic';

// ── Rías Baixas cameras (primary — near sailing spots) ──────

export const RIAS_WEBCAMS: WebcamStation[] = [
  {
    id: 'mg-ciesrodas',
    name: 'Cies Rodas',
    source: 'meteogalicia',
    lat: 42.2189, lon: -8.9040,
    azimuth: 180, // Sur — playa de Rodas
    imageUrl: `${MG_IMG_BASE}/Ciesrodas/ultima.jpg`,
    refreshInterval: 300,
    sector: 'rias',
    nearestSpotId: 'cies-ria',
    province: 'Pontevedra', concello: 'Vigo',
  },
  {
    id: 'mg-ciesfaro-sur',
    name: 'Cies Faro Sur',
    site: 'cies-faro',
    source: 'meteogalicia',
    lat: 42.2141, lon: -8.9147,
    azimuth: 180, // Sur — oceano abierto
    imageUrl: `${MG_IMG_BASE}/CiesFaroSur/ultima.jpg`,
    refreshInterval: 300,
    sector: 'rias',
    nearestSpotId: 'cies-ria',
    province: 'Pontevedra', concello: 'Vigo',
  },
  {
    id: 'mg-ciesfaro-norte',
    name: 'Cies Faro Norte',
    site: 'cies-faro',
    source: 'meteogalicia',
    lat: 42.2142, lon: -8.9147,
    azimuth: 0, // Norte — mira hacia la ria de Vigo
    imageUrl: `${MG_IMG_BASE}/CiesFaroNorte/ultima.jpg`,
    refreshInterval: 300,
    sector: 'rias',
    nearestSpotId: 'cies-ria',
    province: 'Pontevedra', concello: 'Vigo',
  },
  {
    id: 'mg-cangas',
    name: 'Cangas',
    altitudeM: 3, // mg_10906 Cangas-Porto, beside it
    source: 'meteogalicia',
    lat: 42.2604, lon: -8.7826,
    azimuth: 120, // SE — Ria de Vigo, bruma, visibilidad
    imageUrl: `${MG_IMG_BASE}/Cangas/ultima.jpg`,
    refreshInterval: 300,
    sector: 'rias',
    nearestSpotId: 'centro-ria',
    province: 'Pontevedra', concello: 'Cangas',
  },
  {
    id: 'mg-aguete',
    name: 'Aguete (Marin)',
    source: 'meteogalicia',
    lat: 42.3759, lon: -8.7290,
    azimuth: 225, // SW — Ria de Pontevedra
    imageUrl: `${MG_IMG_BASE}/Aguete2/ultima.jpg`,
    refreshInterval: 300,
    sector: 'rias',
    nearestSpotId: 'lourido',
    province: 'Pontevedra', concello: 'Marin',
  },
  {
    id: 'mg-ons-praia',
    name: 'Ons Praia',
    site: 'ons',
    fogUnreliable: true,
    source: 'meteogalicia',
    lat: 42.3769, lon: -8.9322,
    azimuth: 180, // Sur — oceano + linea de islas
    imageUrl: `${MG_IMG_BASE}/Onsplaya/ultima.jpg`,
    refreshInterval: 300,
    sector: 'rias',
    province: 'Pontevedra', concello: 'Bueu',
  },
  {
    id: 'mg-ons-porto',
    name: 'Ons Porto',
    site: 'ons',
    source: 'meteogalicia',
    lat: 42.3769, lon: -8.9321,
    azimuth: 270, // Oeste — oceano abierto
    imageUrl: `${MG_IMG_BASE}/Onspuerto/ultima.jpg`,
    refreshInterval: 300,
    sector: 'rias',
    province: 'Pontevedra', concello: 'Bueu',
  },
  {
    id: 'mg-castrove',
    name: 'Castrove (alto)',
    altitudeM: 515, // mg_10067 Castrove, beside it
    source: 'meteogalicia',
    lat: 42.4584, lon: -8.7221,
    azimuth: 270, // Oeste — panoramica ria Pontevedra
    imageUrl: `${MG_IMG_BASE}/Castrove/ultima.jpg`,
    refreshInterval: 300,
    sector: 'rias',
    province: 'Pontevedra', concello: 'Poio',
  },
  {
    id: 'mg-salvora',
    name: 'Salvora',
    altitudeM: 21, // mg_10134 Sálvora-Pazo, beside it
    source: 'meteogalicia',
    lat: 42.4714, lon: -9.0059,
    azimuth: 180, // Sur — boca ria Arousa, bruma
    imageUrl: `${MG_IMG_BASE}/Salvora/ultima.jpg`,
    refreshInterval: 300,
    sector: 'rias',
    nearestSpotId: 'castineiras',
    province: 'A Coruna', concello: 'Ribeira',
  },
  {
    id: 'mg-coron',
    name: 'Coron',
    altitudeM: 3, // mg_10085 Corón, beside it
    source: 'meteogalicia',
    lat: 42.5801, lon: -8.8047,
    azimuth: 270, // Oeste — Arousa interior
    imageUrl: `${MG_IMG_BASE}/Coron/ultima.jpg`,
    refreshInterval: 300,
    sector: 'rias',
    nearestSpotId: 'illa-arousa',
    province: 'Pontevedra', concello: 'Vilanova de Arousa',
  },
  {
    id: 'mg-corrubedo',
    name: 'Corrubedo',
    altitudeM: 30, // mg_10049 Corrubedo, beside it
    source: 'meteogalicia',
    lat: 42.5552, lon: -9.0286,
    azimuth: 270, // Oeste — Atlantico abierto
    imageUrl: `${MG_IMG_BASE}/Corrubedo/ultima.jpg`,
    refreshInterval: 300,
    sector: 'rias',
    province: 'A Coruna', concello: 'Ribeira',
  },
  {
    id: 'mg-baiona',
    name: 'Baiona',
    altitudeM: 3, // mg_10169 Baiona, beside it
    source: 'meteogalicia',
    lat: 42.1155, lon: -8.8372,
    azimuth: 270, // Oeste — Atlantico
    imageUrl: `${MG_IMG_BASE}/Baiona/ultima.jpg`,
    refreshInterval: 300,
    sector: 'rias',
    province: 'Pontevedra', concello: 'Baiona',
  },
  // Rande bridge (AP-9), the outlet of San Simón: the edge of the inner ría fog sits there on terral mornings
  // and drives the wind in the strait (sailors' account, 12-dic). The three share a site: one piece of fog
  // evidence. Positions and view directions from that account, not checked on site.
  {
    id: 'dgt-rande-sur',
    name: 'Puente de Rande (DGT)',
    site: 'rande',
    source: 'dgt',
    lat: 42.2850, lon: -8.6590,
    azimuth: 0, // on the bridge: the ría and the Bocana to the left, San Simón and Cesantes to the right
    imageUrl: `${DGT_IMG_BASE}/165659.jpg`,
    refreshInterval: 600,
    sector: 'rias',
    nearestSpotId: 'bocana',
    province: 'Pontevedra', concello: 'Redondela',
    purpose: 'Fog edge of San Simón and the terral in the strait',
  },
  {
    id: 'dgt-rande-redondela',
    name: 'Rande lado Vigo (DGT)',
    site: 'rande',
    source: 'dgt',
    lat: 42.2810, lon: -8.6480,
    azimuth: 20, // the ría and the Bocana to the left, Cesantes ahead
    imageUrl: `${DGT_IMG_BASE}/568.jpg`,
    refreshInterval: 600,
    sector: 'rias',
    nearestSpotId: 'bocana',
    province: 'Pontevedra', concello: 'Redondela',
    purpose: 'Fog edge of San Simón and the terral in the strait',
  },
  {
    id: 'dgt-rande-ag46',
    name: 'Rande enlace AG-46 (DGT)',
    site: 'rande',
    source: 'dgt',
    lat: 42.2990, lon: -8.6650,
    azimuth: 170, // the bridge ahead, the Cesantes side to the left
    imageUrl: `${DGT_IMG_BASE}/165657.jpg`,
    refreshInterval: 600,
    sector: 'rias',
    nearestSpotId: 'cesantes',
    province: 'Pontevedra', concello: 'Moaña',
    purpose: 'Fog edge of San Simón and the terral in the strait',
  },
  // Vigo, over the ría towards the Bocana and Moaña (12-dic). Position and view not checked on site.
  {
    id: 'dgt-candean',
    name: 'Vigo Candeán AP-9 (DGT)',
    source: 'dgt',
    lat: 42.2420, lon: -8.6880,
    azimuth: 330, // the ría and the Bocana to the left, Moaña and Cangas across
    imageUrl: `${DGT_IMG_BASE}/168638.jpg`,
    refreshInterval: 600,
    sector: 'rias',
    nearestSpotId: 'bocana',
    province: 'Pontevedra', concello: 'Vigo',
    purpose: 'Fog and terral in the Bocana, from Vigo',
  },
  // Pontevedra city, over the Lérez: fog in the city itself (12-dic).
  {
    id: 'dgt-ria-pontevedra',
    name: 'Ría de Pontevedra AP-9 (DGT)',
    source: 'dgt',
    lat: 42.4285, lon: -8.6605,
    azimuth: 0, // the river and the city to the left; not checked on site
    imageUrl: `${DGT_IMG_BASE}/1272.jpg`,
    refreshInterval: 600,
    sector: 'rias',
    nearestSpotId: 'lourido',
    province: 'Pontevedra', concello: 'Pontevedra',
    purpose: 'Fog in Pontevedra city',
  },
];

// ── Costa norte + Costa da Morte (future expansion) ──────

export const NORTH_WEBCAMS: WebcamStation[] = [
  {
    id: 'mg-corunha',
    name: 'A Coruna (Dique)',
    source: 'meteogalicia',
    lat: 43.3651, lon: -8.3747,
    azimuth: 315,
    imageUrl: `${MG_IMG_BASE}/Corunha/ultima.jpg`,
    refreshInterval: 300,
    sector: 'all',
    province: 'A Coruna', concello: 'A Coruna',
  },
  {
    id: 'mg-langosteira',
    name: 'Langosteira',
    source: 'meteogalicia',
    lat: 43.3472, lon: -8.5312,
    azimuth: 270,
    imageUrl: `${MG_IMG_BASE}/Langosteira/ultima.jpg`,
    refreshInterval: 300,
    sector: 'all',
    province: 'A Coruna', concello: 'Arteixo',
  },
  {
    id: 'mg-camarinhas',
    name: 'Camarinas',
    source: 'meteogalicia',
    lat: 43.1245, lon: -9.1783,
    azimuth: 270,
    imageUrl: `${MG_IMG_BASE}/Camarinhas/ultima.jpg`,
    refreshInterval: 300,
    sector: 'all',
    province: 'A Coruna', concello: 'Camarinas',
  },
  {
    id: 'mg-puntacandieira',
    name: 'Punta Candieira',
    source: 'meteogalicia',
    lat: 43.7043, lon: -8.0525,
    azimuth: 0,
    imageUrl: `${MG_IMG_BASE}/PuntaCandieira/ultima.jpg`,
    refreshInterval: 300,
    sector: 'all',
    province: 'A Coruna', concello: 'Cedeira',
  },
  {
    id: 'mg-portosin',
    name: 'Portosin',
    source: 'meteogalicia',
    lat: 42.7656, lon: -8.9485,
    azimuth: 225,
    imageUrl: `${MG_IMG_BASE}/Portosin/ultima.jpg`,
    refreshInterval: 300,
    sector: 'all',
    province: 'A Coruna', concello: 'Porto do Son',
  },
  {
    id: 'mg-muros',
    name: 'Carnota (Muros)',
    source: 'meteogalicia',
    lat: 42.8092, lon: -9.0771,
    azimuth: 270,
    imageUrl: `${MG_IMG_BASE}/Muros/ultima.jpg`,
    refreshInterval: 300,
    sector: 'all',
    province: 'A Coruna', concello: 'Muros',
  },
  {
    id: 'mg-burela',
    name: 'Burela',
    source: 'meteogalicia',
    lat: 43.6560, lon: -7.3444,
    azimuth: 0,
    imageUrl: `${MG_IMG_BASE}/Burela/ultima.jpg`,
    refreshInterval: 300,
    sector: 'all',
    province: 'Lugo', concello: 'Burela',
  },
];

// ── Embalse / Valle Miño cameras (DGT traffic cams — fog validation) ──
// DGT migrated their image host from `infocar.dgt.es/etraffic/data/camaras/`
// to `etraffic.dgt.es/camarasEtraffic/` (verified). The old URL
// returns 302 to an HTML landing page, breaking the cameras silently.
// Camera IDs (1187, 557) remain unchanged.

export const EMBALSE_WEBCAMS: WebcamStation[] = [
  {
    id: 'dgt-ribadavia',
    name: 'Ribadavia N-120 (DGT)',
    source: 'dgt',
    lat: 42.2887, lon: -8.1430,
    azimuth: 270, // W — valle del Miño
    imageUrl: `${DGT_IMG_BASE}/1187.jpg`,
    refreshInterval: 600, // DGT refreshes ~10min
    sector: 'embalse',
    nearestSpotId: 'castrelo',
    province: 'Ourense', concello: 'Ribadavia',
    purpose: 'Fog validation valley floor',
  },
  {
    id: 'dgt-barbantes',
    name: 'Barbantes A-52 (DGT)',
    source: 'dgt',
    lat: 42.3460, lon: -8.0160,
    azimuth: 180, // S — corredor del Miño cerca del embalse
    imageUrl: `${DGT_IMG_BASE}/557.jpg`,
    refreshInterval: 600,
    sector: 'embalse',
    province: 'Ourense', concello: 'Cenlle',
    purpose: 'Fog validation Miño corridor near reservoir',
  },
  {
    id: 'dgt-velle',
    name: 'Velle N-120 (DGT)',
    source: 'dgt',
    lat: 42.3700, lon: -7.8850,
    azimuth: 0, // the N-120 over the Miño at Velle, Ourense behind; not checked on site
    imageUrl: `${DGT_IMG_BASE}/561.jpg`,
    refreshInterval: 600,
    sector: 'embalse',
    nearestSpotId: 'velle',
    province: 'Ourense', concello: 'Ourense',
    purpose: 'Fog validation Miño valley at Ourense',
  },
];

// ── The rest of MeteoGalicia's cameras ──────
// The ones their camera list (jsonCamaras.action) has and the lists above did not: name, position and
// image as that list gives them (29-dic-2026). It gives no viewing direction, so none is set. They show
// in the whole-Galicia view and in the zone whose circle they stand in; nothing analyses their images.

export const OTHER_MG_WEBCAMS: WebcamStation[] = [
  {
    id: 'mg-ribadeo',
    name: 'Ribadeo',
    source: 'meteogalicia',
    lat: 43.5412, lon: -7.03614,
    imageUrl: `${MG_IMG_BASE}/Ribadeoporto/ultima.jpg`,
    refreshInterval: 300,
    sector: 'all',
    province: 'Lugo', concello: 'Ribadeo',
  },
  {
    id: 'mg-penedodogalo',
    name: 'Penedo do Galo',
    source: 'meteogalicia',
    lat: 43.66078, lon: -7.56288,
    imageUrl: `${MG_IMG_BASE}/Penedodogalo/ultima.jpg`,
    refreshInterval: 300,
    sector: 'all',
    province: 'Lugo', concello: 'Viveiro',
  },
  {
    id: 'mg-carinho',
    name: 'Cariño',
    source: 'meteogalicia',
    lat: 43.734, lon: -7.86335,
    imageUrl: `${MG_IMG_BASE}/Carinho/ultima.jpg`,
    refreshInterval: 300,
    sector: 'all',
    province: 'A Coruña', concello: 'Cariño',
  },
  {
    id: 'mg-aldeanova',
    name: 'Aldea Nova',
    source: 'meteogalicia',
    lat: 43.5625, lon: -8.13282,
    imageUrl: `${MG_IMG_BASE}/AldeaNova/ultima.jpg`,
    refreshInterval: 300,
    sector: 'all',
    province: 'A Coruña', concello: 'Narón',
  },
  {
    id: 'mg-xesteiras',
    name: 'Xesteiras',
    source: 'meteogalicia',
    lat: 42.6756, lon: -8.58618,
    imageUrl: `${MG_IMG_BASE}/Radar/ultima.jpg`,
    refreshInterval: 300,
    sector: 'all',
    province: 'Pontevedra', concello: 'Cuntis',
  },
  {
    id: 'mg-ancares',
    name: 'Ancares',
    source: 'meteogalicia',
    lat: 42.8208, lon: -6.9229,
    imageUrl: `${MG_IMG_BASE}/Ancares/ultima.jpg`,
    refreshInterval: 300,
    sector: 'all',
    province: 'Lugo', concello: 'Cervantes',
  },
  {
    id: 'mg-cebreiro',
    name: 'O Cebreiro',
    source: 'meteogalicia',
    lat: 42.707184, lon: -7.047038,
    imageUrl: `${MG_IMG_BASE}/Cebreiro/ultima.jpg`,
    refreshInterval: 300,
    sector: 'all',
    province: 'Lugo', concello: 'Pedrafita do Cebreiro',
  },
  {
    id: 'mg-santiago',
    name: 'San Lázaro',
    source: 'meteogalicia',
    lat: 42.8866, lon: -8.52099,
    imageUrl: `${MG_IMG_BASE}/Santiago/ultima.jpg`,
    refreshInterval: 300,
    sector: 'all',
    province: 'A Coruña', concello: 'Santiago de Compostela',
  },
  {
    id: 'mg-lardeira',
    name: 'Lardeira',
    source: 'meteogalicia',
    lat: 42.3752, lon: -6.78346,
    imageUrl: `${MG_IMG_BASE}/Lardeira/ultima.jpg`,
    refreshInterval: 300,
    sector: 'all',
    province: 'Ourense', concello: 'Carballeda de Valdeorras',
  },
  {
    id: 'mg-riotorto',
    name: 'Ríotorto',
    source: 'meteogalicia',
    lat: 43.351746, lon: -7.265624,
    imageUrl: `${MG_IMG_BASE}/Riotorto/ultima.jpg`,
    refreshInterval: 300,
    sector: 'all',
    province: 'Lugo', concello: 'Riotorto',
  },
  {
    id: 'mg-cospeito',
    name: 'Cospeito',
    source: 'meteogalicia',
    lat: 43.24025, lon: -7.555114,
    imageUrl: `${MG_IMG_BASE}/Cospeito/ultima.jpg`,
    refreshInterval: 300,
    sector: 'all',
    province: 'Lugo', concello: 'Cospeito',
  },
  {
    id: 'mg-monforte',
    name: 'Monforte',
    source: 'meteogalicia',
    lat: 42.52398, lon: -7.511221,
    imageUrl: `${MG_IMG_BASE}/Monforte/ultima.jpg`,
    refreshInterval: 300,
    sector: 'all',
    province: 'Lugo', concello: 'Monforte de Lemos',
  },
  {
    id: 'mg-cristosende',
    name: 'Cristosende',
    source: 'meteogalicia',
    lat: 42.386322, lon: -7.488853,
    imageUrl: `${MG_IMG_BASE}/Cristosende/ultima.jpg`,
    refreshInterval: 300,
    sector: 'all',
    province: 'Ourense', concello: 'A Teixeira',
  },
  {
    id: 'mg-cabodomundo',
    name: 'Cabo do Mundo',
    source: 'meteogalicia',
    lat: 42.565315, lon: -7.670684,
    imageUrl: `${MG_IMG_BASE}/Cabodomundo/ultima.jpg`,
    refreshInterval: 300,
    sector: 'all',
    province: 'Lugo', concello: 'O Saviñao',
  },
  {
    id: 'mg-rodicio',
    name: 'Alto do Rodicio',
    source: 'meteogalicia',
    lat: 42.29801, lon: -7.595267,
    imageUrl: `${MG_IMG_BASE}/Rodicio/ultima.jpg`,
    refreshInterval: 300,
    sector: 'all',
    province: 'Ourense', concello: 'Maceda',
  },
];

/** All webcams */
export const ALL_WEBCAMS: WebcamStation[] = [...RIAS_WEBCAMS, ...NORTH_WEBCAMS, ...EMBALSE_WEBCAMS, ...OTHER_MG_WEBCAMS];

const SITE_BY_ID = new Map(ALL_WEBCAMS.map((w) => [w.id, w.site ?? w.id]));

/** Above this a camera can be inside a low cloud deck with the water clear below it. */
export const SEA_FOG_CAMERA_MAX_ALT_M = 150;

const ALT_BY_ID = new Map(ALL_WEBCAMS.map((w) => [w.id, w.altitudeM]));
const UNRELIABLE = new Set(ALL_WEBCAMS.filter((w) => w.fogUnreliable).map((w) => w.id));

/** Whether a camera's verdicts speak for the water at all: not when it is known to stand high up. */
export function isSeaFogCamera(id: string): boolean {
  const alt = ALT_BY_ID.get(id);
  return alt == null || alt <= SEA_FOG_CAMERA_MAX_ALT_M;
}

/** Whether a camera's FOG verdicts are known to be unreliable (`fogUnreliable`). Its clear verdicts
 *  still count: a clear horizon is not a misted glass. */
export function isFogUnreliable(id: string): boolean {
  return UNRELIABLE.has(id);
}

/** The site a camera belongs to (see `WebcamStation.site`); an unknown id is its own site. */
export function webcamSite(id: string): string {
  return SITE_BY_ID.get(id) ?? id;
}

/** Get webcams for a sector */
export function getWebcamsForSector(sectorId: string): WebcamStation[] {
  if (sectorId === 'rias') return RIAS_WEBCAMS;
  if (sectorId === 'embalse') return EMBALSE_WEBCAMS;
  if (sectorId === WHOLE_SECTOR_ID) return ALL_WEBCAMS; // every camera, each where it is
  // A zone in beta: the cameras that stand inside its circle (the northern ones were listed long
  // before the zones existed). A camera is shown where it is, never as another zone's.
  const sector = sectorById(sectorId);
  if (!sector?.beta) return [];
  const [lon0, lat0] = sector.center;
  return ALL_WEBCAMS.filter((w) => kmBetween(lat0, lon0, w.lat, w.lon) <= sector.radiusKm);
}

/** Great-circle distance in km. Local on purpose: this file is config and imports no service. */
function kmBetween(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const rad = Math.PI / 180;
  const dLat = (lat2 - lat1) * rad;
  const dLon = (lon2 - lon1) * rad;
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(dLon / 2) ** 2;
  return 12742 * Math.asin(Math.sqrt(a));
}
