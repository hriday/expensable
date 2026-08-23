import { describe, it, expect, afterEach } from "vitest";
import { assertRequiredEnv } from "@/lib/env";

const ORIGINAL_ENV = { ...process.env };

function baseValidEnv(): NodeJS.ProcessEnv {
  return {
    ...process.env,
    AUTH_SECRET: "a".repeat(32),
    POSTGRES_PASSWORD: "some-strong-password",
    DATABASE_URL: "postgresql://expense:pw@localhost:5432/expense",
    NODE_ENV: "development",
    AUTH_DEV_BYPASS: undefined,
    AUTH_URL: undefined,
    APP_URL: "https://expenses.example.com",
    APP_ENCRYPTION_KEY: undefined,
  };
}

afterEach(() => {
  process.env = { ...ORIGINAL_ENV };
});

describe("assertRequiredEnv", () => {
  it("accepts a valid 32+ char AUTH_SECRET with the other required vars set", () => {
    expect(() => assertRequiredEnv(baseValidEnv())).not.toThrow();
  });

  it("rejects an empty AUTH_SECRET", () => {
    const env = baseValidEnv();
    env.AUTH_SECRET = "";
    expect(() => assertRequiredEnv(env)).toThrow(/AUTH_SECRET is empty/);
  });

  it("rejects AUTH_SECRET=changeme", () => {
    const env = baseValidEnv();
    env.AUTH_SECRET = "changeme";
    expect(() => assertRequiredEnv(env)).toThrow(/placeholder/);
  });

  it("rejects an AUTH_SECRET shorter than 32 chars", () => {
    const env = baseValidEnv();
    env.AUTH_SECRET = "short-secret";
    expect(() => assertRequiredEnv(env)).toThrow(/too short/);
  });

  // POSTGRES_PASSWORD only feeds docker-compose.prod.yml's postgres service + DATABASE_URL —
  // dev connects via DATABASE_URL's inline credentials and has no POSTGRES_PASSWORD var at
  // all (see .env.example), so the check is production-only.
  it("does not require POSTGRES_PASSWORD outside production", () => {
    const env = baseValidEnv();
    env.NODE_ENV = "development";
    env.POSTGRES_PASSWORD = undefined;
    expect(() => assertRequiredEnv(env)).not.toThrow();
  });

  it("in production, rejects an empty POSTGRES_PASSWORD", () => {
    const env = baseValidEnv();
    env.NODE_ENV = "production";
    env.APP_ENCRYPTION_KEY = Buffer.alloc(32, 2).toString("base64");
    env.POSTGRES_PASSWORD = "";
    expect(() => assertRequiredEnv(env)).toThrow(/POSTGRES_PASSWORD is empty/);
  });

  it("in production, rejects POSTGRES_PASSWORD=changeme", () => {
    const env = baseValidEnv();
    env.NODE_ENV = "production";
    env.APP_ENCRYPTION_KEY = Buffer.alloc(32, 2).toString("base64");
    env.POSTGRES_PASSWORD = "changeme";
    expect(() => assertRequiredEnv(env)).toThrow(/POSTGRES_PASSWORD.*placeholder/);
  });

  it("rejects an empty DATABASE_URL", () => {
    const env = baseValidEnv();
    env.DATABASE_URL = "";
    expect(() => assertRequiredEnv(env)).toThrow(/DATABASE_URL is empty/);
  });

  it("in production, rejects a missing APP_ENCRYPTION_KEY", () => {
    const env = baseValidEnv();
    env.NODE_ENV = "production";
    env.APP_ENCRYPTION_KEY = "";
    expect(() => assertRequiredEnv(env)).toThrow(/APP_ENCRYPTION_KEY is empty/);
  });

  it("in production, rejects an APP_ENCRYPTION_KEY that doesn't decode to 32 bytes", () => {
    const env = baseValidEnv();
    env.NODE_ENV = "production";
    env.APP_ENCRYPTION_KEY = Buffer.from("too-short").toString("base64");
    expect(() => assertRequiredEnv(env)).toThrow(/APP_ENCRYPTION_KEY must decode to 32 bytes/);
  });

  it("in production, accepts a valid 32-byte base64 APP_ENCRYPTION_KEY", () => {
    const env = baseValidEnv();
    env.NODE_ENV = "production";
    env.APP_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString("base64");
    expect(() => assertRequiredEnv(env)).not.toThrow();
  });

  it("does not require APP_ENCRYPTION_KEY outside production", () => {
    const env = baseValidEnv();
    env.NODE_ENV = "development";
    env.APP_ENCRYPTION_KEY = undefined;
    expect(() => assertRequiredEnv(env)).not.toThrow();
  });

  // M9: the CSRF origin check derives the app origin from APP_URL (fallback AUTH_URL); with
  // neither set in production, every mutating request would fail closed (403), so boot must fail.
  it("in production, rejects when neither APP_URL nor AUTH_URL is set", () => {
    const env = baseValidEnv();
    env.NODE_ENV = "production";
    env.APP_ENCRYPTION_KEY = Buffer.alloc(32, 5).toString("base64");
    env.APP_URL = undefined;
    env.AUTH_URL = undefined;
    expect(() => assertRequiredEnv(env)).toThrow(/APP_URL \(or AUTH_URL\) is empty/);
  });

  it("in production, accepts AUTH_URL as the origin fallback when APP_URL is unset", () => {
    const env = baseValidEnv();
    env.NODE_ENV = "production";
    env.APP_ENCRYPTION_KEY = Buffer.alloc(32, 5).toString("base64");
    env.APP_URL = undefined;
    env.AUTH_URL = "https://expenses.example.com";
    expect(() => assertRequiredEnv(env)).not.toThrow();
  });

  it("in production, rejects an APP_URL that isn't a valid absolute URL", () => {
    const env = baseValidEnv();
    env.NODE_ENV = "production";
    env.APP_ENCRYPTION_KEY = Buffer.alloc(32, 5).toString("base64");
    env.APP_URL = "not-a-url";
    env.AUTH_URL = undefined;
    expect(() => assertRequiredEnv(env)).toThrow(/APP_URL \(or AUTH_URL\) is not a valid absolute URL/);
  });

  it("does not require APP_URL/AUTH_URL outside production", () => {
    const env = baseValidEnv();
    env.NODE_ENV = "development";
    env.APP_URL = undefined;
    env.AUTH_URL = undefined;
    expect(() => assertRequiredEnv(env)).not.toThrow();
  });

  it("rejects the prod dev-bypass combo: AUTH_DEV_BYPASS=1 with NODE_ENV=production", () => {
    const env = baseValidEnv();
    env.NODE_ENV = "production";
    env.APP_ENCRYPTION_KEY = Buffer.alloc(32, 1).toString("base64");
    env.AUTH_DEV_BYPASS = "1";
    expect(() => assertRequiredEnv(env)).toThrow(/AUTH_DEV_BYPASS=1/);
  });

  it("rejects the prod dev-bypass combo: AUTH_DEV_BYPASS=1 with an https AUTH_URL, even if NODE_ENV isn't 'production'", () => {
    const env = baseValidEnv();
    env.NODE_ENV = "development";
    env.AUTH_DEV_BYPASS = "1";
    env.AUTH_URL = "https://expenses.example.com";
    expect(() => assertRequiredEnv(env)).toThrow(/AUTH_DEV_BYPASS=1/);
  });

  it("allows AUTH_DEV_BYPASS=1 in a genuine local dev environment (non-production, non-https)", () => {
    const env = baseValidEnv();
    env.NODE_ENV = "development";
    env.AUTH_DEV_BYPASS = "1";
    env.AUTH_URL = "http://localhost:3000";
    expect(() => assertRequiredEnv(env)).not.toThrow();
  });

  it("reports multiple failures together in one error", () => {
    const env = baseValidEnv();
    env.NODE_ENV = "production";
    env.APP_ENCRYPTION_KEY = Buffer.alloc(32, 3).toString("base64");
    env.AUTH_SECRET = "";
    env.POSTGRES_PASSWORD = "";
    try {
      assertRequiredEnv(env);
      expect.unreachable("should have thrown");
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      expect(message).toMatch(/AUTH_SECRET is empty/);
      expect(message).toMatch(/POSTGRES_PASSWORD is empty/);
    }
  });
});
