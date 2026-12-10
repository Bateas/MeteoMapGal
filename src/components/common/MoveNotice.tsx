/**
 * The notice that MeteoMapGal has a new web address (see services/originMove.ts). Three moments, one card:
 *  - opened on an address that is no longer home: it says where MeteoMapGal is now and offers to go, taking along
 *    the saved spots and settings;
 *  - opened there again after having moved: it offers the same trip again (a move never overwrites, so repeating
 *    it is how a move that lost its luggage is retried);
 *  - just arrived at the new one: it says once what came along and what has to be done again.
 * Nothing shows while the app is opened on its home address and nobody has just arrived.
 *
 * The words say «se muda» and «dirección web», never «cambia de dirección»: in a wind app that reads as the wind
 * turning. Someone with the app installed is told so in each card, because the installed app cannot move: it has
 * to be installed again from the new address and the old one removed. Nothing is promised that the card cannot
 * know: an iPhone keeps an installed app's data apart from Safari, so there the settings may not follow.
 *
 * `?mudanza=salir|vuelta|llegada|vacia|guardado` shows each card without moving or deleting anything, and adding
 * `-app` (`salir-app`) shows the wording for an installed app.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { HOME_ORIGIN, MOVE_TARGET_ORIGIN } from '../../config/site';
import { MOVED_APP_KEY, MOVED_IN_KEY, MOVED_OUT_KEY, packMove, moveUrl } from '../../services/originMove';
import { moveCard, previewsInstalledApp, type MoveCard } from '../../services/moveCard';
import { isInstalledApp } from '../../services/installedApp';
import { getSubscribedSpots, unsubscribeAllSpots } from '../../api/pushClient';

/** Old notifications are switched off before leaving, or they would arrive twice. Never holds the move for long. */
const WAIT_FOR_PUSH_MS = 3000;

const stored = (key: string): string | null => { try { return localStorage.getItem(key); } catch { return null; } };
const isIos = (): boolean => /iPad|iPhone|iPod/.test(navigator.userAgent) && !('MSStream' in window);

const SETTINGS_ON_ARRIVAL: Record<'arrived' | 'arrived-empty' | 'arrived-kept', string> = {
  arrived: 'Tus spots y ajustes han venido contigo.',
  'arrived-empty': 'Tus spots y ajustes no han podido venir: tendrás que elegirlos otra vez aquí.',
  'arrived-kept': 'Aquí ya había spots y ajustes guardados y se han dejado como estaban.',
};

