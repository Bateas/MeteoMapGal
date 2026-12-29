import { memo, useCallback, useRef, useState } from 'react';
import { sectorGroups, type Sector } from '../../config/sectors';
import { useSectorStore } from '../../store/sectorStore';
import { useUIStore } from '../../store/uiStore';
import { useDismiss } from '../../hooks/useDismiss';
import { WeatherIcon } from '../icons/WeatherIcons';

/**
 * The zone switch, in the header on every screen. It is the big decision of the page, so it is
 * the one control drawn with a full line around it, filled with ink.
 *
 * One button with the zone in use, and the list of zones under it: with two zones they sat side by
 * side, with all of Galicia they would push everything else off the header. The list is short on
 * purpose (sea, then inland) and each line says what the zone covers.
 */
export const SectorSelector = memo(function SectorSelector() {
  const isMobile = useUIStore((s) => s.isMobile);
  const active = useSectorStore((s) => s.activeSector);
  const switchSector = useSectorStore((s) => s.switchSector);
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const close = useCallback(() => setOpen(false), []);
  useDismiss(rootRef, open, close);

  const choose = useCallback((id: string) => {
    switchSector(id);
    setOpen(false);
  }, [switchSector]);

  return (
    <div ref={rootRef} style={{ position: 'relative', flexShrink: 0 }} data-tour="sectors">
      <div className="gc-seg">
        <button
          type="button"
          aria-pressed="true"
          aria-haspopup="true"
          aria-expanded={open}
          aria-label={`Zona: ${active.name}. Cambiar de zona`}
          title={`Zona: ${active.name}`}
          onClick={() => setOpen(!open)}
        >
          {!isMobile && <WeatherIcon id={active.icon} size={15} />}
          <span>{active.shortName}</span>
          <Chevron open={open} />
        </button>
      </div>

      {open && (
        <div
          className="g-theme gc-popover"
          role="radiogroup"
          aria-label="Zona"
          style={{
            position: 'absolute',
            zIndex: 50,
            top: 'calc(100% + 4px)',
            left: 0,
            width: 300,
            maxWidth: 'calc(100vw - 16px)',
            maxHeight: 'calc(100dvh - 7rem)',
            overflowY: 'auto',
            background: 'var(--g-bg)',
          }}
        >
          {sectorGroups().map((group) => (
            <div key={group.label} role="group" aria-label={group.label} style={{ padding: 4, borderBottom: '1px solid var(--g-hair)' }}>
              <div className="gc-menu-label">{group.label}</div>
              {group.sectors.map((sector) => (
                <ZoneOption key={sector.id} sector={sector} checked={sector.id === active.id} onClick={() => choose(sector.id)} />
              ))}
            </div>
          ))}
        </div>
      )}
    </div>
  );
});

function ZoneOption({ sector, checked, onClick }: { sector: Sector; checked: boolean; onClick: () => void }) {
  return (
    <button
      type="button"
      role="radio"
      aria-checked={checked}
      aria-label={`Cambiar a sector ${sector.name}`}
      className="gc-option"
      onClick={onClick}
    >
      <WeatherIcon id={sector.icon} size={18} />
      <span className="gc-option-text">
        <span>{sector.name}</span>
        <span className="gc-option-sub">
          {sector.beta && !sector.whole ? `${sector.blurb}. En pruebas: estaciones y avisos` : sector.blurb}
        </span>
      </span>
      {checked && <WeatherIcon id="check" size={16} />}
    </button>
  );
}

function Chevron({ open }: { open: boolean }) {
  return (
    <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true" style={{ transform: open ? 'rotate(180deg)' : undefined }}>
      <path d="M2.5 4.5 6 8l3.5-3.5" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}
