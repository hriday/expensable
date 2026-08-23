import { requireRole } from "@/lib/authz";
import { getSettings } from "@/lib/settings";
import { SettingsForm } from "@/components/SettingsForm";
import { ApprovalRules } from "@/components/finance/ApprovalRules";

export default async function AdminSettingsPage() {
  await requireRole("ADMIN");
  const settings = await getSettings();
  return (
    <div>
      <h1 className="mb-4 text-2xl font-semibold">Settings</h1>
      <SettingsForm initialSettings={settings} />
      {/* H2 fix (Plan 23 batch 5): moved here from Finance → Rules — these three thresholds
          directly gate whether a report gets human approval at all, so they're ADMIN-only. */}
      <div className="mt-8">
        <ApprovalRules
          initialAutoApproveThresholdCad={settings.autoApproveThresholdCad}
          initialEscalationDays={settings.escalationDays}
          initialDualApproveThresholdCad={settings.dualApproveThresholdCad}
        />
      </div>
    </div>
  );
}
