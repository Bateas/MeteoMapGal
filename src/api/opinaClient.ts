/**
 * Sends one «Opina» answer to our own API. The server checks the same shape (opinaSurvey.ts) and
 * keeps no address; `website` is the honeypot, empty for people.
 */
import type { OpinaAnswer } from '../services/opinaSurvey';

export type OpinaSendResult = 'ok' | 'limit' | 'error';

export async function postOpina(answer: OpinaAnswer, website = ''): Promise<OpinaSendResult> {
  try {
    const res = await fetch('/api/v1/opina', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...answer, website }),
    });
    if (res.status === 201) return 'ok';
    if (res.status === 429) return 'limit';
    return 'error';
  } catch {
    return 'error';
  }
}
