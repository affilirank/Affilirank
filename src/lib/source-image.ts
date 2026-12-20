import {
  STORAGE_BUCKET,
  assertPublicObject,
  getStorageClient,
  publicObjectUrl,
} from "@/lib/storage";

/**
 * Canonical source screenshots are kept separately from generated posters.
 * Thumbnail generation ALWAYS reads IMAGE 1 from this manifest — never from
 * products.hero_image — so a generated poster can never be fed back in.
 */

export interface SourceImageInfo {
  slug: string;
  path: string;
  url: string;
  contentType: string;
  bytes: number;
  updatedAt: string;
}

interface SourceManifestEntry extends Omit<SourceImageInfo, "slug"> {
  sourceUrl?: string;
}

interface SourceManifest {
  [slug: string]: SourceManifestEntry;
}

const EXT_BY_TYPE: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
  "image/avif": "avif",
};

function slugPart(slug: string): string {
  const s = slug.toLowerCase().replace(/[^a-z0-9-]/g, "-").replace(/-+/g, "-");
  if (!/^[a-z0-9-]{1,120}$/.test(s)) {
    throw new Error(`Invalid slug: ${slug}`);
  }
  return s;
}

function manifestPath(tenantId: string): string {
  return `sources/${tenantId}/manifest.json`;
}

/** Per-slug link object avoids read-modify-write races on a shared manifest. */
function sourceLinkPath(tenantId: string, slug: string): string {
  return `sources/${tenantId}/${slugPart(slug)}.url`;
}

function sourcePath(tenantId: string, slug: string, ext: string): string {
  return `sources/${tenantId}/${slugPart(slug)}.${ext}`;
}

function isImageContentType(ct: string | null | undefined): boolean {
  return (ct || "").toLowerCase().startsWith("image/");
}

async function readManifest(tenantId: string): Promise<SourceManifest> {
  const path = manifestPath(tenantId);
  // Read through the service-role storage client: the public CDN can serve a
  // stale manifest immediately after an upsert, which would hide a just-saved
  // source screenshot from the generation step.
  const storage = getStorageClient();
  if (storage) {
    const { data, error } = await storage.storage.from(STORAGE_BUCKET).download(path);
    if (!error && data) {
      const text = await (data as Blob).text();
      try {
        const json = JSON.parse(text);
        return json && typeof json === "object" ? (json as SourceManifest) : {};
      } catch {
        throw new Error(`Corrupt manifest at ${path}`);
      }
    }
  }
  const url = publicObjectUrl(path);
  const res = await fetch(url, {
    cache: "no-store",
    signal: AbortSignal.timeout(15_000),
  }).catch(() => null);
  if (!res?.ok) return {};
  try {
    const json = await res.json();
    return json && typeof json === "object" ? (json as SourceManifest) : {};
  } catch {
    throw new Error(`[source-image] Corrupt manifest at ${url}`);
  }
}

async function writeManifest(
  tenantId: string,
  manifest: SourceManifest
): Promise<void> {
  const storage = getStorageClient();
  if (!storage) throw new Error("Storage is not configured");
  const { error } = await storage.storage
    .from(STORAGE_BUCKET)
    .upload(manifestPath(tenantId), JSON.stringify(manifest, null, 2), {
      contentType: "application/json",
      upsert: true,
    });
  if (error) throw new Error(`[source-image] Manifest upload failed: ${error.message}`);
}

/** Get the canonical source screenshot URL for a deal. Never returns hero_image. */
export async function getSourceImageUrl(
  tenantId: string,
  slug: string
): Promise<string> {
  const path = sourceLinkPath(tenantId, slug);
  let text: string | null = null;
  const storage = getStorageClient();
  if (storage) {
    const { data, error } = await storage.storage.from(STORAGE_BUCKET).download(path);
    if (!error && data) text = await (data as Blob).text();
  }
  if (!text) {
    const res = await fetch(publicObjectUrl(path), {
      cache: "no-store",
      signal: AbortSignal.timeout(15_000),
    }).catch(() => null);
    if (res?.ok) text = await res.text();
  }
  const url = text?.trim();
  if (!url?.startsWith("https://")) {
    throw new Error(
      `No source screenshot recorded for '${slug}'. Upload one first (Admin → Upload source screenshot).`
    );
  }
  return url;
}

