import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/auth";
import { submitReport } from "@/lib/reports";
import { assertSameOrigin } from "@/lib/api-route";

export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const originError = assertSameOrigin(req);
  if (originError) return originError;

  const session = await auth();
  if (!session?.user?.id) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const { id } = await params;

  try {
    const report = await submitReport(session.user.id, id);
    return NextResponse.json({ report });
  } catch (e) {
    const message = e instanceof Error ? e.message : "submit failed";
    const status = /not allowed/.test(message) ? 404 : /locked/.test(message) ? 409 : 400;
    return NextResponse.json({ error: message }, { status });
  }
}
