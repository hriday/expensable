import type { Metadata } from "next";
import "./globals.css";
import { getBranding, brandCssVariables } from "@/lib/branding";
import { getSessionThemePreference } from "@/lib/theme";

// Branding is now read from settings (DB) as well as BRANDING_DIR and is uncached — every
// page under this root layout renders branding, so the whole tree must be dynamically
// rendered or a build would bake the build machine's branding into a static page.
export const dynamic = "force-dynamic";

export async function generateMetadata(): Promise<Metadata> {
  const b = await getBranding();
  return { title: b.productName, icons: { icon: "/branding-assets/favicon" } };
}

// The <html> tag carries the right data-theme attribute on first paint (no flash of
// unstyled/wrong theme). The login page renders under this same root layout with no
// session — getSessionThemePreference() returns SYSTEM there, so no attribute is set and
// the OS media query governs. getSessionThemePreference() is React-cache()d, so this shares
// its single db.user read with the (app) layout's call to the same helper.
function dataThemeAttr(preference: "SYSTEM" | "LIGHT" | "DARK"): "dark" | "light" | undefined {
  if (preference === "DARK") return "dark";
  if (preference === "LIGHT") return "light";
  return undefined;
}

export default async function RootLayout({ children }: { children: React.ReactNode }) {
  const b = await getBranding();
  const preference = await getSessionThemePreference();
  return (
    <html lang="en" data-theme={dataThemeAttr(preference)}>
      <head>
        <style>{`:root { ${brandCssVariables(b)} }`}</style>
      </head>
      <body className="bg-brand-surface min-h-screen antialiased">{children}</body>
    </html>
  );
}
