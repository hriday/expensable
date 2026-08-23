import { describe, it, expect, vi, afterAll } from "vitest";
import { NextRequest } from "next/server";
import { PrismaClient, Role } from "@prisma/client";
import { exportConfig, type ConfigBundle } from "@/lib/config-io";

vi.mock("@/auth", () => ({ auth: vi.fn(), signIn: vi.fn(), signOut: vi.fn() }));

import { auth } from "@/auth";
import { GET, POST } from "@/app/api/admin/config/route";

const mockedAuth = vi.mocked(auth);
const db = new PrismaClient();
afterAll(() => db.$disconnect());

async function mkUser(tag: string, role: Role = Role.ADMIN) {
  return db.user.create({
    data: { entraOid: `cfgrt-${tag}-${Date.now()}-${Math.random()}`, email: `${tag}-${Date.now()}-${Math.random()}@cfgrt.test`, displayName: tag, role },
  });
}
function asUser(u: { id: string; role: Role }) {
  mockedAuth.mockResolvedValue({ user: { id: u.id, role: u.role } } as never);
}
function getReq(url: string) {
  return new NextRequest(`http://localhost:3000${url}`);
}
function postReq(url: string, body: unknown, contentType = "application/json") {
  return new NextRequest(`http://localhost:3000${url}`, {
    method: "POST",
    headers: { "Content-Type": contentType, Origin: "http://localhost:3000" },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

describe("GET /api/admin/config", () => {
  it("403s for a non-admin", async () => {
    const emp = await mkUser("get-emp", Role.EMPLOYEE);
    asUser(emp);
    const res = await GET(getReq("/api/admin/config"));
    expect(res.status).toBe(403);
  });

  it("200s a JSON config bundle for an admin", async () => {
    const admin = await mkUser("get-adm");
    asUser(admin);
    const res = await GET(getReq("/api/admin/config"));
    expect(res.status).toBe(200);
    const body = (await res.json()) as ConfigBundle;
    expect(body.schemaVersion).toBe(1);
    expect(Array.isArray(body.entities)).toBe(true);
    expect(Array.isArray(body.departments)).toBe(true);
    expect(Array.isArray(body.categories)).toBe(true);

    const audit = await db.auditLog.findFirst({
      where: { action: "config.exported", actorId: admin.id, targetId: "config" },
      orderBy: { createdAt: "desc" },
    });
    expect(audit).not.toBeNull();
    expect((audit?.detail as { format: string })?.format).toBe("json");
  });

  it("?format=csv returns text/csv with nosniff + Content-Disposition", async () => {
    const admin = await mkUser("get-csv");
    asUser(admin);
    const res = await GET(getReq("/api/admin/config?format=csv"));
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toMatch(/^text\/csv/);
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(res.headers.get("Content-Disposition")).toBe('attachment; filename="categories.csv"');
    const text = await res.text();
    expect(text.split("\n")[0].trim()).toBe("name,description,sageCode,active");
  });
});

describe("POST /api/admin/config", () => {
  it("403s for a non-admin", async () => {
    const emp = await mkUser("post-emp", Role.EMPLOYEE);
    asUser(emp);
    const bundle = await exportConfig();
    const res = await POST(postReq("/api/admin/config", bundle));
    expect(res.status).toBe(403);
  });

  it("200s {imported} for a valid bundle and audits config.imported with the actor and counts", async () => {
    const admin = await mkUser("post-ok");
    asUser(admin);
    const bundle = await exportConfig();

    const res = await POST(postReq("/api/admin/config", bundle));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.imported).toEqual({
      entities: bundle.entities.length,
      departments: bundle.departments.length,
      categories: bundle.categories.length,
      settings: expect.any(Number),
    });

    const audit = await db.auditLog.findFirst({
      where: { action: "config.imported", actorId: admin.id, targetId: "config" },
      orderBy: { createdAt: "desc" },
    });
    expect(audit).not.toBeNull();
    expect((audit?.detail as { format: string; categories: number })?.format).toBe("json");
    expect((audit?.detail as { categories: number })?.categories).toBe(bundle.categories.length);
  });

  it("400s a bad bundle (with no partial write) and does not audit config.imported", async () => {
    const admin = await mkUser("post-bad");
    asUser(admin);
    const before = await exportConfig();

    // Break the exactly-one-default-entity guard: mark every entity as non-default.
    const bad: ConfigBundle = { ...before, entities: before.entities.map((e) => ({ ...e, isDefault: false })) };

    const res = await POST(postReq("/api/admin/config", bad));
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toMatch(/default/i);

    const after = await exportConfig();
    expect(after).toEqual(before);

    const audit = await db.auditLog.findFirst({ where: { action: "config.imported", actorId: admin.id }, orderBy: { createdAt: "desc" } });
    expect(audit).toBeNull();
  });

  it("400s a malformed JSON body", async () => {
    const admin = await mkUser("post-malformed");
    asUser(admin);
    const res = await POST(postReq("/api/admin/config", "not json {"));
    expect(res.status).toBe(400);
  });

  it("?format=csv imports ONLY categories (no settings/entities churn) and audits config.imported once", async () => {
    const admin = await mkUser("post-csv");
    asUser(admin);

    // Snapshot state the CSV import must NOT touch: an unrelated setting's row (via a full
    // exportConfig bundle for a value comparison) and one Entity's updatedAt, plus the
    // current count of settings.update audit rows.
    const before = await exportConfig();
    const entityBefore = await db.entity.findFirstOrThrow({ orderBy: { code: "asc" } });
    const settingsAuditCountBefore = await db.auditLog.count({ where: { action: "settings.update" } });

    const name = `CSV-Cat-${Date.now()}-${Math.random()}`;
    const csv = `name,description,sageCode,active\n${name},CSV import test,SAGECSV,true\n`;

    const res = await POST(postReq("/api/admin/config?format=csv", csv, "text/csv"));
    expect(res.status).toBe(200);
    const body = await res.json();
    // categories-only import: the response shape has no entities/departments/settings keys.
    expect(body.imported).toEqual({ categories: 1 });

    const category = await db.category.findUnique({ where: { name } });
    expect(category?.sageCode).toBe("SAGECSV");
    expect(category?.active).toBe(true);

    // Proof of no-churn: settings and entities are byte-for-byte unchanged, and no
    // settings.update audit row was created by this import.
    const after = await exportConfig();
    expect(after.general).toEqual(before.general);
    expect(after.sage).toEqual(before.sage);
    expect(after.rules).toEqual(before.rules);
    expect(after.branding).toEqual(before.branding);
    const entityAfter = await db.entity.findUniqueOrThrow({ where: { id: entityBefore.id } });
    expect(entityAfter.updatedAt).toEqual(entityBefore.updatedAt);
    const settingsAuditCountAfter = await db.auditLog.count({ where: { action: "settings.update" } });
    expect(settingsAuditCountAfter).toBe(settingsAuditCountBefore);

    // Exactly one config.imported audit row for this call, with only the categories count.
    const audits = await db.auditLog.findMany({ where: { action: "config.imported", actorId: admin.id }, orderBy: { createdAt: "desc" } });
    expect(audits).toHaveLength(1);
    expect(audits[0].detail).toEqual({ format: "csv", categories: 1 });
  });
});
