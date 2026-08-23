import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { auth } from "@/auth";
import { assertSameOrigin } from "@/lib/api-route";
import { createReport, listMyReports } from "@/lib/reports";

const createSchema = z
  .object({
    name: z.string().min(1),
  })
  .strict();

export async function POST(req: NextRequest) {
  const originError = assertSameOrigin(req);
  if (originError) return originError;
  const session = await auth();
  if (!session?.user?.id) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const body = await req.json().catch(() => null);
  if (body === null) return NextResponse.json({ error: "invalid JSON body" }, { status: 400 });

  const parsed = createSchema.safeParse(body);
  if (!parsed.success) return NextResponse.json({ error: parsed.error.message }, { status: 400 });

  try {
    const report = await createReport(session.user.id, parsed.data);
    return NextResponse.json({ report }, { status: 201 });
  } catch (e) {
    const message = e instanceof Error ? e.message : "create failed";
    const status = /not allowed/.test(message) ? 404 : /locked/.test(message) ? 409 : 400;
    return NextResponse.json({ error: message }, { status });
  }
}

export async function GET() {
  const session = await auth();
  if (!session?.user?.id) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const reports = await listMyReports(session.user.id);
  return NextResponse.json({ reports });
}
