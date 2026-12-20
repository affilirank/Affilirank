import { NextRequest, NextResponse } from "next/server";
import { isAdminAuthed } from "@/lib/auth";
import { getDealById } from "@/lib/data";
import { getCurrentTenant } from "@/lib/tenant";
import { generateAiThumbnail } from "@/lib/thumbnail";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 60;

/**
 * POST /api/admin/thumbnail
 * Admin — generate a Gemini AI thumbnail for a deal, upload it to the public
 * previews bucket and repoint the deal's hero_image at it.
 */
export async function POST(request: NextRequest) {
  if (!(await isAdminAuthed())) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const body = await request.json().catch(() => null);
  const dealId = String(body?.dealId ?? "").trim();
  if (!dealId) {
    return NextResponse.json({ error: "dealId is required" }, { status: 400 });
  }

  const tenant = await getCurrentTenant();
  const deal = await getDealById(tenant.id, dealId);
  if (!deal) {
    return NextResponse.json({ error: "Deal not found" }, { status: 404 });
  }

  try {
    const result = await generateAiThumbnail(tenant.id, deal);
    console.info("[thumbnail] generated", {
      tenantId: tenant.id,
      dealId: deal.id,
      slug: deal.slug,
      model: result.model,
    });
    return NextResponse.json(result);
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "Thumbnail generation failed";
    console.error("[thumbnail] generation failed", {
      tenantId: tenant.id,
      dealId: deal.id,
      slug: deal.slug,
      error: message,
    });
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
