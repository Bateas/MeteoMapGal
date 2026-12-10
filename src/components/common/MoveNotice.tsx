/**
 * The notice of a change of address (see services/originMove.ts). Three moments, one card:
 *  - opened on an address that is no longer home: it says where MeteoMapGal is now and offers to go, taking along
 *    the saved sites and settings;
 *  - opened there again after having moved: it points to the new address;
 *  - just arrived at the new one: it says once what came along and what has to be done again.
 * Nothing shows while the app is opened on its home address and nobody has just arrived.
 * `?mudanza=salir|vuelta|llegada` shows each card without moving anything.
 */
import { useCallback, useState } from 'react';
import { HOME_ORIGIN, HOME_HOST } from '../../config/site';
import { MOVED_IN_KEY, MOVED_OUT_KEY, packMove, moveUrl } from '../../services/originMove';
import { moveCard, type MoveCard } from '../../services/moveCard';
import { unsubscribeAllSpots } from '../../api/pushClient';

/** Old notifications are switched off before leaving, or they would arrive twice. Never holds the move for long. */
const WAIT_FOR_PUSH_MS = 3000;

export function MoveNotice() {
  const [card, setCard] = useState<MoveCard | null>(() => moveCard(window.location.origin, window.location.search));
  const [going, setGoing] = useState(false);
  const simulated = new URLSearchParams(window.location.search).has('mudanza');

  const go = useCallback(async () => {
    if (simulated) { setCard(null); return; }
    setGoing(true);
    await Promise.race([
      unsubscribeAllSpots().catch(() => undefined),
      new Promise((resolve) => setTimeout(resolve, WAIT_FOR_PUSH_MS)),
    ]);
    let packed: string | null = null;
    try {
      packed = packMove(localStorage, window.location.origin);
      localStorage.setItem(MOVED_OUT_KEY, '1');
    } catch { /* storage blocked: go anyway, with nothing */ }
    window.location.assign(moveUrl(HOME_ORIGIN, packed));
  }, [simulated]);

  const acknowledge = useCallback(() => {
    try { localStorage.removeItem(MOVED_IN_KEY); } catch { /* storage blocked */ }
    setCard(null);
  }, []);

  if (!card) return null;

  if (card === 'arrived' || card === 'arrived-empty') {
    return (
      <div className="g-theme gc-card" role="status">
        <div className="gc-card-head">
          <div>
            <p className="gc-card-title">Esta es la nueva dirección</p>
            <p className="gc-card-text">
              {card === 'arrived'
                ? 'Tus sitios y ajustes han venido contigo.'
                : 'Tus sitios y ajustes no han podido venir: tendrás que marcarlos otra vez aquí.'}
              {' '}Si tenías la app instalada o los avisos activados, hay que hacerlo otra vez desde aquí.
            </p>
          </div>
        </div>
        <button type="button" onClick={acknowledge} className="gc-btn gc-btn--primary">Entendido</button>
      </div>
    );
  }

  return (
    <div className="g-theme gc-card" role="status">
      <div className="gc-card-head">
        <div>
          <p className="gc-card-title">MeteoMapGal cambia de dirección</p>
          <p className="gc-card-text">
            {card === 'leave'
              ? <>Ahora está en <strong>{HOME_HOST}</strong>. Tus sitios y ajustes van contigo.</>
              : <>Ya la usas en <strong>{HOME_HOST}</strong>. Si tenías la app instalada, instálala otra vez desde allí.</>}
          </p>
        </div>
      </div>
      {card === 'leave'
        ? <button type="button" onClick={go} disabled={going} className="gc-btn gc-btn--primary">{going ? 'Un momento…' : 'Ir a la nueva dirección'}</button>
        : <a href={simulated ? undefined : `${HOME_ORIGIN}/`} className="gc-btn gc-btn--primary">Abrir {HOME_HOST}</a>}
    </div>
  );
}
