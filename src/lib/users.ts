import { Prisma, Role, User } from "@prisma/client";
import { db } from "@/lib/db";

export type EntraProfile = { oid: string; email: string; name: string };

function isBootstrapAdmin(email: string): boolean {
  return (process.env.ADMIN_EMAILS ?? "")
    .split(",")
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean)
    .includes(email.toLowerCase());
}

export async function syncUserFromEntra(profile: EntraProfile): Promise<User> {
  const email = profile.email.toLowerCase();
  const byOid = await db.user.findUnique({ where: { entraOid: profile.oid } });
  if (byOid) {
    return db.user.update({
      where: { id: byOid.id },
      data: { email, displayName: profile.name },
    });
  }
  const byEmail = await db.user.findUnique({ where: { email } });
  if (byEmail) {
    // admin pre-provisioned this person by email; attach their identity on first login
    return db.user.update({
      where: { id: byEmail.id },
      data: { entraOid: profile.oid, displayName: profile.name },
    });
  }
  try {
    return await db.user.create({
      data: {
        entraOid: profile.oid,
        email,
        displayName: profile.name,
        role: isBootstrapAdmin(email) ? Role.ADMIN : Role.EMPLOYEE,
      },
    });
  } catch (e) {
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") {
      // Concurrent first login raced us to create the row; the other
      // request won, so return that row instead of throwing.
      const winner =
        (await db.user.findUnique({ where: { entraOid: profile.oid } })) ??
        (await db.user.findUnique({ where: { email } }));
      if (winner) return winner;
    }
    throw e;
  }
}
