import { describe, it, expect, beforeAll, afterAll, afterEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import sharp from "sharp";
import { PrismaClient } from "@prisma/client";
import { storeBrandingAsset, brandingOverridesDir } from "@/lib/branding-overrides";
import { setSetting } from "@/lib/settings";
import { getBranding, DEFAULT_THEME } from "@/lib/branding";

const db = new PrismaClient();

let tmpDir: string;
const origOverridesDir = process.env.BRANDING_OVERRIDES_DIR;

const FIXTURE_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64"
);
let FIXTURE_JPEG: Buffer;
let FIXTURE_WEBP: Buffer;

beforeAll(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "branding-overrides-test-"));
  process.env.BRANDING_OVERRIDES_DIR = tmpDir;
  FIXTURE_JPEG = await sharp(FIXTURE_PNG).jpeg().toBuffer();
  FIXTURE_WEBP = await sharp(FIXTURE_PNG).webp().toBuffer();
});

afterAll(async () => {
  process.env.BRANDING_OVERRIDES_DIR = origOverridesDir;
  if (tmpDir && fs.existsSync(tmpDir)) fs.rmSync(tmpDir, { recursive: true, force: true });
  await db.$disconnect();
});

afterEach(() => {
  for (const name of fs.readdirSync(tmpDir)) fs.rmSync(path.join(tmpDir, name));
});

async function mkUser(tag: string) {
  return db.user.create({
    data: {
      entraOid: `bo-${tag}-${Date.now()}-${Math.random()}`,
      email: `${tag}-${Date.now()}-${Math.random()}@bo.test`,
      displayName: tag,
      role: "ADMIN",
    },
  });
}

describe("brandingOverridesDir", () => {
  it("resolves BRANDING_OVERRIDES_DIR", () => {
    expect(brandingOverridesDir()).toBe(path.resolve(tmpDir));
  });
});

