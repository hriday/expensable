import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/auth";
import { db } from "@/lib/db";
import { createReceiptFromUpload } from "@/lib/receipt-files";
import { tripLabel } from "@/lib/trip-label";
import { checkRateLimit } from "@/lib/rate-limit";
import { assertSameOrigin } from "@/lib/api-route";

// H9: each upload enqueues a scan that can make several Opus-vision calls — an unthrottled
// EMPLOYEE loop drains the paid-scan budget in minutes. Two independent windows, keyed on
// the session user id (never client-supplied); both must allow. Mirrored literally (not
// imported) in tests/db/receipts-api.test.ts's rate-limit test — keep the key format/limits
// in sync if these change.
const RECEIPTS_HOURLY_LIMIT = 20;
const RECEIPTS_DAILY_LIMIT = 200;

function rateLimited(retryAfterSeconds: number) {
  return NextResponse.json(
    { error: "rate limit exceeded" },
    { status: 429, headers: { "Retry-After": String(Math.max(1, retryAfterSeconds)) } }
  );
}

export async function POST(req: NextRequest) {
  const originError = assertSameOrigin(req);
  if (originError) return originError;

  const session = await auth();
  if (!session?.user?.id) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const hourly = await checkRateLimit(`receipts-upload:hourly:${session.user.id}`, RECEIPTS_HOURLY_LIMIT, 3600);
  if (!hourly.allowed) return rateLimited(hourly.retryAfterSeconds);
  const daily = await checkRateLimit(`receipts-upload:daily:${session.user.id}`, RECEIPTS_DAILY_LIMIT, 86400);
  if (!daily.allowed) return rateLimited(daily.retryAfterSeconds);

  const formData = await req.formData().catch(() => null);
  const file = formData?.get("file");
  if (!formData || !(file instanceof File)) {
    return NextResponse.json({ error: "missing file" }, { status: 400 });
  }

  try {
    const receipt = await createReceiptFromUpload(session.user.id, {
      name: file.name,
      type: file.type,
      bytes: Buffer.from(await file.arrayBuffer()),
    });
    return NextResponse.json({ receipt }, { status: 201 });
  } catch (e) {
    return NextResponse.json({ error: e instanceof Error ? e.message : "upload failed" }, { status: 400 });
  }
}

export async function GET(req: NextRequest) {
  const session = await auth();
  if (!session?.user?.id) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const unfiled = req.nextUrl.searchParams.get("unfiled") === "1";
  const receipts = await db.receipt.findMany({
    where: { ownerId: session.user.id, ...(unfiled ? { reportId: null } : {}) },
    include: {
      category: true,
      trip: { select: { name: true, startDate: true, createdAt: true, owner: { select: { email: true } } } },
    },
    orderBy: { createdAt: "desc" },
    take: 200,
  });
  // Plan 22 Task 5: the raw `trip` object (and with it the owner's email) is stripped —
  // only the finished `tripLabel` string ships. These receipts are always the caller's own,
  // so the label's owner tag is their own address; stripping is shape hygiene, not secrecy.
  const shaped = receipts.map(({ trip, ...r }) => ({
    ...r,
    tripLabel: trip ? tripLabel(trip, trip.owner) : null,
  }));
  return NextResponse.json({ receipts: shaped });
}
