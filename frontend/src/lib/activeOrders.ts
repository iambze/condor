import type { ActiveOrder } from "@/lib/api";

/** How often the Orders tab re-reads the exchange: a resting entry changes only on fill or cancel. */
export const ACTIVE_ORDERS_REFETCH_MS = 10_000;

/**
 * Open orders for the pane, across every connector: the market on screen first,
 * then the rest of its connector, then other connectors, newest first in each.
 */
export function sortActiveOrders(
  orders: ActiveOrder[],
  pair: string,
  connector?: string,
): ActiveOrder[] {
  const ts = (o: ActiveOrder) => (o.created_at ? Date.parse(o.created_at) || 0 : 0);
  const rank = (o: ActiveOrder) => {
    const sameConnector = !connector || o.connector_name === connector;
    if (sameConnector && o.trading_pair === pair) return 0;
    return sameConnector ? 1 : 2;
  };
  return [...orders].sort((a, b) => rank(a) - rank(b) || ts(b) - ts(a));
}
