import { requireRole } from "@/lib/authz";
import { db } from "@/lib/db";
import { listDepartments } from "@/lib/dimensions";
import { UserAdminTable } from "@/components/UserAdminTable";

export default async function AdminUsersPage() {
  await requireRole("ADMIN");
  const [users, departments] = await Promise.all([
    db.user.findMany({
      orderBy: { displayName: "asc" },
      select: {
        id: true,
        displayName: true,
        email: true,
        role: true,
        managerId: true,
        departmentId: true,
        entraOid: true,
        phoneVerifiedAt: true,
        disabled: true,
        alternateEmails: { select: { id: true, email: true, verifiedAt: true }, orderBy: { createdAt: "asc" } },
      },
    }),
    listDepartments(),
  ]);
  return (
    <div>
      <h1 className="mb-4 text-2xl font-semibold">Users</h1>
      <UserAdminTable
        initialUsers={users.map((u) => ({
          ...u,
          phoneVerifiedAt: u.phoneVerifiedAt?.toISOString() ?? null,
          alternateEmails: u.alternateEmails.map((e) => ({ ...e, verifiedAt: e.verifiedAt?.toISOString() ?? null })),
        }))}
        departments={departments.map((d) => ({ id: d.id, name: d.name }))}
      />
    </div>
  );
}
