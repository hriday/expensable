import { requireRole } from "@/lib/authz";
import { getAuditYear, getAuditYearOptions } from "@/lib/audit-view";
import { AuditYear } from "@/components/audit/AuditYear";

export default async function AuditPage() {
  await requireRole("AUDITOR", "FINANCE", "ADMIN");

  const currentYear = new Date().getUTCFullYear();
  const [years, data] = await Promise.all([getAuditYearOptions(), getAuditYear(currentYear)]);
  // getAuditYearOptions always includes the current year (see its doc comment), but guard
  // anyway so the initial picker selection is never a year with no option.
  const initialYear = years.includes(currentYear) ? currentYear : years[0];

  return (
    <div>
      <h1 className="mb-4 text-2xl font-semibold text-ink-1">Audit</h1>
      <p className="mb-6 text-sm text-ink-3">
        Read-only history of decided expense reports (approved or rejected), by calendar year.
      </p>
      <AuditYear years={years} initialYear={initialYear} initialData={data} />
    </div>
  );
}
