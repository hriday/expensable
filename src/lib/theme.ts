import { cache } from "react";
import { auth } from "@/auth";
import { db } from "@/lib/db";

export type ThemePreferenceString = "SYSTEM" | "LIGHT" | "DARK";

/**
 * Resolves the session user's stored theme preference for the current request.
 * SYSTEM (the default) when there's no session at all — the login page renders under the
 * root layout with no session, so it gets SYSTEM/no data-theme attribute and the OS media
 * query governs.
 *
 * Wrapped in React's `cache()` so the two call sites that both render per authenticated
 * request (the root layout's data-theme attribute and the (app) layout's ThemeToggle initial
 * value) share one db.user read instead of issuing two redundant ones — same pattern as
 * getBranding() in src/lib/branding.ts. Per-request memo, not a long-lived cache.
 */
export const getSessionThemePreference = cache(async (): Promise<ThemePreferenceString> => {
  const session = await auth();
  if (!session?.user?.id) return "SYSTEM";

  const user = await db.user.findUnique({
    where: { id: session.user.id },
    select: { themePreference: true },
  });
  return user?.themePreference ?? "SYSTEM";
});
