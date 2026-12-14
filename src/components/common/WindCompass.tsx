interface WindCompassProps {
  direction: number | null;  // degrees (meteorological: where wind comes FROM)
  speed: number | null;      // m/s
  size?: number;             // px, default 48
}

const INK = 'var(--g-ink)';
const RULE = 'var(--g-rule)';
const MUTED = 'var(--g-muted)';

/**
 * Mini compass with a wind direction arrow, in paper and ink for the V3 cards: a ring, cardinal
 * ticks and an arrow pointing where the wind is going TO (direction + 180°). No N/E/S/W letters
 * and no label below: at this size they cannot be read, and the card says the direction in words.
 */
export function WindCompass({ direction, speed, size = 48 }: WindCompassProps) {
  const half = size / 2;
  const ringR = half - 4;
  const hasDirection = direction !== null && speed !== null && speed >= 0.3;
  const hasSpeedOnly = !hasDirection && speed !== null && speed >= 0.3;

  // Arrow points where wind goes TO
  const arrowRotation = hasDirection ? (direction! + 180) % 360 : 0;
  const arrowLen = ringR - 4;

  return (
    <div className="flex flex-col items-center gap-0.5">
      <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`}>
        {/* Outer ring */}
        <circle
          cx={half} cy={half} r={ringR}
          fill="none"
          stroke={RULE}
          strokeWidth={1.5}
        />

        {/* Cardinal tick marks */}
        {[0, 90, 180, 270].map((deg) => {
          const rad = (deg - 90) * (Math.PI / 180);
          const x1 = half + (ringR - 3) * Math.cos(rad);
          const y1 = half + (ringR - 3) * Math.sin(rad);
          const x2 = half + ringR * Math.cos(rad);
          const y2 = half + ringR * Math.sin(rad);
          return (
            <line
              key={deg}
              x1={x1} y1={y1} x2={x2} y2={y2}
              stroke={MUTED}
              strokeWidth={1.5}
              strokeLinecap="round"
            />
          );
        })}

        {hasDirection ? (
          /* Wind arrow */
          <g transform={`rotate(${arrowRotation}, ${half}, ${half})`}>
            {/* Shaft */}
            <line
              x1={half} y1={half + arrowLen * 0.3}
              x2={half} y2={half - arrowLen}
              stroke={INK}
              strokeWidth={2.5}
              strokeLinecap="round"
            />
            {/* Arrowhead */}
            <polygon
              points={`${half - 4},${half - arrowLen + 4} ${half + 4},${half - arrowLen + 4} ${half},${half - arrowLen - 3}`}
              fill={INK}
            />
            {/* Tail circle */}
            <circle cx={half} cy={half} r={2.5} fill={INK} />
          </g>
        ) : hasSpeedOnly ? (
          /* Speed but no direction: a dot */
          <>
            <circle cx={half} cy={half} r={5} fill={INK} opacity={0.6} />
            <circle cx={half} cy={half} r={3} fill={INK} />
          </>
        ) : (
          /* No wind: calm indicator */
          <circle cx={half} cy={half} r={3} fill={MUTED} />
        )}
      </svg>
    </div>
  );
}
