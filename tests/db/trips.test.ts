import { describe, it, expect, afterAll } from "vitest";
import { PrismaClient, ReceiptSource, ScanStatus } from "@prisma/client";
import { createTrip, listTrips, updateTrip, deleteTrip, tripLabel, listTripsForFinance } from "@/lib/trips";
import { defaultEntityId } from "@/lib/dimensions";

const db = new PrismaClient();
afterAll(() => db.$disconnect());

async function mkUser(tag: string) {
  return db.user.create({
    data: { entraOid: `tr-${tag}-${Date.now()}-${Math.random()}`, email: `${tag}-${Date.now()}-${Math.floor(Math.random() * 1e6)}@tr.test`, displayName: tag },
  });
}
async function mkReceipt(ownerId: string, tripId: string | null, createdAt = new Date()) {
  return db.receipt.create({
    data: {
      ownerId, tripId, createdAt, imagePath: "/tmp/x.png", source: ReceiptSource.WEB,
      scanStatus: ScanStatus.SCANNED, entityId: await defaultEntityId(),
    },
  });
}
const uniq = (t: string) => `${t}-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;

describe("tripLabel", () => {
  it("uses startDate year, email local part, and the short name", () => {
    const label = tripLabel(
      { name: "scale", startDate: new Date("2026-03-01T00:00:00Z"), createdAt: new Date("2025-12-31T00:00:00Z") },
      { email: "jordan@example.com" }
    );
    expect(label).toBe("2026 jordan : scale");
  });
  it("falls back to createdAt year when startDate is null", () => {
    const label = tripLabel(
      { name: "scale", startDate: null, createdAt: new Date("2025-12-31T00:00:00Z") },
      { email: "morgan.lee@example.com" }
    );
    expect(label).toBe("2025 morgan.lee : scale");
  });
});

describe("createTrip / listTrips", () => {
  it("scopes lists to the owner; same name allowed across owners, rejected within one", async () => {
    const a = await mkUser("a");
    const b = await mkUser("b");
    const name = uniq("vegas");
    const created = await createTrip(a.id, { name });
    await createTrip(b.id, { name }); // no cross-owner collision
    await expect(createTrip(a.id, { name })).rejects.toThrow(/already exists/);

    // Plan 22 correction: preserve (in spirit) the old file's explicit trip.create audit
    // assertion, which the brief's rewritten tests don't otherwise cover.
    const createAudit = await db.auditLog.findFirst({ where: { action: "trip.create", targetId: created.id } });
    expect(createAudit).not.toBeNull();
    expect(createAudit?.actorId).toBe(a.id);

    const aList = await listTrips(a.id);
    expect(aList.map((t) => t.name)).toContain(name);
    expect(aList.every((t) => t.label.includes(a.email.split("@")[0]))).toBe(true);
    expect((await listTrips(b.id)).some((t) => t.label.includes(a.email.split("@")[0]))).toBe(false);
  });

  it("active flag: recent endDate or recent receipts ⇒ active; old + unused ⇒ inactive", async () => {
    const u = await mkUser("act");
    const old = await createTrip(u.id, { name: uniq("old"), startDate: "2025-01-01", endDate: "2025-01-05" });
    const dateless = await createTrip(u.id, { name: uniq("dateless") });
    const oldButUsed = await createTrip(u.id, { name: uniq("used"), startDate: "2025-01-01", endDate: "2025-01-05" });
    await mkReceipt(u.id, oldButUsed.id); // created now → within 60d

    const byId = new Map((await listTrips(u.id)).map((t) => [t.id, t]));
    expect(byId.get(old.id)!.active).toBe(false);
    expect(byId.get(dateless.id)!.active).toBe(true);
    expect(byId.get(oldButUsed.id)!.active).toBe(true);
    expect(byId.get(oldButUsed.id)!.receiptCount).toBe(1);
  });

  // Fix round 1: the discriminating case the above test doesn't cover — a receipt exists,
  // but it's ALSO stale (>60d old), so neither leg of isActive's OR should fire.
  it("active flag: an old trip with only an old (>60d) receipt stays inactive", async () => {
    const u = await mkUser("act-old-receipt");
    const old = await createTrip(u.id, { name: uniq("old-with-old-receipt"), startDate: "2025-01-01", endDate: "2025-01-05" });
    await mkReceipt(u.id, old.id, new Date("2025-01-10T00:00:00Z")); // far outside the 60-day window

    const byId = new Map((await listTrips(u.id)).map((t) => [t.id, t]));
    expect(byId.get(old.id)!.active).toBe(false);
    expect(byId.get(old.id)!.receiptCount).toBe(1);
  });
});

describe("createTrip validation", () => {
  it("rejects an empty or whitespace-only name with /name is required/", async () => {
    const u = await mkUser("name-req");
    await expect(createTrip(u.id, { name: "" })).rejects.toThrow(/name is required/);
    await expect(createTrip(u.id, { name: "   " })).rejects.toThrow(/name is required/);
  });
});

describe("updateTrip / deleteTrip", () => {
  it("owner renames/edits (audited); rename collision rejected; non-owner gets not found", async () => {
    const u = await mkUser("upd");
    const other = await mkUser("upd-other");
    const t1 = await createTrip(u.id, { name: uniq("t1") });
    const t2name = uniq("t2");
    await createTrip(u.id, { name: t2name });

    const renamed = await updateTrip(u.id, t1.id, { name: uniq("t1-renamed"), destination: "YVR" });
    expect(renamed.destination).toBe("YVR");
    const audit = await db.auditLog.findFirst({ where: { action: "trip.update", targetId: t1.id } });
    expect(audit?.actorId).toBe(u.id);

    await expect(updateTrip(u.id, t1.id, { name: t2name })).rejects.toThrow(/already exists/);
    await expect(updateTrip(other.id, t1.id, { name: uniq("x") })).rejects.toThrow(/not found/);
  });

  it("delete: unreferenced ok + audited; referenced → in use; non-owner → not found", async () => {
    const u = await mkUser("del");
    const other = await mkUser("del-other");
    const empty = await createTrip(u.id, { name: uniq("empty") });
    const used = await createTrip(u.id, { name: uniq("used") });
    await mkReceipt(u.id, used.id);

    await expect(deleteTrip(other.id, empty.id)).rejects.toThrow(/not found/);
    await deleteTrip(u.id, empty.id);
    expect(await db.trip.findUnique({ where: { id: empty.id } })).toBeNull();
    expect(await db.auditLog.findFirst({ where: { action: "trip.delete", targetId: empty.id } })).not.toBeNull();
    await expect(deleteTrip(u.id, used.id)).rejects.toThrow(/in use/);
  });

  // Fix round 1: exercises the deleteMany's `receipts: { none: {} }` conditional-delete
  // path (not just the up-front _count pre-check) by having a receipt already attached by
  // the time deleteTrip runs — the same observable outcome (/in use/, trip untouched) a true
  // concurrent attach-during-delete race would produce, since that predicate is
  // re-evaluated fresh under the row lock regardless of when the receipt was attached.
  it("delete: a receipt attached to the trip still blocks delete with /in use/, trip left intact", async () => {
    const u = await mkUser("del-race");
    const trip = await createTrip(u.id, { name: uniq("race") });
    await mkReceipt(u.id, trip.id);

    await expect(deleteTrip(u.id, trip.id)).rejects.toThrow(/in use/);
    expect(await db.trip.findUnique({ where: { id: trip.id } })).not.toBeNull();
  });
});

describe("listTripsForFinance", () => {
  it("returns all owners' trips with labels", async () => {
    const a = await mkUser("fa");
    const b = await mkUser("fb");
    const ta = await createTrip(a.id, { name: uniq("fa-trip") });
    const tb = await createTrip(b.id, { name: uniq("fb-trip") });
    const all = await listTripsForFinance();
    const ids = all.map((t) => t.id);
    expect(ids).toContain(ta.id);
    expect(ids).toContain(tb.id);
    expect(all.find((t) => t.id === ta.id)!.label).toContain(a.email.split("@")[0]);

    const labels = all.map((t) => t.label);
    expect(labels).toEqual([...labels].sort((x, y) => x.localeCompare(y)));
  });
});
