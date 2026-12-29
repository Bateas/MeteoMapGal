/**
 * MeteoGalicia Adverse Weather Warnings client.
 *
 * Fetches and parses the RSS feed of official warnings from MeteoGalicia.
 * These are authoritative alerts from the Galician meteorological agency
 * covering storms, waves, wind, rain, snow, fog, heat, cold.
 *
 * Feed URL: /meteogalicia-api/mgrss/predicion/rssAdversos.action?request_locale=gl
 *
 * The zones of each sector are listed below by name (SECTOR_ZONES).
 *
 * Warning levels: 1=amarillo (yellow), 2=naranja (orange), 3=rojo (red)
 */

import { WHOLE_SECTOR_ID } from '../config/sectors';

// ── Types ────────────────────────────────────────────────

export interface MGWarning {
  /** Alert type: Tormenta, Ondas, Vento, Choiva, Neve, Néboa, Calor, Frío */
  type: string;
  /** Alert type ID from MG */
  typeId: number;
  /** Maximum level across all zones: 1=amarillo, 2=naranja, 3=rojo */
  maxLevel: number;
  /** Affected zones with individual levels and time windows */
  zones: MGWarningZone[];
  /** Original RSS pubDate */
  publishedAt: Date;
  /** Link to MG warning page */
  link: string;
}

export interface MGWarningZone {
  /** Zone name in Galician */
  name: string;
  /** Zone ID from MG */
  id: number;
  /** Alert level for this zone: 1/2/3 */
  level: number;
  /** Start of warning period */
  startTime: Date;
  /** End of warning period */
  endTime: Date;
  /** Description/commentary */
  comment: string;
}

// ── Zone mapping to our sectors ──────────────────────────

/**
 * The zones each sector covers, by NAME as the feed writes them (lower case). Until 9-nov this was a
 * table of ids that did not match the feed: 334 is the Pontevedra coast and 324 south-west A Coruña, so
 * the Embalse banner named those and never Ourense, and Rías had the Miño but not its own coast.
 * A zone is here only if the sector has spots or area in it: a warning shows where it applies.
 */
export const SECTOR_ZONES: Record<string, ReadonlySet<string>> = {
  embalse: new Set([
    'noroeste de ourense', 'sur de ourense', 'ourense (provincia)',
    'interior de pontevedra', 'miño de pontevedra', // the west of the circle: A Cañiza, Arbo, As Neves
    'sur de lugo',                                  // the Belesar reservoir
    'galicia',                                      // a warning for the whole of Galicia
  ]),
  rias: new Set([
    'litoral pontevedra', 'pontevedra (provincia)', 'rías baixas (mar)',
    'suroeste de a coruña',                         // Corrubedo and the north shore of Arousa
    // The sea zones of the archive (mg_warnings, 10-nov to 20-dic) that the 9-nov sample lacked:
    // «Litoral Pontevedra (mar)» had an orange sea-wind warning on 16-nov the Rías map never showed.
    'litoral pontevedra (mar)', 'litoral a coruña (mar)', 'litoral galego (mar)',
    'a coruña (provincia)', 'galicia',
  ]),
};

/**
 * The zones of the sectors in beta. Names as the archive of warnings has seen them since 10-nov; a
 * zone the feed has not used in that time is missing here and will not show until it is added.
 * Apart from SECTOR_ZONES on purpose: every zone listed there must have its rule of reach for the
 * spots (warningReach.ts), and these sectors have no spots yet. A zone moves up when its sector does.
 */
export const BETA_SECTOR_ZONES: Record<string, ReadonlySet<string>> = {
  muros: new Set([
    'suroeste de a coruña', 'rías baixas (mar)',
    'litoral a coruña (mar)', 'litoral galego (mar)', 'a coruña (provincia)', 'galicia',
  ]),
  morte: new Set([
    'oeste de a coruña', 'costa da morte (mar)',
    'litoral a coruña (mar)', 'litoral galego (mar)', 'a coruña (provincia)', 'galicia',
  ]),
  artabro: new Set([
    'noroeste de a coruña', 'coruña noroeste (mar)',
    'litoral a coruña (mar)', 'litoral galego (mar)', 'a coruña (provincia)', 'galicia',
  ]),
  marina: new Set([
    'a mariña', 'mariña luguesa (mar)',
    'litoral galego (mar)', 'lugo (provincia)', 'galicia',
  ]),
  norte: new Set([
    'interior de a coruña', 'centro de lugo', 'montaña de lugo', 'sur de lugo',
    'lugo (provincia)', 'a coruña (provincia)', 'galicia',
  ]),
};

