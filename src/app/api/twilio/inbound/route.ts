import { NextRequest, NextResponse } from "next/server";
import { validateRequest } from "twilio";
import { handleInboundMms } from "@/lib/twilio-inbound";

function escapeXml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

// Twilio's inbound MMS webhook. No session - the X-Twilio-Signature header (validated
// against TWILIO_AUTH_TOKEN) IS the auth. The body is read exactly once as raw text and
// parsed into a plain object that's used both for signature validation and handling.
export async function POST(req: NextRequest) {
  const authToken = process.env.TWILIO_AUTH_TOKEN ?? "";
  // Fail closed: an empty auth token turns validateRequest into an HMAC over a
  // publicly-known (empty) key, which anyone could forge. Treat this as a server
  // config gap (503), not a signature failure (403) - and process nothing.
  if (!authToken) {
    return new NextResponse("webhook not configured", { status: 503 });
  }

  const rawBody = await req.text();
  const params = Object.fromEntries(new URLSearchParams(rawBody));

  const signature = req.headers.get("X-Twilio-Signature") ?? "";
  const url = `${process.env.APP_URL}/api/twilio/inbound`;

  const valid = validateRequest(authToken, signature, url, params);
  if (!valid) {
    return NextResponse.json({ error: "invalid signature" }, { status: 403 });
  }

  const { reply } = await handleInboundMms(params);
  const twiml = `<?xml version="1.0" encoding="UTF-8"?><Response><Message>${escapeXml(reply)}</Message></Response>`;
  return new NextResponse(twiml, { status: 200, headers: { "Content-Type": "text/xml" } });
}
