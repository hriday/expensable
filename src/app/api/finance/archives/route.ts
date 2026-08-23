import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { db } from "@/lib/db";
import { requestArchive } from "@/lib/archive";
import { requireRoleOr403, parseJsonBody, assertSameOrigin } from "@/lib/api-route";

// GET: every archive bundle ever built, newest year/version first — the UI groups these by
// year and shows a Generate button when a year has no bundle yet (or polls a BUILDING one).
export async function GET() {
  const actor = await requireRoleOr403("FINANCE", "ADMIN");
  if (actor instanceof NextResponse) return actor;

  const bundles = await db.archiveBundle.findMany({
    orderBy: [{ year: "desc" }, { version: "desc" }],
    select: {
      id: true,
      year: true,
      version: true,
      status: true,
      sizeBytes: true,
      manifestSha256: true,
      createdAt: true,
      completedAt: true,
      requestedBy: { select: { displayName: true } },
    },
  });
  return NextResponse.json({
    bundles: bundles.map((b) => ({
      id: b.id,
      year: b.year,
      version: b.version,
      status: b.status,
      sizeBytes: b.sizeBytes,
      manifestSha256: b.manifestSha256,
      createdAt: b.createdAt.toISOString(),
      completedAt: b.completedAt ? b.completedAt.toISOString() : null,
      requestedByName: b.requestedBy.displayName,
    })),
  });
}

const postSchema = z.object({ year: z.number().int().min(2000).max(2100) });

export async function POST(req: NextRequest) {
  const originError = assertSameOrigin(req);
  if (originError) return originError;
  const actor = await requireRoleOr403("FINANCE", "ADMIN");
  if (actor instanceof NextResponse) return actor;

  const data = await parseJsonBody(req, postSchema);
  if (data instanceof NextResponse) return data;

  const bundle = await requestArchive(actor.id, data.year);
  return NextResponse.json(
    { bundle: { id: bundle.id, year: bundle.year, version: bundle.version, status: bundle.status } },
    { status: 201 }
  );
}
