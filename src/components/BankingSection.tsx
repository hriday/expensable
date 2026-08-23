"use client";

import { useCallback, useEffect, useRef, useState } from "react";

type OwnBanking = {
  hasImage: boolean;
  transitNumber: string | null;
  institutionNumber: string | null;
  accountNumber: string | null;
  confirmedAt: string | null;
};

type Step = "loading" | "empty" | "review" | "confirmed";

export function BankingSection() {
  const [step, setStep] = useState<Step>("loading");
  const [banking, setBanking] = useState<OwnBanking | null>(null);
  const [transit, setTransit] = useState("");
  const [institution, setInstitution] = useState("");
  const [account, setAccount] = useState("");
  const [scanNote, setScanNote] = useState<string | null>(null);
  const [uploading, setUploading] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const refresh = useCallback(async () => {
    try {
      const res = await fetch("/api/profile/banking");
      const json = await res.json().catch(() => null);
      if (!mountedRef.current) return;
      if (!res.ok || json === null) {
        setError(json?.error ?? "Failed to load banking info");
        return;
      }
      const b: OwnBanking | null = json.banking;
      setBanking(b);
      setStep(b && b.confirmedAt ? "confirmed" : b && b.hasImage ? "review" : "empty");
      if (b) {
        setTransit(b.transitNumber ?? "");
        setInstitution(b.institutionNumber ?? "");
        setAccount(b.accountNumber ?? "");
      }
    } catch {
      if (!mountedRef.current) return;
      setError("Failed to load banking info — check your connection");
    }
  }, []);

  useEffect(() => {
    refresh();
  }, [refresh]);

  async function handleUpload(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    setUploading(true);
    setError(null);
    setScanNote(null);
    try {
      const formData = new FormData();
      formData.append("file", file);
      const res = await fetch("/api/profile/banking", { method: "POST", body: formData });
      const json = await res.json().catch(() => null);
      if (!mountedRef.current) return;
      if (!res.ok || json === null) {
        setError(json?.error ?? "Upload failed");
        return;
      }
      if (json.suggested) {
        setTransit(json.suggested.transit ?? "");
        setInstitution(json.suggested.institution ?? "");
        setAccount(json.suggested.account ?? "");
        setScanNote(null);
      } else {
        setTransit("");
        setInstitution("");
        setAccount("");
        setScanNote("We couldn't read the numbers automatically — please enter them from the cheque.");
      }
      setStep("review");
    } catch {
      if (!mountedRef.current) return;
      setError("Upload failed — check your connection");
    } finally {
      if (mountedRef.current) setUploading(false);
    }
  }

  async function handleConfirm(e: React.FormEvent) {
    e.preventDefault();
    setConfirming(true);
    setError(null);
    try {
      const res = await fetch("/api/profile/banking", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ transitNumber: transit, institutionNumber: institution, accountNumber: account }),
      });
      const json = await res.json().catch(() => null);
      if (!mountedRef.current) return;
      if (!res.ok || json === null) {
        setError(json?.error ?? "Could not confirm banking info");
        return;
      }
      await refresh();
    } catch {
      if (!mountedRef.current) return;
      setError("Could not confirm banking info — check your connection");
    } finally {
      if (mountedRef.current) setConfirming(false);
    }
  }

  function startOver() {
    setStep("empty");
    setBanking(null);
    setTransit("");
    setInstitution("");
    setAccount("");
    setScanNote(null);
    setError(null);
  }

  return (
    <section className="rounded-xl bg-card p-4 shadow-sm">
      <h2 className="text-sm font-semibold text-ink-1">Direct deposit</h2>
      <p className="mt-1 text-sm text-ink-2">
        Upload a voided cheque so Finance can set up direct deposit for your expense reimbursements.
      </p>

      {error && <p className="mt-3 rounded bg-red-50 p-2 text-sm text-red-700">{error}</p>}

      {step === "loading" && <p className="mt-3 text-sm text-ink-3">Loading…</p>}

      {step === "empty" && (
        <div className="mt-3">
          <label className="inline-block cursor-pointer rounded bg-brand px-4 py-2 text-sm font-medium text-brand-foreground hover:opacity-90">
            {uploading ? "Uploading…" : "Upload void cheque"}
            <input
              type="file"
              accept="image/jpeg,image/png,image/webp,image/heic,image/heif,application/pdf"
              className="hidden"
              disabled={uploading}
              onChange={handleUpload}
            />
          </label>
        </div>
      )}

      {step === "review" && (
        <form onSubmit={handleConfirm} className="mt-3 space-y-3">
          {scanNote && <p className="rounded bg-amber-50 p-2 text-sm text-amber-800">{scanNote}</p>}
          {!scanNote && (
            <p className="text-sm text-ink-2">
              We read these numbers from your cheque — check them and confirm.
            </p>
          )}
          <div className="flex flex-wrap gap-3">
            <label className="block text-sm text-ink-2">
              Transit number
              <input
                type="text"
                inputMode="numeric"
                className="mt-1 w-32 rounded border border-line bg-card p-2 text-sm text-ink-1"
                value={transit}
                onChange={(e) => setTransit(e.target.value)}
                placeholder="12345"
                required
              />
            </label>
            <label className="block text-sm text-ink-2">
              Institution number
              <input
                type="text"
                inputMode="numeric"
                className="mt-1 w-28 rounded border border-line bg-card p-2 text-sm text-ink-1"
                value={institution}
                onChange={(e) => setInstitution(e.target.value)}
                placeholder="123"
                required
              />
            </label>
            <label className="block text-sm text-ink-2">
              Account number
              <input
                type="text"
                inputMode="numeric"
                className="mt-1 w-40 rounded border border-line bg-card p-2 text-sm text-ink-1"
                value={account}
                onChange={(e) => setAccount(e.target.value)}
                placeholder="1234567"
                required
              />
            </label>
          </div>
          <div className="flex items-center gap-3">
            <button
              type="submit"
              disabled={confirming}
              className="rounded bg-brand px-4 py-2 text-sm font-medium text-brand-foreground hover:opacity-90 disabled:opacity-50"
            >
              {confirming ? "Confirming…" : "Confirm banking info"}
            </button>
            <button
              type="button"
              onClick={startOver}
              className="text-sm font-medium text-ink-3 hover:text-ink-2"
            >
              Upload a different cheque
            </button>
          </div>
        </form>
      )}

      {step === "confirmed" && banking && (
        <div className="mt-3">
          <dl className="space-y-2 text-sm">
            <div className="flex justify-between gap-4">
              <dt className="text-ink-3">Transit</dt>
              <dd className="text-ink-1" style={{ fontVariantNumeric: "tabular-nums" }}>
                {banking.transitNumber}
              </dd>
            </div>
            <div className="flex justify-between gap-4">
              <dt className="text-ink-3">Institution</dt>
              <dd className="text-ink-1" style={{ fontVariantNumeric: "tabular-nums" }}>
                {banking.institutionNumber}
              </dd>
            </div>
            <div className="flex justify-between gap-4">
              <dt className="text-ink-3">Account</dt>
              <dd className="text-ink-1" style={{ fontVariantNumeric: "tabular-nums" }}>
                {banking.accountNumber}
              </dd>
            </div>
            <div className="flex justify-between gap-4">
              <dt className="text-ink-3">Confirmed</dt>
              <dd className="text-ink-1">
                {banking.confirmedAt ? new Date(banking.confirmedAt).toLocaleDateString() : ""}
              </dd>
            </div>
          </dl>
          <button
            type="button"
            onClick={startOver}
            className="mt-3 text-sm font-medium text-ink-3 hover:text-ink-2"
          >
            Upload a different cheque
          </button>
        </div>
      )}
    </section>
  );
}
