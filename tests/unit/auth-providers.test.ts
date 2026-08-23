import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

// buildProviders() must be env-driven and testable without spinning up
// NextAuth itself. auth.config.ts computes provider registration at
// module-evaluation time in some cases, so each case resets the module
// registry and re-imports with fresh env, mirroring auth-dev-bypass.test.ts.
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

const AUTH_ENV_KEYS = [
  "AUTH_MICROSOFT_ENTRA_ID_ID",
  "AUTH_MICROSOFT_ENTRA_ID_SECRET",
  "AUTH_MICROSOFT_ENTRA_ID_ISSUER",
  "AUTH_GOOGLE_ID",
  "AUTH_GOOGLE_SECRET",
  "AUTH_OIDC_ISSUER",
  "AUTH_OIDC_ID",
  "AUTH_OIDC_SECRET",
  "AUTH_OIDC_NAME",
  "AUTH_PASSWORD_ENABLED",
] as const;

type AuthEnvOverrides = Partial<Record<(typeof AUTH_ENV_KEYS)[number], string>>;

function setEnv(overrides: AuthEnvOverrides) {
  for (const key of AUTH_ENV_KEYS) {
    const value = overrides[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

describe("buildProviders", () => {
  const original: AuthEnvOverrides = {};
  for (const key of AUTH_ENV_KEYS) original[key] = process.env[key];

  beforeEach(() => {
    vi.resetModules();
  });

  afterEach(() => {
    setEnv(original);
    vi.resetModules();
  });

  it("registers only microsoft-entra-id by default", async () => {
    setEnv({ AUTH_MICROSOFT_ENTRA_ID_ID: "entra-client-id" });
    const { buildProviders } = await loadAuthConfig();
    const ids = providerIds(buildProviders());
    expect(ids).toContain("microsoft-entra-id");
    expect(ids).not.toContain("google");
    expect(ids).not.toContain("oidc");
  });

  it("adds google when AUTH_GOOGLE_ID and AUTH_GOOGLE_SECRET are set", async () => {
    setEnv({
      AUTH_MICROSOFT_ENTRA_ID_ID: "entra-client-id",
      AUTH_GOOGLE_ID: "google-client-id",
      AUTH_GOOGLE_SECRET: "google-secret",
    });
    const { buildProviders } = await loadAuthConfig();
    const ids = providerIds(buildProviders());
    expect(ids).toContain("google");
  });

  it("adds oidc when AUTH_OIDC_ISSUER (+ id/secret) is set", async () => {
    setEnv({
      AUTH_MICROSOFT_ENTRA_ID_ID: "entra-client-id",
      AUTH_OIDC_ISSUER: "https://sso.example.com",
      AUTH_OIDC_ID: "oidc-client-id",
      AUTH_OIDC_SECRET: "oidc-secret",
    });
    const { buildProviders } = await loadAuthConfig();
    const ids = providerIds(buildProviders());
    expect(ids).toContain("oidc");
  });

  it("registers password by default", async () => {
    setEnv({ AUTH_MICROSOFT_ENTRA_ID_ID: "entra-client-id" });
    const { buildProviders } = await loadAuthConfig();
    const ids = providerIds(buildProviders());
    expect(ids).toContain("password");
  });

  it("excludes password when AUTH_PASSWORD_ENABLED=0", async () => {
    setEnv({
      AUTH_MICROSOFT_ENTRA_ID_ID: "entra-client-id",
      AUTH_PASSWORD_ENABLED: "0",
    });
    const { buildProviders } = await loadAuthConfig();
    const ids = providerIds(buildProviders());
    expect(ids).not.toContain("password");
  });
});
