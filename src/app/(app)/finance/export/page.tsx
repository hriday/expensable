import { requireRole } from "@/lib/authz";
import { getSettings, getActiveTarget } from "@/lib/settings";
import { ExportView } from "@/components/finance/ExportView";

// Spec E Task 9: renamed from finance/sage/page.tsx — a general accounting export page, not
// Sage-specific. /finance/sage now redirects here (see that route's page.tsx).
export default async function FinanceExportPage() {
  await requireRole("FINANCE", "ADMIN");
  const settings = await getSettings();
  return (
    <div>
      <h1 className="mb-4 text-2xl font-semibold">Export</h1>
      <ExportView initialTarget={getActiveTarget(settings)} />
    </div>
  );
}
