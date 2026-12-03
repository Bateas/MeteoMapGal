/**
 * The «Opina» survey from inside the app: the «Encuesta» tab of the «Opinión» dialog.
 *
 * The survey used to open only from a link (`?opina`), so whoever already uses the app and never got a
 * link could not answer it. On a device that already sent it, the tab says so and asks before showing
 * the questions again; that is one flag in this browser, nothing about the answers.
 */
import type { Channel } from './opinaSurvey';
import { isInstalledApp } from './installedApp';

const SENT_KEY = 'meteomap-opina-sent';

/** Channel of an answer that started inside the app: «app» when installed, «web» in a browser. */
export function inAppChannel(): Channel {
  return isInstalledApp() ? 'app' : 'web';
}

export function markOpinaSent(): void {
  try {
    localStorage.setItem(SENT_KEY, '1');
  } catch {
    // Private mode or storage full: the line is offered again, nothing else
  }
}

export function opinaAlreadySent(): boolean {
  try {
    return localStorage.getItem(SENT_KEY) !== null;
  } catch {
    return false;
  }
}
