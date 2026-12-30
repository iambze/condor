import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Eye, Loader2, Plus, Trash2 } from "lucide-react";
import { useState, type FormEvent } from "react";

import { useDeleteWatchOnly } from "@/hooks/useDeleteWatchOnly";
import { OWNER_ONLY_HINT, useServerPermission } from "@/hooks/useServerPermission";
import { api } from "@/lib/api";

/**
 * Settings → Keys and Wallets → Watch-only accounts.
 *
 * Kept apart from the Gateway wallets above it on purpose: those hold a private
 * key so Gateway can sign, these hold public data only and can never move funds.
 * The Portfolio only shows their balances; adding and removing happens here.
 */
export function WatchOnlySettings({ server }: { server: string }) {
  const { isOwner } = useServerPermission();
  const { data, isLoading, error } = useQuery({
    queryKey: ["watch-only", server],
    queryFn: () => api.listWatchOnlyAccounts(server),
  });
  const accounts = Array.isArray(data) ? data : [];
  const remove = useDeleteWatchOnly(server);
  const [confirmId, setConfirmId] = useState<string | null>(null);

  return (
    <div>
      <h3 className="mb-1 text-xs font-semibold uppercase tracking-wider text-[var(--color-text-muted)]">
        Watch-only accounts
      </h3>
      <p className="mb-2 text-[11px] text-[var(--color-text-muted)]">
        Cold wallets (Ledger…) followed in the Portfolio from public data only. Nothing here can sign or move funds.
      </p>
      {isLoading ? (
        <Loader2 className="h-4 w-4 animate-spin text-[var(--color-text-muted)]" />
      ) : error ? (
        <p role="alert" className="text-xs text-[var(--color-red)]">
          {error instanceof Error ? error.message : "Could not load the accounts"}
        </p>
      ) : accounts.length === 0 ? (
        <p className="rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] p-3 text-xs text-[var(--color-text-muted)]">
          No watch-only account yet.
        </p>
      ) : (
        <div className="space-y-2">
          {accounts.map((a) => (
            <div
              key={a.id}
              className="flex items-center justify-between gap-3 rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] p-3"
            >
              <div className="flex min-w-0 items-center gap-3">
                <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md bg-[var(--color-surface-hover)] text-[var(--color-text-muted)]">
                  <Eye className="h-4 w-4" />
                </div>
                <div className="min-w-0">
                  <div className="flex items-center gap-1.5">
                    <span className="text-xs font-medium text-[var(--color-text)]">{a.name}</span>
                    <span className="rounded bg-[var(--color-surface-hover)] px-1.5 py-0.5 text-[10px] font-medium uppercase tracking-wide text-[var(--color-text-muted)]">
                      {a.network} · {a.kind}
                    </span>
                  </div>
                  <span className="font-mono text-[10px] text-[var(--color-text-muted)]">{a.fingerprint}</span>
                </div>
              </div>
              {confirmId === a.id ? (
                <div className="flex items-center gap-1">
                  <button
                    type="button"
                    onClick={() => remove.mutate(a.id, { onSuccess: () => setConfirmId(null) })}
                    disabled={remove.isPending}
                    className="rounded bg-[var(--color-red)] px-2 py-1 text-[11px] font-medium text-white disabled:opacity-50"
                  >
                    Confirm remove
                  </button>
                  <button
                    type="button"
                    onClick={() => setConfirmId(null)}
                    className="rounded border border-[var(--color-border)] px-2 py-1 text-[11px] text-[var(--color-text-muted)]"
                  >
                    Cancel
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  aria-label={`Remove ${a.name}`}
                  title={isOwner ? "Remove this account (the funds are not touched)" : OWNER_ONLY_HINT}
                  disabled={!isOwner}
                  onClick={() => setConfirmId(a.id)}
                  className="rounded p-1 text-[var(--color-text-muted)] hover:text-[var(--color-red)] disabled:opacity-40"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </button>
              )}
            </div>
          ))}
        </div>
      )}
      {remove.isError && (
        <p role="alert" className="mt-2 text-xs text-[var(--color-red)]">
          {remove.error instanceof Error ? remove.error.message : "Could not remove the account"}
        </p>
      )}
      {isOwner && <WatchOnlyAddForm server={server} />}
    </div>
  );
}

