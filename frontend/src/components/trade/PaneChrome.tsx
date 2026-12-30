import { ChevronDown, ChevronUp, Loader2 } from "lucide-react";
import type { ReactNode } from "react";

/**
 * The chrome of a tabbed bottom pane — the summary bar that folds it and the
 * row of tabs — shared by the Trade page's pane and the Portfolio's, so the
 * two read as one component. Each page keeps its own tabs and their content.
 */

export function PaneToggleBar({
  expanded,
  onToggle,
  left,
  right,
  testId,
}: {
  expanded: boolean;
  onToggle: () => void;
  /** The summary on the left of the bar. */
  left: ReactNode;
  /** What sits before the chevron on the right. */
  right?: ReactNode;
  testId?: string;
}) {
  return (
    <button
      onClick={onToggle}
      data-testid={testId}
      aria-expanded={expanded}
      className="flex w-full items-center justify-between px-3 py-1.5 text-[10px] text-[var(--color-text-muted)] hover:bg-[var(--color-surface-hover)] transition-colors shrink-0"
    >
      <div className="flex items-center gap-3">{left}</div>
      <div className="flex items-center gap-3">
        {right}
        {right && <span className="text-[var(--color-border)]">|</span>}
        {expanded ? <ChevronDown className="h-3 w-3" /> : <ChevronUp className="h-3 w-3" />}
      </div>
    </button>
  );
}

export interface PaneTab<K extends string> {
  key: K;
  label: ReactNode;
  /** Shown in brackets after the label; `null` shows none. */
  count?: number | null;
  loading?: boolean;
  hidden?: boolean;
}

export function PaneTabBar<K extends string>({
  tabs,
  active,
  onChange,
  trailing,
}: {
  tabs: PaneTab<K>[];
  active: K;
  onChange: (key: K) => void;
  /** After the tabs, e.g. a link to the page that holds everything. */
  trailing?: ReactNode;
}) {
  return (
    // On a phone the five tabs do not fit at full width: they keep one line
    // each and the strip scrolls sideways, instead of wrapping into two-line
    // labels ("Open / orders (0)") of uneven height.
    <div className="flex shrink-0 overflow-x-auto border-t border-[var(--color-border)] [scrollbar-width:none]">
      {tabs
        .filter((t) => !t.hidden)
        .map((t) => (
          <button
            key={t.key}
            onClick={() => onChange(t.key)}
            className={`flex-1 shrink-0 whitespace-nowrap px-3 py-1.5 text-[11px] font-medium transition-colors max-md:py-2.5 ${
              active === t.key
                ? "border-b-2 border-[var(--color-primary)] text-[var(--color-primary)]"
                : "text-[var(--color-text-muted)] hover:text-[var(--color-text)]"
            }`}
          >
            {t.label}
            {t.count !== undefined && t.count !== null && ` (${t.count})`}
            {t.loading && <Loader2 className="ml-1 inline h-3 w-3 animate-spin" />}
          </button>
        ))}
      {trailing}
    </div>
  );
}
