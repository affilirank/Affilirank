import { createSupabaseServerClient } from "@/lib/supabase-server";

/**
 * YouTube Data API v3 OAuth — server-side token store + refresh.
 *
 * Tokens live in the per-tenant Supabase `settings` row (column
 * `youtube_auth`, keyed by `tenant_id`) so they survive across deployments
 * and are readable by both the Next.js app (to render connection state) and
 * the Python upload worker. Access tokens are refreshed automatically before
 * use.
 */

export interface YoutubeAuth {
  access_token: string;
  refresh_token: string;
  expires_at: number;
  channel_id: string;
  channel_title: string;
  /** Channel profile picture URL — overlaid on generated thumbnails when enabled. */
  channel_avatar?: string | null;
  connected_at: string;
}

export type AutopublishStage =
  | "cron"
  | "queue"
  | "oauth"
  | "render"
  | "thumbnail"
  | "upload"
  | "status";

export interface AutopublishLogEntry {
  ts: string;
  stage: AutopublishStage;
  status: "ok" | "error" | "skip";
  slug?: string;
  model?: string;
  videoId?: string;
  message: string;
}

export interface AutopublishRecord {
  videoId: string;
  url: string;
  at: string;
  title?: string;
}

export interface AutopublishClaim {
  at: string;
  token: string;
}

export interface AutopublishSettings {
  enabled: boolean;
  interval: "hourly" | "daily" | "manual";
  format: "short" | "standard";
  /** Overlay the channel avatar on generated thumbnails (CTR booster). */
  profile_in_thumbnails?: boolean;
  thumbnail_tone?: string;
  /**
   * Purchaser-supplied Google Gemini API key used to generate AI thumbnails.
   * Each white-label customer brings their own key — no shared/central key.
   */
  gemini_api_key?: string;
  /** Recent stage-tagged worker events (newest last, capped at 100). */
  logs?: AutopublishLogEntry[];
  /** YouTube videos this tenant has already published, keyed by deal slug. */
  published?: Record<string, AutopublishRecord>;
  /** Short-lived worker claims so two workers never render the same deal. */
  claims?: Record<string, AutopublishClaim>;
  last_cron_at?: string | null;
}

export const DEFAULT_AUTOPUBLISH: AutopublishSettings = {
  enabled: false,
  interval: "hourly",
  format: "short",
  profile_in_thumbnails: true,
  logs: [],
  published: {},
  claims: {},
  last_cron_at: null,
};

/**
 * Google OAuth client credentials. Admins paste these in the Auto-Publish tab
 * and they persist in the tenant's Supabase settings row — no Vercel env var +
 * redeploy needed. Deployment env vars still win when both are present (they
 * override the DB values), which lets a host keep central credentials if
 * desired.
 */
export interface GoogleAuth {
  client_id: string;
  client_secret: string;
}

export const YOUTUBE_SCOPES = [
  "https://www.googleapis.com/auth/youtube",
  "https://www.googleapis.com/auth/youtube.readonly",
];

/** OAuth redirect target derived from the request origin (per-tenant domain). */
export function redirectUriFor(origin: string): string {
  return `${origin}/api/admin/youtube/callback`;
}

/** Read stored Google OAuth credentials — DB settings first, env vars override. */
export async function getGoogleAuth(
  tenantId: string
): Promise<GoogleAuth | null> {
  const envId = process.env.GOOGLE_CLIENT_ID ?? "";
  const envSecret = process.env.GOOGLE_CLIENT_SECRET ?? "";
  const sb = await createSupabaseServerClient();
  let dbId = "";
  let dbSecret = "";
  if (sb) {
    const { data } = await sb
      .from("settings")
      .select("google_auth")
      .eq("tenant_id", tenantId)
      .maybeSingle();
    const stored = (data as { google_auth?: GoogleAuth | null } | null)
      ?.google_auth;
    dbId = stored?.client_id?.trim() ?? "";
    dbSecret = stored?.client_secret?.trim() ?? "";
  }
  const client_id = envId || dbId;
  const client_secret = envSecret || dbSecret;
  if (!client_id || !client_secret) return null;
  return { client_id, client_secret };
}

export async function setGoogleAuth(
  tenantId: string,
  auth: GoogleAuth | null
): Promise<void> {
  const sb = await createSupabaseServerClient();
  if (!sb) return;
  await sb
    .from("settings")
    .upsert({ tenant_id: tenantId, google_auth: auth }, { onConflict: "tenant_id" });
}

export async function googleOAuthConfigured(tenantId: string): Promise<boolean> {
  return (await getGoogleAuth(tenantId)) !== null;
}

