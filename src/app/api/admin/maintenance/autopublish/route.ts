import { NextRequest, NextResponse } from "next/server";
import { getCurrentTenant } from "@/lib/tenant";
import { createSupabaseServerClient } from "@/lib/supabase-server";
import { saveSourceImageFromUrl } from "@/lib/source-image";
import {
  fetchChannelInfo,
  getAutopublishSettings,
  getGoogleAuth,
  getYoutubeAuth,
  refreshAccessToken,
} from "@/lib/youtube";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 60;

function authed(req: NextRequest): boolean {
  const configured = process.env.MAINTENANCE_TOKEN?.trim();
  const provided = req.headers.get("x-maintenance-token")?.trim();
  return !!configured && provided === configured;
}

/** TEMPORARY one-shot diagnostic route for autopublish repair. */
export async function GET(req: NextRequest) {
  if (!authed(req)) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const tenant = await getCurrentTenant();
  const sb = await createSupabaseServerClient();
  const [auth, settings, googleAuth] = await Promise.all([
    getYoutubeAuth(tenant.id),
    getAutopublishSettings(tenant.id),
    getGoogleAuth(tenant.id),
  ]);

  const { data: products } = sb
    ? await sb
        .from("products")
        .select(
          "id,slug,title,published,auto_post_status,youtube_video_id,youtube_url,created_at"
        )
        .eq("tenant_id", tenant.id)
        .order("created_at", { ascending: true })
    : { data: [] };

  let oauth: Record<string, unknown> = {
    configured: !!googleAuth,
    client_id: googleAuth?.client_id ?? null,
    client_secret_set: !!googleAuth?.client_secret,
    connected: !!auth,
  };
  if (auth) {
    let token = auth.access_token;
    let refreshed = false;
    if (!token || Date.now() >= auth.expires_at - 60_000) {
      if (googleAuth?.client_secret && auth.refresh_token) {
        try {
          const r = await refreshAccessToken(auth.refresh_token, googleAuth);
          token = r.access_token;
          refreshed = true;
        } catch (e) {
          oauth = { ...oauth, refreshError: e instanceof Error ? e.message : String(e) };
        }
      } else {
        oauth = { ...oauth, refreshError: "missing refresh token or credentials" };
      }
    }
    if (token) {
      try {
        const channel = await fetchChannelInfo(token);
        oauth = {
          ...oauth,
          valid: true,
          refreshed,
          channel,
          expires_at: auth.expires_at,
          expires_in_ms: auth.expires_at - Date.now(),
        };
      } catch (e) {
        oauth = {
          ...oauth,
          valid: false,
          error: e instanceof Error ? e.message : String(e),
        };
      }
    }
  }

  return NextResponse.json({
    tenantId: tenant.id,
    settings,
    oauth,
    products: products ?? [],
    counts: {
      products: products?.length ?? 0,
      pending: products?.filter((p) => p.auto_post_status === "pending").length ?? 0,
      posted: products?.filter((p) => p.auto_post_status === "posted").length ?? 0,
      failed: products?.filter((p) => p.auto_post_status === "failed").length ?? 0,
      noVideo: products?.filter((p) => !p.youtube_video_id).length ?? 0,
    },
  });
}

export async function POST(req: NextRequest) {
  if (!authed(req)) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const body = await req.json().catch(() => ({}));
  if (body?.action === "storeSource") {
    const slug = String(body?.slug ?? "").trim();
    const url = String(body?.sourceUrl ?? "").trim();
    const tenant = await getCurrentTenant();
    try {
      const info = await saveSourceImageFromUrl(tenant.id, slug, url);
      return NextResponse.json({ ok: true, slug, url: info.url, path: info.path });
    } catch (e) {
      return NextResponse.json(
        { error: e instanceof Error ? e.message : String(e) },
        { status: 500 }
      );
    }
  }
  if (body?.action === "exportServiceKey") {
    const key = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();
    if (!key) return NextResponse.json({ error: "No service key" }, { status: 500 });
    return NextResponse.json({
      key,
      url: process.env.NEXT_PUBLIC_SUPABASE_URL?.trim() ?? "",
      storageUrl: process.env.SUPABASE_STORAGE_URL?.trim() ?? "",
    });
  }
  return NextResponse.json({ error: "Unknown action" }, { status: 400 });
}
