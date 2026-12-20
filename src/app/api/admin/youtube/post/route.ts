import { NextResponse } from "next/server";
import { isAdminAuthed } from "@/lib/auth";
import { getCurrentTenant } from "@/lib/tenant";
import { createSupabaseServerClient } from "@/lib/supabase-server";
import { appendAutopublishLog } from "@/lib/youtube";

export const dynamic = "force-dynamic";

/**
 * POST /api/admin/youtube/post  { dealId? }
 * Enqueue a deal for auto-posting. Deals that already have a YouTube video
 * are NEVER re-queued — this prevents duplicate uploads on retry/re-post.
 */
export async function POST(req: Request) {
  if (!(await isAdminAuthed())) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const tenant = await getCurrentTenant();
  const { dealId } = (await req.json().catch(() => ({}))) as {
    dealId?: string | null;
  };

  const sb = await createSupabaseServerClient();
  if (!sb) {
    return NextResponse.json(
      { error: "Supabase is not configured" },
      { status: 500 }
    );
  }

  let query = sb
    .from("products")
    .update({ auto_post_status: "pending" })
    .eq("tenant_id", tenant.id)
    .is("youtube_video_id", null)
    .neq("auto_post_status", "processing");

  if (dealId) query = query.eq("id", dealId);
  else query = query.eq("published", true);

  const { data, error } = await query.select("id, slug");
  if (error) {
    await appendAutopublishLog(tenant.id, {
      stage: "queue",
      status: "error",
      slug: dealId ?? undefined,
      message: `Enqueue failed: ${error.message}`,
    });
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
  await appendAutopublishLog(tenant.id, {
    stage: "queue",
    status: "ok",
    slug: dealId ?? undefined,
    message: `Queued ${data?.length ?? 0} deal(s)`,
  });
  return NextResponse.json({
    ok: true,
    enqueued: data?.length ?? 0,
    slugs: (data ?? []).map((d) => d.slug),
  });
}
