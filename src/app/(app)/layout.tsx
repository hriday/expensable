import { getBranding } from "@/lib/branding";
import { requireUser } from "@/lib/authz";
import { db } from "@/lib/db";
import { AppShell } from "@/components/AppShell";
import { getSessionThemePreference } from "@/lib/theme";

export default async function AppLayout({ children }: { children: React.ReactNode }) {
  const user = await requireUser();
  const hasDirectReports = (await db.user.count({ where: { managerId: user.id } })) > 0;
  const branding = await getBranding();
  const themePreference = await getSessionThemePreference();
  return (
    <AppShell
      branding={branding}
      role={user.role}
      hasDirectReports={hasDirectReports}
      userName={user.name ?? user.email ?? ""}
      themePreference={themePreference}
    >
      {children}
    </AppShell>
  );
}
