import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/auth";
import { assertSameOrigin } from "@/lib/api-route";
import { reopenReport } from "@/lib/reports";

export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const originError = assertSameOrigin(req);
  if (originError) return originError;
  const session = await auth();
  if (!session?.user?.id) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const { id } = await params;

  try {
    const report = await reopenReport(session.user.id, id);
    return NextResponse.json({ report });
  } catch (e) {
    const message = e instanceof Error ? e.message : "reopen failed";
    const status = /not allowed/.test(message) ? 404 : /locked/.test(message) ? 409 : 400;
    return NextResponse.json({ error: message }, { status });
  }
}
