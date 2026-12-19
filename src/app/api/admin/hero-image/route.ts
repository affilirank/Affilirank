import { NextRequest, NextResponse } from "next/server";
import { isAdminAuthed } from "@/lib/auth";
import { getCurrentTenant } from "@/lib/tenant";
import { createSupabaseServerClient } from "@/lib/supabase-server";
import {
  STORAGE_BUCKET,
  assertPublicObject,
  getStorageClient,
  publicObjectUrl,
} from "@/lib/storage";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 60;

const MAX_BYTES = 10 * 1024 * 1024;
const EXT_BY_TYPE: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
};

/**
 * POST /api/admin/hero-image
 * Admin — permanently upload a hero/poster image into the storage project's
 * public `previews` bucket and point the deal's hero_image at that object.
 * Multipart fields: file, slug, optional dealId.
 */
export async function POST(req: NextRequest) {
  if (!(await isAdminAuthed())) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const form = await req.formData().catch(() => null);
  const file = form?.get("file");
  const slugRaw = String(form?.get("slug") ?? "").trim();
  const dealId = String(form?.get("dealId") ?? "").trim();
  const slug = slugRaw.toLowerCase();

  if (!(file instanceof File)) {
    return NextResponse.json({ error: "file is required" }, { status: 400 });
  }
  if (!/^[a-z0-9-]{1,120}$/.test(slug)) {
    return NextResponse.json(
      { error: "Valid slug is required (lowercase letters, numbers, hyphens)" },
      { status: 400 }
    );
  }
  const ext = EXT_BY_TYPE[file.type];
  if (!ext) {
    return NextResponse.json(
      { error: "Unsupported image type. Use PNG, JPG, WebP or GIF." },
      { status: 400 }
    );
  }
  if (file.size > MAX_BYTES) {
    return NextResponse.json(
      { error: "Image is too large (max 10 MB)" },
      { status: 400 }
    );
  }

  const storage = getStorageClient();
  if (!storage) {
    return NextResponse.json(
      { error: "Supabase storage is not configured" },
      { status: 500 }
    );
  }
  const sb = await createSupabaseServerClient();
  if (!sb) {
    return NextResponse.json(
      { error: "Supabase database is not configured" },
      { status: 500 }
    );
  }

  const tenant = await getCurrentTenant();
  const path = `deals/${tenant.id}/${slug}.${ext}`;
  const bytes = Buffer.from(await file.arrayBuffer());

  try {
    const { error: uploadError } = await storage.storage
      .from(STORAGE_BUCKET)
      .upload(path, bytes, {
        contentType: file.type,
        upsert: true,
      });
    if (uploadError) throw new Error(`[storage-upload] ${uploadError.message}`);

    const heroImage = publicObjectUrl(path);
    await assertPublicObject(heroImage);

    let query = sb.from("products").update({ hero_image: heroImage });
    query = dealId
      ? query.eq("tenant_id", tenant.id).eq("id", dealId)
      : query.eq("tenant_id", tenant.id).eq("slug", slug);
    const { error: dbError } = await query;
    if (dbError) throw new Error(`[database-update] ${dbError.message}`);

    console.info("[hero-image] uploaded", {
      tenantId: tenant.id,
      slug,
      dealId: dealId || null,
      path,
    });
    return NextResponse.json({ hero_image: heroImage });
  } catch (e) {
    const message = e instanceof Error ? e.message : "Upload failed";
    console.error("[hero-image] upload failed", {
      tenantId: tenant.id,
      slug,
      dealId: dealId || null,
      error: message,
    });
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