const NO_ZONES: ReadonlySet<string> = new Set();

/** Warning types relevant to storm prediction */
const STORM_TYPES = new Set(['Tormenta', 'Tormenta eléctrica', 'Treboada']);
const WAVE_TYPES = new Set(['Ondas', 'Olas']);
const WIND_TYPES = new Set(['Vento', 'Viento']);
const RAIN_TYPES = new Set(['Choiva', 'Lluvia', 'Chuvia']);

// ── Fetch + Parse ────────────────────────────────────────

const FEED_URL = '/meteogalicia-api/mgrss/predicion/rssAdversos.action?request_locale=gl';
const CACHE_MS = 15 * 60_000; // 15 min cache

let cachedWarnings: MGWarning[] = [];
let lastFetch = 0;

/**
 * Fetch current MG adverse warnings. Returns cached data if fresh.
 */
export async function fetchMGWarnings(): Promise<MGWarning[]> {
  if (Date.now() - lastFetch < CACHE_MS) {
    return cachedWarnings;
  }

  try {
    const res = await fetch(FEED_URL, { signal: AbortSignal.timeout(8_000) });
    if (!res.ok) {
      console.warn(`[MG Warnings] HTTP ${res.status}`);
      return cachedWarnings;
    }

    const xml = await res.text();
    cachedWarnings = parseWarningsXML(xml);
    lastFetch = Date.now();
    return cachedWarnings;
  } catch (err) {
    console.warn('[MG Warnings] Fetch failed:', err);
    return cachedWarnings;
  }
}

/**
 * When MeteoGalicia last really answered (ms), 0 if never. fetchMGWarnings returns its copy on a
 * failure, so «fetched» says nothing about how old the warnings are: this does.
 */
export function mgWarningsLastOkMs(): number {
  return lastFetch;
}

/**
 * Get warnings relevant to a specific sector, optionally filtered by type.
 */
export function getWarningsForSector(
  warnings: MGWarning[],
  sectorId: string,
): MGWarning[] {
  // An id with no zones listed shows no warning, and never throws.
  const zoneSet = SECTOR_ZONES[sectorId] ?? BETA_SECTOR_ZONES[sectorId] ?? NO_ZONES;
  const everyZone = sectorId === WHOLE_SECTOR_ID; // the view of all Galicia lists them all
  const now = Date.now();

  return warnings
    .map((w) => {
      // Filter zones to only those matching our sector AND currently active
      const relevantZones = w.zones.filter(
        (z) => (everyZone || zoneSet.has(z.name.trim().toLowerCase())) && z.endTime.getTime() > now,
      );
      if (relevantZones.length === 0) return null;
      return {
        ...w,
        zones: relevantZones,
        maxLevel: Math.max(...relevantZones.map((z) => z.level)),
      };
    })
    .filter((w): w is MGWarning => w !== null);
}

/**
 * Classify warning type for UI display.
 */
export function classifyWarningType(type: string): 'storm' | 'wave' | 'wind' | 'rain' | 'other' {
  if (STORM_TYPES.has(type)) return 'storm';
  if (WAVE_TYPES.has(type)) return 'wave';
  if (WIND_TYPES.has(type)) return 'wind';
  if (RAIN_TYPES.has(type)) return 'rain';
  return 'other';
}

/** Where the "Aviso oficial" link may point. The feed is fetched over https
 *  through our proxy, but its <link> is rendered as an href, and an href is
 *  the one place a `javascript:` URL still runs. Only an https link on the
 *  agency's own domain is kept; anything else falls back to the front page. */
export const MG_WARNINGS_HOME = 'https://www.meteogalicia.gal/';
export function safeWarningLink(raw: string | null | undefined): string {
  if (!raw) return MG_WARNINGS_HOME;
  try {
    const u = new URL(raw.trim());
    const host = u.hostname.toLowerCase();
    if (u.protocol === 'https:' && (host === 'meteogalicia.gal' || host.endsWith('.meteogalicia.gal'))) return u.toString();
  } catch {
    /* not a URL */
  }
  return MG_WARNINGS_HOME;
}