/**
 * Add a watch-only (Ledger) account to a server.
 *
 * Bitcoin (BIP84 xpub or one bc1q address), Solana (an address: liquid SOL plus
 * native stake) or Ethereum (an address: native ETH on mainnet). The full value is sent once and never comes back (the API returns a fingerprint),
 * and nothing here keeps it after the request. The server refuses private keys
 * and seed phrases; the hint below says the same before anyone pastes one.
 */
const NETWORKS = {
  btc: {
    label: "BTC",
    field: "xpub or address",
    placeholder: "xpub… or bc1q…",
    hint: "Watch-only Bitcoin account (BIP84 xpub or bc1q address).",
  },
  sol: {
    label: "SOL",
    field: "Solana address",
    placeholder: "Solana address (base58)",
    hint: "Watch-only Solana address: liquid SOL plus native stake accounts. SPL tokens are not counted yet.",
  },
  eth: {
    label: "ETH",
    field: "Ethereum address",
    placeholder: "0x…",
    hint: "Watch-only Ethereum address: native ETH on mainnet. Tokens and other chains are not counted yet.",
  },
} as const;
type Network = keyof typeof NETWORKS;

export function WatchOnlyAddForm({ server }: { server: string }) {
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const [value, setValue] = useState("");
  const [network, setNetwork] = useState<Network>("btc");
  const net = NETWORKS[network];

  const add = useMutation({
    mutationFn: () => api.addWatchOnlyAccount(server, { name: name.trim(), network, value: value.trim() }),
    onSuccess: async () => {
      setName("");
      setValue("");
      setOpen(false);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["portfolio"] }),
        queryClient.invalidateQueries({ queryKey: ["watch-only", server] }),
      ]);
    },
  });

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!name.trim() || !value.trim() || add.isPending) return;
    add.mutate();
  };

  if (!open) {
    return (
      <div className="pt-2">
        <button
          type="button"
          onClick={() => setOpen(true)}
          className="inline-flex items-center gap-1 rounded border border-[var(--color-border)] px-2 py-1 text-[11px] text-[var(--color-text-muted)] hover:bg-[var(--color-surface-hover)] hover:text-[var(--color-text)]"
        >
          <Plus className="h-3 w-3" />
          Add account
        </button>
      </div>
    );
  }

  return (
    <form onSubmit={submit} className="mt-2 space-y-2 rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] p-3" aria-label="Add watch-only account">
      <p className="text-[10px] text-[var(--color-text-muted)]">
        {net.hint} Public data only: never enter a private key or seed phrase.
      </p>
      <div className="flex flex-wrap items-center gap-2">
        <input
          aria-label="Account name"
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder="Name (e.g. Ledger main)"
          maxLength={40}
          className="w-44 rounded border border-[var(--color-border)] bg-[var(--color-bg)] px-2 py-1 text-[11px]"
        />
        <select
          aria-label="Network"
          value={network}
          onChange={(e) => {
            setNetwork(e.target.value as Network);
            add.reset();
          }}
          className="rounded border border-[var(--color-border)] bg-[var(--color-bg)] px-1.5 py-1 text-[11px] font-medium"
        >
          {(Object.keys(NETWORKS) as Network[]).map((n) => (
            <option key={n} value={n}>
              {NETWORKS[n].label}
            </option>
          ))}
        </select>
        <input
          aria-label={net.field}
          value={value}
          onChange={(e) => setValue(e.target.value)}
          placeholder={net.placeholder}
          autoComplete="off"
          spellCheck={false}
          className="min-w-[16rem] flex-1 rounded border border-[var(--color-border)] bg-[var(--color-bg)] px-2 py-1 font-mono text-[11px]"
        />
        <button
          type="submit"
          disabled={!name.trim() || !value.trim() || add.isPending}
          className="rounded bg-[var(--color-primary-fill)] px-2 py-1 text-[11px] font-medium text-[var(--on-primary)] disabled:opacity-50"
        >
          {add.isPending ? "Adding…" : "Add"}
        </button>
        <button
          type="button"
          onClick={() => {
            setOpen(false);
            setValue("");
            add.reset();
          }}
          className="rounded border border-[var(--color-border)] px-2 py-1 text-[11px] text-[var(--color-text-muted)] hover:bg-[var(--color-surface-hover)]"
        >
          Cancel
        </button>
      </div>
      {add.isError && (
        <p role="alert" className="text-[11px] text-[var(--color-red)]">
          {add.error instanceof Error ? add.error.message : "Could not add the account"}
        </p>
      )}
    </form>
  );
}
