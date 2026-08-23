"use client";

import { Suspense, useState, type FormEvent } from "react";
import { useSearchParams } from "next/navigation";

function SetPasswordForm() {
  const searchParams = useSearchParams();
  const token = searchParams.get("token") ?? "";

  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [status, setStatus] = useState<"idle" | "loading" | "success" | "error">("idle");
  const [error, setError] = useState("");

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    setStatus("loading");
    setError("");
    const body: Record<string, string> = { password };
    if (token) body.token = token;
    else body.email = email;

    const res = await fetch("/api/auth/set-password", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    if (res.ok) {
      setStatus("success");
    } else {
      const data = await res.json().catch(() => ({}));
      setError(typeof data.error === "string" ? data.error : "something went wrong");
      setStatus("error");
    }
  }

  if (status === "success") {
    return (
      <div className="w-full max-w-sm rounded-xl bg-card p-8 shadow-lg">
        <h1 className="mb-2 text-xl font-semibold">Password set</h1>
        <p className="text-sm text-ink-2">Your password has been set. You can now sign in.</p>
      </div>
    );
  }

  return (
    <div className="w-full max-w-sm rounded-xl bg-card p-8 shadow-lg">
      <h1 className="mb-2 text-xl font-semibold">Set your password</h1>
      <p className="mb-6 text-sm text-ink-2">
        {token ? "Choose a password for your account." : "Enter your admin email and choose a password."}
      </p>
      <form onSubmit={onSubmit} className="flex flex-col gap-3">
        {!token && (
          <input
            type="email"
            required
            placeholder="you@example.com"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            className="w-full rounded-md border border-line bg-card px-3 py-2 text-sm text-ink-1"
          />
        )}
        <input
          type="password"
          required
          minLength={12}
          placeholder="New password (min 12 characters)"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          className="w-full rounded-md border border-line bg-card px-3 py-2 text-sm text-ink-1"
        />
        {error && <p className="text-sm text-red-600">{error}</p>}
        <button
          type="submit"
          disabled={status === "loading"}
          className="w-full rounded-md bg-brand px-4 py-2 font-medium text-brand-foreground hover:opacity-90 disabled:opacity-50"
        >
          {status === "loading" ? "Setting password…" : "Set password"}
        </button>
      </form>
    </div>
  );
}

export default function SetPasswordPage() {
  return (
    <main className="flex min-h-screen items-center justify-center">
      <Suspense fallback={null}>
        <SetPasswordForm />
      </Suspense>
    </main>
  );
}