// ── XML Parser ───────────────────────────────────────────

/**
 * Parse the RSS XML feed. Uses regex-based parsing (no DOMParser needed
 * for this simple well-structured feed — avoids heavy XML library).
 */
export function parseWarningsXML(xml: string): MGWarning[] {
  const warnings: MGWarning[] = [];

  // Split by <item> blocks
  const items = xml.split('<item>').slice(1); // Skip header before first item

  for (const itemBlock of items) {
    const item = itemBlock.split('</item>')[0];
    if (!item) continue;

    const link = safeWarningLink(extractTag(item, 'link'));
    const pubDateStr = extractTag(item, 'pubDate') ?? '';
    const publishedAt = pubDateStr ? new Date(pubDateStr) : new Date();

    // Parse adversos:TipoAlerta
    const alertMatch = item.match(
      /TipoAlerta\s+nome="([^"]*?)"\s+idtipoalerta="(\d+)"\s+nivelMax="(\d+)"/,
    );
    if (!alertMatch) continue;

    const type = alertMatch[1];
    const typeId = parseInt(alertMatch[2], 10);
    const maxLevel = parseInt(alertMatch[3], 10);

    // Parse zones
    const zones: MGWarningZone[] = [];
    const zonaBlocks = item.split(/<zona\s/).slice(1);

    for (const zonaBlock of zonaBlocks) {
      const zonaEnd = zonaBlock.indexOf('</zona>');
      const zona = zonaEnd >= 0 ? zonaBlock.substring(0, zonaEnd) : zonaBlock;

      const nameMatch = zona.match(/nome="([^"]*?)"/);
      const idMatch = zona.match(/id="(\d+)"/);
      if (!nameMatch || !idMatch) continue;

      // Parse tramo(s) within zone
      const tramos = zona.split('<tramo>').slice(1);
      for (const tramoBlock of tramos) {
        const tramo = tramoBlock.split('</tramo>')[0];
        if (!tramo) continue;

        const startStr = extractTag(tramo, 'dataIni') ?? '';
        const endStr = extractTag(tramo, 'dataFin') ?? '';
        const levelStr = extractTag(tramo, 'nivel') ?? '0';
        const comment = extractTag(tramo, 'comentario') ?? '';

        zones.push({
          name: nameMatch[1],
          id: parseInt(idMatch[1], 10),
          level: parseInt(levelStr, 10),
          startTime: parseMGDate(startStr),
          endTime: parseMGDate(endStr),
          comment,
        });
      }
    }

    if (zones.length > 0) {
      warnings.push({ type, typeId, maxLevel, zones, publishedAt, link });
    }
  }

  return warnings;
}

/** Extract text content of a simple XML tag */
function extractTag(xml: string, tag: string): string | null {
  // Handle both <tag>content</tag> and <tag ...>content</tag>
  const match = xml.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`));
  return match ? match[1].trim() : null;
}

const madridParts = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Europe/Madrid', hourCycle: 'h23',
  year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
});

/** Offset of Madrid's clock from UTC at that instant, in ms. */
function madridOffsetMs(utcMs: number): number {
  const p: Record<string, number> = {};
  for (const part of madridParts.formatToParts(new Date(utcMs))) if (part.type !== 'literal') p[part.type] = Number(part.value);
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute) - Math.floor(utcMs / 60_000) * 60_000;
}

/**
 * Parse MG date format: "DD/MM/YYYY HH:MM" → Date. The feed writes Galicia's clock time, so it is
 * read as Europe/Madrid whatever the clock of the machine: the server archives these times too
 * (ingestor/mgWarningsArchive.ts), and a browser abroad showed them shifted.
 */
export function parseMGDate(str: string): Date {
  const match = str.match(/(\d{2})\/(\d{2})\/(\d{4})\s+(\d{2}):(\d{2})/);
  if (!match) return new Date();
  const [, day, month, year, hour, min] = match;
  const wall = Date.UTC(Number(year), Number(month) - 1, Number(day), Number(hour), Number(min));
  const first = wall - madridOffsetMs(wall);
  return new Date(wall - madridOffsetMs(first));
}
