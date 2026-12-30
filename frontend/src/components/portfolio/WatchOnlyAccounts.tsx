import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Plus } from "lucide-react";
import { useState, type FormEvent } from "react";

import { api } from "@/lib/api";

/**
 * Add a watch-only (Ledger) account to a server's portfolio.
 *
 * Bitcoin only for now: the account is a BIP84 xpub or one bc1q address. The
 * full value is sent once and never comes back (the API returns a fingerprint),
 * and nothing here keeps it after the request. The server refuses private keys
 * and seed phrases; the hint below says the same before anyone pastes one.
 */
export function WatchOnlyAddForm({ server }: { server: string }) {
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const [value, setValue] = useState("");

  const add = useMutation({
    mutationFn: () => api.addWatchOnlyAccount(server, { name: name.trim(), network: "btc", value: value.trim() }),
    onSuccess: async () => {
      setName("");
      setValue("");
      setOpen(false);
      await queryClient.invalidateQueries({ queryKey: ["portfolio"] });
    },
  });

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!name.trim() || !value.trim() || add.isPending) return;
    add.mutate();
  };

  if (!open) {
    return (
      <div className="px-3 py-2">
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
    <form onSubmit={submit} className="space-y-2 px-3 py-2" aria-label="Add watch-only account">
      <p className="text-[10px] text-[var(--color-text-muted)]">
        Watch-only Bitcoin account (BIP84 xpub or bc1q address). Public data only: never enter a private key or seed
        phrase.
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
        <span className="rounded bg-[var(--color-surface-hover)] px-1.5 py-1 text-[10px] font-medium uppercase tracking-wide text-[var(--color-text-muted)]">
          BTC
        </span>
        <input
          aria-label="xpub or address"
          value={value}
          onChange={(e) => setValue(e.target.value)}
          placeholder="xpub… or bc1q…"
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
