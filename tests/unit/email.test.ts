import { describe, it, expect, vi, afterEach } from "vitest";
import { sendEmail } from "@/lib/email/smtp2go";
import { reportSubmittedEmail, reportDecidedEmail, alternateEmailVerificationEmail, type ReportForEmail } from "@/lib/email/templates";
import type { User } from "@prisma/client";

const ORIGINAL_ENV = { ...process.env };

afterEach(() => {
  vi.unstubAllGlobals();
  process.env = { ...ORIGINAL_ENV };
});

describe("sendEmail", () => {
  it("logs and skips (no fetch) when SMTP2GO_API_KEY is unset", async () => {
    delete process.env.SMTP2GO_API_KEY;
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

    const result = await sendEmail({ to: ["a@b.com"], subject: "Hi", html: "<p>hi</p>", text: "hi" });

    expect(result).toEqual({ skipped: true });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(logSpy).toHaveBeenCalled();
    logSpy.mockRestore();
  });

  // M7: the keyless-skip dev convenience must never reach production — a missing sender
  // key there should be a loud failure, not a silent skip (which would otherwise leak
  // verification codes to nowhere or drop mail with only a log line to notice by).
  it("throws instead of skipping when SMTP2GO_API_KEY is unset in production", async () => {
    delete process.env.SMTP2GO_API_KEY;
    process.env.NODE_ENV = "production";
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);

    await expect(sendEmail({ to: ["a@b.com"], subject: "Hi", html: "<p>hi</p>", text: "hi" })).rejects.toThrow(
      /SMTP2GO_API_KEY/
    );
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("posts the correct header and body to SMTP2Go", async () => {
    process.env.SMTP2GO_API_KEY = "test-key";
    process.env.EMAIL_FROM = "from@example.com";
    const fetchSpy = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ request_id: "req-1", data: { succeeded: 1, failed: 0, failures: [] } }),
    });
    vi.stubGlobal("fetch", fetchSpy);

    const result = await sendEmail({ to: ["a@b.com", "c@d.com"], subject: "Subj", html: "<p>H</p>", text: "T" });

    expect(result).toEqual({});
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [url, init] = fetchSpy.mock.calls[0];
    expect(url).toBe("https://api.smtp2go.com/v3/email/send");
    expect(init.method).toBe("POST");
    expect(init.headers["X-Smtp2go-Api-Key"]).toBe("test-key");
    expect(JSON.parse(init.body)).toEqual({
      sender: "from@example.com",
      to: ["a@b.com", "c@d.com"],
      subject: "Subj",
      html_body: "<p>H</p>",
      text_body: "T",
    });
  });

  it("throws on a non-2xx response", async () => {
    process.env.SMTP2GO_API_KEY = "test-key";
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({ ok: false, status: 500, json: async () => ({ error: "boom" }) })
    );

    await expect(
      sendEmail({ to: ["a@b.com"], subject: "S", html: "<p/>", text: "t" })
    ).rejects.toThrow(/boom|500/);
  });

  it("throws when the response reports failed deliveries (enveloped shape)", async () => {
    process.env.SMTP2GO_API_KEY = "test-key";
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({
          request_id: "req-2",
          data: { succeeded: 0, failed: 1, failures: [{ email: "a@b.com", error: "bounced" }] },
        }),
      })
    );

    await expect(sendEmail({ to: ["a@b.com"], subject: "S", html: "<p/>", text: "t" })).rejects.toThrow(/bounced/);
  });

  it("throws when the response reports failed deliveries (flat shape fallback)", async () => {
    process.env.SMTP2GO_API_KEY = "test-key";
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({ succeeded: 0, failed: 1 }) })
    );

    await expect(sendEmail({ to: ["a@b.com"], subject: "S", html: "<p/>", text: "t" })).rejects.toThrow();
  });
});

