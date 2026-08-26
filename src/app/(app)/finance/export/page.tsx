import { requireRole } from "@/lib/authz";
import { getSettings, getActiveTarget } from "@/lib/settings";
import { ExportView } from "@/components/finance/ExportView";
import { quickbooksPanelProps } from "@/lib/export/settings-card-props";

// Spec E Task 9: renamed from finance/sage/page.tsx — a general accounting export page, not
// Sage-specific. /finance/sage now redirects here (see that route's page.tsx).
export default async function FinanceExportPage() {
  await requireRole("FINANCE", "ADMIN");
  const settings = await getSettings();
  // QuickBooks live-connector (Task 10): resolved server-side (connection-store hits the db)
  // and handed down as a plain prop — ExportView/QuickBooksPanel stay db-free.
  const qbo = await quickbooksPanelProps(settings);
  return (
    <div>
      <h1 className="mb-4 text-2xl font-semibold">Export</h1>
      <ExportView initialTarget={getActiveTarget(settings)} qbo={qbo} />
    </div>
  );
}
