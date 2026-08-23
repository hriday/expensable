"use client";
import { useState } from "react";

type Row = { id: string; name: string; description: string; sageCode: string | null; active: boolean };

export function CategoryAdmin({ initialCategories }: { initialCategories: Row[] }) {
  const [categories, setCategories] = useState(initialCategories);
  const [error, setError] = useState<string | null>(null);
  const [newName, setNewName] = useState("");
  const [newDescription, setNewDescription] = useState("");
  const [newSageCode, setNewSageCode] = useState("");

  async function patch(id: string, body: { name?: string; description?: string; sageCode?: string | null; active?: boolean }) {
    setError(null);
    const res = await fetch(`/api/admin/categories/${id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const data = await res.json().catch(() => null);
    if (!res.ok || data === null) {
      return setError(data?.error ?? "Request failed — your session may have expired; reload the page.");
    }
    setCategories((cs) => cs.map((c) => (c.id === id ? { ...c, ...data.category } : c)));
  }

  async function addCategory(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    const res = await fetch("/api/admin/categories", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: newName, description: newDescription, sageCode: newSageCode || undefined }),
    });
    const data = await res.json().catch(() => null);
    if (!res.ok || data === null) {
      return setError(data?.error ?? "Request failed — your session may have expired; reload the page.");
    }
    setCategories((cs) => [...cs, data.category].sort((a, b) => a.name.localeCompare(b.name)));
    setNewName("");
    setNewDescription("");
    setNewSageCode("");
  }

  return (
    <div>
      {error && <p className="mb-3 rounded bg-red-50 p-2 text-sm text-red-700">{error}</p>}
      <form onSubmit={addCategory} className="mb-4 flex flex-wrap gap-2">
        <input
          required value={newName} onChange={(e) => setNewName(e.target.value)}
          placeholder="Category name" className="rounded border border-line bg-card p-2 text-sm text-ink-1"
        />
        <input
          required value={newDescription} onChange={(e) => setNewDescription(e.target.value)}
          placeholder="Description (fed to auto-categorization)" className="w-64 rounded border border-line bg-card p-2 text-sm text-ink-1"
        />
        <input
          value={newSageCode} onChange={(e) => setNewSageCode(e.target.value)}
          placeholder="Sage code (optional)" className="rounded border border-line bg-card p-2 text-sm text-ink-1"
        />
        <button className="rounded bg-brand px-3 py-2 text-sm font-medium text-brand-foreground hover:opacity-90">
          Add category
        </button>
      </form>
      <table className="w-full border-collapse bg-card text-sm shadow-sm">
        <thead>
          <tr className="border-b border-line text-left text-ink-3">
            <th className="p-3">Name</th><th className="p-3">Description</th><th className="p-3">Sage code</th><th className="p-3">Active</th>
          </tr>
        </thead>
        <tbody>
          {categories.map((c) => (
            <tr key={c.id} className="border-b border-line">
              <td className="p-3">
                <input
                  defaultValue={c.name}
                  onBlur={(e) => e.target.value !== c.name && patch(c.id, { name: e.target.value })}
                  className="rounded border border-line bg-card p-1 text-ink-1"
                />
              </td>
              <td className="p-3">
                <input
                  defaultValue={c.description}
                  onBlur={(e) => e.target.value !== c.description && patch(c.id, { description: e.target.value })}
                  className="w-64 rounded border border-line bg-card p-1 text-ink-1"
                />
              </td>
              <td className="p-3">
                <input
                  defaultValue={c.sageCode ?? ""}
                  onBlur={(e) => {
                    const value = e.target.value.trim();
                    if (value !== (c.sageCode ?? "")) patch(c.id, { sageCode: value || null });
                  }}
                  className="w-24 rounded border border-line bg-card p-1 text-ink-1"
                />
              </td>
              <td className="p-3">
                <input
                  type="checkbox"
                  checked={c.active}
                  onChange={(e) => patch(c.id, { active: e.target.checked })}
                />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
