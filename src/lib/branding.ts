import { z } from "zod";
import fs from "node:fs";
import path from "node:path";
import { cache } from "react";
import { getSettings } from "@/lib/settings";

const hexColor = z.string().regex(/^#[0-9a-fA-F]{6}$/, "must be a #rrggbb hex color");

const DEFAULT_COLORS = {
  primary: "#1e4d8c",
  primaryForeground: "#ffffff",
  accent: "#d97706",
  surface: "#f6f7f9",
};

const colorsSchema = z
  .object({
    primary: hexColor.optional(),
    primaryForeground: hexColor.optional(),
    accent: hexColor.optional(),
    surface: hexColor.optional(),
  })
  .optional()
  .transform(colors => ({
    primary: colors?.primary ?? DEFAULT_COLORS.primary,
    primaryForeground: colors?.primaryForeground ?? DEFAULT_COLORS.primaryForeground,
    accent: colors?.accent ?? DEFAULT_COLORS.accent,
    surface: colors?.surface ?? DEFAULT_COLORS.surface,
  }));

const themeSchema = z.object({
  productName: z.string().min(1),
  legalName: z.string().min(1),
  footerText: z.string().optional(),
  colors: colorsSchema,
});

export type Branding = z.infer<typeof themeSchema> & { footerText: string };

export const DEFAULT_THEME: Branding = {
  productName: "Expenses",
  legalName: "Your Company",
  footerText: "© Your Company",
  colors: { primary: "#1e4d8c", primaryForeground: "#ffffff", accent: "#d97706", surface: "#f6f7f9" },
};

export function parseTheme(raw: unknown): Branding {
  const t = themeSchema.parse(raw);
  return { ...t, footerText: t.footerText ?? `© ${t.legalName}` };
}

export function brandingDir(): string {
  return path.resolve(process.env.BRANDING_DIR ?? "./branding");
}

// Internal helper for loading theme without caching (used in tests and error diagnostics)
export function loadThemeFromDir(dir: string): Branding {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(dir, "theme.json"), "utf8"));
    return parseTheme(raw);
  } catch (err) {
    console.error("[branding] failed to load theme.json from", dir, "- using defaults:", err);
    return DEFAULT_THEME;
  }
}

/**
 * Resolves the effective branding for the current request: theme.json (or defaults) from
 * BRANDING_DIR, then admin-set brand colors from AppSettings layered on top wherever a
 * color override is non-null. Async (colors can change at any time via the admin Branding
 * page) — every call site must await this and the page/layout that renders it must be
 * dynamically rendered so a build doesn't bake one moment's branding into a static page.
 *
 * Wrapped in React's `cache()` so the several call sites that all render per request (root
 * layout's generateMetadata + body, the (app) layout, the page itself) share one
 * getSettings() DB read instead of issuing 3-4 redundant ones. This is a per-request memo,
 * not a long-lived cache — a fresh request gets a fresh call. Outside a React request
 * context (background jobs, SMS/email intake, tests) `cache()` just calls straight through
 * with no memoization, which is exactly what those call sites want.
 *
 * Settings are best-effort: if the DB is unreachable, this falls back to theme.json/defaults
 * (logged, mirroring loadThemeFromDir's own fallback) rather than failing branding-dependent
 * rendering entirely.
 */
export const getBranding = cache(async (): Promise<Branding> => {
  const theme = loadThemeFromDir(brandingDir());

  let settings: Awaited<ReturnType<typeof getSettings>> | null = null;
  try {
    settings = await getSettings();
  } catch (err) {
    console.error("[branding] failed to load settings color overrides - using theme.json/defaults:", err);
    return theme;
  }

  const colors = { ...theme.colors };
  if (settings.brandPrimary) colors.primary = settings.brandPrimary;
  if (settings.brandPrimaryForeground) colors.primaryForeground = settings.brandPrimaryForeground;
  if (settings.brandAccent) colors.accent = settings.brandAccent;
  if (settings.brandSurface) colors.surface = settings.brandSurface;
  return { ...theme, colors };
});

export function brandCssVariables(b: Branding): string {
  return [
    `--brand-primary: ${b.colors.primary};`,
    `--brand-primary-foreground: ${b.colors.primaryForeground};`,
    `--brand-accent: ${b.colors.accent};`,
    `--brand-surface: ${b.colors.surface};`,
  ].join(" ");
}
