import { api } from "@/lib/api";

/** Every order on the Hyperliquid wallet (its last 2 000), all pairs, newest first. */
export const ORDER_HISTORY_QUERY = "hl-order-history";
const STALE_MS = 30_000;

export function orderHistoryQuery(server: string) {
  return {
    queryKey: [ORDER_HISTORY_QUERY, server] as const,
    queryFn: () => api.getHyperliquidOrderHistory(server),
    staleTime: STALE_MS,
  };
}
