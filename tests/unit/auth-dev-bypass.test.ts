import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

// The dev bypass provider must only be registered when BOTH
// AUTH_DEV_BYPASS=1 and NODE_ENV !== "production" hold, so it is
// structurally impossible to enable in a production build/runtime.
// auth.config.ts computes this at module-evaluation time, so each case
// resets the module registry and re-imports with fresh env.
async function loadAuthConfig() {
  return import("@/auth.config");
}

// Raw (pre-NextAuth-normalization) provider factories store the user's
// passed-in `id` under `.options.id`, falling back to the factory's default
// `.id` — this is exactly how @auth/core's `parseProviders` resolves a
// provider's final id, so it's the faithful way to assert on it here.
function providerIds(providers: unknown[]): string[] {
  return providers.map((p) => {
    const provider = p as { id?: string; options?: { id?: string } };
    return provider.options?.id ?? provider.id ?? "";
  });
}

function setEnv(bypass: string | undefined, nodeEnv: string | undefined) {
  if (bypass === undefined) delete process.env.AUTH_DEV_BYPASS;
  else process.env.AUTH_DEV_BYPASS = bypass;
  if (nodeEnv === undefined) delete process.env.NODE_ENV;
  else process.env.NODE_ENV = nodeEnv;
}

describe("dev bypass provider gating", () => {
  const originalBypass = process.env.AUTH_DEV_BYPASS;
  const originalNodeEnv = process.env.NODE_ENV;

  beforeEach(() => {
    vi.resetModules();
  });

  afterEach(() => {
    setEnv(originalBypass, originalNodeEnv);
    vi.resetModules();
  });

  it("does not register dev-bypass when the flag is unset", async () => {
    setEnv(undefined, "development");
    const { authConfig, isDevBypassEnabled } = await loadAuthConfig();
    expect(isDevBypassEnabled()).toBe(false);
    expect(providerIds(authConfig.providers)).not.toContain("dev-bypass");
  });

  it("does not register dev-bypass in production, even with the flag set", async () => {
    setEnv("1", "production");
    const { authConfig, isDevBypassEnabled } = await loadAuthConfig();
    expect(isDevBypassEnabled()).toBe(false);
    expect(providerIds(authConfig.providers)).not.toContain("dev-bypass");
  });

  it("registers dev-bypass only when both conditions hold", async () => {
    setEnv("1", "development");
    const { authConfig, isDevBypassEnabled } = await loadAuthConfig();
    expect(isDevBypassEnabled()).toBe(true);
    expect(providerIds(authConfig.providers)).toContain("dev-bypass");
  });
});
