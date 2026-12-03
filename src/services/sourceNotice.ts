/**
 * When a data source is worth a notice on screen.
 *
 * The notice is for a change: a source that gave readings while the app was open and then stopped. A source
 * that was already silent when the app opened is no news and nothing the reader can act on; every visitor
 * got «error de conexión» for a source that had been silent for six weeks. The sources indicator and the
 * banner of the main sources still say which ones are down.
 */
import type { SourceStatus } from '../store/weatherStore';

/** The source answers now: it gave readings, and has not failed since. */
export function sourceAnswers(status: SourceStatus | undefined): boolean {
  return !!status?.lastSuccess && (!status.lastError || status.lastSuccess > status.lastError);
}

/** The source gave readings in this visit and then failed. Never true for one that has not answered yet. */
export function sourceWentQuiet(status: SourceStatus | undefined): boolean {
  return !!status?.lastSuccess && !!status.lastError && !(status.lastSuccess > status.lastError);
}
