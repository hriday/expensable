import Link from "next/link";
import { Branding } from "@/lib/branding";
import { RoleString, Section, canAccess } from "@/lib/authz";
import { signOut } from "@/auth";
import { ThemeToggle } from "@/components/ThemeToggle";
import type { ThemePreference } from "@prisma/client";

const NAV: Array<{ href: string; label: string; section: Section }> = [
  { href: "/", label: "Expenses", section: "expenses" },
  { href: "/me", label: "My spend", section: "myspend" },
  { href: "/reports", label: "Reports", section: "reports" },
  { href: "/approvals", label: "Approvals", section: "approvals" },
  { href: "/finance", label: "Finance", section: "finance" },
  { href: "/audit", label: "Audit", section: "audit" },
  { href: "/admin", label: "Admin", section: "admin" },
];

export function AppShell(props: {
  branding: Branding;
  role: RoleString;
  hasDirectReports: boolean;
  userName: string;
  themePreference: ThemePreference;
  children: React.ReactNode;
}) {
  const items = NAV.filter(
    (n) =>
      canAccess(props.role, n.section) &&
      (n.section !== "approvals" || props.hasDirectReports || canAccess(props.role, "finance"))
  );
  return (
    <div className="min-h-screen">
      <header className="flex items-center gap-6 border-b border-line bg-card px-6 py-3">
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src="/branding-assets/logo" alt={props.branding.productName} className="h-7" />
        <nav className="flex gap-4">
          {items.map((n) => (
            <Link key={n.href} href={n.href} className="text-sm font-medium text-ink-2 hover:text-brand">
              {n.label}
            </Link>
          ))}
        </nav>
        <div className="ml-auto flex items-center gap-3 text-sm text-ink-2">
          <ThemeToggle initial={props.themePreference} />
          <Link href="/profile" className="hover:text-brand">
            {props.userName}
          </Link>
          <form
            action={async () => {
              "use server";
              await signOut({ redirectTo: "/login" });
            }}
          >
            <button className="text-ink-3 hover:text-ink-2">Sign out</button>
          </form>
        </div>
      </header>
      <main className="mx-auto max-w-6xl p-6">{props.children}</main>
      <footer className="p-4 text-center text-xs text-ink-3">{props.branding.footerText}</footer>
    </div>
  );
}
