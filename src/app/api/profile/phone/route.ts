import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { auth } from "@/auth";
import { assertSameOrigin } from "@/lib/api-route";
import { startPhoneVerification, confirmPhoneVerification } from "@/lib/phone";

const startSchema = z.object({ phone: z.string().min(1) }).strict();
const confirmSchema = z.object({ code: z.string().min(1) }).strict();

// Starts (or restarts) phone verification for the session user. The response is
// identical (204, no body) whether or not the SMS actually went out (keyless dev
// sends log the code server-side instead) - the code itself is never returned here.
export async function POST(req: NextRequest) {
  const originError = assertSameOrigin(req);
  if (originError) return originError;
  const session = await auth();
  if (!session?.user?.id) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const body = await req.json().catch(() => null);
  if (body === null) return NextResponse.json({ error: "invalid JSON body" }, { status: 400 });

  const parsed = startSchema.safeParse(body);
  if (!parsed.success) return NextResponse.json({ error: parsed.error.message }, { status: 400 });

  try {
    await startPhoneVerification(session.user.id, parsed.data.phone);
  } catch (e) {
    const message = e instanceof Error ? e.message : "verification failed";
    return NextResponse.json({ error: message }, { status: 400 });
  }

  return new NextResponse(null, { status: 204 });
}

export async function PUT(req: NextRequest) {
  const originError = assertSameOrigin(req);
  if (originError) return originError;
  const session = await auth();
  if (!session?.user?.id) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const body = await req.json().catch(() => null);
  if (body === null) return NextResponse.json({ error: "invalid JSON body" }, { status: 400 });

  const parsed = confirmSchema.safeParse(body);
  if (!parsed.success) return NextResponse.json({ error: parsed.error.message }, { status: 400 });

  try {
    const user = await confirmPhoneVerification(session.user.id, parsed.data.code);
    return NextResponse.json({ user });
  } catch (e) {
    const message = e instanceof Error ? e.message : "confirmation failed";
    return NextResponse.json({ error: message }, { status: 400 });
  }
}
