import { NextRequest, NextResponse } from "next/server";
import { storeBrandingAsset, BRANDING_ASSET_KEYS, BrandingAssetKey } from "@/lib/branding-overrides";
import { requireRoleOr403, mutationError, assertSameOrigin } from "@/lib/api-route";

// POST: admin uploads a branding asset (logo / logo-email / favicon / login-bg). Colors are
// NOT handled here — they go through the existing `/api/admin/settings` POST (extended with
// the brand* keys); the admin Branding page calls both endpoints.
export async function POST(req: NextRequest) {
  const originError = assertSameOrigin(req);
  if (originError) return originError;
  const actor = await requireRoleOr403("ADMIN");
  if (actor instanceof NextResponse) return actor;

  const formData = await req.formData().catch(() => null);
  const key = formData?.get("key");
  const file = formData?.get("file");
  if (!formData || typeof key !== "string" || !(file instanceof File)) {
    return NextResponse.json({ error: "missing key or file" }, { status: 400 });
  }
  if (!BRANDING_ASSET_KEYS.includes(key as BrandingAssetKey)) {
    return NextResponse.json({ error: `unknown branding asset key: ${key}` }, { status: 400 });
  }

  try {
    await storeBrandingAsset(actor.id, key as BrandingAssetKey, {
      type: file.type,
      bytes: Buffer.from(await file.arrayBuffer()),
    });
    return NextResponse.json({ ok: true, key }, { status: 200 });
  } catch (e) {
    return mutationError(e, { fallback: "upload failed" });
  }
}
