import { NextRequest, NextResponse } from "next/server";
import fs from "node:fs";
import path from "node:path";
import { brandingDir } from "@/lib/branding";
import { brandingOverridesDir, BrandingAssetKey } from "@/lib/branding-overrides";

const ASSETS: Record<string, { candidates: string[]; type: string }> = {
  logo: { candidates: ["logo.svg", "logo.png"], type: "" },
  "logo-email.png": { candidates: ["logo-email.png"], type: "image/png" },
  favicon: { candidates: ["favicon.ico", "favicon.png"], type: "" },
  "login-bg": { candidates: ["login-bg.jpg", "login-bg.png", "login-bg.svg"], type: "" },
};
// The override key for the email logo is "logo-email" (no extension) — the asset route's
// existing allowlist key for it is the literal "logo-email.png". Map between the two so
// both the pre-existing candidate lookup and the override lookup resolve the same asset.
const OVERRIDE_KEY_FOR_ASSET: Record<string, BrandingAssetKey> = {
  logo: "logo",
  "logo-email.png": "logo-email",
  favicon: "favicon",
  "login-bg": "login-bg",
};
const TYPES: Record<string, string> = {
  ".jpg": "image/jpeg",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".webp": "image/webp",
};
// Admin-uploaded overrides are only ever stored under these extensions (see
// branding-overrides.ts) — never resolve an arbitrary filename here.
const OVERRIDE_EXTENSIONS = [".png", ".jpg", ".webp", ".ico"];

// Cheap defense-in-depth on a public, unauthenticated endpoint: tells the browser not to
// MIME-sniff a served asset into something more dangerous than its declared Content-Type
// (e.g. treating a byte sequence in an image response as HTML/script). Applied to every
// response this route returns, including 404s. A fresh NextResponse per call — a single
// shared instance's body stream can only be consumed once.
function notFound(): NextResponse {
  return new NextResponse("Not found", { status: 404, headers: { "X-Content-Type-Options": "nosniff" } });
}

export async function GET(_req: NextRequest, { params }: { params: Promise<{ asset: string }> }) {
  const { asset } = await params;
  // L6: a bare `ASSETS[asset]` for a prototype key (`constructor`, `__proto__`, `toString`)
  // returns a prototype-chain value instead of undefined — later `entry.candidates` then
  // throws and 500s an UNauthenticated request. Gate on own-property so unknown/prototype
  // keys cleanly 404.
  const entry = Object.hasOwn(ASSETS, asset) ? ASSETS[asset] : undefined;
  if (!entry) return notFound();

  const overrideKey = OVERRIDE_KEY_FOR_ASSET[asset];
  if (overrideKey) {
    for (const ext of OVERRIDE_EXTENSIONS) {
      const p = path.join(brandingOverridesDir(), `${overrideKey}${ext}`);
      if (fs.existsSync(p)) {
        const type = TYPES[ext] ?? "application/octet-stream";
        return new NextResponse(fs.readFileSync(p), {
          headers: { "Content-Type": type, "Cache-Control": "public, max-age=60", "X-Content-Type-Options": "nosniff" },
        });
      }
    }
  }

  for (const name of entry.candidates) {
    const p = path.join(brandingDir(), name);
    if (fs.existsSync(p)) {
      const type = entry.type || TYPES[path.extname(name)] || "application/octet-stream";
      return new NextResponse(fs.readFileSync(p), {
        headers: { "Content-Type": type, "Cache-Control": "public, max-age=60", "X-Content-Type-Options": "nosniff" },
      });
    }
  }
  return notFound();
}
