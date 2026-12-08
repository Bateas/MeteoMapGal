/**
 * «Opina»: a short survey opened with `?opina` (or `?opina=<channel>`), to learn whether anyone
 * would pay for something, and for what.
 *
 * Shared by the page (what it asks and sends) and the API (what it accepts), so both agree on the
 * shape. Every answer is a key from a closed list: nothing free-form reaches the database except the
 * comment (sanitized, 300 characters). No contact is asked or stored: the page says that no personal
 * data is kept with the answers, and whoever wants to try it or say more uses the app's «Opinión»
 * form (decided 2-dec; a contact sent by an old copy of the page is dropped, never stored).
 *
 * Version 2 (2-dec): a profile for companies working outdoors (building sites, cranes), and no
 * «how much would you pay» any more. A stated price is cheap to say and nothing holds it, so the
 * survey asks for facts (what they pay today, what a lost day costs a company) and for a concrete
 * offer (a price a month, or a free month). Version 1 answers are still accepted and kept apart.
 */
import { sanitize, MAX_CHARS } from './feedbackSanitize';

/** Bump when the questions change, so answers to different versions are never mixed when counted. */
export const OPINA_VERSION = 2;
const ACCEPTED_VERSIONS = new Set([1, 2]);

export interface Choice<K extends string = string> {
  key: K;
  label: string;
}

export const PROFILES = [
  { key: 'navego', label: 'Navego, hago kite, windsurf o surf por mi cuenta' },
  { key: 'negocio', label: 'Tengo una escuela o un negocio en el mar (surf, kite, vela, buceo, chárter, kayak)' },
  { key: 'ria', label: 'Trabajo en la ría (batea, pesca, pasaje, puerto)' },
  { key: 'eventos', label: 'Monto eventos al aire libre (carpas, escenarios, carreras)' },
  { key: 'empresa', label: 'Empresa con trabajo al aire libre (obra, grúas, plataformas, drones)' },
  { key: 'otro', label: 'Otra cosa' },
] as const satisfies readonly Choice[];
export type Profile = (typeof PROFILES)[number]['key'];

/** `?perfil=` of a link sent to one kind of reader: the survey opens on their questions. Anything else: no preset. */
export function profileFromParam(value: string | null): Profile | null {
  return PROFILES.some((p) => p.key === value) ? (value as Profile) : null;
}

export const SOURCES_USED = [
  { key: 'meteogalicia', label: 'MeteoGalicia' },
  { key: 'aemet', label: 'AEMET' },
  { key: 'windguru', label: 'Windguru' },
  { key: 'windy', label: 'Windy' },
  { key: 'otra_app', label: 'Otra app' },
  { key: 'meteomapgal', label: 'MeteoMapGal' },
  { key: 'estacion', label: 'Estación o anemómetro propio' },
  { key: 'experiencia', label: 'El cielo y la experiencia' },
] as const satisfies readonly Choice[];