/* ---------------------------------------------------------------------------
 * Settings persistence (per-tenant Supabase `settings` row)
 * ------------------------------------------------------------------------- */

export async function getYoutubeAuth(
  tenantId: string
): Promise<YoutubeAuth | null> {
  const sb = await createSupabaseServerClient();
  if (!sb) return null;
  const { data, error } = await sb
    .from("settings")
    .select("youtube_auth")
    .eq("tenant_id", tenantId)
    .maybeSingle();
  if (error || !data) return null;
  const auth = (data as { youtube_auth: YoutubeAuth | null }).youtube_auth;
  return auth ?? null;
}

export async function setYoutubeAuth(
  tenantId: string,
  auth: YoutubeAuth | null
): Promise<void> {
  const sb = await createSupabaseServerClient();
  if (!sb) return;
  await sb
    .from("settings")
    .upsert(
      { tenant_id: tenantId, youtube_auth: auth },
      { onConflict: "tenant_id" }
    );
}

export async function getAutopublishSettings(
  tenantId: string
): Promise<AutopublishSettings> {
  const sb = await createSupabaseServerClient();
  if (!sb) return { ...DEFAULT_AUTOPUBLISH };
  const { data, error } = await sb
    .from("settings")
    .select("autopublish")
    .eq("tenant_id", tenantId)
    .maybeSingle();
  if (error || !data) return { ...DEFAULT_AUTOPUBLISH };
  const stored = (data as { autopublish: AutopublishSettings | null })
    .autopublish;
  return { ...DEFAULT_AUTOPUBLISH, ...(stored ?? {}) };
}

export async function setAutopublishSettings(
  tenantId: string,
  settings: AutopublishSettings
): Promise<AutopublishSettings> {
  const sb = await createSupabaseServerClient();
  if (!sb) return settings;
  const merged = { ...DEFAULT_AUTOPUBLISH, ...settings };
  await sb
    .from("settings")
    .upsert(
      { tenant_id: tenantId, autopublish: merged },
      { onConflict: "tenant_id" }
    );
  return merged;
}

/* ---------------------------------------------------------------------------
 * OAuth
 * ------------------------------------------------------------------------- */

export async function buildAuthUrl(
  state: string,
  tenantId: string,
  origin: string
): Promise<string | null> {
  const creds = await getGoogleAuth(tenantId);
  if (!creds) return null;
  const params = new URLSearchParams({
    client_id: creds.client_id,
    redirect_uri: redirectUriFor(origin),
    response_type: "code",
    scope: YOUTUBE_SCOPES.join(" "),
    access_type: "offline",
    prompt: "consent",
    include_granted_scopes: "true",
    state,
  });
  return `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`;
}

async function tokenRequest(
  body: URLSearchParams
): Promise<Record<string, string | number>> {
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: body.toString(),
  });
  const json = (await res.json()) as Record<string, string | number>;
  if (!res.ok) {
    throw new Error(
      String(json?.error_description ?? json?.error ?? "OAuth failed")
    );
  }
  return json;
}

export async function exchangeCodeForTokens(
  code: string,
  creds: GoogleAuth,
  redirectUri: string
): Promise<Omit<YoutubeAuth, "channel_id" | "channel_title" | "connected_at">> {
  const body = new URLSearchParams({
    code,
    client_id: creds.client_id,
    client_secret: creds.client_secret,
    redirect_uri: redirectUri,
    grant_type: "authorization_code",
  });
  const json = await tokenRequest(body);
  return {
    access_token: String(json.access_token ?? ""),
    refresh_token: String(json.refresh_token ?? ""),
    expires_at: Date.now() + (Number(json.expires_in) || 3600) * 1000,
  };
}

export async function refreshAccessToken(
  refreshToken: string,
  creds: GoogleAuth
): Promise<{ access_token: string; expires_at: number }> {
  const body = new URLSearchParams({
    client_id: creds.client_id,
    client_secret: creds.client_secret,
    refresh_token: refreshToken,
    grant_type: "refresh_token",
  });
  const json = await tokenRequest(body);
  return {
    access_token: String(json.access_token ?? ""),
    expires_at: Date.now() + (Number(json.expires_in) || 3600) * 1000,
  };
}

export async function fetchChannelInfo(
  accessToken: string
): Promise<{
  channel_id: string;
  channel_title: string;
  channel_avatar: string | null;
}> {
  const res = await fetch(
    "https://www.googleapis.com/youtube/v3/channels?part=snippet&mine=true",
    { headers: { Authorization: `Bearer ${accessToken}` } }
  );
  const json = await res.json();
  const item = json?.items?.[0];
  if (!item) throw new Error("No channel found for this account");
  const thumbs = item.snippet?.thumbnails;
  return {
    channel_id: item.id,
    channel_title: item.snippet?.title ?? "My Channel",
    channel_avatar:
      thumbs?.high?.url ?? thumbs?.medium?.url ?? thumbs?.default?.url ?? null,
  };
}

