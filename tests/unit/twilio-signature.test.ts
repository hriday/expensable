import { describe, it, expect, vi, afterEach } from "vitest";
import { NextRequest } from "next/server";
import { getExpectedTwilioSignature } from "twilio";

vi.mock("@/lib/twilio-inbound", () => ({
  handleInboundMms: vi.fn(async () => ({ reply: "Stubbed reply & <special> chars" })),
}));

import { POST } from "@/app/api/twilio/inbound/route";
import { handleInboundMms } from "@/lib/twilio-inbound";

const mockedHandle = vi.mocked(handleInboundMms);
const ORIGINAL_ENV = { ...process.env };

afterEach(() => {
  process.env = { ...ORIGINAL_ENV };
  mockedHandle.mockClear();
});

function buildRequest(params: Record<string, string>, signature: string) {
  const body = new URLSearchParams(params).toString();
  return new NextRequest("http://localhost:3000/api/twilio/inbound", {
    method: "POST",
    headers: {
      "X-Twilio-Signature": signature,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body,
  });
}

describe("POST /api/twilio/inbound", () => {
  it("processes and replies with TwiML when the signature is valid", async () => {
    process.env.TWILIO_AUTH_TOKEN = "test-auth-token";
    process.env.APP_URL = "http://localhost:3000";
    const params = { From: "+14165551234", NumMedia: "0" };
    const url = `${process.env.APP_URL}/api/twilio/inbound`;
    const signature = getExpectedTwilioSignature("test-auth-token", url, params);

    const res = await POST(buildRequest(params, signature));

    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toContain("text/xml");
    expect(mockedHandle).toHaveBeenCalledWith(params);
    const text = await res.text();
    expect(text).toContain("<Response>");
    expect(text).toContain("Stubbed reply &amp; &lt;special&gt; chars");
  });

  it("403s a tampered request without calling the handler", async () => {
    process.env.TWILIO_AUTH_TOKEN = "test-auth-token";
    process.env.APP_URL = "http://localhost:3000";
    const params = { From: "+14165551234", NumMedia: "0" };
    const url = `${process.env.APP_URL}/api/twilio/inbound`;
    const signature = getExpectedTwilioSignature("test-auth-token", url, params);

    const tampered = { ...params, From: "+19999999999" };
    const res = await POST(buildRequest(tampered, signature));

    expect(res.status).toBe(403);
    expect(mockedHandle).not.toHaveBeenCalled();
  });

  it("503s (fails closed) when TWILIO_AUTH_TOKEN is unset, without validating or calling the handler", async () => {
    delete process.env.TWILIO_AUTH_TOKEN;
    process.env.APP_URL = "http://localhost:3000";
    const params = { From: "+14165551234", NumMedia: "0" };

    const res = await POST(buildRequest(params, "any-signature-at-all"));

    expect(res.status).toBe(503);
    expect(mockedHandle).not.toHaveBeenCalled();
  });

  it("403s when the auth token doesn't match what signed the request", async () => {
    process.env.TWILIO_AUTH_TOKEN = "different-token";
    process.env.APP_URL = "http://localhost:3000";
    const params = { From: "+14165551234", NumMedia: "0" };
    const url = `${process.env.APP_URL}/api/twilio/inbound`;
    const signature = getExpectedTwilioSignature("test-auth-token", url, params);

    const res = await POST(buildRequest(params, signature));

    expect(res.status).toBe(403);
    expect(mockedHandle).not.toHaveBeenCalled();
  });
});
