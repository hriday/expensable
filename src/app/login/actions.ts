"use server";

import { AuthError } from "next-auth";
import { redirect } from "next/navigation";
import { signIn } from "@/auth";
import { configuredProviders } from "@/auth.config";

// Defined as stable top-level Server Actions (not inline closures in JSX).
// Inline "use server" functions declared directly inside <form action={...}>
// get a fresh action id on every Fast Refresh in dev, which can desync the
// dev server's action registry when a page defines more than one of them.
// Extracting them here keeps the action id stable across recompiles.
//
// signIn() redirects on success by throwing a NEXT_REDIRECT error, which
// Next.js's action runtime specifically handles — it must NOT be caught here.

// Renders one form per configured OAuth provider on /login, each posting to
// THIS single action with a hidden "provider" field carrying the provider id.
// A hidden form field is client-controllable input, so the id is NEVER passed
// straight through to signIn() — it's validated against configuredProviders()
// (the same env-driven allowlist the login page used to render the buttons)
// first. Anything not in that allowlist (including "password" and
// "dev-bypass", which have their own dedicated actions/flows) is rejected.
export async function signInWithProvider(formData: FormData) {
  const id = String(formData.get("provider") ?? "");
  const allowed = configuredProviders().some((p) => p.kind === "oauth" && p.id === id);
  if (!allowed) {
    throw new Error(`Unknown or disabled sign-in provider: ${id}`);
  }
  await signIn(id, { redirectTo: "/" });
}

export async function signInWithPassword(formData: FormData) {
  const email = String(formData.get("email") ?? "");
  const password = String(formData.get("password") ?? "");
  try {
    await signIn("password", { email, password, redirectTo: "/" });
  } catch (err) {
    // signIn() redirects on success by throwing a NEXT_REDIRECT error, which
    // Next.js's action runtime specifically handles — that must propagate
    // uncaught. Only a genuine auth failure (CredentialsSignin, or AuthError
    // more broadly) is caught here and turned into a redirect back to the
    // login page with an error the page can surface.
    if (err instanceof AuthError) {
      redirect("/login?error=CredentialsSignin");
    }
    throw err;
  }
}

export async function signInWithDevBypass(formData: FormData) {
  const email = String(formData.get("email") ?? "");
  await signIn("dev-bypass", { email, redirectTo: "/" });
}
