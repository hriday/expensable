import { hash, verify } from "@node-rs/argon2";

// Task 5 (pluggable auth, Spec B): argon2id password hashing + policy.
// @node-rs/argon2 defaults to the argon2id variant.

export async function hashPassword(pw: string): Promise<string> {
  return hash(pw);
}

export async function verifyPassword(hash_: string, pw: string): Promise<boolean> {
  return verify(hash_, pw);
}

export function assertPasswordPolicy(pw: string): void {
  if (pw.length < 12) {
    throw new Error("password must be at least 12 characters");
  }
}
