import { describe, it, expect, afterAll, beforeEach, vi } from "vitest";
import { NextRequest } from "next/server";
import { PrismaClient, Role } from "@prisma/client";

// Task 7: the post/void dispatch routes just build an ExportContext and hand off to
// sageIntacctLiveAdapter — the adapter's own post/void/validateConfig behavior is already
// covered end-to-end against a mock SageClient in tests/db/sage-adapter.test.ts. Here the
// adapter module itself is mocked so these tests only assert what the ROUTE is responsible for:
// auth ordering, config validation before dispatch, ctx shape, and response shape/status —
// never a real Sage call. Mirrors tests/db/xero-post-route.test.ts exactly.
vi.mock("@/auth", () => ({
  auth: vi.fn(),
  signIn: vi.fn(),
  signOut: vi.fn(),
}));

vi.mock("@/lib/integrations/sage/adapter", () => ({
  sageIntacctLiveAdapter: {
    id: "sage-intacct-live",
    label: "Sage Intacct (live sync)",
    kind: "live",
    configSchema: [],
    validateConfig: vi.fn(),
    post: vi.fn(),
    void: vi.fn(),
  },
}));

import { auth } from "@/auth";
import { setSetting } from "@/lib/settings";
import { sageIntacctLiveAdapter } from "@/lib/integrations/sage/adapter";
import { POST as postHandler } from "@/app/api/finance/integrations/sage/post/route";
import { POST as voidHandler } from "@/app/api/finance/integrations/sage/void/route";

const mockedAuth = vi.mocked(auth);
const mockedValidateConfig = vi.mocked(sageIntacctLiveAdapter.validateConfig);
const mockedPost = vi.mocked(sageIntacctLiveAdapter.post);
const mockedVoid = vi.mocked(sageIntacctLiveAdapter.void);

