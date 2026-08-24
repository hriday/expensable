import { requireRole } from "@/lib/authz";
import { getSettings } from "@/lib/settings";
import { exportSettingsCardProps } from "@/lib/export/settings-card-props";
import { ExportSettingsCard } from "@/components/finance/ExportSettingsCard";

// H2 fix (Plan 23 batch 5): this page used to also render <ApprovalRules> (the auto-approve/
// escalation/dual-approve thresholds) — those three keys directly gate whether a report gets
// human review at all, so letting FINANCE self-serve them was a self-approval hole. They're
// now ADMIN-only, moved to Admin → Settings. This page keeps only the export settings, which
// don't touch approval/payment gating and remain FINANCE-customizable.
//
// Spec E Task 10: the export settings are now the single, configSchema-driven
// <ExportSettingsCard> for whichever accounting target is active (Sage Intacct, a generic-CSV
// target, etc.) — replacing the old Sage-only hand-coded card.
export default async function FinanceRulesPage() {
  await requireRole("FINANCE", "ADMIN");
  const settings = await getSettings();
  return (
    <div>
      <h1 className="mb-4 text-2xl font-semibold">Export settings</h1>
      <ExportSettingsCard {...exportSettingsCardProps(settings)} />
    </div>
  );
}
