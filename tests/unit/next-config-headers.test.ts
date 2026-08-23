import { describe, it, expect } from "vitest";
import nextConfig from "../../next.config";

// Security headers (Plan 23 batch 7): assert next.config.ts advertises the expected headers
// on all routes. This does not exercise a running server (the CSP still needs a staging
// smoke-test), but it pins the header set so a regression that drops one is caught.
describe("next.config security headers", () => {
  it("applies the expected security headers to every route", async () => {
    const groups = await nextConfig.headers!();
    expect(groups).toHaveLength(1);
    const [group] = groups;
    expect(group.source).toBe("/:path*");

    const byKey = Object.fromEntries(group.headers.map((h) => [h.key, h.value]));
    expect(byKey["Strict-Transport-Security"]).toBe("max-age=63072000; includeSubDomains; preload");
    expect(byKey["X-Content-Type-Options"]).toBe("nosniff");
    expect(byKey["X-Frame-Options"]).toBe("DENY");
    expect(byKey["Referrer-Policy"]).toBe("strict-origin-when-cross-origin");

    const csp = byKey["Content-Security-Policy"];
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toContain("object-src 'none'");
    expect(csp).toContain("base-uri 'self'");
    expect(csp).toContain("default-src 'self'");
  });
});
