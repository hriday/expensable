import { describe, it, expect } from "vitest";
import { redactAuditDetail, maskPhone, maskEmail } from "@/lib/redact";

describe("maskPhone / maskEmail", () => {
  it("masks a phone to last-4 with a country-code hint", () => {
    expect(maskPhone("+15195554821")).toBe("+1***4821");
    expect(maskPhone("5195554821")).toBe("***4821");
  });

  it("masks an email local part, keeping the first char + domain", () => {
    expect(maskEmail("john.doe@example.com")).toBe("j***@example.com");
    expect(maskEmail("a@b.com")).toBe("a***@b.com");
  });
});

describe("redactAuditDetail", () => {
  it("masks phone", () => {
    const out = redactAuditDetail("user.phone_verified", { phone: "+15195554821" }) as { phone: string };
    expect(out.phone).toBe("+1***4821");
    expect(JSON.stringify(out)).not.toContain("5195554821");
  });

  it("masks from / to / email", () => {
    const from = redactAuditDetail("inbound_email.accepted", { from: "victim@corp.com", count: 1 }) as {
      from: string;
      count: number;
    };
    expect(from.from).toBe("v***@corp.com");
    expect(from.count).toBe(1);

    const email = redactAuditDetail("user.alt_email_added", { email: "personal@gmail.com" }) as { email: string };
    expect(email.email).toBe("p***@gmail.com");

    const to = redactAuditDetail("email.failed", { to: "boss@corp.com", subject: "x" }) as { to: string };
    expect(to.to).toBe("b***@corp.com");
  });

  it("strips provider error strings / raw response bodies", () => {
    const out = redactAuditDetail("report.notify_failed", {
      to: "unqueued",
      subject: "report-decided",
      error: "SMTP2GO 401: {\"data\":{\"error\":\"bad api key\"}}",
    }) as { error: string };
    expect(out.error).toBe("[redacted]");
    expect(JSON.stringify(out)).not.toContain("bad api key");
  });

  it("leaves banking's { changed: [...] } field-name-only detail alone (no over-redaction)", () => {
    const detail = { changed: ["transitNumber", "institutionNumber", "accountNumber", "confirmedAt"] };
    expect(redactAuditDetail("banking.update", detail)).toEqual(detail);
  });

  it("returns non-object details unchanged", () => {
    expect(redactAuditDetail("x", null)).toBe(null);
    expect(redactAuditDetail("x", "a string")).toBe("a string");
    expect(redactAuditDetail("x", 42)).toBe(42);
  });
});
