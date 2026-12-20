import { createSupabaseServerClient } from "@/lib/supabase-server";
import {
  STORAGE_BUCKET,
  assertPublicObject,
  getStorageClient,
  publicObjectUrl,
} from "@/lib/storage";
import { getYoutubeAuth } from "@/lib/youtube";
import { getSourceImageUrl } from "@/lib/source-image";
import type { Deal } from "@/lib/types";

export const runtime = "nodejs";

/**
 * Gemini AI thumbnail generator — mirrors scripts/make-ai-thumbnails.py so the
 * admin dashboard and the Python worker produce the same style of thumbnail.
 *
 * Composites the deal's hero/product image + the connected channel's avatar
 * into a 16:9 high-CTR title card with the exact title / price / badge text,
 * uploads it to the public `previews` bucket under the tenant's namespace and
 * repoints the deal's hero_image at it.
 */

const GEMINI_MODEL = process.env.GEMINI_IMAGE_MODEL ?? "gemini-3.1-flash-image";
const FALLBACK_MODEL = "gemini-2.5-flash-image";
const API = (model: string) =>
  `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;

const DEFAULT_AVATAR_URL =
  "https://yt3.ggpht.com/ueD5KKXNK3ssj2ur5emr-Nait7q7uD7moGK3bHowvQ4ydmqx6qTTB8l-F0SY23EY6ajcwO8p5Pw=s800-c-k-c0x00ffffff-no-rj";

const GIG_EXPRESSIONS = [
  "excited, eyes wide open, big smile, mouth slightly open in surprise",
  "curious, one eyebrow raised, intrigued half-smile",
  "blown away, jaw slightly dropped, amazed expression",
  "smiling confidently, one eyebrow raised, nodding in approval",
];

interface InlineImage {
  inline_data: { mime_type: string; data: string };
}

async function getGeminiKey(tenantId: string): Promise<string> {
  const env = process.env.GEMINI_API_KEY?.trim();
  if (env) return env;
  const sb = await createSupabaseServerClient();
  if (sb) {
    const { data } = await sb
      .from("settings")
      .select("autopublish")
      .eq("tenant_id", tenantId)
      .maybeSingle();
    const ap = (data as { autopublish?: { gemini_api_key?: string } | null })
      ?.autopublish;
    const db = ap?.gemini_api_key?.trim();
    if (db) return db;
  }
  throw new Error(
    "No Gemini API key configured — add one in Auto-Publish settings."
  );
}

async function downloadImage(url: string): Promise<InlineImage> {
  const res = await fetch(url, { signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new Error(`Image download failed (HTTP ${res.status})`);
  const buf = Buffer.from(await res.arrayBuffer());
  const mime =
    (res.headers.get("content-type") ?? "image/jpeg").split(";")[0].trim() ||
    "image/jpeg";
  return { inline_data: { mime_type: mime, data: buf.toString("base64") } };
}

function shortName(title: string): string {
  return (title.split(/\s+[—|–|:|-]\s+/)[0] || title).trim();
}

function fmtPrice(price: number | null, currency?: string): string {
  if (price == null) return "";
  const sym = { USD: "$", EUR: "€", GBP: "£" }[currency ?? "USD"] ?? "$";
  return Number.isInteger(price) ? `${sym}${price}` : `${sym}${price.toFixed(2)}`;
}

function hashStr(s: string): number {
  let h = 0;
  for (let i = 0; i < s.length; i += 1) h = (h * 31 + s.charCodeAt(i)) >>> 0;
  return h;
}

function buildPrompt(title: string, price: string, expression: string): string {
  return (
    "Create a high-energy, scroll-stopping YouTube thumbnail (16:9) for a software " +
    "review. Use IMAGE 2 (a real person's photo) as a BIG reaction \"gig\" photo — " +
    "a large chest-up shot of the person filling roughly the LEFT 45% of the frame, " +
    "shown from mid-chest up with an arm raised. Keep the person's exact face from " +
    "IMAGE 2, but give them this expression: " +
    expression +
    ".\n\n" +
    "The person is pointing with their raised hand toward the product-name headline " +
    "text on the RIGHT side of the thumbnail, as if saying \"look at this!\".\n\n" +
    "Use IMAGE 1 (the product's real user interface screenshot) as a clean rounded " +
    "card with a thin white border, tucked in the RIGHT portion UNDER the headline " +
    "text, partially behind the headline, blended into the background.\n\n" +
    "Compose it as:\n" +
    "- Background: vibrant violet-to-deep-purple diagonal gradient, with the product " +
    "UI blurred for depth.\n" +
    "- Top-LEFT above the person: a yellow rounded pill badge with bold black text " +
    "reading exactly: ★ LIFETIME DEAL ★\n" +
    "- RIGHT side: huge bold white uppercase headline with strong black outline, " +
    "max 2 lines, reading exactly: " +
    title +
    "\n" +
    "- Below the headline, small white label \"ONLY\", then a giant bold yellow price " +
    "with black outline reading exactly: " +
    price +
    "\n" +
    "- Under the price, small white text reading exactly: ONE-TIME · LAUNCH PRICE\n" +
    "- Top-RIGHT corner: a red rounded button with bold white text reading exactly: " +
    "▶ WATCH FULL REVIEW\n\n" +
    "Rules: spell every piece of text EXACTLY as given, no typos, no invented words, " +
    "no watermarks. The person's face must clearly match IMAGE 2. High contrast, " +
    "punchy, modern SaaS-review style, crisp sharp edges, everything legible at " +
    "small size."
  );
}

async function genImage(
  prompt: string,
  images: InlineImage[],
  key: string,
  model: string = GEMINI_MODEL
): Promise<{ buffer: Buffer; model: string }> {
  const body = {
    contents: [{ parts: [{ text: prompt }, ...images] }],
    generationConfig: {
      responseModalities: ["TEXT", "IMAGE"],
      imageConfig: { aspectRatio: "16:9" },
    },
  };
  const res = await fetch(API(model), {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-goog-api-key": key },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(45_000),
  });
  if (!res.ok) {
    if (model !== FALLBACK_MODEL) {
      console.warn("[gemini] primary model failed, falling back", {
        from: model,
        to: FALLBACK_MODEL,
        status: res.status,
      });
      return genImage(prompt, images, key, FALLBACK_MODEL);
    }
    const text = await res.text().catch(() => "");
    throw new Error(
      `Gemini API HTTP ${res.status} on ${model}: ${text.slice(0, 300)}`
    );
  }
  const resp = await res.json();
  for (const cand of resp?.candidates ?? []) {
    for (const part of cand?.content?.parts ?? []) {
      if (part?.inlineData?.data) {
        return { buffer: Buffer.from(part.inlineData.data, "base64"), model };
      }
    }
  }
  throw new Error("No image in Gemini response");
}

/**
 * Generate a Gemini thumbnail for a deal and repoint its hero_image at the
 * new public storage URL (namespaced under the tenant). Returns the updated
 * hero_image.
 */
export async function generateAiThumbnail(
  tenantId: string,
  deal: Deal
): Promise<{ hero_image: string; model: string }> {
  // Every failure is tagged with its stage and surfaced in the API response.
  const at = async <T>(stage: string, fn: () => Promise<T>): Promise<T> => {
    try {
      return await fn();
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      throw new Error(`[${stage}] ${msg}`);
    }
  };

  const key = await at("api-key", () => getGeminiKey(tenantId));
  const auth = await at("youtube-auth", () => getYoutubeAuth(tenantId));
  const avatarUrl = auth?.channel_avatar?.trim() || DEFAULT_AVATAR_URL;

  const title = shortName(deal.title);
  const price = fmtPrice(deal.price, deal.currency) || "LIFETIME DEAL";

  // IMAGE 1 comes ONLY from the canonical source screenshot manifest. The
  // deal's hero_image (possibly an already-generated poster) is never used.
  const sourceUrl = await at("source-image", () =>
    getSourceImageUrl(tenantId, deal.slug)
  );
  const images: InlineImage[] = [
    await at("download-product-image", () => downloadImage(sourceUrl)),
    await at("download-avatar", () => downloadImage(avatarUrl)),
  ];

  const expression = GIG_EXPRESSIONS[hashStr(deal.slug) % GIG_EXPRESSIONS.length];
  const generated = await at("gemini-image", () =>
    genImage(buildPrompt(title, price, expression), images, key)
  );
  const data = generated.buffer;
  console.info("[gemini] model used", {
    tenantId,
    slug: deal.slug,
    model: generated.model,
  });

  const sb = await createSupabaseServerClient();
  if (!sb) throw new Error("[database] Supabase is not configured");

  const storage = getStorageClient();
  if (!storage) throw new Error("[storage] Supabase storage is not configured");

  // Canonical path: namespaced by tenant for multi-tenant safety.
  const path = `deals/${tenantId}/${deal.slug}.png`;
  await at("storage-upload", async () => {
    const { error } = await storage.storage
      .from(STORAGE_BUCKET)
      .upload(path, data, { contentType: "image/png", upsert: true });
    if (error) throw new Error(error.message);
  });

  const heroImage = publicObjectUrl(path);

  // Confirm the object is publicly reachable before persisting the URL.
  await at("public-url-check", () => assertPublicObject(heroImage));

  await at("database-update", async () => {
    const { error } = await sb
      .from("products")
      .update({ hero_image: heroImage })
      .eq("tenant_id", tenantId)
      .eq("id", deal.id);
    if (error) throw new Error(error.message);
  });

  return { hero_image: heroImage, model: generated.model };
}
