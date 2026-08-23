import { Prisma, Trip } from "@prisma/client";
import { db } from "@/lib/db";

// Re-exported so every existing `import { tripLabel } from "@/lib/trips"` keeps working —
// the implementation moved to a db-free module (src/lib/trip-label.ts) so it can also be
// imported directly by "use client" components (see ReportDetail.tsx) without pulling
// @/lib/db into the browser bundle.
import { tripLabel } from "@/lib/trip-label";
export { tripLabel } from "@/lib/trip-label";

export type TripInput = {
  name: string;
  destination?: string;
  startDate?: string | null;
  endDate?: string | null;
};

export type TripView = {
  id: string; name: string; label: string; destination: string | null;
  startDate: Date | null; endDate: Date | null; active: boolean; receiptCount: number;
};

// Plan 22: picker-hygiene windows. A trip stays "active" (shown by default in pickers)
// while its end date is recent-or-future/absent, or while receipts are still arriving.
const END_DATE_GRACE_DAYS = 14;
const RECENT_RECEIPT_DAYS = 60;

type TripWithMeta = Trip & { owner: { email: string }; receipts: { createdAt: Date }[]; _count: { receipts: number } };

function isActive(trip: TripWithMeta, now = new Date()): boolean {
  const endOk = trip.endDate === null || trip.endDate.getTime() >= now.getTime() - END_DATE_GRACE_DAYS * 86_400_000;
  if (endOk) return true;
  const cutoff = now.getTime() - RECENT_RECEIPT_DAYS * 86_400_000;
  return trip.receipts.some((r) => r.createdAt.getTime() >= cutoff);
}

function toView(trip: TripWithMeta): TripView {
  return {
    id: trip.id, name: trip.name, label: tripLabel(trip, trip.owner), destination: trip.destination,
    startDate: trip.startDate, endDate: trip.endDate, active: isActive(trip), receiptCount: trip._count.receipts,
  };
}

const TRIP_META = {
  owner: { select: { email: true } },
  receipts: { select: { createdAt: true }, orderBy: { createdAt: "desc" as const }, take: 1 },
  _count: { select: { receipts: true } },
};

function parseDates(input: Pick<TripInput, "startDate" | "endDate">) {
  return {
    startDate: input.startDate ? new Date(`${input.startDate}T00:00:00Z`) : null,
    endDate: input.endDate ? new Date(`${input.endDate}T00:00:00Z`) : null,
  };
}

/** Creates a trip owned by the actor. Names are unique per owner (not globally). */
export async function createTrip(actorId: string, input: TripInput): Promise<TripView> {
  const name = input.name.trim();
  if (!name) throw new Error("name is required");
  const existing = await db.trip.findUnique({ where: { ownerId_name: { ownerId: actorId, name } } });
  if (existing) throw new Error("a trip with that name already exists");

  try {
    return await db.$transaction(async (tx) => {
      const trip = await tx.trip.create({
        data: { name, ownerId: actorId, destination: input.destination ?? null, ...parseDates(input) },
        include: TRIP_META,
      });
      await tx.auditLog.create({
        data: { actorId, action: "trip.create", targetType: "Trip", targetId: trip.id, detail: { name } },
      });
      return toView(trip);
    });
  } catch (e) {
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") throw new Error("a trip with that name already exists");
    throw e;
  }
}

/** The owner's trips only (Plan 22 — trips are personal), newest first. */
export async function listTrips(ownerId: string): Promise<TripView[]> {
  const trips = await db.trip.findMany({ where: { ownerId }, include: TRIP_META, orderBy: { createdAt: "desc" } });
  return trips.map(toView);
}

async function ownedTrip(actorId: string, id: string) {
  const trip = await db.trip.findFirst({ where: { id, ownerId: actorId }, include: TRIP_META });
  if (!trip) throw new Error("trip not found");
  return trip;
}

export async function updateTrip(actorId: string, id: string, patch: Partial<TripInput>): Promise<TripView> {
  const trip = await ownedTrip(actorId, id);
  const data: Prisma.TripUpdateInput = {};
  if (patch.name !== undefined) {
    const name = patch.name.trim();
    if (!name) throw new Error("name is required");
    if (name !== trip.name) {
      const clash = await db.trip.findUnique({ where: { ownerId_name: { ownerId: actorId, name } } });
      if (clash) throw new Error("a trip with that name already exists");
    }
    data.name = name;
  }
  if (patch.destination !== undefined) data.destination = patch.destination || null;
  if (patch.startDate !== undefined) data.startDate = patch.startDate ? new Date(`${patch.startDate}T00:00:00Z`) : null;
  if (patch.endDate !== undefined) data.endDate = patch.endDate ? new Date(`${patch.endDate}T00:00:00Z`) : null;

  try {
    const [updated] = await db.$transaction([
      db.trip.update({ where: { id: trip.id }, data, include: TRIP_META }),
      db.auditLog.create({
        data: { actorId, action: "trip.update", targetType: "Trip", targetId: trip.id, detail: JSON.parse(JSON.stringify(patch)) },
      }),
    ]);
    return toView(updated as TripWithMeta);
  } catch (e) {
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") throw new Error("a trip with that name already exists");
    throw e;
  }
}

/** Owner-only; refuses while any receipt still references the trip. */
export async function deleteTrip(actorId: string, id: string): Promise<void> {
  const trip = await ownedTrip(actorId, id);
  if (trip._count.receipts > 0) {
    throw new Error(`trip is in use by ${trip._count.receipts} receipt${trip._count.receipts === 1 ? "" : "s"} — remove them from the trip first`);
  }
  await db.$transaction(async (tx) => {
    // The zero-receipts check above is a pre-check, not itself race-safe: a receipt could
    // be attached to this trip between that read and this transaction. Receipt.tripId's FK
    // is `ON DELETE SET NULL` (see prisma/migrations/*/migration.sql), NOT RESTRICT, so a
    // plain `delete` here would silently succeed and silently detach that just-added
    // receipt instead of refusing. The `receipts: { none: {} }` predicate is re-evaluated
    // atomically under the row lock this deleteMany takes, so it can't lose that race:
    // either it still matches zero receipts and the delete commits, or it now matches one
    // and deleteMany affects zero rows — `count !== 1` then throws /in use/, which rolls
    // back the whole transaction (audit row included), leaving the trip and the
    // newly-attached receipt's tripId both intact.
    const deleted = await tx.trip.deleteMany({ where: { id: trip.id, receipts: { none: {} } } });
    if (deleted.count !== 1) throw new Error("trip is in use — a receipt was just added to it");
    await tx.auditLog.create({
      data: { actorId, action: "trip.delete", targetType: "Trip", targetId: trip.id, detail: { name: trip.name } },
    });
  });
}

/** Finance query screen: every owner's trips, labelled, label-asc. The label carries the
 *  owner tag, so this is the one legitimately cross-person trip surface. */
export async function listTripsForFinance(): Promise<{ id: string; label: string }[]> {
  const trips = await db.trip.findMany({ include: { owner: { select: { email: true } } } });
  return trips
    .map((t) => ({ id: t.id, label: tripLabel(t, t.owner) }))
    .sort((a, b) => a.label.localeCompare(b.label));
}
