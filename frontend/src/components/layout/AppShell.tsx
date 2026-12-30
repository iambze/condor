import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { NavLink, Outlet, useLocation, useNavigate } from "react-router-dom";

import { ChatBubble } from "@/components/chat/ChatBubble";
import { ConnectKeysOverlay } from "@/components/ConnectKeysOverlay";
import { ErrorBoundary } from "@/components/ErrorBoundary";
import { RelaunchBanner } from "@/components/RelaunchBanner";
import { ReportIssueDialog } from "@/components/ReportIssueDialog";
import { TelemetryConsentBanner } from "@/components/TelemetryConsentBanner";
import { ChatProvider } from "@/hooks/useChat";
import { useCredentials } from "@/hooks/useCredentials";
import { usePrefetchData } from "@/hooks/usePrefetchData";
import { useServer } from "@/hooks/useServer";
import { NAV_ITEMS, FULL_BLEED_ROUTES } from "@/lib/nav";
import { routeFacts } from "@/lib/pageFacts";
import { api } from "@/lib/api";
import { browserTimeZone, setDisplayTimeZone, useDisplayTimeZone } from "@/lib/time";
import { useViewFacts } from "@/lib/viewFacts";
import { AccountMenu } from "./AccountMenu";
import { CurrencySelector } from "./CurrencySelector";
import { NotificationBell } from "./NotificationBell";
import { GatewayIndicator } from "./GatewayIndicator";
import { HostIndicator } from "./HostIndicator";
import { ServerSelector } from "./ServerSelector";

/**
 * Full-bleed routes that carry a parameter, so an exact match cannot find them.
 *
 * The Lab (`/agents/:slug/runs`, FEAT-099) was the first: a rail, a tick spine
 * and a body, all screen-tall, under a slug the shell cannot enumerate. The
 * agent workspace absorbed it (FEAT-103) and is the same shape in every view —
 * a header, a loop bar, a spine and a body, each scrolling on its own — so the
 * Lab's pattern is replaced by an exact match on the one route. Kept as a
 * separate pattern list rather than turned into a `startsWith` over the array
 * above, because `/` is in that array and prefixes everything.
 */
const FULL_BLEED_PATTERNS = [/^\/agents\/[^/]+$/];

/**
 * The shell owns the chat state.
 *
 * There used to be two surfaces rendering a conversation — an overlay panel
 * docked to the right of every page, and the workspace at `/` — which meant
 * two doors to one thing. The panel is gone; the provider stays here so the
 * socket outlives navigation between pages and the workspace.
 */
export function AppShell() {
  return (
    <ChatProvider>
      <AppShellBody />
    </ChatProvider>
  );
}

