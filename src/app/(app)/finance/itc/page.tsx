import { requireRole } from "@/lib/authz";
import { getSettings } from "@/lib/settings";
import { ItcReport } from "@/components/finance/ItcReport";

export default async function FinanceItcPage() {
  await requireRole("FINANCE", "ADMIN");
  const settings = await getSettings();
  const qcRegistered = settings.qcRegistered === "true";

  return (
    <div>
      <h1 className="mb-4 text-2xl font-semibold">ITC report</h1>
      <ItcReport qcRegistered={qcRegistered} />
    </div>
  );
}
