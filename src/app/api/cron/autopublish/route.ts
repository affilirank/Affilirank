import { NextRequest, NextResponse } from "next/server";
import { createSupabaseServerClient } from "@/lib/supabase-server";
import { appendAutopublishLog, getAutopublishSettings } from "@/lib/youtube";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 60;

/**
 * Vercel Cron entry point (hourly). It only enqueues due deals and records a
 * stage-tagged log — the Python renderer/uploads from its own host. This
 * keeps cron observable and prevents duplicate uploads via the published
 * registry + no-video guard.
 */
export async function GET(req: NextRequest) {
  const secret = process.env.CRON_SECRET?.trim();
  const auth = req.headers.get("authorization")?.trim();
  if (!secret || auth !== `Bearer ${secret}`) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const sb = await createSupabaseServerClient();
  if (!sb) {
    return NextResponse.json({ error: "Supabase is not configured" }, { status: 500 });
  }
  const { data: settingRows } = await sb.from("settings").select("tenant_id");
  const tenantIds = [...new Set((settingRows ?? []).map((r) => r.tenant_id))];
  const results: Array<{ tenantId: string; enqueued: number; skipped?: string }> = [];

  for (const tenantId of tenantIds) {
    const settings = await getAutopublishSettings(tenantId);
    if (!settings.enabled) {
      results.push({ tenantId, enqueued: 0, skipped: "disabled" });
      continue;
    }
    if (settings.interval === "manual") {
      results.push({ tenantId, enqueued: 0, skipped: "manual" });
      continue;
    }
    const last = settings.last_cron_at ? new Date(settings.last_cron_at).getTime() : 0;
    const windowMs = settings.interval === "daily" ? 24 * 3600_000 : 3600_000;
    if (last && Date.now() - last < windowMs) {
      results.push({ tenantId, enqueued: 0, skipped: "not due" });
      continue;
    }

    const { data: candidates, error: selectError } = await sb
      .from("products")
      .select("id, slug, auto_post_status")
      .eq("tenant_id", tenantId)
      .eq("published", true)
      .is("youtube_video_id", null);
    if (selectError) {
      await appendAutopublishLog(tenantId, {
        stage: "cron",
        status: "error",
        message: `Cron select failed: ${selectError.message}`,
      });
      results.push({ tenantId, enqueued: 0, skipped: selectError.message });
      continue;
    }
    const due = (candidates ?? []).filter(
      (p) => p.auto_post_status !== "processing" && p.auto_post_status !== "posted"
    );
    let data: Array<{ id: string; slug: string }> = [];
    if (due.length) {
      const { data: updated, error } = await sb
        .from("products")
        .update({ auto_post_status: "pending" })
        .in("id", due.map((p) => p.id))
        .select("id, slug");
      if (error) {
        await appendAutopublishLog(tenantId, {
          stage: "cron",
          status: "error",
          message: `Cron enqueue failed: ${error.message}`,
        });
        results.push({ tenantId, enqueued: 0, skipped: error.message });
        continue;
      }
      data = updated ?? [];
    }

    // Mark the run even when nothing was queued so the interval is honored.
    await appendAutopublishLog(tenantId, {
      stage: "cron",
      status: "ok",
      message: `Cron tick — ${data.length} deal(s) queued`,
    });
    const current = await getAutopublishSettings(tenantId);
    await sb
      .from("settings")
      .upsert(
        {
          tenant_id: tenantId,
          autopublish: { ...current, last_cron_at: new Date().toISOString() },
        },
        { onConflict: "tenant_id" }
      );

    const workerUrl = process.env.AUTOPUBLISH_WORKER_URL?.trim();
    if (workerUrl && data?.length) {
      try {
        await fetch(workerUrl, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${secret}`,
          },
          body: JSON.stringify({ tenantId, slugs: data.map((d) => d.slug) }),
          signal: AbortSignal.timeout(10_000),
        });
      } catch (e) {
        await appendAutopublishLog(tenantId, {
          stage: "cron",
          status: "error",
          message: `Worker dispatch failed: ${e instanceof Error ? e.message : String(e)}`,
        });
      }
    }
    results.push({ tenantId, enqueued: data.length });
  }

  return NextResponse.json({ ok: true, results });
}
