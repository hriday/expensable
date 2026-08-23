import { requireUser } from "@/lib/authz";
import { MySpend } from "@/components/me/MySpend";

export default async function MySpendPage() {
  // Every signed-in user, any role - requireUser (not requireRole) matches the "myspend"
  // section's role list in authz.ts (all four roles), and this page's data is always
  // self-scoped via GET /api/me/summary (personId comes from the session there, never a
  // param this page could pass).
  await requireUser();
  return (
    <div>
      <h1 className="mb-4 text-2xl font-semibold">My spend</h1>
      <MySpend />
    </div>
  );
}
