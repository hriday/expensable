"use client";
import { useState } from "react";

export type EmailItem = { id: string; email: string; verifiedAt: string | null };

const MAX = 10;

async function readError(res: Response, fallback: string): Promise<string> {
  const data = await res.json().catch(() => null);
  return data?.error ?? fallback;
}

/**
 * Plan 21: a user's additional receipt-sender addresses. Each row is either verified or
 * pending (code input + Resend). Adding sends a code to the NEW address; nothing here ever
 * touches login or notification email — copy says so explicitly.
 */
export function AlternateEmails({ initial }: { initial: EmailItem[] }) {
  const [items, setItems] = useState<EmailItem[]>(initial);
  const [newEmail, setNewEmail] = useState("");
  const [codes, setCodes] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState<string | null>(null); // "add" | item id
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const atCap = items.length >= MAX;

  // Re-fetches the list and replaces items with it, so a saved-but-unsent pending row (its
  // Resend button is how the user recovers from a failed send) shows up. On failure to fetch,
  // items are left as they are.
  async function refreshList() {
    try {
      const res = await fetch("/api/profile/emails");
      if (!res.ok) return;
      const data = await res.json();
      setItems((data.emails as Array<{ id: string; email: string; verifiedAt: string | null }>).map(
        (e): EmailItem => ({ id: e.id, email: e.email, verifiedAt: e.verifiedAt })
      ));
    } catch {
      // leave items as they are
    }
  }

  async function add(e: React.FormEvent) {
    e.preventDefault();
    setBusy("add"); setError(null); setNotice(null);
    try {
      const res = await fetch("/api/profile/emails", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: newEmail }),
      });
      if (!res.ok) {
        const message = await readError(res, "could not add email");
        setError(message);
        if (/could not send/i.test(message)) await refreshList();
        return;
      }
      const { email } = await res.json();
      setItems((xs) => (xs.some((x) => x.id === email.id) ? xs : [...xs, email]));
      setNewEmail("");
      setNotice(`We sent a code to ${email.email}. Enter it below within 10 minutes.`);
    } catch {
      setError("could not add email — check your connection");
    } finally {
      setBusy(null);
    }
  }

  async function confirm(item: EmailItem) {
    setBusy(item.id); setError(null); setNotice(null);
    try {
      const res = await fetch(`/api/profile/emails/${item.id}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code: codes[item.id] ?? "" }),
      });
      if (!res.ok) { setError(await readError(res, "could not verify")); return; }
      const { email } = await res.json();
      setItems((xs) => xs.map((x) => (x.id === email.id ? email : x)));
      setCodes((c) => ({ ...c, [item.id]: "" }));
      setNotice(`${email.email} is verified.`);
    } catch {
      setError("could not verify — check your connection");
    } finally {
      setBusy(null);
    }
  }

  async function resend(item: EmailItem) {
    setBusy(item.id); setError(null); setNotice(null);
    try {
      const res = await fetch(`/api/profile/emails/${item.id}/resend`, { method: "POST" });
      if (!res.ok) { setError(await readError(res, "could not resend")); return; }
      setNotice(`New code sent to ${item.email}.`);
    } catch {
      setError("could not resend — check your connection");
    } finally {
      setBusy(null);
    }
  }

  async function remove(item: EmailItem) {
    setBusy(item.id); setError(null); setNotice(null);
    try {
      const res = await fetch(`/api/profile/emails/${item.id}`, { method: "DELETE" });
      if (!res.ok) { setError(await readError(res, "could not remove")); return; }
      setItems((xs) => xs.filter((x) => x.id !== item.id));
    } catch {
      setError("could not remove — check your connection");
    } finally {
      setBusy(null);
    }
  }

  return (
    <section className="rounded-xl bg-card p-4 shadow-sm">
      <div className="flex items-baseline justify-between gap-4">
        <h2 className="text-sm font-semibold text-ink-1">Additional receipt emails</h2>
        <span className="text-xs text-ink-3">{items.length} of {MAX}</span>
      </div>
      <p className="mt-1 text-sm text-ink-2">
        Receipts sent to the expense mailbox from these addresses are added to your account. They can&apos;t be used to sign in,
        and notifications still go to your primary email.
      </p>

      {error && <p className="mt-3 rounded bg-red-50 p-2 text-sm text-red-700">{error}</p>}
      {notice && <p className="mt-3 rounded bg-green-50 p-2 text-sm text-green-800">{notice}</p>}

      {items.length > 0 && (
        <ul className="mt-3 divide-y divide-line">
          {items.map((item) => (
            <li key={item.id} className="flex flex-wrap items-center gap-3 py-2">
              <span className="text-sm text-ink-1">{item.email}</span>
              {item.verifiedAt ? (
                <span className="rounded bg-green-50 px-2 py-0.5 text-xs font-medium text-green-800">Verified</span>
              ) : (
                <>
                  <span className="rounded bg-amber-50 px-2 py-0.5 text-xs font-medium text-amber-800">Pending</span>
                  <input
                    type="text"
                    inputMode="numeric"
                    autoComplete="one-time-code"
                    placeholder="6-digit code"
                    aria-label={`Verification code for ${item.email}`}
                    className="w-32 rounded border border-line bg-card p-1 text-sm text-ink-1"
                    value={codes[item.id] ?? ""}
                    onChange={(e) => setCodes((c) => ({ ...c, [item.id]: e.target.value }))}
                  />
                  <button
                    type="button"
                    onClick={() => confirm(item)}
                    disabled={busy !== null || !(codes[item.id] ?? "").trim()}
                    className="rounded bg-brand px-3 py-1 text-sm font-medium text-brand-foreground hover:opacity-90 disabled:opacity-50"
                  >
                    Verify
                  </button>
                  <button type="button" onClick={() => resend(item)} disabled={busy !== null} className="text-sm font-medium text-ink-3 hover:text-ink-2">
                    Resend code
                  </button>
                </>
              )}
              <button
                type="button"
                onClick={() => remove(item)}
                disabled={busy !== null}
                className="ml-auto text-sm font-medium text-red-700 hover:underline disabled:opacity-50"
              >
                Remove
              </button>
            </li>
          ))}
        </ul>
      )}

      <form onSubmit={add} className="mt-3 flex flex-wrap items-end gap-3">
        <label className="block text-sm text-ink-2">
          Add an email address
          <input
            type="email"
            className="mt-1 w-full rounded border border-line bg-card p-2 text-sm text-ink-1"
            value={newEmail}
            onChange={(e) => setNewEmail(e.target.value)}
            placeholder="you@gmail.com"
            disabled={atCap}
            required
          />
        </label>
        <button
          type="submit"
          disabled={atCap || busy !== null || newEmail.trim() === ""}
          className="rounded bg-brand px-4 py-2 text-sm font-medium text-brand-foreground hover:opacity-90 disabled:opacity-50"
        >
          {busy === "add" ? "Sending…" : "Send code"}
        </button>
        {atCap && <span className="text-xs text-ink-3">Limit of {MAX} reached — remove one to add another.</span>}
      </form>
    </section>
  );
}