export const WHAT_FAILS = [
  { key: 'sitio', label: 'Falla en mi sitio' },
  { key: 'tarde', label: 'Me entero tarde' },
  { key: 'avisa', label: 'No avisa, tengo que estar mirando' },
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

export const TEAM_SIZE = [
  { key: '1-2', label: '1 o 2' },
  { key: '3-9', label: 'De 3 a 9' },
  { key: '10-49', label: 'De 10 a 49' },
  { key: '50+', label: '50 o más' },
] as const satisfies readonly Choice[];

export const WHO_DECIDES = [
  { key: 'operario', label: 'El operario, con el anemómetro de la máquina' },
  { key: 'encargado', label: 'El encargado, con una app' },
  { key: 'servicio', label: 'La empresa, con un servicio de pago' },
  { key: 'ojo', label: 'A ojo' },
] as const satisfies readonly Choice[];

export const DAY_COST = [
  { key: '<500', label: 'Menos de 500 €' },
  { key: '500-2000', label: 'De 500 a 2.000 €' },
  { key: '2000-10000', label: 'De 2.000 a 10.000 €' },
  { key: '10000+', label: 'Más de 10.000 €' },
  { key: 'nose', label: 'No lo sé' },
] as const satisfies readonly Choice[];

export const OFFER = [
  { key: 'si', label: 'Sí' },
  { key: 'depende', label: 'Depende de lo que dé' },
  { key: 'no', label: 'No' },
] as const satisfies readonly Choice[];

/** What would help, per profile. «nada» is in every list and cannot go with anything else. */
export const USEFUL: Record<Profile, readonly Choice[]> = {
  navego: [
    { key: 'aviso_spot', label: 'Aviso al móvil cuando mi spot está bueno' },
    { key: 'camara', label: 'Cámara en directo de mi spot' },
    { key: 'estacion', label: 'Una estación en mi spot' },
    { key: 'nada', label: 'Nada de esto' },
  ],
  negocio: [
    { key: 'widget', label: 'El tiempo de mi playa en directo, en mi web' },
    { key: 'aviso_clase', label: 'Aviso cuando hay condiciones para dar clase o salir' },
    { key: 'estacion_medias', label: 'Estación en mi playa, a medias con otros negocios' },
    { key: 'nada', label: 'Nada de esto' },
  ],
  ria: [
    { key: 'medido', label: 'Viento y ola medidos en mi zona antes de salir' },
    { key: 'aviso_limite', label: 'Aviso al móvil si se pasa de mi límite' },
    { key: 'nada', label: 'Nada de esto' },
  ],
  eventos: [
    { key: 'aviso_racha', label: 'Aviso de racha antes del límite de la carpa o el escenario' },
    { key: 'aviso_rayos', label: 'Aviso de rayos cerca del recinto' },
    { key: 'panel', label: 'El tiempo en directo del sitio el día del evento' },
    { key: 'nada', label: 'Nada de esto' },
  ],
  empresa: [
    { key: 'aviso_racha_obra', label: 'Aviso de racha en la obra antes del límite de la grúa o la plataforma' },
    { key: 'aviso_helada', label: 'Aviso de helada o lluvia antes de hormigonar o pintar' },
    { key: 'panel_obras', label: 'El tiempo de cada obra a 48 horas, en un panel para el encargado' },
    { key: 'nada', label: 'Nada de esto' },
  ],
  otro: [
    { key: 'aviso_sitio', label: 'Aviso al móvil de viento, lluvia o helada en mi sitio' },
    { key: 'nada', label: 'Nada de esto' },
  ],
};

/** Version 1 only: «how much would you pay». Kept so an old copy of the page can still send. */
export const WOULD_PAY_V1 = ['0', '<12', '12-25', '25-100', '100-500', '500+'] as const;

export const STATION_SHARE = [
  { key: 'si', label: 'Sí' },
  { key: 'quiza', label: 'Depende de cuánto' },
  { key: 'no', label: 'No' },
] as const satisfies readonly Choice[];

/** The spot assistant (in tests since 7-dec): would they ask the map about their place, and get the answer from that moment's data. */
export const ASSISTANT = [
  { key: 'si', label: 'Sí, lo usaría' },
  { key: 'si_acierta', label: 'Si acierta, sí' },
  { key: 'no', label: 'No, me basta con el mapa' },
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

/** Someone who answers for a business (talks in plural, is asked what a lost day costs). */
export function isBusiness(profile: Profile): boolean {
  return profile === 'negocio' || profile === 'ria' || profile === 'eventos' || profile === 'empresa';
}

/** Profiles where a shared station makes sense (a fixed place by the water). */
export function asksStation(profile: Profile): boolean {
  return profile === 'navego' || profile === 'negocio' || profile === 'ria';
}

/** Who stops the work and with what: asked to companies on building sites. */
export function asksWhoDecides(profile: Profile): boolean {
  return profile === 'empresa';
}

/** The concrete price offered, or null where the survey asks what a lost day costs instead. */
export function offerPrice(profile: Profile): string | null {
  if (profile === 'navego' || profile === 'otro') return '1 € al mes';
  if (profile === 'negocio') return '5 € al mes';
  return null;
}

/** The wording that changes with the profile: «you» for a person, «you all» for a business. */
export function titlesFor(profile: Profile) {
  const biz = isBusiness(profile);
  const price = offerPrice(profile);
  return {
    sources: biz ? '¿Qué miráis hoy para decidir?' : '¿Qué miras hoy para decidir?',
    fails: biz ? '¿Qué os falla?' : '¿Qué te falla?',
    days: biz
      ? '¿Cuántos días al año paráis o cambiáis el trabajo por el tiempo?'
      : '¿Cuántos días al año el tiempo te estropea una salida o un plan?',
    paysToday: biz
      ? '¿Pagáis hoy por algo del tiempo (app, servicio, aparato)?'
      : '¿Pagas hoy por algo del tiempo (app, servicio, aparato)?',
    useful: biz ? '¿Qué os serviría?' : '¿Qué te serviría?',
    assistant: biz
      ? '¿Le preguntaríais al mapa por vuestro sitio? Por ejemplo «¿por qué marca eso?» o «¿de qué estación nos fiamos?», y contesta con los datos de ese momento.'
      : '¿Le preguntarías al mapa por tu sitio? Por ejemplo «¿por qué marca eso?» o «¿de qué estación me fío?», y contesta con los datos de ese momento.',
    offer: price ? (biz ? `Si costara ${price}, ¿lo usaríais?` : `Si costara ${price}, ¿te apuntarías?`) : null,
    dayCost: biz ? '¿Cuánto os cuesta, más o menos, un día parado o parar tarde?' : null,
    tryMonth: profile === 'empresa'
      ? '¿Lo probaríais gratis un mes en una obra?'
      : biz ? '¿Lo probaríais gratis un mes?' : '¿Lo probarías gratis un mes?',
  };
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
  /** Added 8-dec to version 2 (the other questions did not change); null when not answered or sent by an older page. */
  assistant: string | null;
  teamSize: string | null;
  whoDecides: string | null;
  dayCost: string | null;
  offer: string | null;
  /** Version 1 only. */
  wouldPay?: string | null;
  station: string | null;
  tryMonth: string | null;
  comment: string | null;
  appVersion: string | null;
}

export type OpinaParse = { ok: true; answer: OpinaAnswer } | { ok: false; error: string };

const keysOf = (list: readonly Choice[]): Set<string> => new Set(list.map((c) => c.key));
const PROFILE_KEYS = keysOf(PROFILES);
const SOURCE_KEYS = keysOf(SOURCES_USED);
const FAIL_KEYS = keysOf(WHAT_FAILS);
const DAY_KEYS = keysOf(DAYS_LOST);
const PAY_KEYS = keysOf(PAYS_TODAY);
const TEAM_KEYS = keysOf(TEAM_SIZE);
const WHO_KEYS = keysOf(WHO_DECIDES);
const COST_KEYS = keysOf(DAY_COST);
const OFFER_KEYS = keysOf(OFFER);
const WOULD_V1_KEYS = new Set<string>(WOULD_PAY_V1);
const STATION_KEYS = keysOf(STATION_SHARE);
const YES_NO_KEYS = keysOf(YES_NO);
const ASSISTANT_KEYS = keysOf(ASSISTANT);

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

/** Strict parse of an untrusted body. Only the profile is required: a half-filled survey still counts.
 *  An answer to a question this profile is not asked is dropped, never stored. */
export function parseOpinaAnswer(body: unknown): OpinaParse {
  if (body == null || typeof body !== 'object' || Array.isArray(body)) return { ok: false, error: 'body' };
  const b = body as Record<string, unknown>;

  if (typeof b.version !== 'number' || !ACCEPTED_VERSIONS.has(b.version)) return { ok: false, error: 'version' };
  const version = b.version;
  if (typeof b.profile !== 'string' || !PROFILE_KEYS.has(b.profile)) return { ok: false, error: 'profile' };
  const profile = b.profile as Profile;
  if (version === 1 && profile === 'empresa') return { ok: false, error: 'profile' };

  const sources = multi(b.sources, SOURCE_KEYS);
  if (!sources) return { ok: false, error: 'sources' };
  const useful = multi(b.useful, keysOf(USEFUL[profile]));
  if (!useful) return { ok: false, error: 'useful' };
  if (useful.includes('nada') && useful.length > 1) return { ok: false, error: 'useful' };

  const fields = {
    fails: single(b.fails, FAIL_KEYS),
    days: single(b.days, DAY_KEYS),
    paysToday: single(b.paysToday, PAY_KEYS),
    teamSize: single(b.teamSize, TEAM_KEYS),
    whoDecides: single(b.whoDecides, WHO_KEYS),
    dayCost: single(b.dayCost, COST_KEYS),
    offer: single(b.offer, OFFER_KEYS),
    wouldPay: single(b.wouldPay, WOULD_V1_KEYS),
    station: single(b.station, STATION_KEYS),
    tryMonth: single(b.tryMonth, YES_NO_KEYS),
    assistant: single(b.assistant, ASSISTANT_KEYS),
  };
  for (const [name, value] of Object.entries(fields)) {
    if (value === undefined) return { ok: false, error: name };
  }

  let comment: string | null = null;
  if (b.comment != null) {
    if (typeof b.comment !== 'string' || b.comment.length > MAX_CHARS * 2) return { ok: false, error: 'comment' };
    // The question is «what would make you pay»: the shared sanitizer drops € and %, so say them in words first
    comment = sanitize(b.comment.replace(/€/g, ' euros').replace(/%/g, ' por ciento')) || null;
  }
  // b.contact is never read: no contact is stored, whatever an old copy of the page sends

  const channel = channelFromParam(typeof b.channel === 'string' ? b.channel : null);
  const appVersion = typeof b.appVersion === 'string' && /^[0-9.]{1,20}$/.test(b.appVersion) ? b.appVersion : null;
  const biz = isBusiness(profile);

  const answer: OpinaAnswer = {
    version,
    profile,
    channel,
    sources,
    fails: fields.fails ?? null,
    days: fields.days ?? null,
    paysToday: fields.paysToday ?? null,
    useful,
    assistant: version >= 2 ? fields.assistant ?? null : null,
    teamSize: biz && version >= 2 ? fields.teamSize ?? null : null,
    whoDecides: asksWhoDecides(profile) ? fields.whoDecides ?? null : null,
    dayCost: biz && version >= 2 ? fields.dayCost ?? null : null,
    offer: offerPrice(profile) && version >= 2 ? fields.offer ?? null : null,
    station: asksStation(profile) ? fields.station ?? null : null,
    tryMonth: fields.tryMonth ?? null,
    comment,
    appVersion,
  };
  if (version === 1) answer.wouldPay = fields.wouldPay ?? null;
  return { ok: true, answer };
}
