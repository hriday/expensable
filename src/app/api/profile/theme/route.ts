import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { auth } from "@/auth";
import { assertSameOrigin } from "@/lib/api-route";
import { db } from "@/lib/db";

const themeSchema = z
  .object({
    theme: z.enum(["SYSTEM", "LIGHT", "DARK"]),
  })
  .strict();

// PATCH: set the session user's own theme preference. No audit — this is a display
// preference, not an action worth tracking.
export async function PATCH(req: NextRequest) {
  const originError = assertSameOrigin(req);
  if (originError) return originError;
  const session = await auth();
  if (!session?.user?.id) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const body = await req.json().catch(() => null);
  if (body === null) return NextResponse.json({ error: "invalid JSON body" }, { status: 400 });

  const parsed = themeSchema.safeParse(body);
  if (!parsed.success) return NextResponse.json({ error: parsed.error.message }, { status: 400 });

  const user = await db.user.update({
    where: { id: session.user.id },
    data: { themePreference: parsed.data.theme },
    select: { themePreference: true },
  });

  return NextResponse.json({ theme: user.themePreference });
}
