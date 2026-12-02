/**
 * «Opina» (`?opina`): a short survey over the map. Only the first question is needed; every other
 * one can stay blank. The questions and what the server accepts live in services/opinaSurvey.ts.
 */
import { useCallback, useEffect, useId, useState, type ReactElement } from 'react';
import { useUIStore } from '../../store/uiStore';
import { useFocusTrap } from '../../hooks/useFocusTrap';
import { useBackCloses } from '../../hooks/useBackCloses';
import { postOpina } from '../../api/opinaClient';
import { APP_VERSION } from '../../config/version';
import { MAX_CHARS } from '../../services/feedbackSanitize';
import {
  OPINA_VERSION, PROFILES, SOURCES_USED, WHAT_FAILS, DAYS_LOST, PAYS_TODAY, USEFUL, TEAM_SIZE,
  WHO_DECIDES, DAY_COST, OFFER, STATION_SHARE, YES_NO,
  asksStation, asksWhoDecides, isBusiness, offerPrice, titlesFor,
  type Choice, type Profile, type OpinaAnswer,
} from '../../services/opinaSurvey';
import { WeatherIcon } from '../icons/WeatherIcons';

function Mark({ on, round }: { on: boolean; round?: boolean }) {
  return (
    <span
      aria-hidden="true"
      style={{
        width: 18, height: 18, flexShrink: 0, borderRadius: round ? 9 : 3,
        border: '2px solid var(--g-ink)',
        background: on ? 'var(--g-ink)' : 'transparent',
        boxShadow: on ? 'inset 0 0 0 3px var(--g-bg)' : undefined,
      }}
    />
  );
}

interface QuestionProps {
  title: string;
  hint?: string;
  options: readonly Choice[];
}

function Single({ title, hint, options, value, onChange }: QuestionProps & { value: string | null; onChange: (v: string | null) => void }) {
  const id = useId();
  return (
    <div className="opina-q">
      <p id={id} className="opina-title">{title}</p>
      {hint && <p className="gc-small">{hint}</p>}
      <div role="radiogroup" aria-labelledby={id}>
        {options.map((o) => (
          <button
            key={o.key}
            type="button"
            role="radio"
            aria-checked={value === o.key}
            className="gc-option"
            onClick={() => onChange(value === o.key ? null : o.key)}
          >
            <Mark on={value === o.key} round />
            <span className="gc-option-text">{o.label}</span>
          </button>
        ))}
      </div>
    </div>
  );
}

function Multi({ title, hint, options, value, onChange, exclusive }: QuestionProps & { value: string[]; onChange: (v: string[]) => void; exclusive?: string }) {
  const id = useId();
  const toggle = (key: string) => {
    if (value.includes(key)) { onChange(value.filter((k) => k !== key)); return; }
    if (exclusive && key === exclusive) { onChange([key]); return; }
    onChange([...value.filter((k) => k !== exclusive), key]);
  };
  return (
    <div className="opina-q">
      <p id={id} className="opina-title">{title}</p>
      {hint && <p className="gc-small">{hint}</p>}
      <div role="group" aria-labelledby={id}>
        {options.map((o) => (
          <button
            key={o.key}
            type="button"
            role="checkbox"
            aria-checked={value.includes(o.key)}
            className="gc-option"
            onClick={() => toggle(o.key)}
          >
            <Mark on={value.includes(o.key)} />
            <span className="gc-option-text">{o.label}</span>
          </button>
        ))}
      </div>
    </div>
  );
}

