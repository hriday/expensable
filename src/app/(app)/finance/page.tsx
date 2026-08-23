import { requireRole } from "@/lib/authz";
import { FinanceDashboard } from "@/components/finance/FinanceDashboard";

export default async function FinancePage() {
  await requireRole("FINANCE", "ADMIN");
  return (
    <div>
      <h1 className="mb-4 text-2xl font-semibold">Finance</h1>
      <FinanceDashboard />
    </div>
  );
}
