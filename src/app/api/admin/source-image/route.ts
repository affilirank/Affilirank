import { NextRequest, NextResponse } from "next/server";
import { isAdminAuthed } from "@/lib/auth";
import { getCurrentTenant } from "@/lib/tenant";
import { saveSourceImageBytes } from "@/lib/source-image";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 60;

const MAX_BYTES = 15 * 1024 * 1024;

/**
 * POST /api/admin/source-image
 * Store the canonical source screenshot separately from the generated poster.
 * Gemini generation reads IMAGE 1 from here and never from products.hero_image.
 */
export async function POST(req: NextRequest) {
  if (!(await isAdminAuthed())) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const form = await req.formData().catch(() => null);
  const file = form?.get("file");
  const slug = String(form?.get("slug") ?? "").trim().toLowerCase();
  if (!(file instanceof File)) {
    return NextResponse.json({ error: "file is required" }, { status: 400 });
  }
  if (!/^[a-z0-9-]{1,120}$/.test(slug)) {
    return NextResponse.json({ error: "Valid slug is required" }, { status: 400 });
  }
  if (file.size > MAX_BYTES) {
    return NextResponse.json({ error: "Image is too large (max 15 MB)" }, { status: 400 });
  }
  const tenant = await getCurrentTenant();
  try {
    const bytes = Buffer.from(await file.arrayBuffer());
    const info = await saveSourceImageBytes(tenant.id, slug, bytes, file.type);
    return NextResponse.json(info);
  } catch (e) {
    const message = e instanceof Error ? e.message : "Source upload failed";
    console.error("[source-image] upload failed", {
      tenantId: tenant.id,
      slug,
      error: message,
    });
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
