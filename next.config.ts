import type { NextConfig } from "next";

// Security headers (Plan 23 batch 7). Applied to every route. Notes:
// - HSTS is also set at the nginx layer per docs/deploy/runbook.md; setting it here too is
//   belt-and-suspenders (the app only ever answers behind the TLS proxy).
// - The CSP is deliberately CONSERVATIVE. Next 15's client runtime needs inline styles and
//   (for the framework bootstrap) inline scripts, so `style-src`/`script-src` include
//   'unsafe-inline'. A nonce-based script-src would need middleware wiring that is out of
//   scope here — do NOT tighten script-src to a nonce without that. `frame-ancestors 'none'`,
//   `object-src 'none'`, and `base-uri 'self'` are the high-value hardening this buys.
const CSP = [
  "default-src 'self'",
  "img-src 'self' data:",
  "style-src 'self' 'unsafe-inline'",
  "script-src 'self' 'unsafe-inline'",
  "connect-src 'self'",
  "font-src 'self' data:",
  "object-src 'none'",
  "base-uri 'self'",
  "frame-ancestors 'none'",
].join("; ");

const SECURITY_HEADERS = [
  { key: "Strict-Transport-Security", value: "max-age=63072000; includeSubDomains; preload" },
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "X-Frame-Options", value: "DENY" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  { key: "Content-Security-Policy", value: CSP },
];

const nextConfig: NextConfig = {
  async headers() {
    return [{ source: "/:path*", headers: SECURITY_HEADERS }];
  },
};

export default nextConfig;
