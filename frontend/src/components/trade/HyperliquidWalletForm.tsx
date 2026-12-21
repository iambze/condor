import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";

import { api } from "@/lib/api";
import { CLOSED_TRADES_QUERY } from "@/lib/closedTrades";
import { ORDER_HISTORY_QUERY } from "@/lib/orderHistory";

/**
 * Asks for the Hyperliquid wallet the history tabs read. One address serves
 * Closed trades and Order history alike, so saving it refreshes both.
 */
export function HyperliquidWalletForm({ server, purpose }: { server: string; purpose: string }) {
  const queryClient = useQueryClient();
  const [draft, setDraft] = useState("");
  const save = useMutation({
    mutationFn: (address: string) => api.setHyperliquidWallet(server, address),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: [CLOSED_TRADES_QUERY, server] });
      queryClient.invalidateQueries({ queryKey: [ORDER_HISTORY_QUERY, server] });
    },
  });
  return (
    <form
      data-testid="hl-wallet-form"
      className="mx-auto flex max-w-lg flex-col gap-2 p-3 text-[11px]"
      onSubmit={(e) => {
        e.preventDefault();
        save.mutate(draft.trim());
      }}
    >
      <p className="text-[var(--color-text-muted)]">
        {purpose} are read from Hyperliquid with your <b>public</b> wallet address (the main account,
        not the API wallet). It is stored on this server, not a secret.
      </p>
      <div className="flex gap-2">
        <input
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          placeholder="0x…"
          className="flex-1 rounded border border-[var(--color-border)] bg-[var(--color-bg)] px-2 py-1 font-mono"
        />
        <button
          type="submit"
          disabled={save.isPending || !/^0x[0-9a-fA-F]{40}$/.test(draft.trim())}
          className="rounded bg-[var(--color-primary-fill)] px-3 py-1 font-medium text-white disabled:opacity-40"
        >
          Save
        </button>
      </div>
      {save.error && <p className="text-[var(--color-red)]">{(save.error as Error).message}</p>}
    </form>
  );
}