export function OpinaPage() {
  const channel = useUIStore((s) => s.opinaChannel);
  const setChannel = useUIStore((s) => s.setOpinaChannel);
  const open = channel !== null;
  const close = useCallback(() => setChannel(null), [setChannel]);
  const trapRef = useFocusTrap<HTMLDivElement>(open);
  useBackCloses(open, close, 'opina');

  // A link sent to one kind of reader (`?perfil=`) opens on their questions; they can still change it
  const [profile, setProfile] = useState<Profile | null>(() => useUIStore.getState().opinaProfile);
  const [sources, setSources] = useState<string[]>([]);
  const [fails, setFails] = useState<string | null>(null);
  const [days, setDays] = useState<string | null>(null);
  const [paysToday, setPaysToday] = useState<string | null>(null);
  const [useful, setUseful] = useState<string[]>([]);
  const [teamSize, setTeamSize] = useState<string | null>(null);
  const [whoDecides, setWhoDecides] = useState<string | null>(null);
  const [dayCost, setDayCost] = useState<string | null>(null);
  const [offer, setOffer] = useState<string | null>(null);
  const [station, setStation] = useState<string | null>(null);
  const [tryMonth, setTryMonth] = useState<string | null>(null);
  const [comment, setComment] = useState('');
  const [honeypot, setHoneypot] = useState('');
  const [state, setState] = useState<'form' | 'sending' | 'done' | 'limit' | 'error'>('form');

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') close(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, close]);

  // A different profile asks different things: the answers that only belonged to the old one go
  const pickProfile = (v: string | null) => {
    setProfile(v as Profile | null);
    setUseful([]);
    setTeamSize(null);
    setWhoDecides(null);
    setDayCost(null);
    setOffer(null);
    setStation(null);
  };

  const send = useCallback(async () => {
    if (!profile) return;
    const biz = isBusiness(profile);
    const answer: OpinaAnswer = {
      version: OPINA_VERSION,
      profile,
      channel: channel ?? 'web',
      sources, fails, days, paysToday, useful,
      teamSize: biz ? teamSize : null,
      whoDecides: asksWhoDecides(profile) ? whoDecides : null,
      dayCost: biz ? dayCost : null,
      offer: offerPrice(profile) ? offer : null,
      station: asksStation(profile) ? station : null,
      tryMonth,
      comment: comment.trim() || null,
      appVersion: APP_VERSION,
    };
    setState('sending');
    const result = await postOpina(answer, honeypot);
    if (result === 'ok') setState('done');
    else setState(result);
  }, [profile, channel, sources, fails, days, paysToday, useful, teamSize, whoDecides, dayCost, offer, station, tryMonth, comment, honeypot]);

  // More to say, or wants to try it: the app's own «Opinión» form, never an address to fill with mail
  const openFeedback = useCallback(() => {
    close();
    useUIStore.getState().setFeedbackOpen(true);
  }, [close]);

  if (!open) return null;

  // The questions after the first, in order, for the chosen profile; numbered as they come
  let n = 1;
  const num = () => `${++n}. `;
  const rest: ReactElement[] = [];
  if (profile) {
    const t = titlesFor(profile);
    if (isBusiness(profile)) rest.push(<Single key="team" title={`${num()}¿Cuántos sois?`} options={TEAM_SIZE} value={teamSize} onChange={setTeamSize} />);
    rest.push(<Multi key="sources" title={`${num()}${t.sources}`} hint="Puedes marcar varias." options={SOURCES_USED} value={sources} onChange={setSources} />);
    rest.push(<Single key="fails" title={`${num()}${t.fails}`} options={WHAT_FAILS} value={fails} onChange={setFails} />);
    if (asksWhoDecides(profile)) rest.push(<Single key="who" title={`${num()}¿Quién decide parar por el tiempo?`} options={WHO_DECIDES} value={whoDecides} onChange={setWhoDecides} />);
    rest.push(<Single key="days" title={`${num()}${t.days}`} options={DAYS_LOST} value={days} onChange={setDays} />);
    if (t.dayCost) rest.push(<Single key="cost" title={`${num()}${t.dayCost}`} options={DAY_COST} value={dayCost} onChange={setDayCost} />);
    rest.push(<Single key="pays" title={`${num()}${t.paysToday}`} options={PAYS_TODAY} value={paysToday} onChange={setPaysToday} />);
    rest.push(<Multi key="useful" title={`${num()}${t.useful}`} hint="Puedes marcar varias." options={USEFUL[profile]} value={useful} onChange={setUseful} exclusive="nada" />);
    if (t.offer) rest.push(<Single key="offer" title={`${num()}${t.offer}`} options={OFFER} value={offer} onChange={setOffer} />);
    if (asksStation(profile)) rest.push(<Single key="station" title={`${num()}¿Pagarías a medias con otros una estación en tu sitio?`} options={STATION_SHARE} value={station} onChange={setStation} />);
    rest.push(<Single key="try" title={`${num()}${t.tryMonth}`} options={YES_NO} value={tryMonth} onChange={setTryMonth} />);
  }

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

        {state === 'done' ? (
          <div className="gc-dialog-body">
            <p className="opina-title">Gracias.</p>
            <p className="gc-small">¿Quieres probarlo o contarnos algo más? Escríbenos desde «Opinión».</p>
            <div className="gc-dialog-foot" style={{ padding: 0, border: 0 }}>
              <button type="button" className="gc-btn gc-btn--plain" onClick={openFeedback}>Opinión</button>
              <button type="button" className="gc-btn gc-btn--primary" onClick={close}>Ver el mapa</button>
            </div>
          </div>
        ) : (
          <>
            <div className="gc-dialog-body" style={{ overflowY: 'auto' }}>
              <p className="gc-small">
                Queremos saber para qué te sirve MeteoMapGal y qué echas en falta. Solo la primera pregunta es
                obligatoria. Unos 3 minutos.
              </p>

              <Single title="1. ¿Qué te describe mejor?" options={PROFILES} value={profile} onChange={pickProfile} />

              {profile && (
                <>
                  {rest}

                  <div className="opina-q">
                    <label htmlFor="opina-comment" className="opina-title">¿Algo más? Qué te haría pagar, o por qué no</label>
                    <textarea
                      id="opina-comment"
                      className="gc-field"
                      rows={3}
                      maxLength={MAX_CHARS}
                      value={comment}
                      onChange={(e) => setComment(e.target.value.substring(0, MAX_CHARS))}
                      aria-describedby="opina-privacy"
                    />
                  </div>
                </>
              )}

              {/* Honeypot: a name and an autocomplete no browser fills, so a person never loses an answer to it */}
              <input
                type="text"
                name="url_hp"
                value={honeypot}
                onChange={(e) => setHoneypot(e.target.value)}
                tabIndex={-1}
                autoComplete="off"
                style={{ position: 'absolute', left: '-9999px', opacity: 0, height: 0 }}
                aria-hidden="true"
              />

              {state === 'limit' && <p className="gc-small" role="alert">Demasiados envíos desde esta conexión. Prueba más tarde.</p>}
              {state === 'error' && <p className="gc-small" role="alert">No se pudo enviar. Prueba en un rato.</p>}
              <p id="opina-privacy" className="gc-small">
                No guardamos datos personales. No escribas datos personales ni sensibles en el comentario.{' '}
                <a href="/guia/legal" target="_blank" rel="noopener noreferrer" style={{ textDecoration: 'underline' }}>Política de privacidad</a>
              </p>
            </div>

            <div className="gc-dialog-foot">
              <button type="button" onClick={close} className="gc-btn gc-btn--plain">Ahora no</button>
              <button
                type="button"
                onClick={send}
                disabled={!profile || state === 'sending'}
                className="gc-btn gc-btn--primary"
              >
                {state === 'sending' ? 'Enviando...' : 'Enviar'}
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
