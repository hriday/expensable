import { ReceiptSource } from "@prisma/client";
import { db } from "@/lib/db";
import { getBranding } from "@/lib/branding";
import { createReceiptFromUpload } from "@/lib/receipt-files";

const MEDIA_EXT: Record<string, string> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "image/heic": "heic",
  "image/heif": "heif",
  "application/pdf": "pdf",
};

function extFor(contentType: string): string {
  return MEDIA_EXT[contentType] ?? "bin";
}

// Twilio media URLs always come from api.twilio.com (or another *.twilio.com host)
// over https. MediaUrl{i} comes from the (signature-verified) webhook payload, but
// nothing stops a compromised/misbehaving payload from pointing it at an internal
// host to make this server fetch it with Twilio credentials attached (SSRF). Refuse
// anything that isn't https and a twilio.com host, and never attach the Basic-auth
// header to such a request.
function isAllowedTwilioMediaHost(url: URL): boolean {
  if (url.protocol !== "https:") return false;
  return url.hostname === "api.twilio.com" || url.hostname.endsWith(".twilio.com");
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Thrown by `fetchTwilioMediaOnce` for a non-2xx HTTP response, carrying the status so
 * the retry wrapper below can tell a (retryable) 5xx apart from a (non-retryable, e.g.
 * 404/403) 4xx. */
class TwilioMediaHttpError extends Error {
  constructor(public status: number) {
    super(`failed to download media (status ${status})`);
  }
}

/**
 * A single attempt at downloading the media asset - split out of `fetchTwilioMedia` so the
 * retry wrapper below can call it twice without duplicating the auth-header/response
 * handling logic.
 */
async function fetchTwilioMediaOnce(url: URL): Promise<Buffer> {
  const sid = process.env.TWILIO_ACCOUNT_SID ?? "";
  const token = process.env.TWILIO_AUTH_TOKEN ?? "";
  const auth = Buffer.from(`${sid}:${token}`).toString("base64");
  const res = await fetch(url.toString(), { headers: { Authorization: `Basic ${auth}` } });
  if (!res.ok) throw new TwilioMediaHttpError(res.status);
  return Buffer.from(await res.arrayBuffer());
}

/** A network error (fetch() itself rejecting - DNS failure, connection reset, timeout,
 * etc.) or a 5xx response is worth one retry - Twilio's media host is occasionally still
 * propagating the asset moments after the webhook fires. A non-5xx HTTP failure (404,
 * 403, ...) won't be fixed by retrying, so it's raised immediately. */
function isRetryableMediaFetchError(err: unknown): boolean {
  if (err instanceof TwilioMediaHttpError) return err.status >= 500;
  return true;
}

/**
 * Downloads a Twilio media asset with the account's Basic auth credentials. Twilio
 * media URLs redirect to the actual asset - fetch follows redirects by default.
 */
async function fetchTwilioMedia(mediaUrl: string): Promise<Buffer> {
  let parsed: URL;
  try {
    parsed = new URL(mediaUrl);
  } catch {
    throw new Error("invalid media host");
  }
  if (!isAllowedTwilioMediaHost(parsed)) {
    throw new Error("invalid media host");
  }

  try {
    return await fetchTwilioMediaOnce(parsed);
  } catch (err) {
    if (!isRetryableMediaFetchError(err)) throw err;
    await sleep(500);
    return await fetchTwilioMediaOnce(parsed);
  }
}

/**
 * Handles an inbound Twilio MMS webhook payload (called by the route only after the
 * X-Twilio-Signature has been validated). Looks up the sender against verified
 * User.phone numbers, then runs each attached media file through the same intake
 * pipeline as a web upload (ReceiptSource.SMS). A per-file failure (unsupported type,
 * too large) doesn't abort the rest of the message - it's counted and reflected in the
 * reply and the audit trail.
 */
export async function handleInboundMms(params: Record<string, string>): Promise<{ reply: string }> {
  const b = await getBranding();
  const from = params.From ?? "";

  const user = await db.user.findFirst({ where: { phone: from, phoneVerifiedAt: { not: null } } });
  if (!user) {
    return { reply: `This number isn't registered with ${b.productName}. Add it in your profile first.` };
  }

  if (!params.NumMedia || params.NumMedia === "0") {
    return { reply: "We didn't see a photo attached - text a picture of your receipt and we'll take it from here." };
  }

  const numMedia = Number(params.NumMedia);
  let accepted = 0;
  const reasons: string[] = [];

  for (let i = 0; i < numMedia; i++) {
    const mediaUrl = params[`MediaUrl${i}`];
    const contentType = params[`MediaContentType${i}`] ?? "";
    if (!mediaUrl) {
      reasons.push("missing attachment");
      continue;
    }
    try {
      const bytes = await fetchTwilioMedia(mediaUrl);
      await createReceiptFromUpload(
        user.id,
        { name: `mms-${i}.${extFor(contentType)}`, type: contentType, bytes },
        ReceiptSource.SMS
      );
      accepted++;
    } catch (e) {
      reasons.push(e instanceof Error ? e.message : "unknown error");
    }
  }

  const failed = reasons.length;

  if (accepted > 0) {
    await db.auditLog.create({
      data: {
        actorId: user.id,
        action: "inbound_sms.accepted",
        targetType: "User",
        targetId: user.id,
        detail: { from, count: accepted, failed },
      },
    });
    const receiptWord = accepted === 1 ? "receipt" : "receipts";
    let reply = `Got it - ${accepted} ${receiptWord} on the way. It'll be waiting for you, unfiled, in ${b.productName}.`;
    if (failed > 0) {
      const failWord = failed === 1 ? "attachment" : "attachments";
      reply += ` (${failed} ${failWord} couldn't be processed.)`;
    }
    return { reply };
  }

  const reason = reasons.join("; ") || "no usable attachments";
  await db.auditLog.create({
    data: {
      actorId: user.id,
      action: "inbound_sms.rejected",
      targetType: "User",
      targetId: user.id,
      detail: { from, reason },
    },
  });
  return {
    reply: `We couldn't process that: ${reason}. Try a JPEG, PNG, HEIC, or PDF under the size limit.`,
  };
}
