import { requireRole } from "@/lib/authz";
import { SageExport } from "@/components/finance/SageExport";

export default async function FinanceSagePage() {
  await requireRole("FINANCE", "ADMIN");
  return (
    <div>
      <h1 className="mb-4 text-2xl font-semibold">Sage export</h1>
      <SageExport />
    </div>
  );
}
