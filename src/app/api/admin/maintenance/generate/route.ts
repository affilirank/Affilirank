import { createHash } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { getDealBySlug, syncBlogForDeal } from "@/lib/data";
import { generateAiThumbnail } from "@/lib/thumbnail";
import { getCurrentTenant } from "@/lib/tenant";
import { saveSourceImageFromUrl } from "@/lib/source-image";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 60;

/**
 * TEMPORARY one-shot backfill route. Protected by MAINTENANCE_TOKEN.
 * Stores the real source screenshot, runs the unchanged Gemini prompt,
 * verifies storage, updates hero_image, and backfills the deal's blog post.
 */
const SOURCES: Record<string, string> = {
  "fablefox-ai":
    "https://convertri.imgix.net/859e6d6b-c4a1-11f0-8caa-06d664cfaed9%2F3c61c6782959fc2ce4191b8dc2cfa4cb339261c0%2Fbundl-1.png?w=1400",
  "clawbooks-ai": "https://clawbooksai.com/special/thumbnail.png",
  "clawbooks-ai-2": "https://clawbooksai.com/special/thumbnail.png",
  "agentic-agency-bundle-complete-local-marketing-system":
    "https://convertri.imgix.net/56424c5f-49bb-11e6-829d-066a9bd5fb79%2F6f369625e321afba9079c4fc79ae6174ab642e8f%2Ffreepik_replace-the-dashboard-ima_2816888224.png?w=1400",
  "personaible-everything-bundle-lock-in-everything-at-an-exclusive-60-discount":
    "https://personaible.net/assets/ss/Score.png",
};

export async function POST(req: NextRequest) {
  const configured = process.env.MAINTENANCE_TOKEN?.trim();
  const provided = req.headers.get("x-maintenance-token")?.trim();
  if (!configured || !provided || provided !== configured) {
    if (req.headers.get("x-diagnostic") === "1") {
      return NextResponse.json(
        {
          error: "Unauthorized",
          configured: !!configured,
          tokenHash: configured
            ? createHash("sha256").update(configured).digest("hex")
            : null,
          gemini: !!process.env.GEMINI_API_KEY?.trim(),
          storageUrl: !!process.env.SUPABASE_STORAGE_URL?.trim(),
          storageKey: !!process.env.SUPABASE_STORAGE_SERVICE_ROLE_KEY?.trim(),
        },
        { status: 401 }
      );
    }
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const body = await req.json().catch(() => null);
  const slug = String(body?.slug ?? "").trim();
  const sourceOverride = String(body?.sourceUrl ?? "").trim();
  const sourceUrl = sourceOverride || SOURCES[slug];
  if (!slug || !sourceUrl) {
    return NextResponse.json(
      { error: "slug and a known sourceUrl are required", known: Object.keys(SOURCES) },
      { status: 400 }
    );
  }

  const tenant = await getCurrentTenant();
  const started = Date.now();
  try {
    const deal = await getDealBySlug(tenant.id, slug);
    if (!deal) {
      return NextResponse.json({ error: `Deal not found: ${slug}` }, { status: 404 });
    }
    const source = await saveSourceImageFromUrl(tenant.id, slug, sourceUrl);
    const generated = await generateAiThumbnail(tenant.id, deal);
    const blog = await syncBlogForDeal(tenant.id, {
      ...deal,
      hero_image: generated.hero_image,
    });
    return NextResponse.json({
      slug,
      hero_image: generated.hero_image,
      source: source.url,
      sourcePath: source.path,
      model: generated.model,
      blog: blog?.slug ?? null,
      durationMs: Date.now() - started,
    });
  } catch (e) {
    const error = e instanceof Error ? e.message : "Generation failed";
    console.error("[maintenance] generation failed", { tenantId: tenant.id, slug, error });
    return NextResponse.json({ slug, error }, { status: 500 });
  }
}
