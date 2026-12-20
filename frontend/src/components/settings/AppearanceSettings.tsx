import { Check, Eye, Moon, Music, Sun } from "lucide-react";

import { SegmentedControl } from "@/components/ui/SegmentedControl";
import { AMBIANCES, useTheme, type Ambiance, type Theme } from "@/hooks/useTheme";

const AMBIANCE_LABEL: Record<Ambiance, string> = {
  condor: "Condor",
  techno: "Techno",
  house: "House",
  disco: "Disco",
  funk: "Funk",
  rock: "Rock",
  reggae: "Reggae",
};

const AMBIANCE_HINT: Record<Ambiance, string> = {
  condor: "The default: neutral ink and Condor gold",
  techno: "Cold club black, electric cyan",
  house: "Late-night indigo, warm violet",
  disco: "Aubergine and hot pink, a touch of mirror-ball gold",
  funk: "Seventies chocolate and brass orange",
  rock: "Stage black and chrome",
  reggae: "Deep green earth and sun yellow",
};

/** [ground, accent] per theme — the same hex index.css is generated from. */
const SWATCH: Record<Ambiance, Record<Theme, [string, string]>> = {
  condor: { dark: ["#121212", "#FCC603"], light: ["#FAFAFA", "#FCC603"] },
  techno: { dark: ["#0B0E13", "#00E5FF"], light: ["#F5F7FA", "#00C8E0"] },
  house: { dark: ["#14111F", "#A78BFA"], light: ["#F7F5FD", "#6D4FD8"] },
  disco: { dark: ["#1A0E1C", "#FF4FD8"], light: ["#FCF4F9", "#C2189B"] },
  funk: { dark: ["#1A120C", "#FF8A1F"], light: ["#FBF3E6", "#FF8A1F"] },
  rock: { dark: ["#0A0A0A", "#E5E7EB"], light: ["#F7F7F6", "#1F2937"] },
  reggae: { dark: ["#0E140F", "#FCD116"], light: ["#F8F5EA", "#FCD116"] },
};

/**
 * Settings → Appearance. Theme, ambiance and the colour-blind palette are separate
 * choices: the palette is an accessibility overlay that works with either
 * theme, so it is a switch here rather than a third stop on the top-bar
 * theme toggle.
 */
export function AppearanceSettings() {
  const { theme, setTheme, colorblind, setColorblind, ambiance, setAmbiance } = useTheme();

  return (
    <div className="space-y-8">
      <section className="flex items-start justify-between gap-6">
        <div>
          <h3 className="text-sm font-semibold text-[var(--color-text)]">Theme</h3>
          <p className="mt-1 text-xs text-[var(--color-text-muted)]">
            Also switchable from the sun / moon button in the top bar.
          </p>
        </div>
        <SegmentedControl<Theme>
          aria-label="Theme"
          value={theme}
          onChange={setTheme}
          options={[
            { value: "light", label: "Light", icon: <Sun /> },
            { value: "dark", label: "Dark", icon: <Moon /> },
          ]}
        />
      </section>

      <section className="border-t border-[var(--color-border)] pt-8">
        <h3 className="flex items-center gap-1.5 text-sm font-semibold text-[var(--color-text)]">
          <Music className="h-4 w-4 text-[var(--color-text-muted)]" />
          Ambiance
        </h3>
        <p className="mt-1 max-w-md text-xs leading-relaxed text-[var(--color-text-muted)]">
          Tints the background and changes the accent colour, in light and dark. Gains stay green and losses stay red.
        </p>
        <div role="radiogroup" aria-label="Ambiance" className="mt-4 grid grid-cols-2 gap-2 sm:grid-cols-4">
          {AMBIANCES.map((a) => {
            const [bg, accent] = SWATCH[a][theme];
            const on = ambiance === a;
            return (
              <button
                key={a}
                type="button"
                role="radio"
                aria-checked={on}
                data-testid={`ambiance-${a}`}
                onClick={() => setAmbiance(a)}
                title={AMBIANCE_HINT[a]}
                className={`flex items-center gap-2.5 rounded-lg border px-2.5 py-2 text-left text-xs font-medium transition-colors ${
                  on
                    ? "border-[var(--color-primary)] bg-[var(--color-surface-hover)] text-[var(--color-text)]"
                    : "border-[var(--color-border)] text-[var(--color-text-muted)] hover:border-[var(--color-border-hover)] hover:text-[var(--color-text)]"
                }`}
              >
                {/* The ambiance's own ground with its accent on it, as it
                    would look in the current theme. */}
                <span
                  className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md ring-1 ring-black/10"
                  style={{ background: bg }}
                >
                  <span className="h-3 w-3 rounded-full" style={{ background: accent }} />
                </span>
                <span className="min-w-0 flex-1 truncate">{AMBIANCE_LABEL[a]}</span>
                {on && <Check className="h-3.5 w-3.5 shrink-0 text-[var(--color-primary)]" />}
              </button>
            );
          })}
        </div>
      </section>

      <section className="border-t border-[var(--color-border)] pt-8">
        <div className="flex items-start justify-between gap-6">
          <div>
            <h3 className="flex items-center gap-1.5 text-sm font-semibold text-[var(--color-text)]">
              <Eye className="h-4 w-4 text-[var(--color-text-muted)]" />
              Colour-blind mode
            </h3>
            <p className="mt-1 max-w-md text-xs leading-relaxed text-[var(--color-text-muted)]">
              Shows gains in blue and losses in orange instead of green and red, and uses blue for highlights.
              Safe for deuteranopia and protanopia. Works with both light and dark themes.
            </p>
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={colorblind}
            aria-label="Colour-blind mode"
            onClick={() => setColorblind(!colorblind)}
            className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-primary)]/50 ${
              colorblind ? "bg-[var(--color-primary-fill)]" : "bg-[var(--color-border)]"
            }`}
          >
            <span
              className={`inline-block h-5 w-5 rounded-full bg-white shadow-sm transition-transform ${
                colorblind ? "translate-x-[22px]" : "translate-x-0.5"
              }`}
            />
          </button>
        </div>

        {/* Live preview of what the switch changes, in the current theme. */}
        <div className="mt-5 flex flex-wrap items-center gap-6 rounded-lg border border-[var(--color-border)] bg-[var(--color-bg)] px-4 py-3">
          <span className="text-2xs font-semibold uppercase tracking-wider text-[var(--color-text-muted)]">Preview</span>
          <span className="text-sm font-medium tabular-nums text-[var(--color-green)]">▲ +$12.40</span>
          <span className="text-sm font-medium tabular-nums text-[var(--color-red)]">▼ −$3.10</span>
          <span className="inline-flex h-7 items-center rounded-md bg-[var(--color-primary-fill)] px-3 text-xs font-medium text-[var(--on-primary)]">
            Primary action
          </span>
        </div>
      </section>
    </div>
  );
}
