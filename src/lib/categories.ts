import { Category, Prisma } from "@prisma/client";
import { db } from "@/lib/db";

export async function createCategory(
  actorId: string,
  data: { name: string; description: string; sageCode?: string }
): Promise<Category> {
  const existing = await db.category.findUnique({ where: { name: data.name } });
  if (existing) throw new Error("a category with that name already exists");
  return db.$transaction(async (tx) => {
    const category = await tx.category.create({
      data: { name: data.name, description: data.description, sageCode: data.sageCode ?? null },
    });
    await tx.auditLog.create({
      data: { actorId, action: "category.create", targetType: "Category", targetId: category.id, detail: data },
    });
    return category;
  });
}

export type CategoryPatch = {
  name?: string;
  description?: string;
  sageCode?: string | null;
  active?: boolean;
};

// No delete — receipts reference categories, so retiring one is a deactivate
// (active: false) via this same update, not a delete.
export async function updateCategory(actorId: string, id: string, patch: CategoryPatch): Promise<Category> {
  const existing = await db.category.findUnique({ where: { id } });
  if (!existing) throw new Error("category not found");
  if (patch.name !== undefined && patch.name !== existing.name) {
    const dup = await db.category.findUnique({ where: { name: patch.name } });
    if (dup) throw new Error("a category with that name already exists");
  }
  const data: Prisma.CategoryUpdateInput = {};
  if (patch.name !== undefined) data.name = patch.name;
  if (patch.description !== undefined) data.description = patch.description;
  if (patch.sageCode !== undefined) data.sageCode = patch.sageCode;
  if (patch.active !== undefined) data.active = patch.active;
  const [updated] = await db.$transaction([
    db.category.update({ where: { id }, data }),
    db.auditLog.create({
      data: { actorId, action: "category.update", targetType: "Category", targetId: id, detail: patch },
    }),
  ]);
  return updated;
}
