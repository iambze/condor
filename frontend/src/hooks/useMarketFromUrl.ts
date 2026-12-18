import { useEffect, type MutableRefObject } from "react";
import type { SetURLSearchParams } from "react-router-dom";

type MarketAction =
  | { type: "SET_CONNECTOR"; value: string }
  | { type: "SET_PAIR"; value: string };

/**
 * Apply `?connector=` / `?pair=` to the page's market, then strip them.
 *
 * Keyed on the params, not run once on mount: a link from the Trade page to
 * another market on the Trade page (an Open orders row) changes the URL without
 * remounting the page, and a mount-only effect left the old market on screen.
 * The params are stripped once applied, so the re-run that follows is a no-op.
 */
export function useMarketFromUrl(
  searchParams: URLSearchParams,
  setSearchParams: SetURLSearchParams,
  dispatch: (action: MarketAction) => void,
  urlConnectorRef?: MutableRefObject<string | null>,
) {
  useEffect(() => {
    const urlConnector = searchParams.get("connector");
    const urlPair = searchParams.get("pair");
    if (!urlConnector && !urlPair) return;
    if (urlConnectorRef) urlConnectorRef.current = urlConnector;
    const rest = new URLSearchParams(searchParams);
    if (urlConnector) {
      dispatch({ type: "SET_CONNECTOR", value: urlConnector });
      rest.delete("connector");
    }
    if (urlPair) {
      dispatch({ type: "SET_PAIR", value: urlPair });
      rest.delete("pair");
    }
    setSearchParams(rest, { replace: true });
  }, [searchParams]); // eslint-disable-line react-hooks/exhaustive-deps
}
