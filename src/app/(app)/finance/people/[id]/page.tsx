import { notFound } from "next/navigation";
import { requireRole } from "@/lib/authz";
import { getPersonOverview } from "@/lib/person";
import { parseFinanceFilters } from "@/lib/finance-query";
import { PersonView } from "@/components/finance/PersonView";

export default async function PersonPage({ params }: { params: Promise<{ id: string }> }) {
  await requireRole("FINANCE", "ADMIN");
  const { id } = await params;

  // No range in the query string on first load - parseFinanceFilters supplies the same
  // year-to-date default every finance route falls back to (computed server-side, per
  // request, from `new Date()`), so the initial render already matches what the API would
  // return for an omitted range.
  const defaultFilters = parseFinanceFilters(new URLSearchParams());
  if (!defaultFilters.ok) throw new Error(defaultFilters.error); // unreachable: an empty query string never fails validation

  const overview = await getPersonOverview(id, defaultFilters.filters);
  if (!overview) notFound();

  return (
    <PersonView
      personId={id}
      initialOverview={overview}
      initialRange={{ from: defaultFilters.filters.from!, to: defaultFilters.filters.to! }}
    />
  );
}
