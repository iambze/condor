import { useQuery } from "@tanstack/react-query";

import { authHeaders } from "@/lib/auth-token";

export const AUTH_ME_KEY = ["auth-me"] as const;

class MeError extends Error {
  readonly status: number;
  constructor(status: number) {
    super(`auth/me failed: ${status}`);
    this.status = status;
  }
}

async function fetchMe(): Promise<{ role: string }> {
  const res = await fetch("/api/v1/auth/me", { headers: authHeaders() });
  if (!res.ok) throw new MeError(res.status);
  return res.json();
}

/**
 * Whether this seat is an admin, read from `/auth/me`'s `role`.
 *
 * `/auth/me` re-reads the role from the ConfigManager on every call, so it is
 * as current as the admin routes' own gate. It used to be learned by probing
 * `/admin/people` once with no retry, which failed closed for real admins:
 * Brave Shields (iOS) blocks that URL, and a single network blip at load hid
 * every admin control (Backup, Admin, Updates, Host) for the whole session.
 * Network failures now retry; a 4xx answer is final.
 *
 * This is only ever a reason to hide a control. `require_admin` re-checks the
 * role on every admin request and is the gate; a seat that lies to this hook
 * gains nothing.
 */
export function useIsAdmin(): boolean {
  const { data } = useQuery({
    queryKey: AUTH_ME_KEY,
    queryFn: fetchMe,
    staleTime: 60_000,
    retry: (count, err) =>
      !(err instanceof MeError && err.status >= 400 && err.status < 500) && count < 3,
  });
  return data?.role === "admin";
}
