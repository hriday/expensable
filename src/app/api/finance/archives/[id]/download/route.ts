import { NextRequest, NextResponse } from "next/server";
import fs from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import { ArchiveStatus } from "@prisma/client";
import { db } from "@/lib/db";
import { requireRoleOr403 } from "@/lib/api-route";

// FINANCE|ADMIN only, streamed (never buffered — these zips can hold a year of receipt
// images). 404s (not 403/400) for an unknown id, a bundle that isn't READY yet, or a READY
// row whose file is somehow missing on disk — existence isn't leaked either way.
export async function GET(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const actor = await requireRoleOr403("FINANCE", "ADMIN");
  if (actor instanceof NextResponse) return actor;

  const { id } = await params;
  const bundle = await db.archiveBundle.findUnique({ where: { id } });
  if (!bundle || bundle.status !== ArchiveStatus.READY || !bundle.path) {
    return NextResponse.json({ error: "not found" }, { status: 404 });
  }
  if (!fs.existsSync(bundle.path)) {
    return NextResponse.json({ error: "not found" }, { status: 404 });
  }

  const stat = fs.statSync(bundle.path);
  const nodeStream = fs.createReadStream(bundle.path);
  const webStream = Readable.toWeb(nodeStream) as unknown as ReadableStream;

  return new NextResponse(webStream, {
    headers: {
      "Content-Type": "application/zip",
      "Content-Disposition": `attachment; filename="${path.basename(bundle.path)}"`,
      "Content-Length": String(stat.size),
    },
  });
}
