import { useQuery } from "@tanstack/react-query";
import { Server } from "lucide-react";
import { Link } from "react-router-dom";

import { HOST_SUMMARY_KEY, TONE_COLOR, hostApi } from "@/lib/host-api";

/**
 * The host's health in the top bar, for admins: CPU and RAM at a glance, a
 * dot coloured by the worst alert, and a link to the Host page.
 *
 * The summary route is admin-only, so a 403 is how a non-admin's header
 * learns to render nothing — no `is_admin` claim is needed on the client.
 */
export function HostIndicator() {
  const { data, isError } = useQuery({
    queryKey: HOST_SUMMARY_KEY,
    queryFn: hostApi.getSummary,
    refetchInterval: 15_000,
    retry: false,
  });

  if (isError || !data) return null;

  const color = TONE_COLOR[data.status];
  const title =
    `Host — CPU ${data.cpu_percent.toFixed(0)}%, RAM ${data.mem_percent.toFixed(0)}%` +
    (data.disk_percent !== null ? `, disk ${data.disk_mount} ${data.disk_percent.toFixed(0)}%` : "") +
    (data.alerts ? ` — ${data.alerts} alert(s)` : "");

  return (
    <Link
      to="/host"
      title={title}
      aria-label={title}
      className="hidden items-center gap-1.5 rounded-md px-1.5 py-1 text-xs font-medium text-[var(--color-text-muted)] transition-colors hover:bg-[var(--color-surface-hover)] hover:text-[var(--color-text)] md:inline-flex"
    >
      <span className="h-2 w-2 rounded-full" style={{ background: color }} />
      <Server className="h-3.5 w-3.5" />
      <span className="hidden tabular-nums xl:inline">
        {data.cpu_percent.toFixed(0)}% · {data.mem_percent.toFixed(0)}%
      </span>
    </Link>
  );
}
