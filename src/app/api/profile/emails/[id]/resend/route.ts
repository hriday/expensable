import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/auth";
import { assertSameOrigin } from "@/lib/api-route";
import { resendAlternateEmailCode } from "@/lib/user-emails";

// Regenerates + re-sends the code for one pending alternate address. 204 whether or not
// SMTP2GO is configured (dev logs the code server-side) — the code is never in the response.
export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const originError = assertSameOrigin(req);
  if (originError) return originError;
  const session = await auth();
  if (!session?.user?.id) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const { id } = await params;
  try {
    await resendAlternateEmailCode(session.user.id, id);
    return new NextResponse(null, { status: 204 });
  } catch (e) {
    return NextResponse.json({ error: e instanceof Error ? e.message : "resend failed" }, { status: 400 });
  }
}