async function putSource(
  tenantId: string,
  slug: string,
  bytes: Buffer,
  contentType: string,
  sourceUrl?: string
): Promise<SourceImageInfo> {
  const cleanType = (contentType || "").split(";")[0].trim().toLowerCase();
  const ext = EXT_BY_TYPE[cleanType];
  if (!ext || !isImageContentType(cleanType)) {
    throw new Error(
      `Unsupported image type '${contentType || "unknown"}'. Use PNG, JPG, WebP, GIF or AVIF.`
    );
  }
  if (!bytes.length) throw new Error("Empty image");

  const storage = getStorageClient();
  if (!storage) throw new Error("Storage is not configured");

  const path = sourcePath(tenantId, slug, ext);
  const { error } = await storage.storage.from(STORAGE_BUCKET).upload(path, bytes, {
    contentType: cleanType,
    upsert: true,
  });
  if (error) throw new Error(`Upload failed: ${error.message}`);

  const url = publicObjectUrl(path);
  await assertPublicObject(url);

  const info: SourceImageInfo = {
    slug: slugPart(slug),
    path,
    url,
    contentType: cleanType,
    bytes: bytes.length,
    updatedAt: new Date().toISOString(),
  };
  // Authoritative per-slug link object (unique path, no shared-state race).
  const linkPath = sourceLinkPath(tenantId, slug);
  const { error: linkError } = await storage.storage
    .from(STORAGE_BUCKET)
    .upload(linkPath, url, {
      contentType: "text/plain",
      upsert: true,
    });
  if (linkError) {
    throw new Error(`Source link upload failed: ${linkError.message}`);
  }
  const check = await storage.storage.from(STORAGE_BUCKET).download(linkPath);
  if (check.error || !check.data) {
    throw new Error(`Source link verification failed: ${check.error?.message ?? "missing object"}`);
  }

  // Best-effort human-readable manifest (not used for generation lookups).
  try {
    const manifest = await readManifest(tenantId);
    const { slug: _slug, ...stored } = info;
    manifest[info.slug] = stored;
    if (sourceUrl) manifest[info.slug].sourceUrl = sourceUrl;
    await writeManifest(tenantId, manifest);
  } catch (e) {
    console.warn("[source-image] manifest update skipped", {
      tenantId,
      slug: info.slug,
      error: e instanceof Error ? e.message : String(e),
    });
  }

  console.info("[source-image] saved", {
    tenantId,
    slug: info.slug,
    path,
    bytes: bytes.length,
    contentType: cleanType,
  });
  return info;
}

export async function saveSourceImageFromUrl(
  tenantId: string,
  slug: string,
  sourceUrl: string
): Promise<SourceImageInfo> {
  const res = await fetch(sourceUrl, {
    cache: "no-store",
    signal: AbortSignal.timeout(20_000),
  }).catch(() => null);
  if (!res?.ok) {
    throw new Error(`Source download failed (HTTP ${res?.status ?? "network error"})`);
  }
  const ct = res.headers.get("content-type");
  if (!isImageContentType(ct)) {
    throw new Error(
      `Source URL is not an image (content-type: ${ct || "unknown"})`
    );
  }
  const bytes = Buffer.from(await res.arrayBuffer());
  return putSource(tenantId, slug, bytes, ct || "image/png", sourceUrl);
}

export async function saveSourceImageBytes(
  tenantId: string,
  slug: string,
  bytes: Buffer,
  contentType: string
): Promise<SourceImageInfo> {
  return putSource(tenantId, slug, bytes, contentType);
}
