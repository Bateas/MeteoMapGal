/**
 * «Opina» (`?opina`): a short survey over the map. Only the first question is needed; every other
 * one can stay blank. The questions and what the server accepts live in services/opinaSurvey.ts.
 */
import { useCallback, useEffect, useId, useState } from 'react';
import { useUIStore } from '../../store/uiStore';
import { useFocusTrap } from '../../hooks/useFocusTrap';
import { useBackCloses } from '../../hooks/useBackCloses';
import { postOpina } from '../../api/opinaClient';
import { APP_VERSION } from '../../config/version';
import { MAX_CHARS } from '../../services/feedbackSanitize';
import {
  OPINA_VERSION, PROFILES, SOURCES_USED, WHAT_FAILS, DAYS_LOST, PAYS_TODAY, USEFUL, WOULD_PAY,
  STATION_SHARE, YES_NO, CONTACT_MAX, asksStation, cleanContact,
  type Choice, type Profile, type OpinaAnswer,
} from '../../services/opinaSurvey';
import { WeatherIcon } from '../icons/WeatherIcons';

const SENT_KEY = 'meteomap-opina-sent';

function alreadySent(): boolean {
  try { return localStorage.getItem(SENT_KEY) !== null; } catch { return false; }
}

function markSent(): void {
  try { localStorage.setItem(SENT_KEY, new Date().toISOString().slice(0, 10)); } catch { /* private window */ }
}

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

  const [profile, setProfile] = useState<Profile | null>(null);
  const [sources, setSources] = useState<string[]>([]);
  const [fails, setFails] = useState<string | null>(null);
  const [days, setDays] = useState<string | null>(null);
  const [paysToday, setPaysToday] = useState<string | null>(null);
  const [useful, setUseful] = useState<string[]>([]);
  const [wouldPay, setWouldPay] = useState<string | null>(null);
  const [station, setStation] = useState<string | null>(null);
  const [tryMonth, setTryMonth] = useState<string | null>(null);
  const [comment, setComment] = useState('');
  const [contact, setContact] = useState('');
  const [honeypot, setHoneypot] = useState('');
  const [state, setState] = useState<'form' | 'sending' | 'done' | 'limit' | 'error'>('form');
  const [sentBefore] = useState(alreadySent);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') close(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, close]);

  // A different profile has different «what would help» answers: the old ones no longer apply
  const pickProfile = (v: string | null) => {
    setProfile(v as Profile | null);
    setUseful([]);
    setStation(null);
  };

  const contactCheck = cleanContact(contact);

  const send = useCallback(async () => {
    if (!profile || !contactCheck.ok) return;
    const answer: OpinaAnswer = {
      version: OPINA_VERSION,
      profile,
      channel: channel ?? 'web',
      sources, fails, days, paysToday, useful, wouldPay,
      station: asksStation(profile) ? station : null,
      tryMonth,
      comment: comment.trim() || null,
      contact: contactCheck.value,
      appVersion: APP_VERSION,
    };
    setState('sending');
    const result = await postOpina(answer, honeypot);
    if (result === 'ok') { markSent(); setState('done'); }
    else setState(result);
  }, [profile, channel, sources, fails, days, paysToday, useful, wouldPay, station, tryMonth, comment, contactCheck, honeypot]);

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

        {state === 'done' ? (
          <div className="gc-dialog-body">
            <p className="opina-title">Gracias. Nos sirve mucho.</p>
            <p className="gc-small">
              Lo leemos todo a mano. Si dejaste un contacto, te escribimos solo para esto.
            </p>
            <div className="gc-dialog-foot" style={{ padding: 0, border: 0 }}>
              <button type="button" className="gc-btn gc-btn--primary" onClick={close}>Ver el mapa</button>
            </div>
          </div>
        ) : (
          <>
            <div className="gc-dialog-body" style={{ overflowY: 'auto' }}>
              <p className="gc-small">
                Tres minutos, sin nombre. Estamos decidiendo qué hacer con MeteoMapGal el año que viene y queremos
                saber si os sirve y para qué. Vale contestar «no» a todo. Solo la primera pregunta es necesaria.
              </p>
              {sentBefore && (
                <p className="gc-small">Desde este móvil o este ordenador ya nos contestaste una vez. Si es otra persona, adelante.</p>
              )}

              <Single title="1. ¿Qué te describe mejor?" options={PROFILES} value={profile} onChange={pickProfile} />

              {profile && (
                <>
                  <Multi title="2. ¿Qué miras hoy para decidir?" hint="Marca las que uses." options={SOURCES_USED} value={sources} onChange={setSources} />
                  <Single title="3. ¿Qué te falla de lo que miras?" options={WHAT_FAILS} value={fails} onChange={setFails} />
                  <Single
                    title="4. En un año normal, ¿cuántos días te hace perder el tiempo una salida, una clase o un trabajo?"
                    options={DAYS_LOST} value={days} onChange={setDays}
                  />
                  <Single title="5. ¿Pagas hoy por alguna app, servicio o aparato del tiempo?" options={PAYS_TODAY} value={paysToday} onChange={setPaysToday} />
                  <Multi title="6. ¿Qué de esto te serviría de verdad?" hint="Marca las que quieras." options={USEFUL[profile]} value={useful} onChange={setUseful} exclusive="nada" />
                  <Single title="7. Por lo que marcaste, ¿cuánto pagarías sin pensarlo mucho?" options={WOULD_PAY} value={wouldPay} onChange={setWouldPay} />
                  {asksStation(profile) && (
                    <Single title="8. ¿Pondrías dinero, a medias con otros, para una estación en tu sitio?" options={STATION_SHARE} value={station} onChange={setStation} />
                  )}
                  <Single title="¿Probarías un mes gratis y nos dirías si te sirve?" options={YES_NO} value={tryMonth} onChange={setTryMonth} />

                  <div className="opina-q">
                    <label htmlFor="opina-comment" className="opina-title">¿Algo más? Qué te haría pagar, o por qué no.</label>
                    <textarea
                      id="opina-comment"
                      className="gc-field"
                      rows={3}
                      maxLength={MAX_CHARS}
                      value={comment}
                      onChange={(e) => setComment(e.target.value.substring(0, MAX_CHARS))}
                    />
                  </div>

                  <div className="opina-q">
                    <label htmlFor="opina-contact" className="opina-title">Si quieres probarlo o saber qué sale de esto, un correo o un teléfono (opcional)</label>
                    <input
                      id="opina-contact"
                      className="gc-field"
                      type="text"
                      inputMode="email"
                      autoComplete="email"
                      maxLength={CONTACT_MAX}
                      value={contact}
                      onChange={(e) => setContact(e.target.value)}
                      aria-invalid={!contactCheck.ok}
                      aria-describedby="opina-contact-note"
                    />
                    <p id="opina-contact-note" className="gc-small">
                      {contactCheck.ok ? (
                        <>
                          Responsable: Vortal XR, S.L. Solo para escribirte sobre esta encuesta, porque tú nos lo das.
                          No se comparte con nadie y se borra el 31 de marzo de 2027. Para verlo o borrarlo antes, escribe
                          a info@svh.forxaxr.com. Más en la{' '}
                          <a href="/guia/legal" target="_blank" rel="noopener noreferrer">privacidad del aviso legal</a>.
                        </>
                      ) : 'Eso no parece un correo ni un teléfono. Puedes dejarlo en blanco.'}
                    </p>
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

              {state === 'limit' && <p className="gc-small" role="alert">Ahora mismo no podemos recoger más respuestas desde aquí. Prueba más tarde.</p>}
              {state === 'error' && <p className="gc-small" role="alert">No se pudo enviar. Prueba otra vez en un rato.</p>}
              <p className="gc-small">Lo hace Vortal XR, S.L. (Ribadavia). Dudas: info@svh.forxaxr.com</p>
            </div>

            <div className="gc-dialog-foot">
              <button type="button" onClick={close} className="gc-btn gc-btn--plain">Ahora no</button>
              <button
                type="button"
                onClick={send}
                disabled={!profile || !contactCheck.ok || state === 'sending'}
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
