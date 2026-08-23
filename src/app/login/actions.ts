"use server";

import { signIn } from "@/auth";

// Defined as stable top-level Server Actions (not inline closures in JSX).
// Inline "use server" functions declared directly inside <form action={...}>
// get a fresh action id on every Fast Refresh in dev, which can desync the
// dev server's action registry when a page defines more than one of them.
// Extracting them here keeps the action id stable across recompiles.
//
// signIn() redirects on success by throwing a NEXT_REDIRECT error, which
// Next.js's action runtime specifically handles — it must NOT be caught here.

export async function signInWithMicrosoft() {
  await signIn("microsoft-entra-id", { redirectTo: "/" });
}

export async function signInWithDevBypass(formData: FormData) {
  const email = String(formData.get("email") ?? "");
  await signIn("dev-bypass", { email, redirectTo: "/" });
}
