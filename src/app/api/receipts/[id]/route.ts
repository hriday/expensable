import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { Prisma } from "@prisma/client";
import { auth } from "@/auth";
import { assertSameOrigin } from "@/lib/api-route";
import { db } from "@/lib/db";
import { canAccessReceipt, canAccessReceiptAsAuditor } from "@/lib/receipt-files";
import { updateReceipt, deleteReceipt } from "@/lib/receipts";

export async function GET(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const session = await auth();
  if (!session?.user?.id) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const { id } = await params;
  const receipt = await db.receipt.findUnique({
    where: { id },
    include: { lineItems: true, taxes: true, category: true, trip: true },
  });

  const allowed =
    !!receipt &&
    (canAccessReceipt(receipt.ownerId, session.user) || (await canAccessReceiptAsAuditor(session.user, receipt)));
  if (!allowed) {
    return NextResponse.json({ error: "not found" }, { status: 404 });
  }

  return NextResponse.json({ receipt });
}

const taxTypeEnum = z.enum(["GST", "HST", "PST", "QST", "US_SALES_TAX", "VAT", "OTHER"]);

const patchSchema = z
  .object({
    merchant: z.string().optional(),
    merchantNormalized: z.string().optional(),
    purchaseDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
    jurisdiction: z.string().regex(/^[A-Z]{2}$/).nullable().optional(),
    currency: z.string().regex(/^[A-Z]{3}$/).optional(),
    total: z.number().positive().optional(),
    tip: z.number().min(0).nullable().optional(),
    reason: z.string().optional(),
    categoryId: z.string().nullable().optional(),
    tripId: z.string().nullable().optional(),
    lineItems: z
      .array(
        z.object({
          description: z.string(),
          quantity: z.number(),
          amount: z.number(),
          categoryId: z.string().nullable().optional(),
        })
      )
      .optional(),
    taxes: z
      .array(
        z.object({
          type: taxTypeEnum,
          amount: z.number(),
          rate: z.number().nullable().optional(),
          registrationNumber: z.string().nullable().optional(),
        })
      )
      .optional(),
    fxRate: z.number().optional(),
    markScanned: z.boolean().optional(),
  })
  .strict();

export async function PATCH(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const originError = assertSameOrigin(req);
  if (originError) return originError;
  const session = await auth();
  if (!session?.user?.id) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const { id } = await params;
  const body = await req.json().catch(() => null);
  if (body === null) return NextResponse.json({ error: "invalid JSON body" }, { status: 400 });

  const parsed = patchSchema.safeParse(body);
  if (!parsed.success) return NextResponse.json({ error: parsed.error.message }, { status: 400 });

  try {
    await updateReceipt(session.user.id, id, parsed.data);
  } catch (e) {
    // Mirror GET: a missing receipt (Prisma P2025) or ownership mismatch ("not allowed") both
    // return 404 so receipt existence isn't leaked to unauthorized callers.
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2025") {
      return NextResponse.json({ error: "not found" }, { status: 404 });
    }
    const message = e instanceof Error ? e.message : "update failed";
    const status = /not allowed/.test(message) ? 404 : /locked/.test(message) ? 409 : 400;
    return NextResponse.json({ error: message }, { status });
  }

  const receipt = await db.receipt.findUniqueOrThrow({
    where: { id },
    include: { lineItems: true, taxes: true, category: true },
  });
  return NextResponse.json({ receipt });
}

export async function DELETE(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const originError = assertSameOrigin(req);
  if (originError) return originError;
  const session = await auth();
  if (!session?.user?.id) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const { id } = await params;

  try {
    await deleteReceipt(session.user.id, id);
    return new NextResponse(null, { status: 204 });
  } catch (e) {
    const message = e instanceof Error ? e.message : "delete failed";
    // /not found/ (missing receipt or non-owner, existence-hiding — see deleteReceipt's doc
    // comment) -> 404; /locked/ (lost the race to a concurrent "file onto report") -> 409.
    const status = /not found/.test(message) ? 404 : /locked/.test(message) ? 409 : 400;
    return NextResponse.json({ error: message }, { status });
  }
}
