import { db } from "@/lib/db";
import { checkRateLimit } from "@/lib/rate-limit";
import { verifyPassword } from "@/lib/auth/passwords";

// Task 7 (pluggable auth, Spec B): the real authorize() logic for the "password" Credentials
// provider. Lives in its own module (rather than inline in src/auth.config.ts) so that file
// — imported by the Edge middleware — never gets a top-level Prisma/db import; the provider
// pulls this in with a dynamic import() inside authorize(), which only ever runs in the Node
// runtime during a sign-in POST.
//
// Rate limit is keyed on the (lowercased) email rather than IP: 10 attempts per 15 minutes
// (900s) per account, fail-open on a Redis outage per checkRateLimit's own contract — an
// account-level lockout, not a general brute-force-across-accounts defense.
export async function authorizePassword(email: string, password: string): Promise<{ id: string; email: string } | null> {
  const normalizedEmail = email.toLowerCase();

  const rl = await checkRateLimit(`pwlogin:${normalizedEmail}`, 10, 900);
  if (!rl.allowed) return null;

  const user = await db.user.findUnique({
    where: { email: normalizedEmail },
    select: { id: true, email: true, passwordHash: true },
  });
  if (!user || !user.passwordHash) return null;

  if (!(await verifyPassword(user.passwordHash, password))) return null;

  // First successful password login: link the "password" AuthIdentity (subject = userId,
  // per the model's convention — see prisma/schema.prisma's AuthIdentity comment). Idempotent
  // via upsert so subsequent logins are a no-op here.
  await db.authIdentity.upsert({
    where: { provider_subject: { provider: "password", subject: user.id } },
    create: { userId: user.id, provider: "password", subject: user.id },
    update: {},
  });

  return { id: user.id, email: user.email };
}