export function MoveNotice() {
  const [card, setCard] = useState<MoveCard | null>(() => moveCard(window.location.origin, window.location.search));
  const [going, setGoing] = useState(false);
  const simulated = new URLSearchParams(window.location.search).has('mudanza');
  const appPreview = previewsInstalledApp(window.location.search);
  // A preview names the address the move leads to; before the switch that is not yet the home address.
  const target = simulated ? MOVE_TARGET_ORIGIN : HOME_ORIGIN;
  const host = new URL(target).host;
  const arrived = card === 'arrived' || card === 'arrived-empty' || card === 'arrived-kept';
  /** Leaving: this very window is the installed app. Arriving: the old address said it was. */
  const [installed] = useState(() => appPreview || (arrived ? stored(MOVED_APP_KEY) === '1' : isInstalledApp()));
  const [ios] = useState(isIos);
  const [hasAlerts] = useState(() => getSubscribedSpots().length > 0);

  // On arrival, the browser's own install offer, when it gives one.
  const promptRef = useRef<BeforeInstallPromptEvent | null>(null);
  const [canPrompt, setCanPrompt] = useState(false);
  useEffect(() => {
    if (!arrived || !installed || simulated) return;
    const handler = (e: Event) => {
      e.preventDefault();
      promptRef.current = e as BeforeInstallPromptEvent;
      setCanPrompt(true);
    };
    window.addEventListener('beforeinstallprompt', handler);
    return () => window.removeEventListener('beforeinstallprompt', handler);
  }, [arrived, installed, simulated]);

  const go = useCallback(async () => {
    if (simulated) { setCard(null); return; }
    setGoing(true);
    await Promise.race([
      unsubscribeAllSpots().catch(() => undefined),
      new Promise((resolve) => setTimeout(resolve, WAIT_FOR_PUSH_MS)),
    ]);
    let packed: string | null = null;
    try {
      packed = packMove(localStorage, window.location.origin, isInstalledApp());
      localStorage.setItem(MOVED_OUT_KEY, '1');
    } catch { /* storage blocked: go anyway, with nothing */ }
    window.location.assign(moveUrl(HOME_ORIGIN, packed, window.location.pathname + window.location.search));
  }, [simulated]);

  const acknowledge = useCallback(() => {
    // A preview deletes nothing: someone who has really just arrived still has to see their card
    if (!simulated) {
      try {
        localStorage.removeItem(MOVED_IN_KEY);
        localStorage.removeItem(MOVED_APP_KEY);
      } catch { /* storage blocked */ }
    }
    setCard(null);
  }, [simulated]);

  const install = useCallback(async () => {
    const prompt = promptRef.current;
    if (!prompt) return;
    await prompt.prompt();
    const result = await prompt.userChoice;
    if (result.outcome === 'accepted') acknowledge();
  }, [acknowledge]);

  if (!card) return null;

  const preview = simulated
    ? <p className="gc-card-text">Vista de prueba: el botón no mueve nada.</p>
    : null;

  if (card === 'arrived' || card === 'arrived-empty' || card === 'arrived-kept') {
    return (
      <div className="g-theme gc-card" role="region" aria-label="Nueva dirección web de MeteoMapGal">
        <div className="gc-card-head">
          <div>
            <h2 className="gc-card-title">Ya estás en {host}</h2>
            <p className="gc-card-text">Es la nueva dirección web de MeteoMapGal. {SETTINGS_ON_ARRIVAL[card]}</p>
            <p className="gc-card-text">
              {installed
                ? 'Tenías la app instalada: instálala otra vez desde aquí y borra la antigua. Si tenías avisos, actívalos de nuevo.'
                : 'Si tenías la app instalada o los avisos activados, hay que hacerlo otra vez desde aquí.'}
            </p>
            {installed && !canPrompt && (
              <p className="gc-card-text">
                {ios
                  ? <>Para instalarla, abre <strong>{host}</strong> en Safari, toca <strong>Compartir</strong> y luego <strong>Añadir a pantalla de inicio</strong>.</>
                  : <>Para instalarla, abre <strong>{host}</strong> en Chrome y elige «Instalar aplicación» en su menú.</>}
              </p>
            )}
            {preview}
          </div>
        </div>
        {installed && canPrompt
          ? (
            <div className="gc-card-row">
              <button type="button" onClick={install} className="gc-btn gc-btn--primary" style={{ flex: 1 }}>Instalar app</button>
              <button type="button" onClick={acknowledge} className="gc-btn" style={{ flex: 1 }}>Entendido</button>
            </div>
          )
          : <button type="button" onClick={acknowledge} className="gc-btn gc-btn--primary">Entendido</button>}
      </div>
    );
  }

  // An iPhone keeps an installed app's data apart from the browser's: what is carried may not be there afterwards
  const settings = installed && ios
    ? 'En iPhone puede que tengas que elegir tus spots otra vez.'
    : 'Pulsa el botón y tus spots y ajustes van contigo.';

  return (
    <div className="g-theme gc-card" role="region" aria-label="Nueva dirección web de MeteoMapGal">
      <div className="gc-card-head">
        <div>
          <h2 className="gc-card-title">
            {card === 'leave' ? <>MeteoMapGal se muda a {host}</> : <>MeteoMapGal ya está en {host}</>}
          </h2>
          <p className="gc-card-text">
            {card === 'leave' ? 'Es la misma app, en una dirección web nueva.' : 'Esta es la dirección antigua.'} {settings}
          </p>
          {card === 'leave' && installed && (
            <p className="gc-card-text">Tienes la app instalada: allí tendrás que instalarla otra vez y borrar esta.</p>
          )}
          {card === 'left' && (
            <p className="gc-card-text">
              {installed
                ? 'Esta app instalada es la antigua: instala la nueva desde allí y borra esta.'
                : 'Si tenías la app instalada, instálala otra vez desde allí.'}
            </p>
          )}
          {card === 'leave' && hasAlerts && (
            <p className="gc-card-text">Tus avisos se apagan aquí: actívalos otra vez allí.</p>
          )}
          {preview}
        </div>
      </div>
      <button type="button" onClick={go} disabled={going} className="gc-btn gc-btn--primary">{going ? 'Un momento…' : `Ir a ${host}`}</button>
    </div>
  );
}

interface BeforeInstallPromptEvent extends Event {
  prompt(): Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>;
}
