import { requireRole } from "@/lib/authz";
import { FinanceBanking } from "@/components/finance/FinanceBanking";

export default async function FinanceBankingPage() {
  await requireRole("FINANCE", "ADMIN");
  return (
    <div>
      <h1 className="mb-4 text-2xl font-semibold">Banking</h1>
      <FinanceBanking />
    </div>
  );
}
