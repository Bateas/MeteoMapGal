/**
 * Where a measured value is going, under its figure: the wind's own words and arrow, plus how much it changed.
 * In bold when the change is large. It shows; it never concludes. Nothing at all without enough readings.
 */
import type { ValueDrift } from '../../services/valueDrift';
import { TrendArrow } from './TrendMark';

const figure = (n: number, digits: number) => Math.abs(n).toFixed(digits).replace('.', ',');

export function ValueTrend({ drift, unit = '', digits = 1 }: { drift: ValueDrift | null; unit?: string; digits?: number }) {
  if (!drift) return null;
  const span = drift.hours === 1 ? 'una hora' : `${drift.hours} horas`;
  return (
    <span
      className={drift.strong ? 'gf-vtrend gf-vtrend--strong' : 'gf-vtrend'}
      title={`Cambio entre la lectura de ahora y la de hace ${span}`}
    >
      {drift.dir === 'estable' ? 'estable' : (
        <>
          <TrendArrow drift={drift.dir} />
          {drift.dir} {figure(drift.delta, digits)}{unit} en {drift.hours} h
        </>
      )}
    </span>
  );
}
