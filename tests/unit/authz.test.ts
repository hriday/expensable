import { describe, it, expect } from "vitest";
import { canAccess } from "@/lib/authz";

describe("canAccess", () => {
  it("everyone sees expenses", () => {
    expect(canAccess("EMPLOYEE", "expenses")).toBe(true);
  });
  it("everyone sees reports", () => {
    expect(canAccess("EMPLOYEE", "reports")).toBe(true);
    expect(canAccess("FINANCE", "reports")).toBe(true);
    expect(canAccess("ADMIN", "reports")).toBe(true);
  });
  it("finance section is finance+admin only", () => {
    expect(canAccess("EMPLOYEE", "finance")).toBe(false);
    expect(canAccess("FINANCE", "finance")).toBe(true);
    expect(canAccess("ADMIN", "finance")).toBe(true);
  });
  it("admin section is admin only", () => {
    expect(canAccess("FINANCE", "admin")).toBe(false);
    expect(canAccess("ADMIN", "admin")).toBe(true);
  });

  it("audit section is auditor+finance+admin only", () => {
    expect(canAccess("AUDITOR", "audit")).toBe(true);
    expect(canAccess("FINANCE", "audit")).toBe(true);
    expect(canAccess("ADMIN", "audit")).toBe(true);
    expect(canAccess("EMPLOYEE", "audit")).toBe(false);
  });

  it("AUDITOR sees expenses/reports (harmless, real O365 user) but not approvals/finance/admin", () => {
    expect(canAccess("AUDITOR", "expenses")).toBe(true);
    expect(canAccess("AUDITOR", "reports")).toBe(true);
    expect(canAccess("AUDITOR", "approvals")).toBe(false);
    expect(canAccess("AUDITOR", "finance")).toBe(false);
    expect(canAccess("AUDITOR", "admin")).toBe(false);
  });

  it("everyone sees myspend (Plan 19 personal dashboard) - same role list as expenses/reports", () => {
    expect(canAccess("EMPLOYEE", "myspend")).toBe(true);
    expect(canAccess("FINANCE", "myspend")).toBe(true);
    expect(canAccess("ADMIN", "myspend")).toBe(true);
    expect(canAccess("AUDITOR", "myspend")).toBe(true);
  });
});
