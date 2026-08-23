"use client";
import { useState } from "react";

type EntityRow = { id: string; name: string; code: string; active: boolean; isDefault: boolean };
type DepartmentRow = { id: string; code: string; name: string; active: boolean };

/**
 * Admin surface for the two Sage export dimensions (Plan 13): Entity → LOCATION_ID
 * (per-receipt) and Department → DEPT_ID (per-user). Mirrors CategoryAdmin's blur-to-save /
 * checkbox-toggle / add-form conventions exactly — no delete for either (retire via the
 * active toggle, same as categories/departments never being hard-deleted). The one addition
 * over CategoryAdmin is entities' "Set default" action, since exactly one entity must be
 * `isDefault` at a time (src/lib/dimensions.ts#updateEntity enforces this atomically; this
 * component just surfaces whatever error that produces — /default/, /exists/ — inline, same
 * as every other error here).
 */
export function DimensionsAdmin({
  initialEntities,
  initialDepartments,
}: {
  initialEntities: EntityRow[];
  initialDepartments: DepartmentRow[];
}) {
  const [entities, setEntities] = useState(initialEntities);
  const [departments, setDepartments] = useState(initialDepartments);
  const [entityError, setEntityError] = useState<string | null>(null);
  const [departmentError, setDepartmentError] = useState<string | null>(null);

  const [newEntityName, setNewEntityName] = useState("");
  const [newEntityCode, setNewEntityCode] = useState("");
  const [newDeptCode, setNewDeptCode] = useState("");
  const [newDeptName, setNewDeptName] = useState("");

  async function patchEntity(id: string, body: { name?: string; code?: string; active?: boolean; isDefault?: boolean }) {
    setEntityError(null);
    const res = await fetch(`/api/admin/entities/${id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const data = await res.json().catch(() => null);
    if (!res.ok || data === null) {
      setEntityError(data?.error ?? "Request failed — your session may have expired; reload the page.");
      return;
    }
    if (body.isDefault) {
      // Flipping the default is atomic server-side (exactly one entity has isDefault: true) -
      // reflect that here too: clear the flag on every other row before applying the update.
      setEntities((es) => es.map((e) => ({ ...e, isDefault: e.id === id ? true : false })));
    }
    setEntities((es) => es.map((e) => (e.id === id ? { ...e, ...data.entity } : e)));
  }

  async function addEntity(e: React.FormEvent) {
    e.preventDefault();
    setEntityError(null);
    const res = await fetch("/api/admin/entities", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: newEntityName, code: newEntityCode }),
    });
    const data = await res.json().catch(() => null);
    if (!res.ok || data === null) {
      setEntityError(data?.error ?? "Request failed — your session may have expired; reload the page.");
      return;
    }
    setEntities((es) => [...es, data.entity].sort((a, b) => a.code.localeCompare(b.code)));
    setNewEntityName("");
    setNewEntityCode("");
  }

  async function patchDepartment(id: string, body: { name?: string; active?: boolean }) {
    setDepartmentError(null);
    const res = await fetch(`/api/admin/departments/${id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const data = await res.json().catch(() => null);
    if (!res.ok || data === null) {
      setDepartmentError(data?.error ?? "Request failed — your session may have expired; reload the page.");
      return;
    }
    setDepartments((ds) => ds.map((d) => (d.id === id ? { ...d, ...data.department } : d)));
  }

  async function addDepartment(e: React.FormEvent) {
    e.preventDefault();
    setDepartmentError(null);
    const res = await fetch("/api/admin/departments", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code: newDeptCode, name: newDeptName }),
    });
    const data = await res.json().catch(() => null);
    if (!res.ok || data === null) {
      setDepartmentError(data?.error ?? "Request failed — your session may have expired; reload the page.");
      return;
    }
    setDepartments((ds) => [...ds, data.department].sort((a, b) => a.code.localeCompare(b.code)));
    setNewDeptCode("");
    setNewDeptName("");
  }

  return (
    <div className="space-y-8">
      <section>
        <h2 className="mb-2 text-lg font-semibold text-ink-1">Entities</h2>
        <p className="mb-3 text-sm text-ink-3">
          Sage LOCATION_ID, stamped on every receipt at creation time. Exactly one entity is the default that new
          receipts land on; finance can move an individual receipt to a different entity later.
        </p>
        {entityError && <p className="mb-3 rounded bg-red-50 p-2 text-sm text-red-700">{entityError}</p>}
        <form onSubmit={addEntity} className="mb-4 flex flex-wrap gap-2">
          <input
            required value={newEntityName} onChange={(e) => setNewEntityName(e.target.value)}
            placeholder="Entity name" className="rounded border border-line bg-card p-2 text-sm text-ink-1"
          />
          <input
            required value={newEntityCode} onChange={(e) => setNewEntityCode(e.target.value)}
            placeholder="Sage LOCATION_ID code" className="rounded border border-line bg-card p-2 text-sm text-ink-1"
          />
          <button className="rounded bg-brand px-3 py-2 text-sm font-medium text-brand-foreground hover:opacity-90">
            Add entity
          </button>
        </form>
        <table className="w-full border-collapse bg-card text-sm shadow-sm">
          <thead>
            <tr className="border-b border-line text-left text-ink-3">
              <th className="p-3">Name</th>
              <th className="p-3">Code</th>
              <th className="p-3">Active</th>
              <th className="p-3">Default</th>
            </tr>
          </thead>
          <tbody>
            {entities.map((ent) => (
              <tr key={ent.id} className="border-b border-line">
                <td className="p-3">
                  <input
                    defaultValue={ent.name}
                    onBlur={(e) => e.target.value !== ent.name && patchEntity(ent.id, { name: e.target.value })}
                    className="rounded border border-line bg-card p-1 text-ink-1"
                  />
                </td>
                <td className="p-3">
                  <input
                    defaultValue={ent.code}
                    onBlur={(e) => e.target.value !== ent.code && patchEntity(ent.id, { code: e.target.value })}
                    className="w-28 rounded border border-line bg-card p-1 text-ink-1"
                  />
                </td>
                <td className="p-3">
                  <input
                    type="checkbox"
                    checked={ent.active}
                    onChange={(e) => patchEntity(ent.id, { active: e.target.checked })}
                  />
                </td>
                <td className="p-3">
                  {ent.isDefault ? (
                    <span className="rounded-full bg-brand-surface px-2 py-0.5 text-xs font-medium text-brand">
                      Default
                    </span>
                  ) : (
                    <button
                      type="button"
                      onClick={() => patchEntity(ent.id, { isDefault: true })}
                      className="text-xs font-medium text-brand-link hover:underline"
                    >
                      Set default
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>

      <section>
        <h2 className="mb-2 text-lg font-semibold text-ink-1">Departments</h2>
        <p className="mb-3 text-sm text-ink-3">
          Sage DEPT_ID, assigned per user in Admin → Users. Optional on export — a receipt whose owner has no
          department exports with an empty DEPT_ID rather than blocking.
        </p>
        {departmentError && <p className="mb-3 rounded bg-red-50 p-2 text-sm text-red-700">{departmentError}</p>}
        <form onSubmit={addDepartment} className="mb-4 flex flex-wrap gap-2">
          <input
            required value={newDeptCode} onChange={(e) => setNewDeptCode(e.target.value)}
            placeholder="Sage DEPT_ID code" className="rounded border border-line bg-card p-2 text-sm text-ink-1"
          />
          <input
            required value={newDeptName} onChange={(e) => setNewDeptName(e.target.value)}
            placeholder="Department name" className="rounded border border-line bg-card p-2 text-sm text-ink-1"
          />
          <button className="rounded bg-brand px-3 py-2 text-sm font-medium text-brand-foreground hover:opacity-90">
            Add department
          </button>
        </form>
        <table className="w-full border-collapse bg-card text-sm shadow-sm">
          <thead>
            <tr className="border-b border-line text-left text-ink-3">
              <th className="p-3">Code</th>
              <th className="p-3">Name</th>
              <th className="p-3">Active</th>
            </tr>
          </thead>
          <tbody>
            {departments.map((dept) => (
              <tr key={dept.id} className="border-b border-line">
                <td className="p-3 text-ink-2">{dept.code}</td>
                <td className="p-3">
                  <input
                    defaultValue={dept.name}
                    onBlur={(e) => e.target.value !== dept.name && patchDepartment(dept.id, { name: e.target.value })}
                    className="w-64 rounded border border-line bg-card p-1 text-ink-1"
                  />
                </td>
                <td className="p-3">
                  <input
                    type="checkbox"
                    checked={dept.active}
                    onChange={(e) => patchDepartment(dept.id, { active: e.target.checked })}
                  />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>
    </div>
  );
}
