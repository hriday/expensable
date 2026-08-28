import { requireRole } from "@/lib/authz";
import { getSettings, getActiveTarget } from "@/lib/settings";
import { ExportView } from "@/components/finance/ExportView";
import { quickbooksPanelProps, xeroPanelProps, sagePanelProps, netsuitePanelProps } from "@/lib/export/settings-card-props";

// Spec E Task 9: renamed from finance/sage/page.tsx — a general accounting export page, not
// Sage-specific. /finance/sage now redirects here (see that route's page.tsx).
export default async function FinanceExportPage() {
  await requireRole("FINANCE", "ADMIN");
  const settings = await getSettings();
  // Live-connector panels (Tasks 10 + 8): resolved server-side (connection-store hits the db)
  // and handed down as plain props — ExportView/LiveExportPanel stay db-free. Both are built
  // unconditionally (deliberately independent of the active target — see each builder's own
  // comment) so switching the target dropdown client-side never needs a second round-trip.
  const qbo = await quickbooksPanelProps(settings);
  const xero = await xeroPanelProps(settings);
  const sagePanel = await sagePanelProps(settings);
  const netsuitePanel = await netsuitePanelProps(settings);
  return (
    <div>
      <h1 className="mb-4 text-2xl font-semibold">Export</h1>
      <ExportView initialTarget={getActiveTarget(settings)} qbo={qbo} xero={xero} sagePanel={sagePanel} netsuitePanel={netsuitePanel} />
    </div>
  );
}
