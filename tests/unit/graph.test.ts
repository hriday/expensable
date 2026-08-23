import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const ISSUER = "https://login.microsoftonline.com/11111111-2222-3333-4444-555555555555/v2.0";

function setEnabledEnv() {
  vi.stubEnv("EMAIL_POLL_ENABLED", "1");
  vi.stubEnv("RECEIPTS_MAILBOX", "receipts@example.com");
  vi.stubEnv("AUTH_MICROSOFT_ENTRA_ID_ID", "client-id");
  vi.stubEnv("AUTH_MICROSOFT_ENTRA_ID_SECRET", "client-secret");
  vi.stubEnv("AUTH_MICROSOFT_ENTRA_ID_ISSUER", ISSUER);
}

// graph.ts caches the token in module scope, so each test gets a clean module instance -
// otherwise a token cached by an earlier test would silently skip the very token-fetch
// behavior a later test wants to assert on.
beforeEach(() => {
  vi.resetModules();
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("graphEnabled", () => {
  it("false when EMAIL_POLL_ENABLED isn't \"1\"", async () => {
    setEnabledEnv();
    vi.stubEnv("EMAIL_POLL_ENABLED", "0");
    const { graphEnabled } = await import("@/lib/graph");
    expect(graphEnabled()).toBe(false);
  });

  it("false (never throws) when the issuer is missing", async () => {
    setEnabledEnv();
    vi.stubEnv("AUTH_MICROSOFT_ENTRA_ID_ISSUER", "");
    const { graphEnabled } = await import("@/lib/graph");
    expect(() => graphEnabled()).not.toThrow();
    expect(graphEnabled()).toBe(false);
  });

  it("false (never throws) when the issuer is malformed (no tenant GUID segment)", async () => {
    setEnabledEnv();
    vi.stubEnv("AUTH_MICROSOFT_ENTRA_ID_ISSUER", "https://login.microsoftonline.com/not-a-guid/v2.0");
    const { graphEnabled } = await import("@/lib/graph");
    expect(() => graphEnabled()).not.toThrow();
    expect(graphEnabled()).toBe(false);
  });

  it("false when RECEIPTS_MAILBOX is empty", async () => {
    setEnabledEnv();
    vi.stubEnv("RECEIPTS_MAILBOX", "");
    const { graphEnabled } = await import("@/lib/graph");
    expect(graphEnabled()).toBe(false);
  });

  it("false when Entra credentials are missing", async () => {
    setEnabledEnv();
    vi.stubEnv("AUTH_MICROSOFT_ENTRA_ID_SECRET", "");
    const { graphEnabled } = await import("@/lib/graph");
    expect(graphEnabled()).toBe(false);
  });

  it("true when mailbox + creds + parseable issuer + EMAIL_POLL_ENABLED=1 are all present", async () => {
    setEnabledEnv();
    const { graphEnabled } = await import("@/lib/graph");
    expect(graphEnabled()).toBe(true);
  });
});

describe("graphMissingConfigReasons", () => {
  it("empty when fully configured", async () => {
    setEnabledEnv();
    const { graphMissingConfigReasons } = await import("@/lib/graph");
    expect(graphMissingConfigReasons()).toEqual([]);
  });

  it("names RECEIPTS_MAILBOX when it's missing", async () => {
    setEnabledEnv();
    vi.stubEnv("RECEIPTS_MAILBOX", "");
    const { graphMissingConfigReasons } = await import("@/lib/graph");
    expect(graphMissingConfigReasons().some((r) => r.includes("RECEIPTS_MAILBOX"))).toBe(true);
  });

  it("names the missing credential var without ever including a secret value", async () => {
    setEnabledEnv();
    vi.stubEnv("AUTH_MICROSOFT_ENTRA_ID_SECRET", "");
    const { graphMissingConfigReasons } = await import("@/lib/graph");
    const reasons = graphMissingConfigReasons();
    expect(reasons.some((r) => r.includes("AUTH_MICROSOFT_ENTRA_ID_SECRET"))).toBe(true);
    expect(reasons.join(" ")).not.toContain("client-secret"); // the stubbed secret value itself
  });

  it("names AUTH_MICROSOFT_ENTRA_ID_ISSUER when it's malformed", async () => {
    setEnabledEnv();
    vi.stubEnv("AUTH_MICROSOFT_ENTRA_ID_ISSUER", "not-a-url");
    const { graphMissingConfigReasons } = await import("@/lib/graph");
    expect(graphMissingConfigReasons().some((r) => r.includes("AUTH_MICROSOFT_ENTRA_ID_ISSUER"))).toBe(true);
  });
});

describe("graphFetch", () => {
  function stubFetchSequence(responses: Array<Response | ((url: string, init?: RequestInit) => Response)>) {
    let i = 0;
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const fetchSpy = vi.fn((url: string, init?: RequestInit) => {
      calls.push({ url, init });
      const entry = responses[Math.min(i, responses.length - 1)];
      i++;
      return Promise.resolve(typeof entry === "function" ? entry(url, init) : entry);
    });
    vi.stubGlobal("fetch", fetchSpy);
    return { fetchSpy, calls };
  }

  function tokenResponse(token = "tok-1", expiresIn = 3600): Response {
    return { ok: true, status: 200, json: async () => ({ access_token: token, expires_in: expiresIn }) } as Response;
  }

  it("fetches a token then attaches it as a Bearer header on the Graph call", async () => {
    setEnabledEnv();
    const { calls } = stubFetchSequence([tokenResponse("tok-abc"), { ok: true, status: 200, json: async () => ({ value: [] }) } as Response]);
    const { graphFetch } = await import("@/lib/graph");

    await graphFetch("/users/receipts@example.com/messages");

    expect(calls[0].url).toContain("/11111111-2222-3333-4444-555555555555/oauth2/v2.0/token");
    expect(calls[1].url).toBe("https://graph.microsoft.com/v1.0/users/receipts@example.com/messages");
    expect((calls[1].init?.headers as Record<string, string>).Authorization).toBe("Bearer tok-abc");
  });

  it("caches the token across calls (only one token request for two graphFetch calls)", async () => {
    setEnabledEnv();
    const { fetchSpy } = stubFetchSequence([
      tokenResponse("tok-cached"),
      { ok: true, status: 200, json: async () => ({}) } as Response,
      { ok: true, status: 200, json: async () => ({}) } as Response,
    ]);
    const { graphFetch } = await import("@/lib/graph");

    await graphFetch("/a");
    await graphFetch("/b");

    const tokenCalls = fetchSpy.mock.calls.filter((c) => String(c[0]).includes("/oauth2/v2.0/token"));
    expect(tokenCalls).toHaveLength(1);
  });

  it("retries exactly once with a fresh token on a 401, then succeeds", async () => {
    setEnabledEnv();
    const { fetchSpy } = stubFetchSequence([
      tokenResponse("tok-stale"),
      { ok: false, status: 401, json: async () => ({}) } as Response,
      tokenResponse("tok-fresh"),
      { ok: true, status: 200, json: async () => ({ value: ["ok"] }) } as Response,
    ]);
    const { graphFetch } = await import("@/lib/graph");

    const res = await graphFetch("/users/x/messages");
    expect(await res.json()).toEqual({ value: ["ok"] });

    const tokenCalls = fetchSpy.mock.calls.filter((c) => String(c[0]).includes("/oauth2/v2.0/token"));
    expect(tokenCalls).toHaveLength(2);
    // Second Graph call carried the fresh token.
    const graphCalls = fetchSpy.mock.calls.filter((c) => !String(c[0]).includes("/oauth2/v2.0/token"));
    expect(graphCalls).toHaveLength(2);
    expect((graphCalls[1][1] as RequestInit).headers).toMatchObject({ Authorization: "Bearer tok-fresh" });
  });

  it("throws a /graph/-matching error on a non-2xx that isn't a 401 (no retry)", async () => {
    setEnabledEnv();
    const { fetchSpy } = stubFetchSequence([tokenResponse(), { ok: false, status: 500, json: async () => ({}) } as Response]);
    const { graphFetch } = await import("@/lib/graph");

    await expect(graphFetch("/users/x/messages")).rejects.toThrow(/graph/);
    // One token fetch + one Graph call - no retry attempted for a non-401 failure.
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it("throws a /graph/-matching error if the retry after a 401 also fails", async () => {
    setEnabledEnv();
    stubFetchSequence([
      tokenResponse("tok-1"),
      { ok: false, status: 401, json: async () => ({}) } as Response,
      tokenResponse("tok-2"),
      { ok: false, status: 401, json: async () => ({}) } as Response,
    ]);
    const { graphFetch } = await import("@/lib/graph");

    await expect(graphFetch("/users/x/messages")).rejects.toThrow(/graph/);
  });

  it("aborts a hung request after the timeout and surfaces a /graph/-matching error", async () => {
    setEnabledEnv();
    vi.useFakeTimers();
    // Never resolves on its own - only settles (rejecting) when the request's AbortSignal
    // fires, exactly like a real fetch() against a connection that never responds.
    const fetchSpy = vi.fn((_url: string, init?: RequestInit) => {
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new Error("simulated hang, aborted")));
      });
    });
    vi.stubGlobal("fetch", fetchSpy);
    const { graphFetch } = await import("@/lib/graph");

    const promise = graphFetch("/users/x/messages");
    const expectation = expect(promise).rejects.toThrow(/graph/);
    await vi.advanceTimersByTimeAsync(30_000);
    await expectation;
  });
});
