import { requireRole } from "@/lib/authz";
import Link from "next/link";

export default async function AdminPage() {
  await requireRole("ADMIN");
  return (
    <div>
      <h1 className="mb-4 text-2xl font-semibold">Admin</h1>
      <nav className="flex flex-col gap-2">
        <Link href="/admin/users" className="text-brand-link hover:opacity-80">
          Users — assign roles and managers
        </Link>
        <Link href="/admin/categories" className="text-brand-link hover:opacity-80">
          Categories — manage expense categories and Sage codes
        </Link>
        <Link href="/admin/dimensions" className="text-brand-link hover:opacity-80">
          Sage dimensions — entities (LOCATION_ID) and departments (DEPT_ID)
        </Link>
        <Link href="/admin/settings" className="text-brand-link hover:opacity-80">
          Settings — QC registration
        </Link>
        <Link href="/admin/branding" className="text-brand-link hover:opacity-80">
          Branding — logo, favicon, and brand colors
        </Link>
        <Link href="/admin/email-failures" className="text-brand-link hover:opacity-80">
          Email failures
        </Link>
        <Link href="/admin/configuration" className="text-brand-link hover:opacity-80">
          Configuration — export/import config bundle and categories
        </Link>
      </nav>
    </div>
  );
}
