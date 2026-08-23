import { requireRole } from "@/lib/authz";
import { Archives } from "@/components/finance/Archives";

export default async function FinanceArchivesPage() {
  await requireRole("FINANCE", "ADMIN");
  return (
    <div>
      <h1 className="mb-4 text-2xl font-semibold">Yearly archives</h1>
      <Archives />
    </div>
  );
}
