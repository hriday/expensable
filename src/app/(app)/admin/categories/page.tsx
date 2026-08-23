import { requireRole } from "@/lib/authz";
import { db } from "@/lib/db";
import { CategoryAdmin } from "@/components/CategoryAdmin";

export default async function AdminCategoriesPage() {
  await requireRole("FINANCE", "ADMIN");
  const categories = await db.category.findMany({
    orderBy: { name: "asc" },
    select: { id: true, name: true, description: true, sageCode: true, active: true },
  });
  return (
    <div>
      <h1 className="mb-4 text-2xl font-semibold">Categories</h1>
      <CategoryAdmin initialCategories={categories} />
    </div>
  );
}
