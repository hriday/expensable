"use client";
import { useState } from "react";

// Plan 22 Task 5: trips are personal — this card is where a user manages their own trip
// list (add/rename/dates, delete). Delete is refused server-side while any receipt still
// references the trip (deleteTrip in @/lib/trips), surfaced here as an inline `/in use/`
// error rather than a confirm dialog — there's nothing destructive to confirm since the
// operation is safe-by-construction.
type TripRow = {
  id: string;
  name: string;
  label: string;
  destination: string | null;
  startDate: string | null;
  endDate: string | null;
  active: boolean;
  receiptCount: number;
};

type TripFormState = { name: string; destination: string; startDate: string; endDate: string };

const EMPTY_FORM: TripFormState = { name: "", destination: "", startDate: "", endDate: "" };

function dateInputValue(d: string | null): string {
  if (!d) return "";
  return d.slice(0, 10);
}

function rowFromApi(t: {
  id: string;
  name: string;
  label: string;
  destination: string | null;
  startDate: string | null;
  endDate: string | null;
  active: boolean;
  receiptCount: number;
}): TripRow {
  return {
    id: t.id,
    name: t.name,
    label: t.label,
    destination: t.destination,
    startDate: t.startDate,
    endDate: t.endDate,
    active: t.active,
    receiptCount: t.receiptCount,
  };
}

