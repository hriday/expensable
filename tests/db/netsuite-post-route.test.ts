import { describe, it, expect, afterAll, beforeEach, vi } from "vitest";
import { NextRequest } from "next/server";
import { PrismaClient, Role } from "@prisma/client";

// The post/void routes just build an ExportContext and hand off to netsuiteOnlineAdapter — the
// adapter's behavior is covered in tests/db/netsuite-adapter.test.ts. Here the adapter is mocked
// so these tests only assert route responsibilities: auth ordering, config validation before
// dispatch, ctx shape, response shape/status. Mirrors tests/db/sage-post-route.test.ts.
vi.mock("@/auth", () => ({ auth: vi.fn(), signIn: vi.fn(), signOut: vi.fn() }));
vi.mock("@/lib/integrations/netsuite/adapter", () => ({
  netsuiteOnlineAdapter: {
    id: "netsuite-online",
    label: "NetSuite (live sync)",
    kind: "live",
    configSchema: [],
    validateConfig: vi.fn(),
    post: vi.fn(),
    void: vi.fn(),
  },
}));

import { auth } from "@/auth";
import { setSetting } from "@/lib/settings";
import { netsuiteOnlineAdapter } from "@/lib/integrations/netsuite/adapter";
import { POST as postHandler } from "@/app/api/finance/integrations/netsuite/post/route";
import { POST as voidHandler } from "@/app/api/finance/integrations/netsuite/void/route";

const mockedAuth = vi.mocked(auth);
const mockedValidateConfig = vi.mocked(netsuiteOnlineAdapter.validateConfig);
const mockedPost = vi.mocked(netsuiteOnlineAdapter.post);
const mockedVoid = vi.mocked(netsuiteOnlineAdapter.void);

const db = new PrismaClient();
afterAll(async () => {
  await db.appSetting.deleteMany({ where: { key: { in: ["exportConfig", "activeExportTarget"] } } });
  await db.$disconnect();
});
beforeEach(async () => {
  vi.clearAllMocks();
  await db.appSetting.deleteMany({ where: { key: "exportConfig" } });
});

function session(user: { id: string; role: Role }) {
  return { user: { id: user.id, role: user.role } };
}
async function mkUser(tag: string, role: Role = Role.EMPLOYEE) {
  return db.user.create({ data: { email: `ns-route-${tag}-${Date.now()}-${Math.random()}@ns-route.test`, displayName: tag, role } });
}
function req(path: string, body: unknown, opts: { origin?: string | null } = {}): NextRequest {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  const origin = opts.origin === undefined ? "http://localhost:3000" : opts.origin;
  if (origin) headers.Origin = origin;
  return new NextRequest(`http://localhost:3000${path}`, { method: "POST", headers, body: JSON.stringify(body) });
}

describe("POST /api/finance/integrations/netsuite/post", () => {
  it("rejects a missing Origin (403, before role/adapter)", async () => {
    mockedAuth.mockResolvedValue(session(await mkUser("noorigin", Role.FINANCE)) as never);
    const res = await postHandler(req("/api/finance/integrations/netsuite/post", { reportIds: ["r1"] }, { origin: null }));
    expect(res.status).toBe(403);
    expect(mockedValidateConfig).not.toHaveBeenCalled();
    expect(mockedPost).not.toHaveBeenCalled();
  });

  it("forbids a non-FINANCE/ADMIN actor (403)", async () => {
    mockedAuth.mockResolvedValue(session(await mkUser("employee", Role.EMPLOYEE)) as never);
    const res = await postHandler(req("/api/finance/integrations/netsuite/post", { reportIds: ["r1"] }));
    expect(res.status).toBe(403);
    expect(mockedPost).not.toHaveBeenCalled();
  });

  it("invalid config (no subsidiaryMap) → 4xx from validateConfig, before any post", async () => {
    mockedAuth.mockResolvedValue(session(await mkUser("badconfig", Role.FINANCE)) as never);
    mockedValidateConfig.mockImplementation(() => {
      throw new Error("invalid netsuite-online config: subsidiaryMap is required (entity code → subsidiary id)");
    });
    const res = await postHandler(req("/api/finance/integrations/netsuite/post", { reportIds: ["r1"] }));
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/subsidiaryMap/);
    expect(mockedPost).not.toHaveBeenCalled();
  });

  it("valid FINANCE post → 200 with results, ctx built from settings/actor", async () => {
    const finance = await mkUser("poster", Role.FINANCE);
    await setSetting(finance.id, "exportConfig", JSON.stringify({ "netsuite-online": { payeeMode: "single", singleVendorId: "42", subsidiaryMap: { CA: "1" } } }));
    mockedAuth.mockResolvedValue(session(finance) as never);
    mockedValidateConfig.mockImplementation(() => {});
    mockedPost.mockResolvedValue([{ reportId: "r1", ok: true, externalId: "100" }]);

    const res = await postHandler(req("/api/finance/integrations/netsuite/post", { reportIds: ["r1"] }));
    expect(res.status).toBe(200);
    expect((await res.json()).results).toEqual([{ reportId: "r1", ok: true, externalId: "100" }]);
    const [reportIds, ctx] = mockedPost.mock.calls[0];
    expect(reportIds).toEqual(["r1"]);
    expect(ctx).toMatchObject({ actorId: finance.id, reexport: false, targetId: "netsuite-online", config: { payeeMode: "single", singleVendorId: "42", subsidiaryMap: { CA: "1" } } });
  });

  it("a partial post (one ok, one not) still returns 200", async () => {
    mockedAuth.mockResolvedValue(session(await mkUser("partial", Role.FINANCE)) as never);
    mockedValidateConfig.mockImplementation(() => {});
    mockedPost.mockResolvedValue([{ reportId: "r1", ok: true, externalId: "1" }, { reportId: "r2", ok: false, error: "boom" }]);
    const res = await postHandler(req("/api/finance/integrations/netsuite/post", { reportIds: ["r1", "r2"] }));
    expect(res.status).toBe(200);
    expect((await res.json()).results.map((r: { ok: boolean }) => r.ok)).toEqual([true, false]);
  });
});

describe("POST /api/finance/integrations/netsuite/void", () => {
  it("void as FINANCE → 200 { ok: true }", async () => {
    const finance = await mkUser("voider", Role.FINANCE);
    mockedAuth.mockResolvedValue(session(finance) as never);
    mockedVoid.mockResolvedValue(undefined);
    const res = await voidHandler(req("/api/finance/integrations/netsuite/void", { reportId: "r1" }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(mockedVoid).toHaveBeenCalledWith("r1", expect.objectContaining({ actorId: finance.id, targetId: "netsuite-online" }));
  });

  it("void as EMPLOYEE → 403, nothing voided", async () => {
    mockedAuth.mockResolvedValue(session(await mkUser("void-employee", Role.EMPLOYEE)) as never);
    const res = await voidHandler(req("/api/finance/integrations/netsuite/void", { reportId: "r1" }));
    expect(res.status).toBe(403);
    expect(mockedVoid).not.toHaveBeenCalled();
  });
});
