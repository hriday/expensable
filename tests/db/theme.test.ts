import { describe, it, expect, afterAll, vi } from "vitest";
import { NextRequest } from "next/server";
import { PrismaClient } from "@prisma/client";

vi.mock("@/auth", () => ({
  auth: vi.fn(),
  signIn: vi.fn(),
  signOut: vi.fn(),
}));

import { auth } from "@/auth";
import { PATCH } from "@/app/api/profile/theme/route";

const mockedAuth = vi.mocked(auth);
const db = new PrismaClient();
afterAll(() => db.$disconnect());

function session(userId: string) {
  return { user: { id: userId, role: "EMPLOYEE" } };
}

async function mkUser(tag: string) {
  return db.user.create({
    data: {
      entraOid: `theme-${tag}-${Date.now()}-${Math.random()}`,
      email: `theme-${tag}-${Date.now()}-${Math.random()}@theme.test`,
      displayName: tag,
    },
  });
}

function patchReq(body: unknown) {
  return new NextRequest("http://localhost:3000/api/profile/theme", {
    method: "PATCH",
    body: JSON.stringify(body),
    headers: { Origin: "http://localhost:3000" },
  });
}

describe("PATCH /api/profile/theme", () => {
  it("401s when unauthenticated", async () => {
    mockedAuth.mockResolvedValue(null as never);
    const res = await PATCH(patchReq({ theme: "DARK" }));
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "unauthorized" });
  });

  it("defaults a new user to SYSTEM", async () => {
    const user = await mkUser("default1");
    expect(user.themePreference).toBe("SYSTEM");
  });

  it("sets the session user's own theme preference and returns it", async () => {
    const user = await mkUser("set1");
    mockedAuth.mockResolvedValue(session(user.id) as never);

    const res = await PATCH(patchReq({ theme: "DARK" }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ theme: "DARK" });

    const reloaded = await db.user.findUniqueOrThrow({ where: { id: user.id } });
    expect(reloaded.themePreference).toBe("DARK");
  });

  it("round-trips LIGHT and SYSTEM", async () => {
    const user = await mkUser("set2");
    mockedAuth.mockResolvedValue(session(user.id) as never);

    let res = await PATCH(patchReq({ theme: "LIGHT" }));
    expect(await res.json()).toEqual({ theme: "LIGHT" });

    res = await PATCH(patchReq({ theme: "SYSTEM" }));
    expect(await res.json()).toEqual({ theme: "SYSTEM" });
  });

  it("400s an invalid theme value", async () => {
    const user = await mkUser("bad1");
    mockedAuth.mockResolvedValue(session(user.id) as never);

    const res = await PATCH(patchReq({ theme: "PURPLE" }));
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBeDefined();
  });

  it("400s a missing theme field", async () => {
    const user = await mkUser("bad2");
    mockedAuth.mockResolvedValue(session(user.id) as never);

    const res = await PATCH(patchReq({}));
    expect(res.status).toBe(400);
  });

  it("400s invalid JSON body", async () => {
    const user = await mkUser("bad3");
    mockedAuth.mockResolvedValue(session(user.id) as never);

    const req = new NextRequest("http://localhost:3000/api/profile/theme", {
      method: "PATCH",
      body: "not json",
      headers: { Origin: "http://localhost:3000" },
    });
    const res = await PATCH(req);
    expect(res.status).toBe(400);
  });

  it("only updates the session user, never another user's row", async () => {
    const user = await mkUser("victim1");
    const other = await mkUser("other1");
    mockedAuth.mockResolvedValue(session(user.id) as never);

    await PATCH(patchReq({ theme: "DARK" }));

    const otherReloaded = await db.user.findUniqueOrThrow({ where: { id: other.id } });
    expect(otherReloaded.themePreference).toBe("SYSTEM");
  });
});
