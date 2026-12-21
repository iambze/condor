import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Check, Clock, Eye, Moon, Music, Sun } from "lucide-react";
import { useMemo, useState } from "react";

import { SegmentedControl } from "@/components/ui/SegmentedControl";
import { AMBIANCES, useTheme, type Ambiance, type Theme } from "@/hooks/useTheme";
import { api } from "@/lib/api";
import { browserTimeZone, getChosenTimeZone, setDisplayTimeZone, useDisplayTimeZone } from "@/lib/time";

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
  condor: "The default: Condor gold",
  techno: "Electric cyan",
  house: "Warm violet",
  disco: "Hot pink, mirror-ball gold on hover",
  funk: "Brass orange",
  rock: "Chrome",
  reggae: "Lime green",
};

/** [ground, accent] per theme. The ground is the theme's own (ambiances do
 *  not tint it); the accent is the hex index.css is generated from. */
const SWATCH: Record<Ambiance, Record<Theme, [string, string]>> = {
  condor: { dark: ["#121212", "#FCC603"], light: ["#FAFAFA", "#FCC603"] },
  techno: { dark: ["#121212", "#00E5FF"], light: ["#FAFAFA", "#00C8E0"] },
  house: { dark: ["#121212", "#A78BFA"], light: ["#FAFAFA", "#6D4FD8"] },
  disco: { dark: ["#121212", "#FF4FD8"], light: ["#FAFAFA", "#C2189B"] },
  funk: { dark: ["#121212", "#FF8A1F"], light: ["#FAFAFA", "#FF8A1F"] },
  rock: { dark: ["#121212", "#E5E7EB"], light: ["#FAFAFA", "#1F2937"] },
  reggae: { dark: ["#121212", "#B5E61D"], light: ["#FAFAFA", "#A3E635"] },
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
          Changes the accent colour — buttons, highlighted text, your chat bubbles — in light and dark. Backgrounds stay as they are; gains stay green and losses stay red.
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

      <TimeZoneSection />
    </div>
  );
}

/** Every IANA zone the browser knows, UTC first. */
function zoneList(): string[] {
  const intl = Intl as unknown as { supportedValuesOf?: (k: string) => string[] };
  const all = intl.supportedValuesOf?.("timeZone") ?? [];
  return ["UTC", ...all.filter((z) => z !== "UTC")];
}

function nowIn(timeZone: string): string {
  return new Date().toLocaleString("en-GB", {
    timeZone,
    weekday: "short",
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
    timeZoneName: "short",
  });
}

/**
 * The zone every time in the dashboard is shown in. Display only: what is
 * stored, scheduled and computed stays in UTC. Kept on the server, per user,
 * so another browser or the phone reads the same.
 */
function TimeZoneSection() {
  const queryClient = useQueryClient();
  const active = useDisplayTimeZone();
  const [chosen, setChosen] = useState<string | null>(getChosenTimeZone());
  const zones = useMemo(() => zoneList(), []);
  const browser = browserTimeZone();
  const save = useMutation({
    mutationFn: (tz: string | null) => api.updateDisplaySettings(tz),
    onSuccess: (data) => {
      queryClient.setQueryData(["settings", "display"], data);
      setDisplayTimeZone(data.timezone);
    },
  });

  return (
    <section className="border-t border-[var(--color-border)] pt-8">
      <div className="flex items-start justify-between gap-6">
        <div>
          <h3 className="flex items-center gap-1.5 text-sm font-semibold text-[var(--color-text)]">
            <Clock className="h-4 w-4" />
            Time zone
          </h3>
          <p className="mt-1 max-w-md text-xs text-[var(--color-text-muted)]">
            Every time in the dashboard — charts, tables, agent journals — is shown in this zone.
            Display only: data and schedules stay in UTC. Agents&apos; own prose keeps the UTC
            times they write.
          </p>
        </div>
        <select
          aria-label="Time zone"
          value={chosen ?? ""}
          disabled={save.isPending}
          onChange={(e) => {
            const tz = e.target.value || null;
            setChosen(tz);
            save.mutate(tz);
          }}
          className="w-64 shrink-0 rounded-lg border border-[var(--color-border)] bg-[var(--color-bg)] px-3 py-2 text-sm text-[var(--color-text)] focus:border-[var(--color-primary)] focus:outline-none"
        >
          <option value="">Browser ({browser})</option>
          {zones.map((z) => (
            <option key={z} value={z}>
              {z.replace(/_/g, " ")}
            </option>
          ))}
        </select>
      </div>
      <div className="mt-5 flex flex-wrap items-center gap-6 rounded-lg border border-[var(--color-border)] bg-[var(--color-bg)] px-4 py-3 text-sm">
        <span className="text-2xs font-semibold uppercase tracking-wider text-[var(--color-text-muted)]">Now</span>
        <span className="tabular-nums">{nowIn(active)}</span>
        {active !== "UTC" && (
          <span className="tabular-nums text-[var(--color-text-muted)]">{nowIn("UTC")}</span>
        )}
        {save.isError && <span className="text-xs text-[var(--color-red)]">Could not save the time zone</span>}
      </div>
    </section>
  );
}
