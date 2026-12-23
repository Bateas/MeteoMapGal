import { useEffect, useRef } from 'react';
import { isFestiveSeason } from '../../config/festiveSeason';

/** One swag of the garland, in its own units; the phone draws it smaller with CSS. */
const SWAG_W = 170;
const SWAG_DROP = 20;
const TOP = 5;
/** Enough swags for a very wide screen; the strip cuts what does not fit. */
const SWAGS = 24;
const LIGHTS_AT = [0.1, 0.35, 0.65, 0.9];
const BALLS_AT = [0.2, 0.5, 0.8];
const BALL_TONES = ['a', 'b', 'a', 'c'];
const TWINKLE_GAP_MS = 150;

function swagPoint(t: number): { x: number; y: number; slope: number } {
  return {
    x: t * SWAG_W,
    y: TOP + 4 * SWAG_DROP * t * (1 - t),
    slope: Math.atan2(4 * SWAG_DROP * (1 - 2 * t), SWAG_W),
  };
}

interface Needle { x1: number; y1: number; x2: number; y2: number; tone: number }

/** The needles of one swag. Same seed, same branch: it is drawn once and repeated. */
function buildNeedles(): Needle[] {
  let seed = 7;
  const rnd = () => {
    seed = (seed * 16807) % 2147483647;
    return seed / 2147483647;
  };
  const r1 = (n: number) => Math.round(n * 10) / 10;
  const out: Needle[] = [];
  const steps = Math.round(SWAG_W / 1.6);
  for (let j = 0; j <= steps; j++) {
    const p = swagPoint(j / steps);
    for (const side of [-1, 1]) {
      const angle = p.slope + side * (0.5 + rnd() * 0.9) + (rnd() - 0.5) * 0.3;
      const len = 6 + rnd() * 6;
      const dir = rnd() < 0.5 ? 1 : -1;
      out.push({
        x1: r1(p.x),
        y1: r1(p.y),
        x2: r1(p.x + Math.cos(angle) * len * dir),
        y2: r1(p.y + Math.abs(Math.sin(angle)) * len * side * 0.9 + 1),
        tone: Math.floor(rnd() * 4),
      });
    }
  }
  return out;
}

const NEEDLES = buildNeedles();
const SWAG_INDEXES = Array.from({ length: SWAGS }, (_, i) => i);

/**
 * A fir garland under the header, for the festive days only. It has its own row, so it covers nothing:
 * the sidebar, the warnings strip and the map start below it. Still by itself; one or two of its lights
 * flash when the visitor taps, clicks or presses a key.
 */
export function FestiveGarland() {
  const on = isFestiveSeason();
  const ref = useRef<SVGSVGElement>(null);

  useEffect(() => {
    if (!on) return;
    let last = 0;
    const twinkle = () => {
      const svg = ref.current;
      if (!svg) return;
      const now = Date.now();
      if (now - last < TWINKLE_GAP_MS) return;
      last = now;
      const edge = svg.parentElement?.getBoundingClientRect().right ?? 0;
      const all = Array.from(svg.querySelectorAll<SVGCircleElement>('.gc-garland-light'));
      // Only the lights on screen; with no layout to measure (edge 0), any of them
      const seen = edge > 0 ? all.filter((el) => el.getBoundingClientRect().left < edge) : all;
      if (seen.length === 0) return;
      const count = 1 + Math.floor(Math.random() * 3);
      for (let i = 0; i < count; i++) {
        const el = seen[Math.floor(Math.random() * seen.length)];
        el.classList.remove('is-twinkle');
        // Reading the box restarts the flash when the same light is picked twice in a row
        void el.getBoundingClientRect();
        el.classList.add('is-twinkle');
      }
    };
    window.addEventListener('pointerdown', twinkle, { passive: true });
    window.addEventListener('keydown', twinkle);
    return () => {
      window.removeEventListener('pointerdown', twinkle);
      window.removeEventListener('keydown', twinkle);
    };
  }, [on]);

  if (!on) return null;

  return (
    <div className="g-theme gc-garland" aria-hidden="true" data-testid="festive-garland">
      <svg ref={ref} width={SWAG_W * SWAGS} height={46} focusable="false">
        <defs>
          <g id="gc-garland-swag">
            <path d={`M0 ${TOP} Q${SWAG_W / 2} ${TOP + 2 * SWAG_DROP} ${SWAG_W} ${TOP}`} className="gc-garland-stem" />
            {NEEDLES.map((n, i) => (
              <line key={i} x1={n.x1} y1={n.y1} x2={n.x2} y2={n.y2} className={`gc-garland-n${n.tone}`} />
            ))}
            {BALLS_AT.map((t, q) => {
              const p = swagPoint(t);
              return (
                <g key={t} className={`gc-garland-ball gc-garland-ball--${BALL_TONES[q]}`}>
                  <circle cx={p.x} cy={p.y + 7} r={4.6} />
                  <circle cx={p.x - 1.6} cy={p.y + 5.3} r={1.3} className="gc-garland-shine" />
                </g>
              );
            })}
          </g>
          <g id="gc-garland-bow">
            <path d="M0 0 l-9 -5 v10 z M0 0 l9 -5 v10 z" className="gc-garland-bow" />
            <path d="M0 0 l-5 12 l3 -2 l2 3 z M0 0 l5 12 l-3 -2 l-2 3 z" className="gc-garland-tail" />
            <circle r={2.6} className="gc-garland-knot" />
          </g>
        </defs>
        {SWAG_INDEXES.map((i) => (
          <use key={i} href="#gc-garland-swag" x={i * SWAG_W} />
        ))}
        {SWAG_INDEXES.map((i) => LIGHTS_AT.map((t) => {
          const p = swagPoint(t);
          return <circle key={`${i}-${t}`} cx={i * SWAG_W + p.x} cy={p.y + 1} r={2.1} className="gc-garland-light" />;
        }))}
        {SWAG_INDEXES.map((i) => (
          <use key={i} href="#gc-garland-bow" x={i * SWAG_W} y={TOP} />
        ))}
      </svg>
    </div>
  );
}
