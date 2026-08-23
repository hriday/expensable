"use client";

import { useState, type FormEvent } from "react";

export default function ForgotPasswordPage() {
  const [email, setEmail] = useState("");
  const [status, setStatus] = useState<"idle" | "loading" | "success" | "error">("idle");
  const [error, setError] = useState("");

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    setStatus("loading");
    setError("");
    const res = await fetch("/api/auth/forgot-password", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email }),
    });
    if (res.ok) {
      setStatus("success");
    } else {
      const data = await res.json().catch(() => ({}));
      setError(typeof data.error === "string" ? data.error : "something went wrong");
      setStatus("error");
    }
  }

  return (
    <main className="flex min-h-screen items-center justify-center">
      <div className="w-full max-w-sm rounded-xl bg-card p-8 shadow-lg">
        <h1 className="mb-2 text-xl font-semibold">Reset your password</h1>
        {status === "success" ? (
          <p className="text-sm text-ink-2">
            If an account exists for that email, we&apos;ve sent a link to reset your password.
          </p>
        ) : (
          <>
            <p className="mb-6 text-sm text-ink-2">Enter your email and we&apos;ll send you a reset link.</p>
            <form onSubmit={onSubmit} className="flex flex-col gap-3">
              <input
                type="email"
                required
                placeholder="you@example.com"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                className="w-full rounded-md border border-line bg-card px-3 py-2 text-sm text-ink-1"
              />
              {error && <p className="text-sm text-red-600">{error}</p>}
              <button
                type="submit"
                disabled={status === "loading"}
                className="w-full rounded-md bg-brand px-4 py-2 font-medium text-brand-foreground hover:opacity-90 disabled:opacity-50"
              >
                {status === "loading" ? "Sending…" : "Send reset link"}
              </button>
            </form>
          </>
        )}
      </div>
    </main>
  );
}
