/**
 * «Opina»: a short survey opened with `?opina` (or `?opina=<channel>`), to learn whether anyone
 * would pay for something, and for what. Anonymous unless the person leaves a contact on purpose.
 *
 * Shared by the page (what it asks and sends) and the API (what it accepts), so both agree on the
 * shape. Every answer is a key from a closed list: nothing free-form reaches the database except the
 * comment (sanitized, 300 characters) and the optional contact (an e-mail or a phone, checked).
 */
import { sanitize, MAX_CHARS } from './feedbackSanitize';

/** Bump when the questions change, so answers to different versions are never mixed when counted. */
export const OPINA_VERSION = 1;

export interface Choice<K extends string = string> {
  key: K;
  label: string;
}

export const PROFILES = [
  { key: 'navego', label: 'Navego, hago kite, windsurf o surf por mi cuenta' },
  { key: 'negocio', label: 'Tengo una escuela o un negocio en el mar (surf, kite, vela, buceo, chárter, kayak)' },
  { key: 'ria', label: 'Trabajo en la ría (batea, pesca, pasaje, puerto)' },
  { key: 'eventos', label: 'Monto eventos al aire libre (carpas, escenarios, carreras)' },
  { key: 'otro', label: 'Otra cosa' },
] as const satisfies readonly Choice[];
export type Profile = (typeof PROFILES)[number]['key'];

export const SOURCES_USED = [
  { key: 'meteogalicia', label: 'MeteoGalicia' },
  { key: 'aemet', label: 'AEMET' },
  { key: 'windguru', label: 'Windguru' },
  { key: 'windy', label: 'Windy' },
  { key: 'otra_app', label: 'Otra app' },
  { key: 'meteomapgal', label: 'MeteoMapGal' },
  { key: 'estacion', label: 'Una estación o anemómetro propio' },
  { key: 'experiencia', label: 'El cielo y la experiencia' },
] as const satisfies readonly Choice[];

export const WHAT_FAILS = [
  { key: 'sitio', label: 'Acierta poco en mi sitio exacto' },
  { key: 'tarde', label: 'Me entero tarde' },
  { key: 'avisa', label: 'No me avisa, tengo que estar mirándolo' },
  { key: 'nada', label: 'Nada, me vale' },
  { key: 'otro', label: 'Otra cosa' },
] as const satisfies readonly Choice[];

export const DAYS_LOST = [
  { key: '0', label: 'Casi ninguno' },
  { key: '1-5', label: 'De 1 a 5' },
  { key: '6-15', label: 'De 6 a 15' },
  { key: '16-30', label: 'De 16 a 30' },
  { key: '30+', label: 'Más de 30' },
] as const satisfies readonly Choice[];

export const PAYS_TODAY = [
  { key: 'no', label: 'No' },
  { key: '<25', label: 'Sí, menos de 25 € al año' },
  { key: '25-100', label: 'Sí, de 25 a 100 € al año' },
  { key: '100+', label: 'Sí, más de 100 € al año' },
] as const satisfies readonly Choice[];

/** What would help, per profile. «nada» is in every list and cannot go with anything else. */
export const USEFUL: Record<Profile, readonly Choice[]> = {
  navego: [
    { key: 'aviso_spot', label: 'Un aviso al móvil cuando mi spot entra en condiciones' },
    { key: 'camara', label: 'Una cámara en directo de mi spot' },
    { key: 'estacion', label: 'Una estación nueva en mi spot' },
    { key: 'nada', label: 'Nada de esto' },
  ],
  negocio: [
    { key: 'widget', label: 'El tiempo en directo de mi playa en mi web, con mi nombre' },
    { key: 'aviso_clase', label: 'Un aviso cuando mi playa entra en lo que necesito para dar clase o salir' },
    { key: 'estacion_medias', label: 'Una estación en mi playa, a medias con otros negocios de la zona' },
    { key: 'nada', label: 'Nada de esto' },
  ],
  ria: [
    { key: 'medido', label: 'El viento y la ola medidos en mi zona de la ría antes de salir' },
    { key: 'aviso_limite', label: 'Un aviso al móvil cuando se pasa de mi límite' },
    { key: 'nada', label: 'Nada de esto' },
  ],
  eventos: [
    { key: 'aviso_racha', label: 'Un aviso de racha antes de que pase del límite de la carpa o el escenario' },
    { key: 'aviso_rayos', label: 'Un aviso de rayos cerca del recinto' },
    { key: 'panel', label: 'El tiempo en directo del sitio el día del evento' },
    { key: 'nada', label: 'Nada de esto' },
  ],
  otro: [
    { key: 'aviso_sitio', label: 'Un aviso al móvil de viento, lluvia o helada en mi sitio' },
    { key: 'nada', label: 'Nada de esto' },
  ],
};

export const WOULD_PAY = [
  { key: '0', label: 'Nada: si no es gratis, no' },
  { key: '<12', label: 'Hasta 12 € al año' },
  { key: '12-25', label: 'De 12 a 25 € al año' },
  { key: '25-100', label: 'De 25 a 100 € al año' },
  { key: '100-500', label: 'De 100 a 500 € al año' },
  { key: '500+', label: 'Más de 500 € al año' },
] as const satisfies readonly Choice[];

export const STATION_SHARE = [
  { key: 'si', label: 'Sí' },
  { key: 'quiza', label: 'Depende de cuánto' },
  { key: 'no', label: 'No' },
] as const satisfies readonly Choice[];

export const YES_NO = [
  { key: 'si', label: 'Sí' },
  { key: 'no', label: 'No' },
] as const satisfies readonly Choice[];

/** Where the link came from. Anything else counts as «web». */
export const CHANNELS = ['web', 'app', 'wa', 'correo', 'qr'] as const;
export type Channel = (typeof CHANNELS)[number];

