import { useSectorStore } from '../../store/sectorStore';

/**
 * What a zone in beta shows instead of a panel it cannot fill yet (forecast, spots). It says what
 * the zone has today, so an empty panel is never read as a failure or as «no wind».
 */
export function BetaZoneNotice({ missing }: { missing: string }) {
  const name = useSectorStore((s) => s.activeSector.name);
  const whole = useSectorStore((s) => s.activeSector.whole === true);
  if (whole) {
    return (
      <div role="note" style={{ display: 'flex', flexDirection: 'column', gap: 8, padding: '14px 12px', font: '400 14px/1.45 var(--g-font)', color: 'var(--g-ink)' }}>
        <strong style={{ fontWeight: 800 }}>Toda Galicia</strong>
        <span>Aquí se ven todas las estaciones y los avisos oficiales de MeteoGalicia.</span>
        <span style={{ color: 'var(--g-muted)' }}>Los spots y la previsión están en cada zona: elígela arriba.</span>
      </div>
    );
  }
  return (
    <div role="note" style={{ display: 'flex', flexDirection: 'column', gap: 8, padding: '14px 12px', font: '400 14px/1.45 var(--g-font)', color: 'var(--g-ink)' }}>
      <strong style={{ fontWeight: 800 }}>{name}, en pruebas</strong>
      <span>Por ahora esta zona enseña sus estaciones en el mapa y los avisos oficiales de MeteoGalicia.</span>
      <span style={{ color: 'var(--g-muted)' }}>{missing}</span>
    </div>
  );
}
