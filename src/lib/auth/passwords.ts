import { hash, verify } from "@node-rs/argon2";

// Task 5 (pluggable auth, Spec B): argon2id password hashing + policy.
// @node-rs/argon2 defaults to the argon2id variant.

export async function hashPassword(pw: string): Promise<string> {
  return hash(pw);
}

export async function verifyPassword(hash_: string, pw: string): Promise<boolean> {
  try {
    return await verify(hash_, pw);
  } catch {
    // A malformed/unparseable stored hash (corrupted DB value, non-argon2
    // string, etc.) means "does not match" — never let it crash the caller.
    return false;
  }
}

export function assertPasswordPolicy(pw: string): void {
  if (pw.length < 12) {
    throw new Error("password must be at least 12 characters");
  }
}
