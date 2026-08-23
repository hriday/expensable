import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

// configuredProviders() is the edge-safe, env-driven helper the /login page
// uses to decide which sign-in buttons to render. It must mirror
// buildProviders()'s gating (see auth-providers.test.ts) MINUS dev-bypass,
// which stays handled separately via devBypassEnabled. auth.config.ts
// computes some of this at module-evaluation time, so each case resets the
// module registry and re-imports with fresh env, mirroring the other
// auth.config tests in this directory.
async function loadAuthConfig() {
  return import("@/auth.config");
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

describe("configuredProviders", () => {
  const original: AuthEnvOverrides = {};
  for (const key of AUTH_ENV_KEYS) original[key] = process.env[key];

  beforeEach(() => {
    vi.resetModules();
  });

  afterEach(() => {
    setEnv(original);
    vi.resetModules();
  });

  it("returns only microsoft when only AUTH_MICROSOFT_ENTRA_ID_ID is set and password is disabled", async () => {
    setEnv({ AUTH_MICROSOFT_ENTRA_ID_ID: "entra-client-id", AUTH_PASSWORD_ENABLED: "0" });
    const { configuredProviders } = await loadAuthConfig();
    expect(configuredProviders()).toEqual([{ id: "microsoft-entra-id", name: "Microsoft", kind: "oauth" }]);
  });

  it("includes password by default (unset AUTH_PASSWORD_ENABLED)", async () => {
    setEnv({});
    const { configuredProviders } = await loadAuthConfig();
    const ids = configuredProviders().map((p) => p.id);
    expect(ids).toContain("password");
  });

  it("includes password when AUTH_PASSWORD_ENABLED=1", async () => {
    setEnv({ AUTH_PASSWORD_ENABLED: "1" });
    const { configuredProviders } = await loadAuthConfig();
    const ids = configuredProviders().map((p) => p.id);
    expect(ids).toContain("password");
  });

  it("excludes password when AUTH_PASSWORD_ENABLED=0", async () => {
    setEnv({ AUTH_PASSWORD_ENABLED: "0" });
    const { configuredProviders } = await loadAuthConfig();
    const ids = configuredProviders().map((p) => p.id);
    expect(ids).not.toContain("password");
  });

  it("returns all four providers in order when all env is set", async () => {
    setEnv({
      AUTH_MICROSOFT_ENTRA_ID_ID: "entra-client-id",
      AUTH_MICROSOFT_ENTRA_ID_SECRET: "entra-secret",
      AUTH_GOOGLE_ID: "google-client-id",
      AUTH_GOOGLE_SECRET: "google-secret",
      AUTH_OIDC_ISSUER: "https://sso.example.com",
      AUTH_OIDC_ID: "oidc-client-id",
      AUTH_OIDC_SECRET: "oidc-secret",
      AUTH_OIDC_NAME: "Acme SSO",
      AUTH_PASSWORD_ENABLED: "1",
    });
    const { configuredProviders } = await loadAuthConfig();
    expect(configuredProviders()).toEqual([
      { id: "microsoft-entra-id", name: "Microsoft", kind: "oauth" },
      { id: "google", name: "Google", kind: "oauth" },
      { id: "oidc", name: "Acme SSO", kind: "oauth" },
      { id: "password", name: "Email and password", kind: "password" },
    ]);
  });

  it("never includes dev-bypass, regardless of AUTH_DEV_BYPASS", async () => {
    const originalBypass = process.env.AUTH_DEV_BYPASS;
    process.env.AUTH_DEV_BYPASS = "1";
    setEnv({ AUTH_MICROSOFT_ENTRA_ID_ID: "entra-client-id" });
    const { configuredProviders } = await loadAuthConfig();
    const ids = configuredProviders().map((p) => p.id);
    expect(ids).not.toContain("dev-bypass");
    if (originalBypass === undefined) delete process.env.AUTH_DEV_BYPASS;
    else process.env.AUTH_DEV_BYPASS = originalBypass;
  });
});
