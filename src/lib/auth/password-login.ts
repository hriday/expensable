import { db } from "@/lib/db";
import { checkRateLimit, isRateLimited } from "@/lib/rate-limit";
import { verifyPassword } from "@/lib/auth/passwords";

const PWLOGIN_LIMIT = 10;
const PWLOGIN_WINDOW_SECONDS = 900;

// Task 7 (pluggable auth, Spec B): the real authorize() logic for the "password" Credentials
// provider. Lives in its own module (rather than inline in src/auth.config.ts) so that file
// — imported by the Edge middleware — never gets a top-level Prisma/db import; see
// buildProviders' doc comment in src/auth.config.ts for how the real behavior gets wired in
// without ever importing this module (or @/lib/db) from that edge-safe file.
//
// Rate limit is keyed on the (lowercased) email rather than IP: 10 attempts per 15 minutes
// (900s) per account, fail-open on a Redis outage per checkRateLimit/isRateLimited's own
// contract — an account-level lockout, not a general brute-force-across-accounts defense.
//
// Only FAILED attempts (unknown email, no passwordHash, wrong password) increment the
// counter — a legitimate user signing in repeatedly with the correct password must never
// lock themselves out. A read-only isRateLimited check up front still blocks EVERY attempt,
// including a correct password, once the account is already locked out, without itself
// bumping the counter (which would otherwise keep re-extending the lockout window forever).
export async function authorizePassword(email: string, password: string): Promise<{ id: string; email: string } | null> {
  const normalizedEmail = email.toLowerCase();
  const rlKey = `pwlogin:${normalizedEmail}`;

  if (await isRateLimited(rlKey, PWLOGIN_LIMIT)) return null; // already locked out

  const user = await db.user.findUnique({
    where: { email: normalizedEmail },
    select: { id: true, email: true, passwordHash: true },
  });
  if (!user || !user.passwordHash) {
    await checkRateLimit(rlKey, PWLOGIN_LIMIT, PWLOGIN_WINDOW_SECONDS); // count the failure
    return null;
  }

  if (!(await verifyPassword(user.passwordHash, password))) {
    await checkRateLimit(rlKey, PWLOGIN_LIMIT, PWLOGIN_WINDOW_SECONDS); // count the failure
    return null;
  }

  // Success: do NOT increment the failure counter. Link the "password" AuthIdentity (subject
  // = userId, per the model's convention — see prisma/schema.prisma's AuthIdentity comment);
  // idempotent via upsert so subsequent logins are a no-op here.
  await db.authIdentity.upsert({
    where: { provider_subject: { provider: "password", subject: user.id } },
    create: { userId: user.id, provider: "password", subject: user.id },
    update: {},
  });

  return { id: user.id, email: user.email };
}