export function TripManager({ initial }: { initial: TripRow[] }) {
  const [trips, setTrips] = useState<TripRow[]>(initial);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const [showAdd, setShowAdd] = useState(false);
  const [addForm, setAddForm] = useState<TripFormState>(EMPTY_FORM);

  const [editingId, setEditingId] = useState<string | null>(null);
  const [editForm, setEditForm] = useState<TripFormState>(EMPTY_FORM);

  async function addTrip(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    if (!addForm.name.trim()) {
      setError("name is required");
      return;
    }
    setBusy(true);
    try {
      const res = await fetch("/api/trips", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: addForm.name.trim(),
          destination: addForm.destination.trim() || undefined,
          startDate: addForm.startDate || undefined,
          endDate: addForm.endDate || undefined,
        }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || data === null) {
        setError(data?.error ?? "could not create trip");
        return;
      }
      setTrips((ts) => [rowFromApi(data.trip), ...ts]);
      setAddForm(EMPTY_FORM);
      setShowAdd(false);
    } catch {
      setError("could not create trip — check your connection");
    } finally {
      setBusy(false);
    }
  }

  function startEdit(trip: TripRow) {
    setError(null);
    setEditingId(trip.id);
    setEditForm({
      name: trip.name,
      destination: trip.destination ?? "",
      startDate: dateInputValue(trip.startDate),
      endDate: dateInputValue(trip.endDate),
    });
  }

  function cancelEdit() {
    setEditingId(null);
  }

  async function saveEdit(id: string) {
    setError(null);
    if (!editForm.name.trim()) {
      setError("name is required");
      return;
    }
    setBusy(true);
    try {
      const res = await fetch(`/api/trips/${id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: editForm.name.trim(),
          destination: editForm.destination.trim(),
          startDate: editForm.startDate || null,
          endDate: editForm.endDate || null,
        }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || data === null) {
        setError(data?.error ?? "could not update trip");
        return;
      }
      setTrips((ts) => ts.map((row) => (row.id === id ? rowFromApi(data.trip) : row)));
      setEditingId(null);
    } catch {
      setError("could not update trip — check your connection");
    } finally {
      setBusy(false);
    }
  }

  async function removeTrip(id: string) {
    setError(null);
    setBusy(true);
    try {
      const res = await fetch(`/api/trips/${id}`, { method: "DELETE" });
      if (!res.ok) {
        const data = await res.json().catch(() => null);
        setError(data?.error ?? "could not delete trip");
        return;
      }
      setTrips((ts) => ts.filter((t) => t.id !== id));
    } catch {
      setError("could not delete trip — check your connection");
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="rounded-xl bg-card p-4 shadow-sm">
      <h2 className="text-sm font-semibold text-ink-1">My trips</h2>

      {error && <p className="mt-3 rounded bg-red-50 p-2 text-sm text-red-700">{error}</p>}

      <div className="mt-3 overflow-x-auto">
        <table className="w-full border-collapse text-sm">
          <thead>
            <tr className="border-b border-line text-left text-ink-3">
              <th className="p-2">Trip</th>
              <th className="p-2">Destination</th>
              <th className="p-2">Dates</th>
              <th className="p-2 text-right">Receipts</th>
              <th className="p-2" />
            </tr>
          </thead>
          <tbody>
            {trips.length === 0 && (
              <tr>
                <td className="p-2 text-ink-3" colSpan={5}>
                  No trips yet.
                </td>
              </tr>
            )}
            {trips.map((t) =>
              editingId === t.id ? (
                <tr key={t.id} className="border-b border-line">
                  <td className="p-2" colSpan={5}>
                    <div className="grid grid-cols-1 gap-2 sm:grid-cols-4">
                      <input
                        placeholder="Name"
                        className="rounded border border-line bg-card p-2 text-sm text-ink-1"
                        value={editForm.name}
                        onChange={(e) => setEditForm((f) => ({ ...f, name: e.target.value }))}
                      />
                      <input
                        placeholder="Destination"
                        className="rounded border border-line bg-card p-2 text-sm text-ink-1"
                        value={editForm.destination}
                        onChange={(e) => setEditForm((f) => ({ ...f, destination: e.target.value }))}
                      />
                      <input
                        type="date"
                        aria-label={`Start date for ${t.name}`}
                        className="rounded border border-line bg-card p-2 text-sm text-ink-1"
                        value={editForm.startDate}
                        onChange={(e) => setEditForm((f) => ({ ...f, startDate: e.target.value }))}
                      />
                      <input
                        type="date"
                        aria-label={`End date for ${t.name}`}
                        className="rounded border border-line bg-card p-2 text-sm text-ink-1"
                        value={editForm.endDate}
                        onChange={(e) => setEditForm((f) => ({ ...f, endDate: e.target.value }))}
                      />
                    </div>
                    <div className="mt-2 flex gap-2">
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => saveEdit(t.id)}
                        className="rounded bg-brand px-3 py-1.5 text-sm font-medium text-brand-foreground hover:opacity-90 disabled:opacity-50"
                      >
                        {busy ? "Saving…" : "Save"}
                      </button>
                      <button
                        type="button"
                        onClick={cancelEdit}
                        className="rounded px-3 py-1.5 text-sm text-ink-2 hover:bg-inset"
                      >
                        Cancel
                      </button>
                    </div>
                  </td>
                </tr>
              ) : (
                <tr key={t.id} className="border-b border-line">
                  <td className="p-2">
                    {t.label}
                    {!t.active && (
                      <span className="ml-2 rounded-full bg-inset px-2 py-0.5 text-xs font-medium text-ink-2">
                        past
                      </span>
                    )}
                  </td>
                  <td className="p-2">{t.destination ?? "—"}</td>
                  <td className="p-2">
                    {dateInputValue(t.startDate) || "—"}–{dateInputValue(t.endDate) || "—"}
                  </td>
                  <td className="p-2 text-right">{t.receiptCount}</td>
                  <td className="p-2 text-right whitespace-nowrap">
                    <button
                      type="button"
                      onClick={() => startEdit(t)}
                      className="mr-3 text-sm font-medium text-brand-link hover:underline"
                    >
                      Edit
                    </button>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => removeTrip(t.id)}
                      className="text-sm font-medium text-status-danger hover:underline disabled:opacity-50"
                    >
                      Delete
                    </button>
                  </td>
                </tr>
              )
            )}
          </tbody>
        </table>
      </div>

      {showAdd ? (
        <form onSubmit={addTrip} className="mt-3 rounded-lg border border-dashed border-line p-3">
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-4">
            <input
              placeholder="Name"
              className="rounded border border-line bg-card p-2 text-sm text-ink-1"
              value={addForm.name}
              onChange={(e) => setAddForm((f) => ({ ...f, name: e.target.value }))}
            />
            <input
              placeholder="Destination (optional)"
              className="rounded border border-line bg-card p-2 text-sm text-ink-1"
              value={addForm.destination}
              onChange={(e) => setAddForm((f) => ({ ...f, destination: e.target.value }))}
            />
            <input
              type="date"
              aria-label="Start date"
              className="rounded border border-line bg-card p-2 text-sm text-ink-1"
              value={addForm.startDate}
              onChange={(e) => setAddForm((f) => ({ ...f, startDate: e.target.value }))}
            />
            <input
              type="date"
              aria-label="End date"
              className="rounded border border-line bg-card p-2 text-sm text-ink-1"
              value={addForm.endDate}
              onChange={(e) => setAddForm((f) => ({ ...f, endDate: e.target.value }))}
            />
          </div>
          <div className="mt-2 flex gap-2">
            <button
              type="submit"
              disabled={busy}
              className="rounded bg-brand px-3 py-1.5 text-sm font-medium text-brand-foreground hover:opacity-90 disabled:opacity-50"
            >
              {busy ? "Adding…" : "Add trip"}
            </button>
            <button
              type="button"
              onClick={() => {
                setShowAdd(false);
                setAddForm(EMPTY_FORM);
                setError(null);
              }}
              className="rounded px-3 py-1.5 text-sm text-ink-2 hover:bg-inset"
            >
              Cancel
            </button>
          </div>
        </form>
      ) : (
        <button
          type="button"
          onClick={() => setShowAdd(true)}
          className="mt-3 rounded px-3 py-1.5 text-sm font-medium text-brand-link hover:bg-brand-surface"
        >
          + Add trip
        </button>
      )}
    </section>
  );
}
