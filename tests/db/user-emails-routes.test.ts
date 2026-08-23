import { describe, it, expect, vi, afterAll } from "vitest";
import { NextRequest } from "next/server";
import { PrismaClient, Role } from "@prisma/client";

vi.mock("@/auth", () => ({ auth: vi.fn(), signIn: vi.fn(), signOut: vi.fn() }));
vi.mock("@/lib/email/smtp2go", () => ({ sendEmail: vi.fn().mockResolvedValue({ skipped: true }) }));

import { auth } from "@/auth";
import { GET as listRoute, POST as addRoute } from "@/app/api/profile/emails/route";
import { PUT as confirmRoute, DELETE as removeRoute } from "@/app/api/profile/emails/[id]/route";
import { POST as resendRoute } from "@/app/api/profile/emails/[id]/resend/route";
import { DELETE as adminRemoveRoute } from "@/app/api/admin/users/[id]/emails/[emailId]/route";

const mockedAuth = vi.mocked(auth);
const db = new PrismaClient();
afterAll(() => db.$disconnect());

async function mkUser(tag: string, role: Role = Role.EMPLOYEE) {
  return db.user.create({
    data: { entraOid: `uer-${tag}-${Date.now()}-${Math.random()}`, email: `${tag}-${Date.now()}-${Math.random()}@uer.test`, displayName: tag, role },
  });
}
function asUser(u: { id: string; role: Role }) {
  mockedAuth.mockResolvedValue({ user: { id: u.id, role: u.role } } as never);
}
function json(url: string, method: string, body?: unknown) {
  return new NextRequest(`http://localhost${url}`, {
    method,
    headers: { "Content-Type": "application/json", Origin: "http://localhost:3000" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}
function params<T extends Record<string, string>>(p: T) {
  return { params: Promise.resolve(p) };
}
const uniq = (t: string) => `${t}-${Date.now()}-${Math.floor(Math.random() * 1e6)}@personal-uer.test`;

describe("/api/profile/emails", () => {
  it("401 without a session", async () => {
    mockedAuth.mockResolvedValue(null as never);
    expect((await listRoute()).status).toBe(401);
    expect((await addRoute(json("/api/profile/emails", "POST", { email: "a@b.co" }))).status).toBe(401);
  });

  it("POST adds (201) and GET lists it as pending; PUT with the right code verifies; DELETE removes", async () => {
    const user = await mkUser("flow");
    asUser(user);
    const addr = uniq("flow");

    const added = await addRoute(json("/api/profile/emails", "POST", { email: addr }));
    expect(added.status).toBe(201);
    const { email } = await added.json();
    expect(email.email).toBe(addr);
    expect(email.verifiedAt).toBeNull();

    const listed = await (await listRoute()).json();
    expect(listed.emails.map((e: { email: string }) => e.email)).toContain(addr);

    const row = await db.userEmail.findUniqueOrThrow({ where: { id: email.id } });
    const confirmed = await confirmRoute(json(`/api/profile/emails/${email.id}`, "PUT", { code: row.code }), params({ id: email.id }));
    expect(confirmed.status).toBe(200);
    expect((await confirmed.json()).email.verifiedAt).not.toBeNull();

    const removed = await removeRoute(json(`/api/profile/emails/${email.id}`, "DELETE"), params({ id: email.id }));
    expect(removed.status).toBe(204);
    expect(await db.userEmail.findUnique({ where: { id: email.id } })).toBeNull();
  });

  it("400 with the lib message on invalid input / wrong code; 400 on non-strict body", async () => {
    const user = await mkUser("bad");
    asUser(user);
    const bad = await addRoute(json("/api/profile/emails", "POST", { email: "nope" }));
    expect(bad.status).toBe(400);
    expect((await bad.json()).error).toMatch(/invalid email/);

    const extra = await addRoute(json("/api/profile/emails", "POST", { email: uniq("x"), extra: 1 }));
    expect(extra.status).toBe(400);

    const ok = await (await addRoute(json("/api/profile/emails", "POST", { email: uniq("code") }))).json();
    await db.userEmail.update({ where: { id: ok.email.id }, data: { code: "123456" } }); // pin the code so the wrong guess is deterministic
    const wrong = await confirmRoute(json(`/api/profile/emails/${ok.email.id}`, "PUT", { code: "654321" }), params({ id: ok.email.id }));
    expect(wrong.status).toBe(400);
    expect((await wrong.json()).error).toMatch(/invalid verification code/);
  });

  it("resend: 400 /please wait/ immediately after add; 204 for own pending row once outside the cooldown; 400 /not found/ for someone else's", async () => {
    const user = await mkUser("rs");
    const other = await mkUser("rs-other");
    asUser(user);
    const ok = await (await addRoute(json("/api/profile/emails", "POST", { email: uniq("rs") }))).json();

    const throttled = await resendRoute(json(`/api/profile/emails/${ok.email.id}/resend`, "POST"), params({ id: ok.email.id }));
    expect(throttled.status).toBe(400);
    expect((await throttled.json()).error).toMatch(/please wait/);

    // Outside RESEND_COOLDOWN_SECONDS (backdate the row's code by 61s), the same resend succeeds.
    await db.userEmail.update({ where: { id: ok.email.id }, data: { code: "000000", codeExpiresAt: new Date(Date.now() + (10 * 60 - 61) * 1000) } });
    expect((await resendRoute(json(`/api/profile/emails/${ok.email.id}/resend`, "POST"), params({ id: ok.email.id }))).status).toBe(204);

    asUser(other);
    const res = await resendRoute(json(`/api/profile/emails/${ok.email.id}/resend`, "POST"), params({ id: ok.email.id }));
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/not found/);
  });

  it("ownership: another user cannot confirm or delete my row", async () => {
    const owner = await mkUser("own");
    const other = await mkUser("own-other");
    asUser(owner);
    const ok = await (await addRoute(json("/api/profile/emails", "POST", { email: uniq("own") }))).json();
    const row = await db.userEmail.findUniqueOrThrow({ where: { id: ok.email.id } });

    asUser(other);
    expect((await confirmRoute(json("/x", "PUT", { code: row.code }), params({ id: ok.email.id }))).status).toBe(400);
    expect((await removeRoute(json("/x", "DELETE"), params({ id: ok.email.id }))).status).toBe(400);
    expect(await db.userEmail.findUnique({ where: { id: ok.email.id } })).not.toBeNull();
  });
});

describe("DELETE /api/admin/users/[id]/emails/[emailId]", () => {
  it("403 for a non-admin; 204 for admin, row gone, audit actor = admin", async () => {
    const admin = await mkUser("adm", Role.ADMIN);
    const emp = await mkUser("adm-emp");
    const other = await mkUser("adm-fin", Role.FINANCE);
    asUser(emp);
    const ok = await (await addRoute(json("/api/profile/emails", "POST", { email: uniq("adm") }))).json();

    asUser(other);
    expect((await adminRemoveRoute(json("/x", "DELETE"), params({ id: emp.id, emailId: ok.email.id }))).status).toBe(403);

    asUser(admin);
    expect((await adminRemoveRoute(json("/x", "DELETE"), params({ id: emp.id, emailId: ok.email.id }))).status).toBe(204);
    expect(await db.userEmail.findUnique({ where: { id: ok.email.id } })).toBeNull();
    const audit = await db.auditLog.findFirst({ where: { action: "user.alt_email_removed", targetId: emp.id, actorId: admin.id } });
    expect(audit?.detail).toMatchObject({ byAdmin: true });
  });

  it("400 /not found/ when the emailId doesn't belong to the [id] user", async () => {
    const admin = await mkUser("adm2", Role.ADMIN);
    const a = await mkUser("adm2-a");
    const b = await mkUser("adm2-b");
    asUser(a);
    const ok = await (await addRoute(json("/api/profile/emails", "POST", { email: uniq("adm2") }))).json();
    asUser(admin);
    const res = await adminRemoveRoute(json("/x", "DELETE"), params({ id: b.id, emailId: ok.email.id }));
    expect(res.status).toBe(400);
    expect(await db.userEmail.findUnique({ where: { id: ok.email.id } })).not.toBeNull();
  });
});
