import type { ChartPriceMapping } from "@/components/executor/types";

/**
 * What the Trade chart is handed for the order being drafted.
 *
 * While the order panel is folded away the draft draws nothing: every price is
 * zeroed (TradeChart skips a price `<= 0`), extra lines are dropped and no slot
 * is armed for picking. Running executors, positions and open orders reach the
 * chart through other props and are untouched.
 */
export function draftChartProps(props: ChartPriceMapping, collapsed: boolean): ChartPriceMapping {
  if (!collapsed) return props;
  return {
    ...props,
    startPrice: 0,
    endPrice: 0,
    limitPrice: 0,
    minSpread: 0,
    activePickField: null,
    extraLines: [],
  };
}
