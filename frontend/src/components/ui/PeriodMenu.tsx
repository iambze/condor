import { ChevronDown } from "lucide-react";
import { useEffect, useRef, useState } from "react";

/**
 * A chart's period menu: a small dropdown, as on Hyperliquid's account chart.
 * Shared by the Portfolio value chart and the Host page's vitals charts.
 */
export function PeriodMenu<P extends string>({
  period,
  periods,
  label,
  onChange,
}: {
  period: P;
  periods: readonly P[];
  label: (p: P) => string;
  onChange: (p: P) => void;
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    const esc = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    document.addEventListener("mousedown", close);
    document.addEventListener("keydown", esc);
    return () => {
      document.removeEventListener("mousedown", close);
      document.removeEventListener("keydown", esc);
    };
  }, [open]);

  return (
    <div ref={ref} className="relative" data-period-menu>
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label="Chart period"
        className="flex items-center gap-1 rounded border border-[var(--color-border)] px-2 py-0.5 text-[11px] font-medium text-[var(--color-text)] hover:bg-[var(--color-surface-hover)]"
      >
        {label(period)}
        <ChevronDown className={`h-3 w-3 transition-transform ${open ? "rotate-180" : ""}`} />
      </button>
      {open && (
        <div
          role="listbox"
          aria-label="Chart period"
          className="absolute right-0 z-20 mt-1 min-w-[4.5rem] rounded-md border border-[var(--color-border)] bg-[var(--color-surface)] py-1 shadow-lg"
        >
          {periods.map((p) => (
            <button
              key={p}
              type="button"
              role="option"
              aria-selected={p === period}
              onClick={() => {
                onChange(p);
                setOpen(false);
              }}
              className={`block w-full px-3 py-1 text-left text-[11px] transition-colors hover:bg-[var(--color-surface-hover)] ${
                p === period ? "text-[var(--color-accent)] font-medium" : "text-[var(--color-text-muted)]"
              }`}
            >
              {label(p)}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
