import { Prisma, Role, User } from "@prisma/client";
import { db } from "@/lib/db";
import { isBootstrapAdmin } from "@/lib/auth/access-gate";

export async function resolveOrProvisionUser(input: { email: string; emailVerified: boolean; provider: string; subject: string; name: string }): Promise<User> {
  // Defense-in-depth: all safety otherwise rests on the signIn gate (isOAuthSignInAllowed)
  // running BEFORE this function. Guard here too so a future caller that forgets the gate
  // can never create/link an account for an unverified email.
  if (input.emailVerified !== true) throw new Error("resolveOrProvisionUser requires a verified email");
  const email = input.email.trim().toLowerCase();
  // 1) known identity
  const ident = await db.authIdentity.findUnique({ where: { provider_subject: { provider: input.provider, subject: input.subject } }, include: { user: true } });
  if (ident) {
    if (ident.user.email !== email || ident.user.displayName !== input.name)
      return db.user.update({ where: { id: ident.userId }, data: { email, displayName: input.name } });
    return ident.user;
  }
  // 2) known user by email → link
  const byEmail = await db.user.findUnique({ where: { email } });
  if (byEmail) {
    await db.authIdentity.create({ data: { userId: byEmail.id, provider: input.provider, subject: input.subject } });
    return db.user.update({ where: { id: byEmail.id }, data: { displayName: input.name } });
  }
  // 3) provision (the access gate already guaranteed domain-allow + verified)
  try {
    return await db.user.create({
      data: {
        email, displayName: input.name,
        role: isBootstrapAdmin(email) ? Role.ADMIN : Role.EMPLOYEE,
        identities: { create: { provider: input.provider, subject: input.subject } },
      },
    });
  } catch (e) {
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") {
      const winner = await db.user.findUnique({ where: { email } });
      if (winner) { await db.authIdentity.upsert({ where: { provider_subject: { provider: input.provider, subject: input.subject } }, create: { userId: winner.id, provider: input.provider, subject: input.subject }, update: {} }); return winner; }
    }
    throw e;
  }
}
