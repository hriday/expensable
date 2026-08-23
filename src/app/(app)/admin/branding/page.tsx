import { requireRole } from "@/lib/authz";
import { getBranding } from "@/lib/branding";
import { BrandingAdmin } from "@/components/BrandingAdmin";

// Reads settings-backed colors via getBranding() (uncached) — must be dynamically rendered
// so a build doesn't bake one moment's branding into a static page.
export const dynamic = "force-dynamic";

export default async function AdminBrandingPage() {
  await requireRole("ADMIN");
  const branding = await getBranding();
  return (
    <div>
      <h1 className="mb-4 text-2xl font-semibold">Branding</h1>
      <BrandingAdmin initialColors={branding.colors} />
    </div>
  );
}