function AppShellBody() {
  const { server } = useServer();
  // The display time zone is the user's, kept on the server; the local copy
  // painted until it answers. A change re-mounts the page so every time on it,
  // charts included, is re-told in the new zone.
  const { data: display } = useQuery({
    queryKey: ["settings", "display"],
    queryFn: () => api.getDisplaySettings(browserTimeZone()),
    staleTime: 5 * 60_000,
  });
  useEffect(() => {
    if (display) setDisplayTimeZone(display.timezone);
  }, [display]);
  const timeZone = useDisplayTimeZone();
  const { pathname, search } = useLocation();
  // The Hub and an agent's workspace are Agents' pages (see the nav below).
  const inAgentsSection = pathname === "/hub" || pathname.startsWith("/agents/");
  // `end` keeps `/` from matching every route, so the Hub and an agent's own
  // workspace are claimed for Agents by hand: they are Agents' pages, and a nav
  // with nothing lit there left the reader with no idea where they were.
  const navLit = (to: string, isActive: boolean) =>
    isActive || (to === "/" && inAgentsSection);
  const navigate = useNavigate();
  const { hasKeys, isLoading: keysLoading, isError: keysError } = useCredentials();
  const [reportOpen, setReportOpen] = useState(false);

  // A pathname is enough: every full-bleed screen is its own route.
  // `/agents/:slug` is an ordinary padded page, deliberately not matched here.
  const isFullBleed =
    FULL_BLEED_ROUTES.includes(pathname) ||
    FULL_BLEED_PATTERNS.some((re) => re.test(pathname));

  // The home is exempt because it is the chat: the one surface that can talk a
  // new user through connecting keys, and so the last one that should be
  // hidden behind a block telling them to. `/fleet` is exempt for the weaker
  // but sufficient reason that it needs no keys either — it reads agents,
  // loops and journals, none of which is an exchange — so blocking it would
  // teach nobody anything. Matched exactly rather than by prefix, because `/`
  // prefixes every route in the app.
  // `/hub` reads Botcamp, never an exchange, so it needs no keys either.
  const exemptRoutes = ["/routines", "/settings", "/hub"];
  // Not while the keys are unknown either: a failed credentials request is an
  // outage to report, not a user to send off to connect an exchange (FU-02).
  const showKeysOverlay =
    server && !keysLoading && !keysError && !hasKeys && pathname !== "/" &&
    !exemptRoutes.some((r) => pathname.startsWith(r));

  // ⌘K used to toggle the overlay panel. It now goes to the chat, so the
  // reflex still lands somewhere sensible instead of silently doing nothing.
  // The keystroke means a *conversation*, and the home is one again.
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key === "k") {
        e.preventDefault();
        navigate("/");
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [navigate]);

  // Prefetch core data (executors, bots) and subscribe to WS channels early
  usePrefetchData();

  // The route baseline for the chat's page context (FEAT-059): every page
  // gets a label and a URL-derived subject through the same seam richer
  // contributors use, so the chat never has to know about the router.
  // The client is handed over so the table can also read what each page is
  // rendering (FEAT-060) — at send time, out of the cache the page fetched
  // through, rather than from eight components each pushing their state here.
  const queryClient = useQueryClient();
  useViewFacts(() => routeFacts(pathname, search, queryClient));

  return (
    // `h-dvh`, not `h-screen`: on iOS Safari `100vh` is the height with the
    // toolbar hidden, so a screen-tall shell put its bottom — the chat input,
    // the mobile tab bar — under Safari's own toolbar. `dvh` is what is visible.
    <div className="flex h-dvh flex-col">
      {/* Top bar. The safe-area padding is the notch / Dynamic Island in an
          installed (home-screen) app and in landscape; it is 0 everywhere else. */}
      <header className="flex h-[calc(3rem+env(safe-area-inset-top))] shrink-0 items-center border-b border-[var(--color-border)] bg-[var(--color-surface)] pt-[env(safe-area-inset-top)] pl-[max(1rem,env(safe-area-inset-left))] pr-[max(1rem,env(safe-area-inset-right))]">
        {/* Left: logo + nav. `min-w-0 flex-1` so this side gives way when the
            window narrows, instead of pushing the controls on the right off
            screen (the bar used to need ~1080px and never shrank). */}
        <div className="flex min-w-0 flex-1 items-center gap-3 lg:gap-6">
          <NavLink to="/" className="flex shrink-0 items-center gap-2 font-bold tracking-tight">
            <img src="/condor_old.jpeg" alt="Condor" className="h-6 w-6 rounded-full" />
            <span className="hidden text-sm sm:inline">Condor</span>
          </NavLink>

          {/* Labels drop to icons below ~1120px; past that, the strip scrolls
              inside its own space rather than overflowing the page. Below `md`
              (a phone) it is not drawn at all: the strip had room for one icon
              there and hid the other six in a scroll nobody could see, so the
              phone gets the tab bar at the foot of the screen instead. */}
          <nav className="hidden min-w-0 items-center gap-1 overflow-x-auto [scrollbar-width:none] md:flex">
            {NAV_ITEMS.map(({ to, icon: Icon, label }) => (
              <NavLink
                key={to}
                to={to}
                end={to === "/"}
                title={label}
                aria-label={label}
                className={({ isActive }) =>
                  `flex shrink-0 items-center gap-2 rounded-md px-2.5 py-1.5 text-sm font-medium transition-colors min-[1120px]:px-3 ${
                    // Solid gold with ink for the current page, muted for the
                    // rest — Botcamp's sidebar (Hummingbot design system).
                    navLit(to, isActive)
                      ? "bg-[var(--color-nav-active)] text-[var(--on-nav-active)] shadow-sm"
                      : "text-[var(--color-text-muted)] hover:bg-[var(--color-surface-hover)] hover:text-[var(--color-text)]"
                  }`
                }
              >
                <Icon className="h-4 w-4 shrink-0" />
                <span className="hidden min-[1120px]:inline">{label}</span>
              </NavLink>
            ))}
          </nav>
        </div>

        {/* Right: server selector + controls */}
        <div className="ml-3 flex shrink-0 items-center gap-2 lg:gap-3">
          <ServerSelector />
          <GatewayIndicator />
          <HostIndicator />
          <CurrencySelector />

          <div className="flex items-center gap-1">
            {/* Inside the ChatProvider on purpose: the bell reads the same
                react-query cache the chat socket pushes live notifications
                into, and the provider opens that socket on every route — not
                only on the chat workspace — which is what makes the bell
                update without a reload wherever the user is (FEAT-048). */}
            <NotificationBell />

            <AccountMenu onReportIssue={() => setReportOpen(true)} />

          </div>
        </div>
      </header>

      {/* An update landed but this process is still the old one, so the bundle
          in the browser is ahead of the API answering it. Above `main` for the
          same reason the consent strip is: every page needs it, and the chat
          workspace owns its own scrolling. Renders nothing the rest of the
          time, which is nearly always. */}
      <RelaunchBanner />

      {/* Asks once, for an install that has never answered (FEAT-023). Renders
          nothing for everyone else, including on the chat workspace, which owns
          its own scrolling — hence outside `main` rather than inside it. */}
      <TelemetryConsentBanner />

      {/* Main content */}
      {/* `min-h-0` so a page taller than the screen scrolls inside `main`
          instead of pushing the phone tab bar below the fold. A phone gets a
          12px gutter rather than 24px: a quarter of the width less wasted. */}
      <main
        className={`relative min-h-0 flex-1 ${
          isFullBleed ? "overflow-hidden" : "overflow-auto p-3 md:p-6"
        }`}
      >
        <ErrorBoundary resetKey={pathname + server}>
          <Outlet key={`${server}|${timeZone}`} />
        </ErrorBoundary>
        {showKeysOverlay && <ConnectKeysOverlay />}
      </main>

      {/* The phone's nav (below `md`): the same entries as the top strip, as a
          tab bar under the thumb. In the column, not `fixed`, so `main` ends
          where it starts and nothing scrolls underneath it; padded for the
          home indicator. */}
      <nav
        aria-label="Main"
        className="flex shrink-0 border-t border-[var(--color-border)] bg-[var(--color-surface)] pb-[env(safe-area-inset-bottom)] pl-[env(safe-area-inset-left)] pr-[env(safe-area-inset-right)] md:hidden"
      >
        {NAV_ITEMS.map(({ to, icon: Icon, label }) => (
          <NavLink
            key={to}
            to={to}
            end={to === "/"}
            aria-label={label}
            className={({ isActive }) =>
              `flex min-h-[3.25rem] min-w-0 flex-1 flex-col items-center justify-center gap-0.5 text-[10px] font-medium leading-none transition-colors ${
                navLit(to, isActive)
                  ? "text-[var(--color-primary)]"
                  : "text-[var(--color-text-muted)]"
              }`
            }
          >
            {({ isActive }) => (
              <>
                <span
                  className={`flex h-7 w-11 items-center justify-center rounded-full transition-colors ${
                    navLit(to, isActive) ? "bg-[var(--color-nav-active)] text-[var(--on-nav-active)]" : ""
                  }`}
                >
                  <Icon className="h-[18px] w-[18px]" />
                </span>
                <span className="max-w-full truncate px-0.5">{label}</span>
              </>
            )}
          </NavLink>
        ))}
      </nav>

      <ReportIssueDialog open={reportOpen} onClose={() => setReportOpen(false)} />

      {/* The quick chat on every page but `/` (FEAT-059). Inside the
          provider, outside `main`, so it neither scrolls with the page nor
          unmounts on navigation. */}
      <ChatBubble />
    </div>
  );
}
