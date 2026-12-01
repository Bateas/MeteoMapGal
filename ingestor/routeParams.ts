/**
 * The query parameters each GET route reads, and nothing else.
 *
 * Why: a cache in front of the API keys its copies by the whole query string, so any made-up
 * parameter (`?x=1`) was a fresh, uncached request for a route that ignores it. A request with a
 * parameter the route does not read now gets a 400 before the handler runs.
 *
 * Keep in step with the handlers: routeParams.test.ts reads api.ts and fails when a handler reads
 * a parameter that is not listed here, or when one listed here is no longer read.
 *
 * BEFORE ADDING A PARAMETER TO A ROUTE THAT HAS NONE: tell whoever runs the cache in front. Those
 * routes may be cached there ignoring the query string, and every visitor would get the answer
 * to the first one's parameter.
 *
 * `null` = not checked. Only the health check: diagnostics call it with a throwaway parameter on
 * purpose, to get past the cache, and its answer is two fields served from a one-minute memo.
 */
export const ROUTE_PARAMS: Record<string, readonly string[] | null> = {
  '/api/v1/health': null,
  '/api/v1/stations': [],
  '/api/v1/stations/list': ['source'],
  '/api/v1/stations/exposure': [],
  '/api/v1/stations/mg-aux-latest': ['station_id'],
  '/api/v1/reports/recent': ['spot'],
  '/api/v1/readings': ['station_id', 'interval', 'limit', 'from', 'to'],
  '/api/v1/readings/latest': ['station_id', 'source'],
  '/api/v1/readings/precip-recent': [],
  '/api/v1/meteo-point/status': ['id'],
  '/api/v1/meteo-point/rain': ['id'],
  '/api/v1/readings/recent': [],
  '/api/v1/teleconnections': [],
  '/api/v1/readings/compare': ['station_ids', 'interval', 'limit', 'from', 'to'],
  '/api/v1/stats': ['station_id', 'from', 'to'],
  '/api/v1/buoys': [],
  '/api/v1/buoys/readings': ['station_id', 'interval', 'limit', 'from', 'to'],
  '/api/v1/buoys/latest': ['station_id'],
  '/api/v1/forecast': ['sector'],
  '/api/v1/marine': ['spot'],
  '/api/v1/spots/scores': ['spot_id', 'days', 'hours'],
  '/api/v1/webcam-vision': ['hours'],
  '/api/v1/fires': ['days'],
  '/api/v1/lightning/recent': ['minutes'],
  '/api/v1/metar/latest': [],
  '/api/v1/fires/events': ['days', 'galicia', 'province'],
  '/api/v1/analytics/lightning-heatmap': ['from', 'to', 'minStrikes'],
  '/api/v1/analytics/convection-trend': ['sector', 'days'],
  '/api/v1/analytics/air-quality-trend': ['days', 'station'],
  '/api/v1/analytics/convection-grid': ['hourOffset'],
  '/api/v1/analytics/historical-baseline': ['station_id', 'metric', 'days'],
  '/api/v1/analytics/upper-air': ['sector', 'hours'],
  '/api/v1/magic-window/latest': ['sector'],
  '/api/v1/push/vapid-key': [],
};

/**
 * Parameters a route accepts and ignores, with the only values it accepts for them. Our own
 * watchers outside the page have always sent `sector` to these two routes, which never read it;
 * answering them 400 would stop them for nothing. The values are closed on purpose: an ignored
 * parameter with free values would be the same way around the cache this file closes.
 * Not a place for new entries.
 */
export const ACCEPTED_AND_IGNORED: Record<string, Record<string, readonly string[]>> = {
  '/api/v1/readings/latest': { sector: ['rias', 'embalse'] },
  '/api/v1/stations/list': { sector: ['rias', 'embalse'] },
};

/**
 * The first parameter of the request that the route does not read, or null when all are known
 * (or the route is not checked). A route missing from the table is treated as reading nothing:
 * forgetting to list a new route fails closed, and the test names it.
 */
export function unknownParam(pathname: string, query: Iterable<[string, string]>): string | null {
  const allowed = Object.hasOwn(ROUTE_PARAMS, pathname) ? ROUTE_PARAMS[pathname] : [];
  if (allowed === null) return null;
  const ignored = Object.hasOwn(ACCEPTED_AND_IGNORED, pathname) ? ACCEPTED_AND_IGNORED[pathname] : {};
  for (const [name, value] of query) {
    if (allowed.includes(name)) continue;
    if (Object.hasOwn(ignored, name) && ignored[name].includes(value)) continue;
    return name;
  }
  return null;
}

/**
 * The relays that are answered before the route table (they pass a provider's answer through),
 * with the parameters each one reads. `prefix` entries cover every path under them.
 *
 * Not listed on purpose:
 *  - /api/v1/meteosix/*: it rebuilds its own query from validated parts and refuses the rest.
 *  - /api/v1/aemet-data/*: the page forwards whatever query string the provider's own data link
 *    carries. Today that is none, but refusing one here would break the map the day it appears.
 */
export const RELAY_PARAMS: readonly { path: string; prefix: boolean; params: readonly string[] }[] = [
  { path: '/api/v1/aemet/', prefix: true, params: [] },
  { path: '/api/v1/obscosteiro/', prefix: true, params: [] },
  { path: '/api/v1/firms', prefix: false, params: ['days'] },
  { path: '/api/v1/metar', prefix: false, params: [] },
];

/**
 * The first parameter a checked relay does not read, or null when all are known or the path is
 * not one of the checked relays.
 */
export function unknownRelayParam(pathname: string, query: Iterable<[string, string]>): string | null {
  const relay = RELAY_PARAMS.find((r) => (r.prefix ? pathname.startsWith(r.path) : pathname === r.path));
  if (!relay) return null;
  for (const [name] of query) if (!relay.params.includes(name)) return name;
  return null;
}
