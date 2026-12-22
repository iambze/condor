import { useCallback, useState } from "react";

/**
 * State and ordering for click-to-sort tables; the header cell is
 * `components/ui/SortableTh`. The first click on a column starts on its natural
 * order: names A→Z, numbers high→low; the next click flips it. Rows with no
 * value (null, undefined, NaN) always sink to the bottom, whichever way it sorts.
 */
export interface SortState<K extends string> {
  key: K;
  asc: boolean;
}

export type SortValue = number | string | null | undefined;

export function useSort<K extends string>(initial: SortState<K>, textKeys: readonly K[] = []) {
  const [sort, setSort] = useState<SortState<K>>(initial);
  const toggle = useCallback(
    (key: K) =>
      setSort((prev) =>
        prev.key === key ? { key, asc: !prev.asc } : { key, asc: textKeys.includes(key) },
      ),
    // textKeys is a per-table constant; an inline array must not re-create the callback.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [textKeys.join("|")],
  );
  return { sort, toggle };
}

function missing(v: SortValue): boolean {
  return v == null || (typeof v === "number" && Number.isNaN(v));
}

function compare(a: SortValue, b: SortValue): number {
  if (typeof a === "string" || typeof b === "string") {
    return String(a).localeCompare(String(b), undefined, { numeric: true, sensitivity: "base" });
  }
  return (a as number) - (b as number);
}

/** A sorted copy of `rows`; an unknown key leaves the order alone. */
export function sortRows<T, K extends string>(
  rows: readonly T[],
  sort: SortState<K>,
  getters: Partial<Record<K, (row: T) => SortValue>>,
): T[] {
  const get = getters[sort.key];
  if (!get) return [...rows];
  const dir = sort.asc ? 1 : -1;
  return [...rows].sort((a, b) => {
    const va = get(a);
    const vb = get(b);
    if (missing(va) || missing(vb)) return Number(missing(va)) - Number(missing(vb));
    return compare(va, vb) * dir;
  });
}
