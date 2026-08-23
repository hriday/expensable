import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { auth } from "@/auth";
import {
  storeChequeUpload,
  recordChequeUpload,
  confirmBanking,
  getOwnBanking,
} from "@/lib/banking";
import { scanCheque } from "@/lib/scan/cheque";
import { checkRateLimit } from "@/lib/rate-limit";
import { assertSameOrigin } from "@/lib/api-route";

// H9: the cheque scan is synchronous in the request and makes a paid Claude-vision call —
// tighter than the receipts-upload limit since it's a single call, not a background job.
// Keyed on the session user id. Mirrored literally in a route-level test — keep in sync.
const BANKING_CHEQUE_HOURLY_LIMIT = 10;

// POST: upload a void cheque image. Stores it, (re)creates the BankingInfo row with the
// numbers cleared, then scans it with Claude and returns suggestions — the suggestions
// are NOT persisted here; the user must confirm via PUT before they're saved/encrypted.
export async function POST(req: NextRequest) {
  const originError = assertSameOrigin(req);
  if (originError) return originError;

  const session = await auth();
  if (!session?.user?.id) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const hourly = await checkRateLimit(`banking-cheque:hourly:${session.user.id}`, BANKING_CHEQUE_HOURLY_LIMIT, 3600);
  if (!hourly.allowed) {
    return NextResponse.json(
      { error: "rate limit exceeded" },
      { status: 429, headers: { "Retry-After": String(Math.max(1, hourly.retryAfterSeconds)) } }
    );
  }

  const formData = await req.formData().catch(() => null);
  const file = formData?.get("file");
  if (!formData || !(file instanceof File)) {
    return NextResponse.json({ error: "missing file" }, { status: 400 });
  }

  let absolutePath: string;
  let plaintextBytes: Buffer;
  let bankingId: string;
  try {
    const stored = await storeChequeUpload(session.user.id, {
      name: file.name,
      type: file.type,
      bytes: Buffer.from(await file.arrayBuffer()),
    });
    absolutePath = stored.absolutePath;
    plaintextBytes = stored.bytes;
    const row = await recordChequeUpload(session.user.id, absolutePath);
    bankingId = row.id;
  } catch (e) {
    return NextResponse.json({ error: e instanceof Error ? e.message : "upload failed" }, { status: 400 });
  }

  let suggested: { transit: string | null; institution: string | null; account: string | null } | null = null;
  try {
    // The file on disk is encrypted at rest — scan the plaintext bytes we just normalized.
    const scanned = await scanCheque(absolutePath, undefined, plaintextBytes);
    suggested = { transit: scanned.transitNumber, institution: scanned.institutionNumber, account: scanned.accountNumber };
  } catch {
    // Scan failure (refusal, model error, unreadable image) falls back to a manual
    // entry path on the client — the upload itself still succeeded.
    suggested = null;
  }

  return NextResponse.json({ suggested, bankingId }, { status: 200 });
}

const confirmSchema = z.object({
  transitNumber: z.string(),
  institutionNumber: z.string(),
  accountNumber: z.string(),
}).strict();

// PUT: user confirms (possibly edited) numbers. Validates format, encrypts, and stamps
// confirmedAt.
export async function PUT(req: NextRequest) {
  const originError = assertSameOrigin(req);
  if (originError) return originError;

  const session = await auth();
  if (!session?.user?.id) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const body = await req.json().catch(() => null);
  if (body === null) return NextResponse.json({ error: "invalid JSON body" }, { status: 400 });

  const parsed = confirmSchema.safeParse(body);
  if (!parsed.success) return NextResponse.json({ error: parsed.error.message }, { status: 400 });

  try {
    const row = await confirmBanking(session.user.id, parsed.data);
    return NextResponse.json({ confirmedAt: row.confirmedAt });
  } catch (e) {
    const message = e instanceof Error ? e.message : "confirmation failed";
    // L13: only the known-safe, user-actionable messages from confirmBanking (validation
    // failures, missing-row) are echoed to the client. Anything else — most notably
    // encryptField()'s "APP_ENCRYPTION_KEY ... not set/invalid" — must never reach the
    // client verbatim; return a generic message and log the real one server-side.
    if (/^not found/.test(message)) {
      return NextResponse.json({ error: message }, { status: 404 });
    }
    if (/^invalid (transit|institution|account) number/.test(message)) {
      return NextResponse.json({ error: message }, { status: 400 });
    }
    console.error("[profile/banking] confirmBanking failed:", message);
    return NextResponse.json({ error: "could not save banking info" }, { status: 500 });
  }
}

// GET: the session user's own banking info (decrypted).
export async function GET() {
  const session = await auth();
  if (!session?.user?.id) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const banking = await getOwnBanking(session.user.id);
  return NextResponse.json({ banking });
}