describe("email templates", () => {
  const owner = { id: "u1", displayName: "Owner Person", email: "owner@x.test" } as unknown as User;
  const approver = { id: "u2", displayName: "Approver Person", email: "approver@x.test" } as unknown as User;
  const baseReport = {
    id: "r1",
    name: "Trip to Toronto",
    status: "SUBMITTED",
    approverComment: null,
    receipts: [
      { total: "50.00", homeAmount: "50.00", category: { name: "Meals" } },
      { total: "20.00", homeAmount: null, category: { name: "Travel" } },
    ],
  } as unknown as ReportForEmail;

  it("reportSubmittedEmail includes product name, deep link, CAD total, receipt count, and category breakdown", async () => {
    const { subject, html, text } = await reportSubmittedEmail(baseReport, owner, approver);

    expect(subject).toBe('[Expenses] Expense report "Trip to Toronto" awaits your approval');
    expect(html).toContain("http://localhost:3000/approvals/r1");
    expect(html).toContain("$70.00 CAD");
    expect(html).toContain("2</strong>"); // receipt count
    expect(html).toContain("Meals");
    expect(html).toContain("Travel");
    expect(text).toContain("http://localhost:3000/approvals/r1");
    expect(text).toContain("$70.00 CAD");
    expect(text).toContain("Meals");
  });

  it("reportDecidedEmail (approved) includes decision, deep link, and CAD total", async () => {
    const approved = { ...baseReport, status: "APPROVED" };
    const { subject, html, text } = await reportDecidedEmail(approved, owner);

    expect(subject).toBe('[Expenses] Expense report "Trip to Toronto" was approved');
    expect(html).toContain("http://localhost:3000/reports/r1");
    expect(html).toContain("$70.00 CAD");
    expect(text).toContain("http://localhost:3000/reports/r1");
  });

  it("reportDecidedEmail (rejected) includes the approver comment", async () => {
    const rejected = { ...baseReport, status: "REJECTED", approverComment: "Missing receipt for taxi" };
    const { subject, html, text } = await reportDecidedEmail(rejected, owner);

    expect(subject).toBe('[Expenses] Expense report "Trip to Toronto" was rejected');
    expect(html).toContain("Missing receipt for taxi");
    expect(text).toContain("Missing receipt for taxi");
  });

  it("escapes a malicious report name so it cannot inject markup into the submitted-email html", async () => {
    const malicious = { ...baseReport, name: '<script>alert(1)</script>' };
    const { html } = await reportSubmittedEmail(malicious, owner, approver);

    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html).not.toContain("<script>alert(1)</script>");
  });

  it("escapes a malicious approver comment so it cannot inject markup into the decided-email html", async () => {
    const malicious = {
      ...baseReport,
      status: "REJECTED",
      approverComment: '<img src=x onerror=alert(1)>',
    };
    const { html } = await reportDecidedEmail(malicious, owner);

    expect(html).toContain("&lt;img src=x onerror=alert(1)&gt;");
    expect(html).not.toContain("<img src=x onerror=alert(1)>");
  });

  it("strips embedded newlines from the report name in the subject line (header-injection guard)", async () => {
    const injected = { ...baseReport, name: "Trip to Toronto\r\nBcc: evil@example.com" };

    const submitted = await reportSubmittedEmail(injected, owner, approver);
    expect(submitted.subject).toBe(
      '[Expenses] Expense report "Trip to Toronto Bcc: evil@example.com" awaits your approval'
    );
    expect(submitted.subject).not.toMatch(/[\r\n]/);

    const decided = await reportDecidedEmail({ ...injected, status: "APPROVED" }, owner);
    expect(decided.subject).toBe('[Expenses] Expense report "Trip to Toronto Bcc: evil@example.com" was approved');
    expect(decided.subject).not.toMatch(/[\r\n]/);
  });

  it("escapes a malicious owner/approver display name and category name in the submitted-email html", async () => {
    const evilOwner = { ...owner, displayName: '<b onmouseover=alert(1)>Owner</b>' };
    const evilReport = {
      ...baseReport,
      receipts: [{ total: "10.00", homeAmount: "10.00", category: { name: '<i>"Meals"</i>' } }],
    };
    const { html } = await reportSubmittedEmail(evilReport, evilOwner, approver);

    expect(html).not.toContain('<b onmouseover=alert(1)>');
    expect(html).toContain("&lt;b onmouseover=alert(1)&gt;");
    expect(html).not.toContain('<i>"Meals"</i>');
    expect(html).toContain("&lt;i&gt;&quot;Meals&quot;&lt;/i&gt;");
  });

  it("alternateEmailVerificationEmail carries the code, the 10-minute window, and an ignore-if-not-you line", async () => {
    const { subject, html, text } = await alternateEmailVerificationEmail("Kelly Trudgeon", "482913");
    expect(subject).toMatch(/Verify your email address/);
    expect(html).toContain("482913");
    expect(html).toContain("Kelly Trudgeon");
    expect(html).toMatch(/10 minutes/);
    expect(text).toContain("482913");
    expect(text).toMatch(/didn.t request/);
  });
});
