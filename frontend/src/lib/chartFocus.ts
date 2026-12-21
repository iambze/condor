/**
 * What the Trade chart frames: an executor, an open order or a position.
 *
 * A focus travels as `?focus=` on any `/trade` link (Portfolio, executor table,
 * the Trade page's own "elsewhere" rows), and a click on an Open orders or
 * Positions row produces the same spec. Either way the page resolves it here:
 * to the executor behind it when there is one -- its SL/TP/entry are what
 * frame it -- or to a bare target built from the order or position itself.
 */
import type { ActiveOrder, ConsolidatedPosition } from "./api";
import { overlayPriceLevels, type FrameTarget } from "./chartFraming";
import { isActiveStatus, type ExecutorOverlay } from "./executor-overlays";

export type FocusSpec =
  | { kind: "executor"; id: string }
  | { kind: "order"; id: string }
  | { kind: "position"; side: string };

/** `?focus=` value for a spec. */
export function focusParam(spec: FocusSpec): string {
  switch (spec.kind) {
    case "executor":
      return `executor:${spec.id}`;
    case "order":
      return `order:${spec.id}`;
    case "position":
      return `position:${spec.side.toUpperCase()}`;
  }
}

export function parseFocus(value: string | null | undefined): FocusSpec | null {
  if (!value) return null;
  const i = value.indexOf(":");
  if (i <= 0) return null;
  const kind = value.slice(0, i);
  const rest = value.slice(i + 1);
  if (!rest) return null;
  if (kind === "executor") return { kind, id: rest };
  if (kind === "order") return { kind, id: rest };
  if (kind === "position") return { kind, side: rest.toUpperCase() };
  return null;
}

/** Link to a market's Trade page, optionally framing something on it. */
export function tradeHref(connector: string, pair: string, focus?: FocusSpec): string {
  const q = new URLSearchParams({ connector, pair });
  if (focus) q.set("focus", focusParam(focus));
  return `/trade?${q.toString()}`;
}

export type FocusResolution =
  | { executorId: string }
  | { target: FrameTarget };

interface FocusData {
  overlays: readonly ExecutorOverlay[];
  orders: readonly ActiveOrder[];
  positions: readonly ConsolidatedPosition[];
  nowSec?: number;
}

/** Relative tolerance for "this order sits on that executor's level". */
const LEVEL_MATCH = 1e-3;

const isLongSide = (side: string) => {
  const s = side.toLowerCase();
  return s === "long" || s === "buy";
};

function overlayForOrder(order: ActiveOrder, overlays: readonly ExecutorOverlay[]): ExecutorOverlay | null {
  const active = overlays.filter((o) => isActiveStatus(o.status));
  if (order.price > 0) {
    const onLevel = active.find((o) =>
      overlayPriceLevels(o).some((p) => Math.abs(p - order.price) / order.price < LEVEL_MATCH),
    );
    if (onLevel) return onLevel;
  }
  return active.length === 1 ? active[0] : null;
}

function overlayForPosition(
  pos: ConsolidatedPosition,
  overlays: readonly ExecutorOverlay[],
): ExecutorOverlay | null {
  const ids = new Set(pos.executor_ids ?? []);
  const linked = overlays.filter((o) => ids.has(o.executorId));
  const pick = (list: ExecutorOverlay[]) =>
    list.find((o) => isActiveStatus(o.status)) ?? null;
  const long = isLongSide(pos.position_side);
  return (
    pick(linked) ??
    pick(overlays.filter((o) => (o.side === "buy") === long)) ??
    linked[0] ??
    null
  );
}

/**
 * Resolve a spec against what the page has loaded for its market. `null` when
 * the thing is not (yet) there -- the caller may retry once more data lands.
 */
export function resolveFocus(spec: FocusSpec, data: FocusData): FocusResolution | null {
  const now = data.nowSec ?? Math.floor(Date.now() / 1000);

  if (spec.kind === "executor") {
    return data.overlays.some((o) => o.executorId === spec.id) ? { executorId: spec.id } : null;
  }

  if (spec.kind === "order") {
    const order = data.orders.find((o) => o.order_id === spec.id);
    if (!order) return null;
    const overlay = overlayForOrder(order, data.overlays);
    if (overlay) return { executorId: overlay.executorId };
    const created = order.created_at ? Math.floor(Date.parse(order.created_at) / 1000) : now;
    return {
      target: {
        key: `order:${order.order_id}`,
        timeRange: { start: Number.isFinite(created) ? created : now, end: now },
        levels: order.price > 0 ? [order.price] : [],
      },
    };
  }

  const pos = data.positions.find((p) => p.position_side?.toUpperCase() === spec.side);
  if (!pos) return null;
  const overlay = overlayForPosition(pos, data.overlays);
  if (overlay) return { executorId: overlay.executorId };
  return {
    target: {
      key: `position:${spec.side}`,
      // Nothing records when a bare exchange position opened: frame the present.
      timeRange: { start: now, end: now },
      levels: [pos.entry_price, pos.current_price].filter((p) => p > 0),
    },
  };
}
