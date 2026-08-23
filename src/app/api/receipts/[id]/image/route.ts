import { NextRequest, NextResponse } from "next/server";
import fs from "node:fs";
import path from "node:path";
import { auth } from "@/auth";
import { db } from "@/lib/db";
import { canAccessReceipt, canAccessReceiptAsApprover, canAccessReceiptAsAuditor } from "@/lib/receipt-files";

// L5 (Plan 23 batch 7): NO `.svg` -> `image/svg+xml` row. SVG is an active-content XSS
// vector (inline <script>), and with no CSP behind this route serving one as its native type
// would let it execute; even though the upload pipeline never stores `.svg`, the row is a
// latent foot-gun and is deliberately absent. An unknown ext falls back to octet-stream.
const CONTENT_TYPES: Record<string, string> = {
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
  ".pdf": "application/pdf",
};

export async function GET(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const session = await auth();
  if (!session?.user?.id) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const user = session.user;

  const { id } = await params;
  const receipt = await db.receipt.findUnique({
    where: { id },
    select: { ownerId: true, imagePath: true, reportId: true },
  });

  if (!receipt) {
    return NextResponse.json({ error: "not found" }, { status: 404 });
  }

  const allowed =
    canAccessReceipt(receipt.ownerId, user) ||
    (await canAccessReceiptAsApprover(user, receipt)) ||
    (await canAccessReceiptAsAuditor(user, receipt));
  if (!allowed) {
    return NextResponse.json({ error: "not found" }, { status: 404 });
  }

  // The DB row is the only source of truth for the on-disk path — never
  // derive a path from the request/URL.
  if (!fs.existsSync(receipt.imagePath)) {
    return NextResponse.json({ error: "not found" }, { status: 404 });
  }

  const bytes = fs.readFileSync(receipt.imagePath);
  const ext = path.extname(receipt.imagePath).toLowerCase();

  // Plan 16 Task 2: an email-body receipt's `.txt` evidence file came from an external
  // email's body — never serve it as text/html (which a browser could execute as markup);
  // text/plain + nosniff forces it to render/download as inert text no matter what a
  // (forged) file extension or sniffed content might otherwise suggest.
  if (ext === ".txt") {
    return new NextResponse(bytes, {
      headers: {
        "Content-Type": "text/plain; charset=utf-8",
        "X-Content-Type-Options": "nosniff",
        "Cache-Control": "private, max-age=3600",
      },
    });
  }

  const contentType = CONTENT_TYPES[ext] ?? "application/octet-stream";

  // L5: stop content-sniffing and make the disposition explicit. The stored filename is a
  // server-generated UUID + extension (never attacker-controlled), safe to echo verbatim.
  return new NextResponse(bytes, {
    headers: {
      "Content-Type": contentType,
      "X-Content-Type-Options": "nosniff",
      "Content-Disposition": `inline; filename="${path.basename(receipt.imagePath)}"`,
      "Cache-Control": "private, max-age=3600",
    },
  });
}
