import { requireRole } from "@/lib/authz";
import { getSettings, getExportConfigField } from "@/lib/settings";
import { SageExportSettingsCard } from "@/components/SageExportSettingsCard";

// H2 fix (Plan 23 batch 5): this page used to also render <ApprovalRules> (the auto-approve/
// escalation/dual-approve thresholds) — those three keys directly gate whether a report gets
// human review at all, so letting FINANCE self-serve them was a self-approval hole (set the
// threshold sky-high, submit your own report, it auto-approves, then export+pay it yourself
// via the FINANCE-held endpoints). They're now ADMIN-only, moved to Admin → Settings
// (src/app/(app)/admin/settings/page.tsx) — this page keeps only the Sage export settings,
// which don't touch approval/payment gating and remain FINANCE-customizable.
export default async function FinanceRulesPage() {
  await requireRole("FINANCE", "ADMIN");
  const settings = await getSettings();
  return (
    <div>
      <h1 className="mb-4 text-2xl font-semibold">Sage export settings</h1>
      <SageExportSettingsCard
        initialTaxable={getExportConfigField(settings, "sage-intacct", "taxDetailTaxable")}
        initialExempt={getExportConfigField(settings, "sage-intacct", "taxDetailExempt")}
        initialBillNoTemplate={getExportConfigField(settings, "sage-intacct", "billNoTemplate")}
      />
    </div>
  );
}
