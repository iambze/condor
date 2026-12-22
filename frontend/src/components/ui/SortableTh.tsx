import { ArrowDown, ArrowUp, ArrowUpDown } from "lucide-react";
import type { ReactNode } from "react";

/** Header cell for a click-to-sort column; the state and ordering are in `lib/tableSort`. */
export function SortTh<K extends string>({
  col,
  current,
  asc,
  onClick,
  align,
  className = "px-3 py-1.5 font-medium",
  children,
}: {
  col: K;
  current: K;
  asc: boolean;
  onClick: (col: K) => void;
  align?: "right";
  className?: string;
  children: ReactNode;
}) {
  const active = current === col;
  const icon = active ? (
    asc ? <ArrowUp className="h-2.5 w-2.5" /> : <ArrowDown className="h-2.5 w-2.5" />
  ) : (
    <ArrowUpDown className="h-2.5 w-2.5 opacity-30" />
  );
  return (
    <th
      aria-sort={active ? (asc ? "ascending" : "descending") : "none"}
      className={`${className} cursor-pointer select-none whitespace-nowrap transition-colors hover:text-[var(--color-text)] ${align === "right" ? "text-right" : ""}`}
      onClick={() => onClick(col)}
      data-sort={col}
    >
      <span className="inline-flex items-center gap-0.5">
        {align === "right" && icon}
        {children}
        {align !== "right" && icon}
      </span>
    </th>
  );
}
