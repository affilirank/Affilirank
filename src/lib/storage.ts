import { createClient, type SupabaseClient } from "@supabase/supabase-js";

export const STORAGE_BUCKET = "previews";

/**
 * Storage may live in a different Supabase project than the app DB/auth.
 * Prefer the dedicated storage env vars; fall back to the DB vars only when
 * they are proven to be the same project in a given deployment.
 */
export function getStorageConfig(): { base: string; serviceKey: string } {
  const base = (
    process.env.SUPABASE_STORAGE_URL ||
    process.env.NEXT_PUBLIC_SUPABASE_STORAGE_URL ||
    process.env.NEXT_PUBLIC_SUPABASE_URL ||
    ""
  )
    .trim()
    .replace(/\/$/, "");
  const serviceKey = (
    process.env.SUPABASE_STORAGE_SERVICE_ROLE_KEY ||
    process.env.SUPABASE_SERVICE_ROLE_KEY ||
    ""
  ).trim();
  return { base, serviceKey };
}

export function getPublicStorageBase(): string {
  return (
    process.env.SUPABASE_STORAGE_URL ||
    process.env.NEXT_PUBLIC_SUPABASE_STORAGE_URL ||
    process.env.NEXT_PUBLIC_SUPABASE_URL ||
    ""
  )
    .trim()
    .replace(/\/$/, "");
}

export function getStorageClient(): SupabaseClient | null {
  const { base, serviceKey } = getStorageConfig();
  if (!base || !serviceKey) return null;
  return createClient(base, serviceKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
}

export function publicObjectUrl(path: string): string {
  return `${getPublicStorageBase()}/storage/v1/object/public/${STORAGE_BUCKET}/${path.replace(/^\/+/, "")}`;
}

function isImageContentType(ct: string | null): boolean {
  const v = (ct || "").toLowerCase();
  return v.startsWith("image/") || v.includes("application/octet-stream");
}

/** Confirm an object is publicly reachable as an image before persisting its URL. */
export async function assertPublicObject(url: string): Promise<void> {
  const head = await fetch(url, {
    method: "HEAD",
    cache: "no-store",
    signal: AbortSignal.timeout(15_000),
  }).catch(() => null);
  if (head?.ok) {
    const ct = head.headers.get("content-type");
    if (isImageContentType(ct)) return;
    // Some CDNs omit content-type on HEAD; fall through to GET.
  }

  const get = await fetch(url, {
    method: "GET",
    headers: { Range: "bytes=0-0" },
    cache: "no-store",
    signal: AbortSignal.timeout(15_000),
  }).catch(() => null);
  if (!get?.ok) {
    throw new Error(
      `Object uploaded but public URL is not reachable (HTTP ${get?.status ?? "network error"}). Check the '${STORAGE_BUCKET}' bucket exists and is public in the storage project. URL: ${url}`
    );
  }
  const ct = get.headers.get("content-type");
  if (!isImageContentType(ct)) {
    throw new Error(
      `Public URL did not return an image (HTTP ${get.status}, content-type: ${ct || "unknown"}). URL: ${url}`
    );
  }
}