describe("storeBrandingAsset", () => {
  it("accepts a PNG for logo, lands as logo.png, and audits key+extension only", async () => {
    const admin = await mkUser("logo1");
    const stored = await storeBrandingAsset(admin.id, "logo", { type: "image/png", bytes: FIXTURE_PNG });

    expect(stored).toBe("logo.png");
    expect(fs.existsSync(path.join(tmpDir, "logo.png"))).toBe(true);

    const log = await db.auditLog.findFirst({
      where: { action: "branding.asset_update", targetId: "logo" },
      orderBy: { createdAt: "desc" },
    });
    expect(log?.actorId).toBe(admin.id);
    expect(log?.detail).toEqual({ key: "logo", extension: ".png" });
  });

  it("rejects SVG uploads as unsupported", async () => {
    const admin = await mkUser("svg1");
    await expect(
      storeBrandingAsset(admin.id, "logo", { type: "image/svg+xml", bytes: Buffer.from("<svg></svg>") })
    ).rejects.toThrow(/unsupported/);
  });

  it("rejects other unsupported types", async () => {
    const admin = await mkUser("bad1");
    await expect(
      storeBrandingAsset(admin.id, "logo", { type: "application/x-msdownload", bytes: Buffer.from("x") })
    ).rejects.toThrow(/unsupported/);
  });

  it("replacing logo with a JPEG removes logo.png and leaves only logo.jpg", async () => {
    const admin = await mkUser("logo2");
    await storeBrandingAsset(admin.id, "logo", { type: "image/png", bytes: FIXTURE_PNG });
    expect(fs.existsSync(path.join(tmpDir, "logo.png"))).toBe(true);

    const stored = await storeBrandingAsset(admin.id, "logo", { type: "image/jpeg", bytes: FIXTURE_JPEG });

    expect(stored).toBe("logo.jpg");
    expect(fs.existsSync(path.join(tmpDir, "logo.png"))).toBe(false);
    expect(fs.existsSync(path.join(tmpDir, "logo.jpg"))).toBe(true);
  });

  it("accepts image/x-icon for favicon only", async () => {
    const admin = await mkUser("ico1");
    // A minimal ICO header is fine — favicon bypasses sharp normalization.
    const icoBytes = Buffer.from([0, 0, 1, 0, 1, 0, 16, 16, 0, 0, 1, 0, 32, 0, 0, 0, 0, 0]);
    const stored = await storeBrandingAsset(admin.id, "favicon", { type: "image/x-icon", bytes: icoBytes });
    expect(stored).toBe("favicon.ico");
    expect(fs.existsSync(path.join(tmpDir, "favicon.ico"))).toBe(true);
  });

  it("rejects image/x-icon for non-favicon keys", async () => {
    const admin = await mkUser("ico2");
    const icoBytes = Buffer.from([0, 0, 1, 0]);
    await expect(
      storeBrandingAsset(admin.id, "logo", { type: "image/x-icon", bytes: icoBytes })
    ).rejects.toThrow(/unsupported/);
  });

  it("strips a trailing polyglot payload from a valid PNG by re-encoding through sharp", async () => {
    const admin = await mkUser("poly1");
    const payload = Buffer.from("<script>alert(document.cookie)</script>");
    const polyglot = Buffer.concat([FIXTURE_PNG, payload]);

    await storeBrandingAsset(admin.id, "logo", { type: "image/png", bytes: polyglot });

    const stored = fs.readFileSync(path.join(tmpDir, "logo.png"));
    expect(stored.includes(payload)).toBe(false);
    expect(stored.includes(Buffer.from("<script>"))).toBe(false);
    // Sanity: the re-encoded file is still a valid, decodable PNG.
    const meta = await sharp(stored).metadata();
    expect(meta.format).toBe("png");
  });

  it("rejects garbage bytes declared as image/png (not a decodable image)", async () => {
    const admin = await mkUser("garbage1");
    await expect(
      storeBrandingAsset(admin.id, "logo", { type: "image/png", bytes: Buffer.from("not a real png") })
    ).rejects.toThrow(/unsupported/);
  });

  it("rejects garbage bytes declared as image/x-icon (fails the ICO magic-byte check)", async () => {
    const admin = await mkUser("garbage2");
    await expect(
      storeBrandingAsset(admin.id, "favicon", { type: "image/x-icon", bytes: Buffer.from("not an icon") })
    ).rejects.toThrow(/unsupported/);
  });

  it("accepts a real minimal ICO (valid 00 00 01 00 header)", async () => {
    const admin = await mkUser("ico3");
    const icoBytes = Buffer.from([0, 0, 1, 0, 1, 0, 16, 16, 0, 0, 1, 0, 32, 0, 0, 0, 0, 0]);
    const stored = await storeBrandingAsset(admin.id, "favicon", { type: "image/x-icon", bytes: icoBytes });
    expect(stored).toBe("favicon.ico");
    expect(fs.readFileSync(path.join(tmpDir, "favicon.ico"))).toEqual(icoBytes);
  });

  it("accepts a PNG for logo-email, lands as logo-email.png", async () => {
    const admin = await mkUser("logoemail1");
    const stored = await storeBrandingAsset(admin.id, "logo-email", { type: "image/png", bytes: FIXTURE_PNG });
    expect(stored).toBe("logo-email.png");
    expect(fs.existsSync(path.join(tmpDir, "logo-email.png"))).toBe(true);
  });

  it("rejects a WebP upload for logo-email — Outlook desktop can't render WebP", async () => {
    const admin = await mkUser("logoemail2");
    await expect(
      storeBrandingAsset(admin.id, "logo-email", { type: "image/webp", bytes: FIXTURE_WEBP })
    ).rejects.toThrow(/unsupported/);
  });

  it("rejects a JPEG upload for logo-email — the legacy serve URL is logo-email.png", async () => {
    const admin = await mkUser("logoemail3");
    await expect(
      storeBrandingAsset(admin.id, "logo-email", { type: "image/jpeg", bytes: FIXTURE_JPEG })
    ).rejects.toThrow(/unsupported/);
  });
});

describe("getBranding merged with settings color overrides", () => {
  it("applies brandPrimary from settings over theme.json/defaults", async () => {
    const admin = await mkUser("color1");
    await setSetting(admin.id, "brandPrimary", "#ff0000");

    const branding = await getBranding();

    expect(branding.colors.primary).toBe("#ff0000");
    expect(branding.colors.accent).toBe(DEFAULT_THEME.colors.accent);
  });
});

describe("setSetting brand color hex validation (defense-in-depth behind the route's zod check)", () => {
  it("rejects a non-hex value for a brand color key", async () => {
    const admin = await mkUser("badhex1");
    await expect(setSetting(admin.id, "brandPrimary", "not-a-color")).rejects.toThrow(/invalid/);
  });

  it("rejects a 3-digit shorthand hex (only 6-digit #rrggbb is accepted)", async () => {
    const admin = await mkUser("badhex2");
    await expect(setSetting(admin.id, "brandAccent", "#fff")).rejects.toThrow(/invalid/);
  });

  it("rejects a hex value missing the leading #", async () => {
    const admin = await mkUser("badhex3");
    await expect(setSetting(admin.id, "brandSurface", "ff0000")).rejects.toThrow(/invalid/);
  });

  it("does not apply hex validation to non-color setting keys", async () => {
    const admin = await mkUser("badhex4");
    const setting = await setSetting(admin.id, "sageLocationId", "LOC-1");
    expect(setting.value).toBe("LOC-1");
    await db.appSetting.deleteMany({ where: { key: "sageLocationId" } });
  });
});
