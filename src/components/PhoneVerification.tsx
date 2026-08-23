"use client";
import { useState } from "react";

type Step = "enter" | "code" | "verified";

export function PhoneVerification(props: { initialPhone: string | null; initialVerifiedAt: string | null }) {
  const startsVerified = props.initialPhone !== null && props.initialVerifiedAt !== null;
  const [step, setStep] = useState<Step>(startsVerified ? "verified" : "enter");
  const [phone, setPhone] = useState("");
  const [code, setCode] = useState("");
  const [verifiedPhone, setVerifiedPhone] = useState(props.initialPhone);
  const [verifiedAt, setVerifiedAt] = useState(props.initialVerifiedAt);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function startVerification(e: React.FormEvent) {
    e.preventDefault();
    setSubmitting(true);
    setError(null);
    try {
      const res = await fetch("/api/profile/phone", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ phone }),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => null);
        setError(data?.error ?? "could not start verification");
        return;
      }
      setCode("");
      setStep("code");
    } catch {
      setError("could not start verification — check your connection");
    } finally {
      setSubmitting(false);
    }
  }

  async function confirmCode(e: React.FormEvent) {
    e.preventDefault();
    setSubmitting(true);
    setError(null);
    try {
      const res = await fetch("/api/profile/phone", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || data === null) {
        setError(data?.error ?? "could not confirm code");
        return;
      }
      setVerifiedPhone(data.user.phone);
      setVerifiedAt(data.user.phoneVerifiedAt);
      setStep("verified");
    } catch {
      setError("could not confirm code — check your connection");
    } finally {
      setSubmitting(false);
    }
  }

  function useAnotherNumber() {
    setStep("enter");
    setPhone("");
    setCode("");
    setError(null);
  }

  return (
    <section className="rounded-xl bg-card p-4 shadow-sm">
      <h2 className="text-sm font-semibold text-ink-1">Phone number</h2>
      <p className="mt-1 text-sm text-ink-2">
        Verify your phone number so you can text receipts to the company number.
      </p>

      {error && <p className="mt-3 rounded bg-red-50 p-2 text-sm text-red-700">{error}</p>}

      {step === "enter" && (
        <form onSubmit={startVerification} className="mt-3 flex flex-wrap items-end gap-3">
          <label className="block text-sm text-ink-2">
            Phone number
            <input
              type="tel"
              className="mt-1 w-full rounded border border-line bg-card p-2 text-sm text-ink-1"
              value={phone}
              onChange={(e) => setPhone(e.target.value)}
              placeholder="(555) 555-1234"
              required
            />
          </label>
          <button
            type="submit"
            disabled={submitting || phone.trim() === ""}
            className="rounded bg-brand px-4 py-2 text-sm font-medium text-brand-foreground hover:opacity-90 disabled:opacity-50"
          >
            {submitting ? "Sending…" : "Send code"}
          </button>
        </form>
      )}

      {step === "code" && (
        <form onSubmit={confirmCode} className="mt-3 flex flex-wrap items-end gap-3">
          <label className="block text-sm text-ink-2">
            Enter the 6-digit code we sent
            <input
              type="text"
              inputMode="numeric"
              autoComplete="one-time-code"
              className="mt-1 w-full rounded border border-line bg-card p-2 text-sm text-ink-1"
              value={code}
              onChange={(e) => setCode(e.target.value)}
              placeholder="123456"
              required
            />
          </label>
          <button
            type="submit"
            disabled={submitting || code.trim() === ""}
            className="rounded bg-brand px-4 py-2 text-sm font-medium text-brand-foreground hover:opacity-90 disabled:opacity-50"
          >
            {submitting ? "Verifying…" : "Verify"}
          </button>
          <button
            type="button"
            onClick={useAnotherNumber}
            className="text-sm font-medium text-ink-3 hover:text-ink-2"
          >
            Use a different number
          </button>
        </form>
      )}

      {step === "verified" && (
        <div className="mt-3">
          <p className="text-sm text-ink-1">
            <span className="font-medium">{verifiedPhone}</span> is verified
            {verifiedAt && (
              <span className="text-ink-3"> since {new Date(verifiedAt).toLocaleDateString()}</span>
            )}
            .
          </p>
          <button
            type="button"
            onClick={useAnotherNumber}
            className="mt-2 text-sm font-medium text-ink-3 hover:text-ink-2"
          >
            Use a different number
          </button>
        </div>
      )}
    </section>
  );
}
