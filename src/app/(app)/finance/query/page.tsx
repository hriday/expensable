import { requireRole } from "@/lib/authz";
import { db } from "@/lib/db";
import { listTripsForFinance } from "@/lib/trips";
import { listEntities, listDepartments } from "@/lib/dimensions";
import { QueryScreen } from "@/components/finance/QueryScreen";

export default async function FinanceQueryPage() {
  await requireRole("FINANCE", "ADMIN");

  const [people, trips, categories, jurisdictionRows, entities, departments] = await Promise.all([
    db.user.findMany({ orderBy: { displayName: "asc" }, select: { id: true, displayName: true } }),
    listTripsForFinance(),
    db.category.findMany({ orderBy: { name: "asc" }, select: { id: true, name: true } }),
    // Distinct jurisdictions actually present on receipts, rather than a hardcoded province/
    // country list — reflects real data and needs no maintenance as new jurisdictions appear.
    db.receipt.findMany({
      where: { jurisdiction: { not: null } },
      distinct: ["jurisdiction"],
      select: { jurisdiction: true },
      orderBy: { jurisdiction: "asc" },
    }),
    // Full lists (not just active) — historical receipts/owners may carry a since-retired
    // entity or department, and the filter needs to be able to select them too.
    listEntities(),
    listDepartments(),
  ]);

  const jurisdictions = jurisdictionRows.map((r) => r.jurisdiction as string);

  return (
    <div>
      <h1 className="mb-4 text-2xl font-semibold">Query receipts</h1>
      <QueryScreen
        people={people}
        // Plan 22: trips are personal now, so this cross-person finance screen shows each
        // trip's owner-tagged label (e.g. "2026 hriday : scale") rather than the bare name —
        // listTripsForFinance is the one legitimately cross-person trip surface.
        trips={trips}
        categories={categories}
        jurisdictions={jurisdictions}
        entities={entities.map((e) => ({ id: e.id, name: e.name }))}
        departments={departments.map((d) => ({ id: d.id, name: d.name }))}
      />
    </div>
  );
}
