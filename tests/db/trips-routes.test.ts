import { describe, it, expect, vi, afterAll } from "vitest";
import { NextRequest } from "next/server";
import { PrismaClient } from "@prisma/client";

vi.mock("@/auth", () => ({ auth: vi.fn(), signIn: vi.fn(), signOut: vi.fn() }));

import { auth } from "@/auth";
import { GET as listRoute, POST as createRoute } from "@/app/api/trips/route";
import { PATCH as patchRoute, DELETE as deleteRoute } from "@/app/api/trips/[id]/route";
import { POST as createReportRoute } from "@/app/api/reports/route";

const mockedAuth = vi.mocked(auth);
const db = new PrismaClient();
afterAll(() => db.$disconnect());

async function mkUser(tag: string) {
  return db.user.create({
    data: { entraOid: `trr-${tag}-${Date.now()}-${Math.random()}`, email: `${tag}-${Date.now()}-${Math.floor(Math.random() * 1e6)}@trr.test`, displayName: tag },
  });
}
const asUser = (u: { id: string }) => mockedAuth.mockResolvedValue({ user: { id: u.id, role: "EMPLOYEE" } } as never);
const json = (url: string, method: string, body?: unknown) =>
  new NextRequest(`http://localhost${url}`, {
    method,
    headers: { "Content-Type": "application/json", Origin: "http://localhost:3000" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
const params = <T extends Record<string, string>>(p: T) => ({ params: Promise.resolve(p) });
const uniq = (t: string) => `${t}-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;

describe("/api/trips", () => {
  it("401 without a session; GET lists only own trips with labels", async () => {
    mockedAuth.mockResolvedValue(null as never);
    expect((await listRoute()).status).toBe(401);

    const me = await mkUser("me");
    const other = await mkUser("other");
    asUser(other);
    await createRoute(json("/api/trips", "POST", { name: uniq("theirs") }));
    asUser(me);
    const created = await createRoute(json("/api/trips", "POST", { name: uniq("mine") }));
    expect(created.status).toBe(201);
    const { trip } = await created.json();
    expect(trip.label).toContain(me.email.split("@")[0]);

    const listed = await (await listRoute()).json();
    expect(listed.trips.some((t: { id: string }) => t.id === trip.id)).toBe(true);
    expect(listed.trips.every((t: { label: string }) => t.label.includes(me.email.split("@")[0]))).toBe(true);
  });

  it("PATCH renames own (200); non-owner PATCH/DELETE → 400 /not found/; DELETE unreferenced → 204", async () => {
    const me = await mkUser("p");
    const other = await mkUser("p-other");
    asUser(me);
    const { trip } = await (await createRoute(json("/api/trips", "POST", { name: uniq("t") }))).json();

    const renamed = await patchRoute(json(`/api/trips/${trip.id}`, "PATCH", { name: uniq("t2") }), params({ id: trip.id }));
    expect(renamed.status).toBe(200);

    asUser(other);
    const stolen = await patchRoute(json(`/api/trips/${trip.id}`, "PATCH", { name: uniq("x") }), params({ id: trip.id }));
    expect(stolen.status).toBe(400);
    expect((await stolen.json()).error).toMatch(/not found/);
    expect((await deleteRoute(json("/x", "DELETE"), params({ id: trip.id }))).status).toBe(400);

    asUser(me);
    expect((await deleteRoute(json("/x", "DELETE"), params({ id: trip.id }))).status).toBe(204);
  });

  it("report create rejects a tripId key (strict zod)", async () => {
    const me = await mkUser("r");
    asUser(me);
    const res = await createReportRoute(json("/api/reports", "POST", { name: uniq("July2026"), tripId: "anything" }));
    expect(res.status).toBe(400);
  });

  it("401s PATCH and DELETE without a session", async () => {
    mockedAuth.mockResolvedValue(null as never);
    expect((await patchRoute(json("/api/trips/x", "PATCH", { name: uniq("x") }), params({ id: "x" }))).status).toBe(401);
    expect((await deleteRoute(json("/api/trips/x", "DELETE"), params({ id: "x" }))).status).toBe(401);
  });
});
