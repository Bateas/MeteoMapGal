/**
 * «Opina» (`?opina`): the survey over the map, for whoever comes from a link. The survey itself is
 * OpinaForm; the same one is the «Encuesta» tab of the «Opinión» dialog.
 */
import { useCallback, useEffect, useState } from 'react';
import { useUIStore } from '../../store/uiStore';
import { useFocusTrap } from '../../hooks/useFocusTrap';
import { useBackCloses } from '../../hooks/useBackCloses';
import { WeatherIcon } from '../icons/WeatherIcons';
import { OpinaForm } from './OpinaForm';

export function OpinaPage() {
  const channel = useUIStore((s) => s.opinaChannel);
  const setChannel = useUIStore((s) => s.setOpinaChannel);
  const open = channel !== null;
  const close = useCallback(() => setChannel(null), [setChannel]);
  const trapRef = useFocusTrap<HTMLDivElement>(open);
  useBackCloses(open, close, 'opina');

  // A link sent to one kind of reader (`?perfil=`) opens on their questions; they can still change it
  const [initialProfile] = useState(() => useUIStore.getState().opinaProfile);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') close(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, close]);

  // More to say, or wants to try it: the app's own «Opinión» form, never an address to fill with mail
  const openFeedback = useCallback(() => {
    close();
    useUIStore.getState().setFeedbackOpen(true);
  }, [close]);

  if (!open) return null;

  return (
    <div
      ref={trapRef}
      className="fixed inset-0 z-50 flex items-center justify-center"
      style={{ padding: 12 }}
      role="dialog"
      aria-modal="true"
      aria-labelledby="opina-title"
    >
      <div className="gc-scrim" onClick={close} />
      <div className="g-theme gc-dialog opina" style={{ maxWidth: 520, maxHeight: 'calc(100dvh - 24px)' }}>
        <div className="gc-dialog-head">
          <h2 id="opina-title">¿Nos ayudas a decidir?</h2>
          <button type="button" onClick={close} className="gc-btn gc-btn--plain gc-btn--icon" aria-label="Cerrar">
            <WeatherIcon id="x" size={16} />
          </button>
        </div>

        <OpinaForm channel={channel} initialProfile={initialProfile} onClose={close} onMessage={openFeedback} messageName="Opinión" />
      </div>
    </div>
  );
}
