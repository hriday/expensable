import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { auth } from "@/auth";
import { assertSameOrigin } from "@/lib/api-route";
import { addAlternateEmail, listAlternateEmails } from "@/lib/user-emails";

const addSchema = z.object({ email: z.string().min(1) }).strict();

// Plan 21: a user's additional receipt-sender addresses. Session-scoped — the id comes from
// the session, never the body, so a user can only ever read/add their own list.
export async function GET() {
  const session = await auth();
  if (!session?.user?.id) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const emails = await listAlternateEmails(session.user.id);
  return NextResponse.json({ emails });
}

export async function POST(req: NextRequest) {
  const originError = assertSameOrigin(req);
  if (originError) return originError;
  const session = await auth();
  if (!session?.user?.id) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const body = await req.json().catch(() => null);
  if (body === null) return NextResponse.json({ error: "invalid JSON body" }, { status: 400 });
  const parsed = addSchema.safeParse(body);
  if (!parsed.success) return NextResponse.json({ error: parsed.error.message }, { status: 400 });

  try {
    const email = await addAlternateEmail(session.user.id, parsed.data.email);
    return NextResponse.json({ email }, { status: 201 });
  } catch (e) {
    return NextResponse.json({ error: e instanceof Error ? e.message : "could not add email" }, { status: 400 });
  }
}
