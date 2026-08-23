"use client";
import { Fragment, useState } from "react";

type Row = {
  id: string;
  displayName: string;
  email: string;
  role: string;
  managerId: string | null;
  departmentId: string | null;
  hasSignedIn: boolean;
  phoneVerifiedAt: string | null;
  disabled: boolean;
  alternateEmails: { id: string; email: string; verifiedAt: string | null }[];
};
type Department = { id: string; name: string };

export function UserAdminTable({ initialUsers, departments }: { initialUsers: Row[]; departments: Department[] }) {
  const [users, setUsers] = useState(initialUsers);
  const [error, setError] = useState<string | null>(null);
  const [newEmail, setNewEmail] = useState("");
  const [newName, setNewName] = useState("");
  const [expanded, setExpanded] = useState<string | null>(null);

  async function removeAltEmail(userId: string, emailId: string) {
    setError(null);
    const res = await fetch(`/api/admin/users/${userId}/emails/${emailId}`, { method: "DELETE" });
    if (!res.ok) {
      const data = await res.json().catch(() => null);
      return setError(data?.error ?? "Request failed — your session may have expired; reload the page.");
    }
    setUsers((us) => us.map((u) => (u.id === userId ? { ...u, alternateEmails: u.alternateEmails.filter((e) => e.id !== emailId) } : u)));
  }

  async function patch(id: string, body: { role?: string; managerId?: string | null; departmentId?: string | null; disabled?: boolean }) {
    setError(null);
    const res = await fetch(`/api/admin/users/${id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const data = await res.json().catch(() => null);
    if (!res.ok || data === null) {
      return setError(data?.error ?? "Request failed — your session may have expired; reload the page.");
    }
    setUsers((us) => us.map((u) => (u.id === id ? { ...u, ...data.user } : u)));
  }

  async function addUser(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    const res = await fetch("/api/admin/users", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: newEmail, displayName: newName || undefined }),
    });
    const data = await res.json().catch(() => null);
    if (!res.ok || data === null) {
      return setError(data?.error ?? "Request failed — your session may have expired; reload the page.");
    }
    setUsers((us) => [...us, { ...data.user, hasSignedIn: false, alternateEmails: [] }].sort((a, b) => a.displayName.localeCompare(b.displayName)));
    setNewEmail("");
    setNewName("");
  }

  return (
    <div>
      {error && <p className="mb-3 rounded bg-red-50 p-2 text-sm text-red-700">{error}</p>}
      <form onSubmit={addUser} className="mb-4 flex gap-2">
        <input
          type="email" required value={newEmail} onChange={(e) => setNewEmail(e.target.value)}
          placeholder="email@company.com" className="rounded border border-line bg-card p-2 text-sm text-ink-1"
        />
        <input
          value={newName} onChange={(e) => setNewName(e.target.value)}
          placeholder="Display name (optional)" className="rounded border border-line bg-card p-2 text-sm text-ink-1"
        />
        <button className="rounded bg-brand px-3 py-2 text-sm font-medium text-brand-foreground hover:opacity-90">
          Add user
        </button>
        <span className="self-center text-xs text-ink-3">
          Add someone (e.g. a manager) before their first sign-in; their account links up when they log in.
        </span>
      </form>
      <table className="w-full border-collapse bg-card text-sm shadow-sm">
        <thead>
          <tr className="border-b border-line text-left text-ink-3">
            <th className="p-3">Name</th><th className="p-3">Email</th><th className="p-3">Role</th><th className="p-3">Manager</th><th className="p-3">Department</th><th className="p-3">Phone</th><th className="p-3">Alt emails</th><th className="p-3">Status</th>
          </tr>
        </thead>
        <tbody>
          {users.map((u) => (
            <Fragment key={u.id}>
              <tr className="border-b border-line">
                <td className="p-3">{u.displayName}</td>
                <td className="p-3">{u.email}</td>
                <td className="p-3">
                  <select value={u.role} onChange={(e) => patch(u.id, { role: e.target.value })} className="rounded border border-line bg-card p-1 text-ink-1">
                    <option value="EMPLOYEE">Employee</option><option value="FINANCE">Finance</option><option value="ADMIN">Admin</option><option value="AUDITOR">Auditor</option>
                  </select>
                </td>
                <td className="p-3">
                  <select
                    value={u.managerId ?? ""}
                    onChange={(e) => patch(u.id, { managerId: e.target.value || null })}
                    className="rounded border border-line bg-card p-1 text-ink-1"
                  >
                    <option value="">— none —</option>
                    {users.filter((m) => m.id !== u.id).map((m) => (
                      <option key={m.id} value={m.id}>{m.displayName}</option>
                    ))}
                  </select>
                </td>
                <td className="p-3">
                  <select
                    value={u.departmentId ?? ""}
                    onChange={(e) => patch(u.id, { departmentId: e.target.value || null })}
                    className="rounded border border-line bg-card p-1 text-ink-1"
                  >
                    <option value="">— none —</option>
                    {departments.map((d) => (
                      <option key={d.id} value={d.id}>{d.name}</option>
                    ))}
                  </select>
                </td>
                <td className="p-3">{!u.hasSignedIn ? "invited — not signed in yet" : u.phoneVerifiedAt ? "phone verified" : "—"}</td>
                <td className="p-3">
                  {u.alternateEmails.length === 0 ? (
                    "—"
                  ) : (
                    <button
                      type="button"
                      onClick={() => setExpanded((cur) => (cur === u.id ? null : u.id))}
                      className="text-brand hover:underline"
                    >
                      {u.alternateEmails.length} {expanded === u.id ? "▾" : "▸"}
                    </button>
                  )}
                </td>
                <td className="p-3">
                  <div className="flex items-center gap-2">
                    <span className={`rounded px-2 py-0.5 text-xs font-medium ${u.disabled ? "bg-red-50 text-red-700" : "bg-green-50 text-green-800"}`}>
                      {u.disabled ? "Disabled" : "Active"}
                    </span>
                    <button
                      type="button"
                      onClick={() => patch(u.id, { disabled: !u.disabled })}
                      className="text-brand-link hover:underline"
                    >
                      {u.disabled ? "Enable" : "Disable"}
                    </button>
                  </div>
                </td>
              </tr>
              {expanded === u.id && u.alternateEmails.length > 0 && (
                <tr className="border-b border-line bg-card">
                  <td colSpan={8} className="p-3">
                    <ul className="space-y-1">
                      {u.alternateEmails.map((e) => (
                        <li key={e.id} className="flex items-center gap-3 text-sm">
                          <span className="text-ink-1">{e.email}</span>
                          <span className={`rounded px-2 py-0.5 text-xs font-medium ${e.verifiedAt ? "bg-green-50 text-green-800" : "bg-amber-50 text-amber-800"}`}>
                            {e.verifiedAt ? "Verified" : "Pending"}
                          </span>
                          <button type="button" onClick={() => removeAltEmail(u.id, e.id)} className="text-red-700 hover:underline">
                            Remove
                          </button>
                        </li>
                      ))}
                    </ul>
                  </td>
                </tr>
              )}
            </Fragment>
          ))}
        </tbody>
      </table>
    </div>
  );
}