const db = new PrismaClient();
afterAll(async () => {
  // The last test in this file leaves exportConfig set (only beforeEach cleans, before each
  // test in THIS file) — without this, whichever db test file runs next inherits the leaked
  // AppSetting row. A leaked row here previously broke tests/db/admin-categories.test.ts.
  // Mirrors tests/db/xero-post-route.test.ts.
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
  return db.user.create({
    data: {
      email: `sage-route-${tag}-${Date.now()}-${Math.random()}@sage-route.test`,
      displayName: tag,
      role,
    },
  });
}

function req(
  path: string,
  body: unknown,
  opts: { origin?: string | null } = {}
): NextRequest {
  const url = `http://localhost:3000${path}`;
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  const origin = opts.origin === undefined ? "http://localhost:3000" : opts.origin;
  if (origin) headers.Origin = origin;
  return new NextRequest(url, { method: "POST", headers, body: JSON.stringify(body) });
}

describe("POST /api/finance/integrations/sage/post", () => {
  it("rejects a request with a missing Origin (403, before role/adapter)", async () => {
    const finance = await mkUser("noorigin", Role.FINANCE);
    mockedAuth.mockResolvedValue(session(finance) as never);

    const res = await postHandler(req("/api/finance/integrations/sage/post", { reportIds: ["r1"] }, { origin: null }));

    expect(res.status).toBe(403);
    expect(mockedValidateConfig).not.toHaveBeenCalled();
    expect(mockedPost).not.toHaveBeenCalled();
  });

  it("forbids a non-FINANCE/ADMIN actor (403), nothing posted", async () => {
    const employee = await mkUser("employee", Role.EMPLOYEE);
    mockedAuth.mockResolvedValue(session(employee) as never);

    const res = await postHandler(req("/api/finance/integrations/sage/post", { reportIds: ["r1"] }));

    expect(res.status).toBe(403);
    expect(mockedValidateConfig).not.toHaveBeenCalled();
    expect(mockedPost).not.toHaveBeenCalled();
  });

  it("invalid/empty live config → 4xx from validateConfig, before any post attempt", async () => {
    const finance = await mkUser("badconfig", Role.FINANCE);
    mockedAuth.mockResolvedValue(session(finance) as never);
    mockedValidateConfig.mockImplementation(() => {
      throw new Error("invalid sage-intacct-live config: singleVendorId is required in single payee mode");
    });

    const res = await postHandler(req("/api/finance/integrations/sage/post", { reportIds: ["r1"] }));

    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toMatch(/singleVendorId/);
    expect(mockedPost).not.toHaveBeenCalled();
  });

  it("valid FINANCE post → 200 with per-report ok, ctx built from settings/actor", async () => {
    const finance = await mkUser("poster", Role.FINANCE);
    await setSetting(
      finance.id,
      "exportConfig",
      JSON.stringify({ "sage-intacct-live": { payeeMode: "single", singleVendorId: "42" } })
    );
    mockedAuth.mockResolvedValue(session(finance) as never);
    mockedValidateConfig.mockImplementation(() => {});
    mockedPost.mockResolvedValue([
      { reportId: "r1", ok: true, externalId: "100" },
      { reportId: "r2", ok: false, error: "report already exported: r2" },
    ]);

    const res = await postHandler(req("/api/finance/integrations/sage/post", { reportIds: ["r1", "r2"] }));

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.results).toEqual([
      { reportId: "r1", ok: true, externalId: "100" },
      { reportId: "r2", ok: false, error: "report already exported: r2" },
    ]);

    expect(mockedPost).toHaveBeenCalledTimes(1);
    const [reportIds, ctx] = mockedPost.mock.calls[0];
    expect(reportIds).toEqual(["r1", "r2"]);
    expect(ctx).toMatchObject({
      actorId: finance.id,
      reexport: false,
      targetId: "sage-intacct-live",
      config: { payeeMode: "single", singleVendorId: "42" },
    });
  });

  it("a fully-partial post (one ok, one not) still returns 200", async () => {
    const finance = await mkUser("partial", Role.FINANCE);
    mockedAuth.mockResolvedValue(session(finance) as never);
    mockedValidateConfig.mockImplementation(() => {});
    mockedPost.mockResolvedValue([
      { reportId: "r1", ok: true, externalId: "1" },
      { reportId: "r2", ok: false, error: "boom" },
    ]);

    const res = await postHandler(req("/api/finance/integrations/sage/post", { reportIds: ["r1", "r2"] }));

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.results.map((r: { ok: boolean }) => r.ok)).toEqual([true, false]);
  });
});

describe("POST /api/finance/integrations/sage/void", () => {
  it("void as FINANCE → 200 { ok: true }", async () => {
    const finance = await mkUser("voider", Role.FINANCE);
    mockedAuth.mockResolvedValue(session(finance) as never);
    mockedVoid.mockResolvedValue(undefined);

    const res = await voidHandler(req("/api/finance/integrations/sage/void", { reportId: "r1" }));

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual({ ok: true });
    expect(mockedVoid).toHaveBeenCalledWith("r1", expect.objectContaining({ actorId: finance.id, targetId: "sage-intacct-live" }));
  });

  it("void as EMPLOYEE → 403, nothing voided", async () => {
    const employee = await mkUser("void-employee", Role.EMPLOYEE);
    mockedAuth.mockResolvedValue(session(employee) as never);

    const res = await voidHandler(req("/api/finance/integrations/sage/void", { reportId: "r1" }));

    expect(res.status).toBe(403);
    expect(mockedVoid).not.toHaveBeenCalled();
  });

  it("rejects a missing Origin (403, before role/adapter)", async () => {
    const finance = await mkUser("void-noorigin", Role.FINANCE);
    mockedAuth.mockResolvedValue(session(finance) as never);

    const res = await voidHandler(req("/api/finance/integrations/sage/void", { reportId: "r1" }, { origin: null }));

    expect(res.status).toBe(403);
    expect(mockedVoid).not.toHaveBeenCalled();
  });
});
