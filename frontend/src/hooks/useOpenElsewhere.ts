import { useMemo } from "react";
import { keepPreviousData, useQuery } from "@tanstack/react-query";

import { api, type ConsolidatedPosition, type ConsolidatedPositionsResponse, type ExecutorInfo } from "@/lib/api";
import { isExecutorActive } from "@/lib/formatters";
import { EXECUTORS_REFETCH_MS, executorsQuery } from "@/lib/queryClient";

/** Running executors on any market but the one on screen. */
export function runningElsewhere(
  executors: ExecutorInfo[] | undefined,
  connector: string,
  pair: string,
): ExecutorInfo[] {
  return (executors ?? [])
    .filter((ex) => isExecutorActive((ex.status ?? "").toLowerCase()))
    .filter((ex) => !(ex.connector === connector && ex.trading_pair === pair))
    .sort((a, b) => b.timestamp - a.timestamp);
}

/** Open positions on any market but the one on screen. */
export function positionsElsewhere(
  data: ConsolidatedPositionsResponse | undefined,
  connector: string,
  pair: string,
): ConsolidatedPosition[] {
  if (!data) return [];
  return [
    ...(data.executor_positions ?? []),
    ...(data.bot_positions ?? []),
    ...(data.exchange_positions ?? []),
  ].filter(
    (p) =>
      Math.abs(p.amount) > 0 &&
      !(p.connector_name === connector && p.trading_pair === pair),
  );
}

/**
 * What is live on the other markets, for the Trade page's bottom pane.
 *
 * The pane's own rows are the market on screen — they drive the chart's
 * overlays — so a position opened by an agent on another pair, or on the perp
 * side while the page shows spot, had no row anywhere on the page. Both reads
 * share their keys with queries the dashboard already holds (the unfiltered
 * executors list the socket feeds, and the consolidated positions the pane
 * polls), so this costs no extra request when those are mounted.
 */
export function useOpenElsewhere(server: string | null, connector: string, pair: string) {
  const { data: allExecutors } = useQuery<ExecutorInfo[]>({
    queryKey: executorsQuery(server).queryKey,
    queryFn: () => api.getExecutors(server!),
    enabled: !!server,
    refetchInterval: EXECUTORS_REFETCH_MS,
    placeholderData: keepPreviousData,
  });
  const { data: positionsData } = useQuery({
    queryKey: ["consolidated-positions", server],
    queryFn: () => api.getConsolidatedPositions(server!),
    enabled: !!server,
    refetchInterval: 5_000,
    staleTime: 0,
    placeholderData: keepPreviousData,
  });

  const executors = useMemo(
    () => runningElsewhere(allExecutors, connector, pair),
    [allExecutors, connector, pair],
  );
  const positions = useMemo(
    () => positionsElsewhere(positionsData, connector, pair),
    [positionsData, connector, pair],
  );
  return { executors, positions };
}
