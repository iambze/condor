/** @vitest-environment jsdom */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  REFRESH_MIN_AGE_MS,
  expiresWithin,
  jwtClaims,
  refreshSession,
  shouldRefresh,
} from "./auth";
import { TOKEN_KEY } from "./auth-token";

const NOW = 1_800_000_000_000;

function b64url(s: string): string {
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fakeJwt(claims: Record<string, unknown>): string {
  return `${b64url('{"alg":"HS256"}')}.${b64url(JSON.stringify(claims))}.sig`;
}

const sec = (ms: number) => Math.floor(ms / 1000);

beforeEach(() => localStorage.clear());
afterEach(() => vi.unstubAllGlobals());

describe("claims", () => {
  it("reads the payload and tolerates garbage", () => {
    expect(jwtClaims(fakeJwt({ exp: 5, iat: 1 }))).toEqual({ exp: 5, iat: 1 });
    expect(jwtClaims("not-a-jwt")).toBeNull();
    expect(jwtClaims(null)).toBeNull();
  });

  it("expiresWithin", () => {
    const t = fakeJwt({ exp: sec(NOW + 3_600_000) });
    expect(expiresWithin(t, 7_200_000, NOW)).toBe(true);
    expect(expiresWithin(t, 60_000, NOW)).toBe(false);
    expect(expiresWithin("junk", 60_000, NOW)).toBe(true);
  });
});

describe("shouldRefresh", () => {
  const exp = sec(NOW + 7 * 86_400_000);
  it("waits until the token is an hour old", () => {
    expect(shouldRefresh(fakeJwt({ iat: sec(NOW - 60_000), exp }), NOW)).toBe(false);
    expect(shouldRefresh(fakeJwt({ iat: sec(NOW - REFRESH_MIN_AGE_MS), exp }), NOW)).toBe(true);
  });
  it("refreshes legacy tokens without iat", () => {
    expect(shouldRefresh(fakeJwt({ exp }), NOW)).toBe(true);
  });
  it("never tries with an expired or unreadable token", () => {
    expect(shouldRefresh(fakeJwt({ exp: sec(NOW - 1000) }), NOW)).toBe(false);
    expect(shouldRefresh("opaque-test-token", NOW)).toBe(false);
  });
});

describe("refreshSession", () => {
  const old = fakeJwt({ iat: sec(NOW - 2 * 3_600_000), exp: sec(NOW + 86_400_000) });
  const fresh = fakeJwt({ iat: sec(NOW), exp: sec(NOW + 7 * 86_400_000) });

  it("stores the new token", async () => {
    localStorage.setItem(TOKEN_KEY, old);
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ token: fresh })));
    vi.stubGlobal("fetch", fetchMock);
    expect(await refreshSession(NOW)).toBe(fresh);
    expect(localStorage.getItem(TOKEN_KEY)).toBe(fresh);
    const [path, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(path).toBe("/api/v1/auth/refresh");
    expect((init.headers as Record<string, string>).Authorization).toBe(`Bearer ${old}`);
  });

  it("does nothing for a young token", async () => {
    localStorage.setItem(TOKEN_KEY, fresh);
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    expect(await refreshSession(NOW)).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("keeps the old token on a refusal or a network error", async () => {
    localStorage.setItem(TOKEN_KEY, old);
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 401 })));
    expect(await refreshSession(NOW)).toBeNull();
    vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(new TypeError("offline"))));
    expect(await refreshSession(NOW)).toBeNull();
    expect(localStorage.getItem(TOKEN_KEY)).toBe(old);
  });

  it("does not resurrect a session logged out mid-request", async () => {
    localStorage.setItem(TOKEN_KEY, old);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        localStorage.removeItem(TOKEN_KEY);
        return new Response(JSON.stringify({ token: fresh }));
      }),
    );
    expect(await refreshSession(NOW)).toBeNull();
    expect(localStorage.getItem(TOKEN_KEY)).toBeNull();
  });
});
