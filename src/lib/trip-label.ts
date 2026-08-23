/**
 * Human-readable, owner-tagged display label: `<year> <email-local-part> : <name>`
 * (e.g. "2026 hriday : scale"). Derived at render time — never stored — so email or
 * start-date fixes update every label. Year prefers the trip's startDate, falling back
 * to its creation date. The local part is guaranteed collision-free because User.email
 * is unique (user decision 2026-08-20 over initials, which can collide).
 *
 * db-free by design: `src/lib/trips.ts` re-exports this for server callers, but this
 * module itself must never import `@/lib/db` (or anything that pulls it in) — it must
 * stay safe for "use client" components to import directly, since a database client
 * can never be bundled into the browser.
 */
export function tripLabel(trip: { name: string; startDate: Date | null; createdAt: Date }, owner: { email: string }): string {
  const year = (trip.startDate ?? trip.createdAt).getUTCFullYear();
  const local = owner.email.slice(0, owner.email.indexOf("@"));
  return `${year} ${local} : ${trip.name}`;
}
