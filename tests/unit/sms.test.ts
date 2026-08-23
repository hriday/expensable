import { describe, it, expect, vi, afterEach } from "vitest";
import { sendSms } from "@/lib/sms";

const ORIGINAL_ENV = { ...process.env };

afterEach(() => {
  vi.unstubAllGlobals();
  process.env = { ...ORIGINAL_ENV };
});

describe("sendSms", () => {
  it("logs and skips (no fetch) when TWILIO_ACCOUNT_SID is unset outside production", async () => {
    delete process.env.TWILIO_ACCOUNT_SID;
    delete process.env.TWILIO_AUTH_TOKEN;
    process.env.NODE_ENV = "development";
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

    const result = await sendSms("+14165551234", "your code is 123456");

    expect(result).toEqual({ skipped: true });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(logSpy).toHaveBeenCalled();
    logSpy.mockRestore();
  });

  // M7: a missing Twilio key in production must fail loudly rather than silently skip
  // (which would otherwise print a live verification code + phone number to the log, or
  // silently drop the SMS with only a log line to notice by).
  it("throws instead of skipping when Twilio credentials are unset in production", async () => {
    delete process.env.TWILIO_ACCOUNT_SID;
    delete process.env.TWILIO_AUTH_TOKEN;
    process.env.NODE_ENV = "production";
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);

    await expect(sendSms("+14165551234", "your code is 123456")).rejects.toThrow(/TWILIO_ACCOUNT_SID/);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("posts to Twilio when credentials are set", async () => {
    process.env.TWILIO_ACCOUNT_SID = "AC123";
    process.env.TWILIO_AUTH_TOKEN = "token";
    process.env.TWILIO_PHONE_NUMBER = "+15005550006";
    const fetchSpy = vi.fn().mockResolvedValue({ ok: true, status: 201, json: async () => ({}) });
    vi.stubGlobal("fetch", fetchSpy);

    const result = await sendSms("+14165551234", "your code is 123456");

    expect(result).toEqual({});
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [url] = fetchSpy.mock.calls[0];
    expect(url).toBe("https://api.twilio.com/2010-04-01/Accounts/AC123/Messages.json");
  });
});
