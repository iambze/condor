import type { ActiveOrder } from "@/lib/api";

/** How often the Orders tab re-reads the exchange: a resting entry changes only on fill or cancel. */
export const ACTIVE_ORDERS_REFETCH_MS = 10_000;

/** Open orders for the pane: the market on screen first, then newest first. */
export function sortActiveOrders(orders: ActiveOrder[], pair: string): ActiveOrder[] {
  const ts = (o: ActiveOrder) => (o.created_at ? Date.parse(o.created_at) || 0 : 0);
  return [...orders].sort((a, b) => {
    const aHere = a.trading_pair === pair ? 0 : 1;
    const bHere = b.trading_pair === pair ? 0 : 1;
    if (aHere !== bHere) return aHere - bHere;
    return ts(b) - ts(a);
  });
}
