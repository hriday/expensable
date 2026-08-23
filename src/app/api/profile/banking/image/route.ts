import { NextRequest, NextResponse } from "next/server";
import fs from "node:fs";
import path from "node:path";
import { auth } from "@/auth";
import { db } from "@/lib/db";
import { canAccessBanking, logBankingImageView } from "@/lib/banking";
import { readMaybeEncryptedBlob } from "@/lib/crypto";

const CONTENT_TYPES: Record<string, string> = {
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
  ".pdf": "application/pdf",
};

// Serves the session user's own void cheque image, or (for FINANCE/ADMIN) another
// user's via ?userId=. Same existence-hiding pattern as the receipt image route: any
// unauthorized or missing access maps to 404, never 403, so existence isn't leaked.
export async function GET(req: NextRequest) {
  const session = await auth();
  if (!session?.user?.id) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const user = session.user;

  const userId = req.nextUrl.searchParams.get("userId") ?? user.id;

  const banking = await db.bankingInfo.findUnique({
    where: { userId },
    select: { id: true, userId: true, chequeImagePath: true },
  });

  if (!banking || !banking.chequeImagePath) {
    return NextResponse.json({ error: "not found" }, { status: 404 });
  }

  if (!canAccessBanking(banking.userId, user)) {
    return NextResponse.json({ error: "not found" }, { status: 404 });
  }

  // The DB row is the only source of truth for the on-disk path — never derive a path
  // from the request/URL.
  if (!fs.existsSync(banking.chequeImagePath)) {
    return NextResponse.json({ error: "not found" }, { status: 404 });
  }

  // F1: the image exposes the full MICR account/transit/institution numbers. When a FINANCE/ADMIN
  // fetches SOMEONE ELSE'S image (target owner ≠ session user), audit the disclosure exactly like
  // the numbers reveal, BEFORE serving the bytes. Owner viewing their own image is not audited.
  if (banking.userId !== user.id) {
    await logBankingImageView(user.id, banking.userId, banking.id);
  }

  // H4: the blob is encrypted at rest — decrypt on read. A legacy (pre-migration) plaintext
  // blob has no magic prefix and is returned as-is (backward compatible).
  const raw = fs.readFileSync(banking.chequeImagePath);
  // Buffer.from narrows the (possibly SharedArrayBuffer-backed) decrypt result to a
  // NonSharedBuffer, which NextResponse's BodyInit accepts.
  const bytes = Buffer.from(readMaybeEncryptedBlob(raw));
  const ext = path.extname(banking.chequeImagePath).toLowerCase();
  const contentType = CONTENT_TYPES[ext] ?? "application/octet-stream";

  // L5: stop content-sniffing and make the disposition explicit. The stored filename is a
  // server-generated UUID + extension (never attacker-controlled), safe to echo verbatim.
  return new NextResponse(bytes, {
    headers: {
      "Content-Type": contentType,
      "X-Content-Type-Options": "nosniff",
      "Content-Disposition": `inline; filename="${path.basename(banking.chequeImagePath)}"`,
      "Cache-Control": "private, max-age=3600",
    },
  });
}