export function channelFromParam(value: string | null): Channel {
  return (CHANNELS as readonly string[]).includes(value ?? '') ? (value as Channel) : 'web';
}

/** Profiles where a shared station makes sense (a fixed place by the water). */
export function asksStation(profile: Profile): boolean {
  return profile === 'navego' || profile === 'negocio' || profile === 'ria';
}

export const CONTACT_MAX = 120;
const EMAIL_RE = /^[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,100}\.[A-Za-z]{2,24}$/;
const PHONE_RE = /^\+?[0-9 ]{9,18}$/;

/** An e-mail or a phone, trimmed; null if empty. Anything else is refused (never stored as text). */
export function cleanContact(raw: unknown): { ok: true; value: string | null } | { ok: false } {
  if (raw == null) return { ok: true, value: null };
  if (typeof raw !== 'string') return { ok: false };
  const v = raw.trim();
  if (v === '') return { ok: true, value: null };
  if (v.length > CONTACT_MAX) return { ok: false };
  if (EMAIL_RE.test(v)) return { ok: true, value: v };
  if (PHONE_RE.test(v) && v.replace(/\D/g, '').length >= 9) return { ok: true, value: v.replace(/\s+/g, ' ') };
  return { ok: false };
}

export interface OpinaAnswer {
  version: number;
  profile: Profile;
  channel: Channel;
  sources: string[];
  fails: string | null;
  days: string | null;
  paysToday: string | null;
  useful: string[];
  wouldPay: string | null;
  station: string | null;
  tryMonth: string | null;
  comment: string | null;
  contact: string | null;
  appVersion: string | null;
}

export type OpinaParse = { ok: true; answer: OpinaAnswer } | { ok: false; error: string };

const keysOf = (list: readonly Choice[]): Set<string> => new Set(list.map((c) => c.key));
const PROFILE_KEYS = keysOf(PROFILES);
const SOURCE_KEYS = keysOf(SOURCES_USED);
const FAIL_KEYS = keysOf(WHAT_FAILS);
const DAY_KEYS = keysOf(DAYS_LOST);
const PAY_KEYS = keysOf(PAYS_TODAY);
const WOULD_KEYS = keysOf(WOULD_PAY);
const STATION_KEYS = keysOf(STATION_SHARE);
const YES_NO_KEYS = keysOf(YES_NO);

function single(v: unknown, allowed: Set<string>): string | null | undefined {
  if (v == null) return null;
  return typeof v === 'string' && allowed.has(v) ? v : undefined;      // undefined = invalid
}

function multi(v: unknown, allowed: Set<string>): string[] | undefined {
  if (v == null) return [];
  if (!Array.isArray(v) || v.length > allowed.size) return undefined;
  const out: string[] = [];
  for (const x of v) {
    if (typeof x !== 'string' || !allowed.has(x)) return undefined;
    if (!out.includes(x)) out.push(x);
  }
  return out;
}

/** Strict parse of an untrusted body. Only the profile is required: a half-filled survey still counts. */
export function parseOpinaAnswer(body: unknown): OpinaParse {
  if (body == null || typeof body !== 'object' || Array.isArray(body)) return { ok: false, error: 'body' };
  const b = body as Record<string, unknown>;

  if (b.version !== OPINA_VERSION) return { ok: false, error: 'version' };
  if (typeof b.profile !== 'string' || !PROFILE_KEYS.has(b.profile)) return { ok: false, error: 'profile' };
  const profile = b.profile as Profile;

  const sources = multi(b.sources, SOURCE_KEYS);
  if (!sources) return { ok: false, error: 'sources' };
  const useful = multi(b.useful, keysOf(USEFUL[profile]));
  if (!useful) return { ok: false, error: 'useful' };
  if (useful.includes('nada') && useful.length > 1) return { ok: false, error: 'useful' };

  const fails = single(b.fails, FAIL_KEYS);
  const days = single(b.days, DAY_KEYS);
  const paysToday = single(b.paysToday, PAY_KEYS);
  const wouldPay = single(b.wouldPay, WOULD_KEYS);
  const station = single(b.station, STATION_KEYS);
  const tryMonth = single(b.tryMonth, YES_NO_KEYS);
  if (fails === undefined) return { ok: false, error: 'fails' };
  if (days === undefined) return { ok: false, error: 'days' };
  if (paysToday === undefined) return { ok: false, error: 'paysToday' };
  if (wouldPay === undefined) return { ok: false, error: 'wouldPay' };
  if (station === undefined) return { ok: false, error: 'station' };
  if (tryMonth === undefined) return { ok: false, error: 'tryMonth' };

  let comment: string | null = null;
  if (b.comment != null) {
    if (typeof b.comment !== 'string' || b.comment.length > MAX_CHARS * 2) return { ok: false, error: 'comment' };
    // The question is «what would make you pay»: the shared sanitizer drops € and %, so say them in words first
    comment = sanitize(b.comment.replace(/€/g, ' euros').replace(/%/g, ' por ciento')) || null;
  }
  const contact = cleanContact(b.contact);
  if (!contact.ok) return { ok: false, error: 'contact' };

  const channel = channelFromParam(typeof b.channel === 'string' ? b.channel : null);
  const appVersion = typeof b.appVersion === 'string' && /^[0-9.]{1,20}$/.test(b.appVersion) ? b.appVersion : null;

  return {
    ok: true,
    answer: {
      version: OPINA_VERSION,
      profile,
      channel,
      sources,
      fails,
      days,
      paysToday,
      useful,
      wouldPay,
      station: asksStation(profile) ? station : null,
      tryMonth,
      comment,
      contact: contact.value,
      appVersion,
    },
  };
}