/** Return a valid access token, refreshing + persisting when expired. */
export async function getValidAccessToken(tenantId: string): Promise<{
  auth: YoutubeAuth;
  accessToken: string;
}> {
  let auth = await getYoutubeAuth(tenantId);
  if (!auth) throw new Error("YouTube not connected");
  if (!auth.refresh_token) throw new Error("Missing refresh token");
  if (Date.now() >= auth.expires_at) {
    const creds = await getGoogleAuth(tenantId);
    if (!creds) throw new Error("Google OAuth credentials are not configured");
    const refreshed = await refreshAccessToken(auth.refresh_token, creds);
    auth = {
      ...auth,
      access_token: refreshed.access_token,
      expires_at: refreshed.expires_at,
    };
    await setYoutubeAuth(tenantId, auth);
  }
  return { auth, accessToken: auth.access_token };
}

/* ---------------------------------------------------------------------------
 * Autopublish observability + retry-safe idempotency
 * ------------------------------------------------------------------------- */

const LOG_LIMIT = 100;

function mergeSettings(
  current: AutopublishSettings,
  patch: Partial<AutopublishSettings>
): AutopublishSettings {
  return {
    ...DEFAULT_AUTOPUBLISH,
    ...current,
    ...patch,
    logs: patch.logs ?? current.logs ?? [],
    published: patch.published ?? current.published ?? {},
    claims: patch.claims ?? current.claims ?? {},
  };
}

async function patchSettings(
  tenantId: string,
  patch: Partial<AutopublishSettings>
): Promise<AutopublishSettings> {
  const current = await getAutopublishSettings(tenantId);
  const merged = mergeSettings(current, patch);
  const sb = await createSupabaseServerClient();
  if (sb) {
    await sb
      .from("settings")
      .upsert({ tenant_id: tenantId, autopublish: merged }, { onConflict: "tenant_id" });
  }
  return merged;
}

export async function appendAutopublishLog(
  tenantId: string,
  entry: Omit<AutopublishLogEntry, "ts"> & { ts?: string }
): Promise<void> {
  const current = await getAutopublishSettings(tenantId);
  const logs = [
    ...(current.logs ?? []),
    { ...entry, ts: entry.ts ?? new Date().toISOString() },
  ].slice(-LOG_LIMIT);
  await patchSettings(tenantId, { logs });
}

/** Claim a slug for at most 15 minutes. Returns false if another worker owns it. */
export async function claimAutopublishDeal(
  tenantId: string,
  slug: string,
  token: string
): Promise<boolean> {
  const current = await getAutopublishSettings(tenantId);
  const claims = { ...(current.claims ?? {}) };
  const existing = claims[slug];
  if (existing && Date.now() - new Date(existing.at).getTime() < 15 * 60_000) {
    return false;
  }
  claims[slug] = { at: new Date().toISOString(), token };
  await patchSettings(tenantId, { claims });
  return true;
}

export async function releaseAutopublishClaim(
  tenantId: string,
  slug: string
): Promise<void> {
  const current = await getAutopublishSettings(tenantId);
  const claims = { ...(current.claims ?? {}) };
  delete claims[slug];
  await patchSettings(tenantId, { claims });
}

export async function markAutopublishPublished(
  tenantId: string,
  slug: string,
  record: AutopublishRecord
): Promise<void> {
  const current = await getAutopublishSettings(tenantId);
  await patchSettings(tenantId, {
    published: { ...(current.published ?? {}), [slug]: record },
  });
}

export async function validateYoutubeOAuth(tenantId: string): Promise<{
  valid: boolean;
  connected: boolean;
  configured: boolean;
  channel?: { id: string; title: string; avatar: string | null };
  expires_at?: number;
  error?: string;
}> {
  const configured = (await getGoogleAuth(tenantId)) !== null;
  let auth: YoutubeAuth | null = null;
  try {
    const result = await getValidAccessToken(tenantId);
    auth = result.auth;
    const channel = await fetchChannelInfo(result.accessToken);
    return {
      valid: true,
      connected: true,
      configured,
      channel: {
        id: channel.channel_id,
        title: channel.channel_title,
        avatar: channel.channel_avatar,
      },
      expires_at: auth.expires_at,
    };
  } catch (e) {
    return {
      valid: false,
      connected: Boolean(auth),
      configured,
      error: e instanceof Error ? e.message : String(e),
    };
  }
}
