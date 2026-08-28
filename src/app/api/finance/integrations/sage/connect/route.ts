// Sage live connector (Task 6): binds the app to a Sage Intacct company by validating and storing
// the company credentials. FINANCE/ADMIN only. Unlike the OAuth connectors this is a POST with a
// credentials body, not a redirect — Sage uses session auth, not OAuth.
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { assertSameOrigin, requireRoleOr403, parseJsonBody, mutationError } from "@/lib/api-route";
import { validateAndSaveSageConnection } from "@/lib/integrations/sage/connect";

const bodySchema = z.object({
  companyId: z.string().min(1),
  userId: z.string().min(1),
  userPassword: z.string().min(1),
});

export async function POST(req: NextRequest) {
  const originError = assertSameOrigin(req);
  if (originError) return originError;
  const actor = await requireRoleOr403("FINANCE", "ADMIN");
  if (actor instanceof NextResponse) return actor;

  const data = await parseJsonBody(req, bodySchema);
  if (data instanceof NextResponse) return data;

  try {
    const { companyId } = await validateAndSaveSageConnection(data, actor.id);
    return NextResponse.json({ ok: true, companyId });
  } catch (e) {
    // A bad-credential SageApiError surfaces as a clean 4xx; nothing was stored.
    return mutationError(e, { fallback: "Could not connect to Sage Intacct — check the company id, user, and password" });
  }
}
