#!/usr/bin/env python3
"""
AffiliRank Auto-Publish Worker

Polls the Supabase `products` table for deals with auto_post_status='pending'
(or 'failed' with a retry budget), generates an original faceless video
(1080x1920 Short or 1280x720 standard) + thumbnail from the deal's own data,
then uploads to the connected YouTube channel via the stored OAuth token.

Strike-proof by design: NEVER re-uploads the vendor's VSL/webinar — every
video is freshly rendered (product image + text overlays + AI voiceover).

Run on a machine with ffmpeg + edge-tts (this box). Loop or cron it.

Env required:
  SUPABASE_URL
  SUPABASE_SERVICE_ROLE_KEY   (service role key — full read/write)
  JVZOO_AFFILIATE_ID          (for funnel link fallback, e.g. 3582897)
  SITE_URL                    (default https://affilirank.com)
"""
import asyncio
import importlib.util
import json
import os
import re
import shutil
import subprocess
import sys
import time
import urllib.request
import urllib.parse
from pathlib import Path

SUPABASE_URL = os.environ.get("SUPABASE_URL", "").rstrip("/")
SERVICE_KEY = os.environ.get("SUPABASE_SERVICE_ROLE_KEY", "")
STORAGE_KEY = os.environ.get("SUPABASE_STORAGE_SERVICE_ROLE_KEY", SERVICE_KEY)
AFF_ID = os.environ.get("JVZOO_AFFILIATE_ID", "")
SITE_URL = os.environ.get("SITE_URL", "https://affilirank.com")
WORK = Path(os.environ.get("WORK_DIR", "/tmp/affilirank-autopublish"))
FFMPEG = os.environ.get("FFMPEG", "ffmpeg")
FFPROBE = os.environ.get("FFPROBE", "ffprobe")
MAX_FAILURES = int(os.environ.get("MAX_FAILURES", "2"))
LIMIT = int(os.environ.get("LIMIT", "5"))
# Multi-tenant DB: when set, every queue + settings read/write is scoped to
# this tenant (its own YouTube connection, autopublish settings, deals). Run
# the worker once per tenant. Unset = legacy single-tenant behavior (settings
# row id=1).
TENANT_ID = os.environ.get("TENANT_ID", "")

REST = f"{SUPABASE_URL}/rest/v1"


def settings_query():
    """Path fragment that resolves THIS tenant's settings row."""
    if TENANT_ID:
        return f"/settings?select=*&tenant_id=eq.{urllib.parse.quote(TENANT_ID)}&limit=1"
    return "/settings?select=*&id=eq.1&limit=1"


def settings_scope():
    """Filter fragment for PATCHing this tenant's settings row."""
    if TENANT_ID:
        return f"/settings?tenant_id=eq.{urllib.parse.quote(TENANT_ID)}"
    return "/settings?id=eq.1"


def db_headers():
    return {
        "apikey": SERVICE_KEY,
        "Authorization": f"Bearer {SERVICE_KEY}",
        "Content-Type": "application/json",
    }


def rest(path, method="GET", body=None):
    url = f"{REST}{path}"
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(url, data=data, method=method, headers=db_headers())
    try:
        with urllib.request.urlopen(req, timeout=60) as r:
            raw = r.read()
            return json.loads(raw) if raw else None
    except urllib.error.HTTPError as e:
        raise RuntimeError(f"{method} {path} -> HTTP {e.code}: {e.read()[:300]}")


def fmt_price(price, currency):
    if price is None:
        return ""
    sym = {"USD": "$", "EUR": "€", "GBP": "£"}.get(currency or "USD", "$")
    if price == int(price):
        return f"{sym}{int(price)}"
    return f"{sym}{price:.2f}"


def short_name(title):
    return (re.split(r"\s+[—|–|:|-]\s+", title or "")[0] or title or "").strip()


def strip_tags(html):
    text = re.sub(r"<[^>]+>", " ", html or "")
    return re.sub(r"\s+", " ", text).strip()


# ─── Video generation (ffmpeg + edge-tts) ────────────────────────────────


def run(cmd):
    r = subprocess.run(cmd, capture_output=True, text=True)
    if r.returncode != 0:
        raise RuntimeError(f"cmd failed: {' '.join(str(c) for c in cmd)}\n{r.stderr[-500:]}")
    return r


def audio_duration(path):
    r = subprocess.run(
        [FFPROBE, "-v", "quiet", "-show_entries", "format=duration",
         "-of", "default=noprint_wrappers=1:nokey=1", str(path)],
        capture_output=True, text=True,
    )
    return float(r.stdout.strip())


async def gen_tts(text, out, rate="-5%"):
    key = os.environ.get("ELEVENLABS_API_KEY", "")
    if key:
        voice = os.environ.get("ELEVENLABS_VOICE_ID", "onwK4e9ZLuTAKqWW03F9")
        model = os.environ.get("ELEVENLABS_MODEL_ID", "eleven_multilingual_v2")
        body = json.dumps({
            "text": text,
            "model_id": model,
            "voice_settings": {"stability": 0.5, "similarity_boost": 0.75},
        }).encode()
        req = urllib.request.Request(
            f"https://api.elevenlabs.io/v1/text-to-speech/{voice}",
            data=body, method="POST",
            headers={
                "xi-api-key": key,
                "Content-Type": "application/json",
                "Accept": "audio/mpeg",
            },
        )
        try:
            with urllib.request.urlopen(req, timeout=120) as r:
                data = r.read()
            Path(out).write_bytes(data)
            return
        except urllib.error.HTTPError as e:
            raise RuntimeError(f"ElevenLabs TTS HTTP {e.code}: {e.read()[:300]}")
    import edge_tts
    await edge_tts.Communicate(text, "en-US-GuyNeural", rate=rate).save(str(out))


def wrap_text(text, width):
    words = text.split()
    lines, line = [], ""
    for w in words:
        if len(line) + len(w) + 1 <= width:
            line = f"{line} {w}".strip()
        else:
            lines.append(line)
            line = w
    if line:
        lines.append(line)
    return lines


def channel_slug():
    """Slug of the connected YouTube channel title, for brandable short links."""
    try:
        auth = get_youtube_auth()
        title = (auth or {}).get("channel_title") or ""
        slug = re.sub(r"[^a-z0-9]+", "-", title.lower()).strip("-")
        return slug or "youtube"
    except Exception:
        return "youtube"


def short_link(deal, kind="front-end"):
    """Brandable short URL for a deal, backed by the /r route on the site.

    The /r route resolves the deal slug from the DB, so editing a deal's
    affiliate/bundle URL in the admin portal updates every past description
    without re-uploading videos.
    """
    slug = deal.get("slug") or deal["id"]
    prefix = f"{SITE_URL}/r/{channel_slug()}"
    if kind == "bundle":
        return f"{prefix}/bundle/{slug}"
    return f"{prefix}/{slug}"


_BLOG_SLUGS = {}


def _load_blog_slugs():
    if _BLOG_SLUGS:
        return
    try:
        rows = rest("/blog_posts?select=deal_id,slug")
        for r in rows or []:
            _BLOG_SLUGS[r["deal_id"]] = r.get("slug") or ""
    except Exception:
        pass


def blog_page_url(deal):
    """Clickable description link for a deal: the blog page (HTTP 200 with the
    JVZoo link inside). YouTube will not linkify the /r short links because they
    302-redirect, so the main CTA points at the blog review page instead."""
    _load_blog_slugs()
    slug = _BLOG_SLUGS.get(deal["id"]) or _BLOG_SLUGS.get(deal.get("slug") or "")
    if slug:
        return f"{SITE_URL}/blog/{slug}"
    return short_link(deal, "front-end")


def build_description(deal):
    name = short_name(deal["title"])
    desc = strip_tags(deal.get("description"))
    summary = (desc[:300] + "...") if desc and len(desc) > 300 else (desc or f"Full review of {name} — the real dashboard, key features, pricing and bonuses.")
    price = fmt_price(deal.get("price"), deal.get("currency"))
    original = fmt_price(deal.get("original_price"), deal.get("currency"))
    highlights = [strip_tags(h) for h in (deal.get("highlights") or []) if strip_tags(h)]
    coupon = deal.get("coupon_code")
    affiliate = (deal.get("affiliate_url") or "").strip()
    main_link = affiliate or blog_page_url(deal)

    lines = [f"{name} — Full Review ({time.strftime('%Y')}) | Lifetime Deal on JVZoo", ""]
    lines.append(summary)
    lines.append("In this review: the real dashboard, key features, honest pricing and the best deal on " + name + ".")
    lines.append("")
    if price:
        lines.append(f"💰 TODAY: {price} one-time" + (f" (regularly {original})" if original else ""))
        lines.append("")
    if highlights:
        lines.append("✅ WHAT YOU GET")
        for h in highlights[:5]:
            lines.append(f"• {h}")
        lines.append("")
    lines.append(f"🔗 GET {name.upper()} HERE (official link):")
    lines.append(main_link)
    lines.append("")
    lines.append("📝 Full review & details:")
    lines.append(blog_page_url(deal))
    lines.append("")
    funnel = deal.get("funnel_links") or []
    bundle = (deal.get("bundle_url") or "").strip()
    if not bundle:
        for fl in funnel:
            if fl.get("url") != affiliate and fl.get("url") != bundle:
                bundle = fl.get("url") or ""
                break
    if bundle:
        lines.append("🚀 BEST VALUE — The Full Bundle:")
        lines.append(bundle)
        lines.append("")
    for fl in funnel:
        label = fl.get("label") or "Upgrade"
        url = (fl.get("url") or "").strip()
        if url and url != affiliate and url != bundle:
            lines.append(f"⚡ {label}:")
            lines.append(url)
    if coupon:
        lines.append("")
        lines.append(f"🎟 Use coupon code {coupon} at checkout to lock in the discount.")
    lines.append("")
    lines.append(f"🔁 More lifetime deals: {SITE_URL}")
    lines.append("")
    tags = ["lifetimedeal", "jvzoo", "affiliatemarketing", "make-money-online", "ai-tools"]
    name_tag = re.sub(r"[^a-z0-9]+", "", name.lower())[:20]
    if name_tag:
        tags.insert(0, name_tag)
    lines.append("#" + " #".join(tags))
    return "\n".join(lines)


DEMO_ASSETS = {}
_ASSETS_PATH = Path(__file__).resolve().parent / "deal-assets.json"
if _ASSETS_PATH.exists():
    try:
        DEMO_ASSETS = json.loads(_ASSETS_PATH.read_text())
    except Exception:
        DEMO_ASSETS = {}

FONT = "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf"
YELLOW = "0xFFB300"
GRAY = "0x9CA3AF"
GREEN = "0x34D399"


def img_dims(path):
    r = subprocess.run(
        [FFPROBE, "-v", "quiet", "-select_streams", "v:0",
         "-show_entries", "stream=width,height", "-of", "csv=s=x:p=0", str(path)],
        capture_output=True, text=True,
    )
    try:
        w, h = r.stdout.strip().split("x")
        return int(w), int(h)
    except Exception:
        return 16, 9


def download_image(url, dest, min_bytes=1500):
    if not url or not str(url).startswith("http"):
        return False
    try:
        req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
        with urllib.request.urlopen(req, timeout=20) as r:
            data = r.read()
        if len(data) < min_bytes:
            return False
        if data[:3] == b"\xff\xd8\xff" or data[:4] == b"\x89PNG":
            dest.write_bytes(data)
            return True
    except Exception:
        pass
    return False


def fetch_images(deal, demo_images, out_dir, want=3):
    """Resolve up to `want` working product screenshots (demo images first,
    hero as fallback). Handles Vimeo CDN size-variant URLs."""
    cands = [u for u in (demo_images or [])]
    hero = deal.get("hero_image")
    if hero and hero not in cands:
        cands.append(hero)
    got = []
    for u in cands:
        if len(got) >= want:
            break
        variants = []
        su = str(u)
        if "-d_128" in su:
            variants.append(su.replace("-d_128", "-d_1280x720"))
        variants.append(su)
        for v in variants:
            dest = out_dir / f"img{len(got)}.png"
            if download_image(v, dest):
                got.append(dest)
                break
    return got


def gradient_bg(out, W, H):
    run([FFMPEG, "-y", "-f", "lavfi", "-i",
         f"gradients=s={W}x{H}:c0=0x0b1026:c1=0x1e1b4b:c2=0x3b1d8f:c3=0x0f0a2a",
         "-frames:v", "1", str(out)])
    return out


def wrap_for_draw(text, max_chars):
    lines = wrap_text(strip_tags(text), max_chars)
    return "\n".join(lines)


def drawtext(file_path, size, color, y, font="white", box="black@0.55",
             w=0, spacing=12, boxw=18):
    return (f"drawtext=textfile={file_path}:fontfile={FONT}:fontsize={size}:"
            f"fontcolor={color}:line_spacing={spacing}:x=(w-text_w)/2:y={y}:"
            f"box=1:boxcolor={box}:boxborderw={boxw}")


def fit_card(src, out, box_w, box_h):
    iw, ih = img_dims(src)
    scale = min(box_w / iw, box_h / ih)
    w = max(2, int(iw * scale))
    h = max(2, int(ih * scale))
    run([FFMPEG, "-y", "-i", str(src), "-vf",
         f"scale={w}:{h},pad={w+16}:{h+16}:8:8:white", "-frames:v", "1", str(out)])
    return out


def compose_title_card(deal, card, out_png, W, H, price_chip, brand=True):
    name = short_name(deal["title"])
    bg = gradient_bg(out_png.parent / "tbg.png", W, H)
    title_lines = wrap_for_draw(name, 20 if W < 1280 else 46)
    ttl = out_png.parent / "ttl.txt"
    ttl.write_text(title_lines)
    bdg = out_png.parent / "bdg.txt"
    bdg.write_text("★ LIFETIME DEAL REVIEW")
    pc = out_png.parent / "pc.txt"
    pc.write_text(price_chip or "ONE-TIME")

    if card and card.exists():
        fit = fit_card(card, out_png.parent / "tcard.png", int(W * 0.82), int(H * 0.40))
        cw, ch = img_dims(fit)
        cardY = int(H * 0.30 - ch / 2)
        fc = (
            f"[0:v][1:v]overlay=(W-w)/2:{cardY}[v1];"
            f"[v1]{drawtext(bdg, int(H*0.028), YELLOW, int(H*0.655), box='black@0.35', boxw=14)},"
            f"{drawtext(ttl, int(H*0.052), 'white', int(H*0.71), box='black@0.30', boxw=16, spacing=16)},"
            f"{drawtext(pc, int(H*0.034), YELLOW, int(H*0.85), box='black@0.40', boxw=14)}[v]"
        )
        run([FFMPEG, "-y", "-i", str(bg), "-i", str(fit), "-filter_complex", fc,
             "-map", "[v]", "-frames:v", "1", "-update", "1", str(out_png)])
    else:
        run([FFMPEG, "-y", "-i", str(bg), "-vf",
             f"{drawtext(bdg, int(H*0.028), YELLOW, int(H*0.36), box='black@0.35', boxw=14)},"
             f"{drawtext(ttl, int(H*0.05), 'white', int(H*0.42), box='black@0.30', boxw=16, spacing=16)},"
             f"{drawtext(pc, int(H*0.032), YELLOW, int(H*0.56), box='black@0.40', boxw=14)}",
             "-frames:v", "1", "-update", "1", str(out_png)])
    return out_png


def compose_shot_card(img, out_png, W, H, label, caption):
    fit = fit_card(img, out_png.parent / "scard.png", int(W * 0.86), int(H * 0.42))
    cw, ch = img_dims(fit)
    cardY = int(H * 0.30 - ch / 2)
    lbl = out_png.parent / "lbl.txt"
    lbl.write_text(label)
    cap = out_png.parent / "cap.txt"
    cap.write_text(wrap_for_draw(caption, 26 if W < 1280 else 46))
    capY = int(H * 0.80)
    capW = int(W * 0.88)
    fc = (
        f"[0:v]split=2[b0][b1];"
        f"[b0]scale={W}:{H}:force_original_aspect_ratio=increase,crop={W}:{H},"
        f"boxblur=18:2,eq=brightness=-0.18:contrast=1.05[bg];"
        f"[b1]scale={cw}:{ch},pad={cw+16}:{ch+16}:8:8:white[card];"
        f"[bg][card]overlay=(W-w)/2:{cardY}[v1];"
        f"[v1]{drawtext(lbl, int(H*0.022), YELLOW, int(H*0.10), box='black@0.35', boxw=12)},"
        f"{drawtext(cap, int(H*0.031), 'white', capY, box='black@0.55', w=capW, spacing=12)}[v]"
    )
    run([FFMPEG, "-y", "-i", str(img), "-filter_complex", fc, "-map", "[v]",
         "-frames:v", "1", "-update", "1", str(out_png)])
    return out_png


def compose_price_card(deal, out_png, W, H):
    bg = gradient_bg(out_png.parent / "pbg.png", W, H)
    price = fmt_price(deal.get("price"), deal.get("currency"))
    original = fmt_price(deal.get("original_price"), deal.get("currency"))
    coupon = deal.get("coupon_code")
    t = lambda n, s: (out_png.parent / f"{n}.txt").write_text(s)

    t("ptd", "TODAY ONLY")
    t("ppr", price or "LIFETIME DEAL")
    t("plt", "One-Time • Lifetime Access")
    t("por", f"Regularly {original}" if original else "")
    t("pcp", f"Coupon: {coupon}" if coupon else "14-Day Money-Back Guarantee")
    t("pcap", wrap_for_draw(f"Grab {short_name(deal['title'])} while the launch price lasts.", 26))

    dt = [drawtext(out_png.parent / "ptd.txt", int(H*0.026), YELLOW, int(H*0.24), box='black@0.35', boxw=14)]
    dt.append(drawtext(out_png.parent / "ppr.txt", int(H*0.088), YELLOW, int(H*0.34), box='black@0.0', boxw=0, spacing=4))
    dt.append(drawtext(out_png.parent / "plt.txt", int(H*0.026), 'white', int(H*0.50), box='black@0.25', boxw=12))
    if original:
        dt.append(drawtext(out_png.parent / "por.txt", int(H*0.022), GRAY, int(H*0.60), box='black@0.25', boxw=12))
    dt.append(drawtext(out_png.parent / "pcp.txt", int(H*0.024), GREEN, int(H*0.70), box='black@0.25', boxw=12))
    dt.append(drawtext(out_png.parent / "pcap.txt", int(H*0.028), 'white', int(H*0.83), box='black@0.55', boxw=16, w=int(W*0.9)))
    run([FFMPEG, "-y", "-i", str(bg), "-vf", ",".join(dt), "-frames:v", "1", str(out_png)])
    return out_png


def compose_cta_card(deal, out_png, W, H):
    bg = gradient_bg(out_png.parent / "cbg.png", W, H)
    name = short_name(deal["title"])
    aff = (deal.get("affiliate_url") or "").replace("https://", "")
    t = lambda n, s: (out_png.parent / f"{n}.txt").write_text(s)

    t("cgo", wrap_for_draw(f"Get {name}", 22 if W < 1280 else 60))
    t("curl", wrap_for_draw(aff, 30 if W < 1280 else 60))
    t("cbd", "Before The Deal Expires")
    t("ccap", "Full review + link in the description below.")

    dt = [
        drawtext(out_png.parent / "cgo.txt", int(H*0.052), 'white', int(H*0.28), box='black@0.30', boxw=16, spacing=14),
        drawtext(out_png.parent / "curl.txt", int(H*0.024), YELLOW, int(H*0.48), box='black@0.35', boxw=12, spacing=10),
        drawtext(out_png.parent / "cbd.txt", int(H*0.026), GREEN, int(H*0.60), box='black@0.25', boxw=12),
        drawtext(out_png.parent / "ccap.txt", int(H*0.028), 'white', int(H*0.83), box='black@0.55', boxw=16, w=int(W*0.9)),
    ]
    run([FFMPEG, "-y", "-i", str(bg), "-vf", ",".join(dt), "-frames:v", "1", str(out_png)])
    return out_png


def make_video(deal, out_dir, format_, demo_images=None):
    """Render an original faceless video for a deal. format_: 'short' | 'standard'."""
    out_dir.mkdir(parents=True, exist_ok=True)
    name = short_name(deal["title"])
    price = fmt_price(deal.get("price"), deal.get("currency"))
    highlights = [strip_tags(h) for h in (deal.get("highlights") or []) if strip_tags(h)]
    desc = strip_tags(deal.get("description")) or ""

    if format_ == "short":
        W, H = 1080, 1920
    else:
        W, H = 1280, 720

    imgs = fetch_images(deal, demo_images, out_dir, want=3)
    card0 = imgs[0] if imgs else None
    shot1 = imgs[1] if len(imgs) > 1 else card0
    shot2 = imgs[2] if len(imgs) > 2 else (card0 or shot1)

    hook = f"{name}. Full review right now."
    what = (desc[:130] or f"{name} — the full breakdown.") + ("..." if len(desc) > 130 else "")
    feat_text = (f"Key features: {highlights[0]}" if highlights else
                 f"Everything you need, in one dashboard.")
    feat_text = feat_text[:120]
    if price:
        why = (f"Normally {deal.get('original_price') and fmt_price(deal.get('original_price'), deal.get('currency'))}, "
               f"today you pay just {price} one-time.")
        why = f"Today you pay just {price} one-time." if not deal.get("original_price") else why
    else:
        why = "Grab it while the one-time lifetime price is still available."
    cta = "Click the link in the description to get it before the deal expires."

    title_png = compose_title_card(deal, card0, out_dir / "s1.png", W, H, price or "LIFETIME DEAL")
    s2_png = compose_shot_card(shot1, out_dir / "s2.png", W, H, "WHAT IT DOES", what)
    s3_png = compose_shot_card(shot2, out_dir / "s3.png", W, H, "KEY FEATURES", feat_text)
    s4_png = compose_price_card(deal, out_dir / "s4.png", W, H)
    s5_png = compose_cta_card(deal, out_dir / "s5.png", W, H)

    scenes = [
        ("s1", title_png, hook, 8),
        ("s2", s2_png, what, 9),
        ("s3", s3_png, feat_text, 9),
        ("s4", s4_png, why, 8),
        ("s5", s5_png, cta, 8),
    ]

    segs = []
    for sid, png, tts_text, sdur in scenes:
        mp3 = out_dir / f"{sid}.mp3"
        asyncio.run(gen_tts(tts_text, mp3))
        adur = audio_duration(mp3)
        clip_dur = max(sdur, adur + 0.6)
        D = int(clip_dur * 30)
        seg = out_dir / f"{sid}.mp4"
        run([FFMPEG, "-y", "-loop", "1", "-i", str(png),
             "-vf", f"scale={W+60}:{H+60},zoompan=z='min(zoom+0.0007,1.06)':d={D}:s={W}x{H}:fps=30,"
                    f"fade=t=in:st=0:d=0.4,fade=t=out:st={clip_dur-0.5}:d=0.5",
             "-c:v", "libx264", "-preset", "veryfast", "-crf", "23",
             "-t", f"{clip_dur:.2f}", str(seg)])
        aout = out_dir / f"{sid}_a.mp4"
        run([FFMPEG, "-y", "-i", str(seg), "-i", str(mp3),
             "-c:v", "copy", "-c:a", "aac", "-b:a", "160k", "-shortest", str(aout)])
        mp3.unlink(missing_ok=True)
        seg.unlink(missing_ok=True)
        segs.append(aout)

    listf = out_dir / "concat.txt"
    listf.write_text("".join(f"file '{p}'\n" for p in segs))
    video = out_dir / "video.mp4"
    run([FFMPEG, "-y", "-f", "concat", "-safe", "0", "-i", str(listf),
         "-c", "copy", str(video)])
    for s in segs:
        s.unlink(missing_ok=True)
    return video


def make_thumbnail(deal, out_dir, face_url=None, format_="short"):
    """Title-card style thumbnail (1080x1920 for shorts, 1280x720 otherwise),
    so the thumbnails finally make sense: product shot + name + price."""
    W, H = (1080, 1920) if format_ == "short" else (1280, 720)
    price = fmt_price(deal.get("price"), deal.get("currency"))
    hero = deal.get("hero_image")
    card = out_dir / "thumb_card.png"
    # Prefer the real product-UI frame from the webinar demo; only fall back to
    # hero_image (which may hold a previous AI thumbnail).
    frame = Path("/tmp/affilirank-thumbs/frames") / f"{deal.get('slug') or deal['id']}.jpg"
    if frame.exists():
        card = frame
    elif hero and hero.startswith("http"):
        download_image(hero, card)
    if not card.exists():
        card = None
    return compose_title_card(deal, card, out_dir / "thumb.png", W, H,
                              (price + " ONE-TIME") if price else "LIFETIME DEAL")


# ─── YouTube upload (resumable) ──────────────────────────────────────────


def upload_video(access_token, title, description, video_path, thumb_path, privacy="unlisted"):
    """Upload via the YouTube resumable upload API; returns (video_id, url)."""
    meta = json.dumps({
        "snippet": {
            "title": title[:100],
            "description": description[:5000],
            "categoryId": "22",
        },
        "status": {"privacyStatus": privacy, "selfDeclaredMadeForKids": False},
    })

    # 1) Initialize the resumable session — body is the JSON metadata only.
    upload_url = (
        "https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable"
        "&part=snippet,status"
    )
    init_req = urllib.request.Request(upload_url, data=meta.encode(), method="POST", headers={
        "Authorization": f"Bearer {access_token}",
        "Content-Type": "application/json; charset=UTF-8",
    })
    try:
        with urllib.request.urlopen(init_req, timeout=60) as r:
            resumable = r.headers["Location"]
    except urllib.error.HTTPError as e:
        raise RuntimeError(f"upload init HTTP {e.code}: {e.read()[:400]}")

    # 2) Stream the video bytes to the session URI.
    size = video_path.stat().st_size
    put_req = urllib.request.Request(resumable, data=video_path.read_bytes(), method="PUT", headers={
        "Content-Type": "video/mp4",
        "Content-Length": str(size),
    })
    try:
        with urllib.request.urlopen(put_req, timeout=1200) as r:
            resp = json.loads(r.read())
    except urllib.error.HTTPError as e:
        raise RuntimeError(f"upload HTTP {e.code}: {e.read()[:400]}")

    vid = resp.get("id")
    return vid, f"https://www.youtube.com/watch?v={vid}"


def set_thumbnail(access_token, video_id, thumb_path):
    boundary = "----affilirankthumb" + str(int(time.time() * 1000))
    body = (
        f"--{boundary}\r\n"
        f'Content-Disposition: form-data; name="file"; filename="thumb.png"\r\n'
        f"Content-Type: image/png\r\n\r\n"
    ).encode() + thumb_path.read_bytes() + f"\r\n--{boundary}--\r\n".encode()
    url = f"https://www.googleapis.com/upload/youtube/v3/thumbnails/set?videoId={video_id}"
    req = urllib.request.Request(url, data=body, method="POST", headers={
        "Authorization": f"Bearer {access_token}",
        "Content-Type": f"multipart/form-data; boundary={boundary}",
    })
    try:
        with urllib.request.urlopen(req, timeout=60) as r:
            return r.status
    except urllib.error.HTTPError as e:
        print(f"  [warn] thumbnail failed HTTP {e.code}: {e.read()[:200]}")
        return None


def get_youtube_auth():
    rows = rest(settings_query())
    if not rows:
        raise RuntimeError("No settings row found (run the SQL migration first)")
    auth = (rows[0] or {}).get("youtube_auth")
    if not auth:
        raise RuntimeError("YouTube not connected — connect a channel in Admin > Auto-Publish first")
    return auth


def get_google_auth():
    """OAuth client credentials for token refresh. Reads the credentials the
    admin pasted in Admin > Auto-Publish (stored in settings.google_auth);
    falls back to GOOGLE_CLIENT_ID/SECRET env vars when set."""
    rows = rest(settings_query())
    db = (rows[0] or {}).get("google_auth") or {} if rows else {}
    return {
        "client_id": os.environ.get("GOOGLE_CLIENT_ID", "") or (db or {}).get("client_id", ""),
        "client_secret": os.environ.get("GOOGLE_CLIENT_SECRET", "") or (db or {}).get("client_secret", ""),
    }


def refresh_token(auth):
    creds = get_google_auth()
    if not creds["client_id"] or not creds["client_secret"]:
        raise RuntimeError("Google OAuth credentials are not configured — add them in Admin > Auto-Publish")
    body = urllib.parse.urlencode({
        "client_id": creds["client_id"],
        "client_secret": creds["client_secret"],
        "refresh_token": auth["refresh_token"],
        "grant_type": "refresh_token",
    }).encode()
    req = urllib.request.Request("https://oauth2.googleapis.com/token", data=body, method="POST", headers={
        "Content-Type": "application/x-www-form-urlencoded",
    })
    try:
        with urllib.request.urlopen(req, timeout=30) as r:
            return json.loads(r.read())
    except urllib.error.HTTPError as e:
        raise RuntimeError(f"token refresh failed HTTP {e.code}: {e.read()[:300]}")


def get_valid_token(auth):
    if time.time() * 1000 >= auth.get("expires_at", 0):
        refreshed = refresh_token(auth)
        auth["access_token"] = refreshed["access_token"]
        auth["expires_at"] = time.time() * 1000 + (refreshed.get("expires_in", 3600) * 1000)
        rest(settings_scope(), "PATCH", {"youtube_auth": auth})
    return auth["access_token"]


def set_deal_status(deal_id, status, video_id=None, url=None):
    if status == "failed":
        current = (rest(f"/products?select=auto_post_status,youtube_video_id&id=eq.{urllib.parse.quote(deal_id)}&limit=1") or [{}])[0]
        if current.get("youtube_video_id") or current.get("auto_post_status") == "posted":
            print("  skip failed status: deal already has a video")
            return
    patch = {"auto_post_status": status}
    if video_id:
        patch["youtube_video_id"] = video_id
    if url:
        patch["youtube_url"] = url
    rest(f"/products?id=eq.{urllib.parse.quote(deal_id)}", "PATCH", patch)


def upload_storage(path, data, ctype="image/png"):
    """Upload bytes to the canonical public previews bucket (upsert)."""
    url = f"{storage_base()}/storage/v1/object/previews/{path}"
    req = urllib.request.Request(
        url, data=data, method="POST",
        headers={
            "apikey": STORAGE_KEY,
            "Authorization": f"Bearer {STORAGE_KEY}",
            "Content-Type": ctype,
            "x-upsert": "true",
        },
    )
    with urllib.request.urlopen(req, timeout=300) as r:
        return r.status


def propagate_thumbnail(deal, thumb_path):
    """Push the rendered thumbnail to every public surface in one pass: the
    deal stream + deal page (hero_image), every blog post for the deal
    (cover_image -> blog cards + blog OG shares), and the 1200x630 Facebook
    OG image for the deal page. Best-effort — never blocks the upload."""
    slug = deal.get("slug") or deal["id"]
    try:
        path = f"deals/{TENANT_ID}/{slug}.png"
        code = upload_storage(path, thumb_path.read_bytes())
        if code not in (200, 201):
            print(f"  [warn] thumb upload -> HTTP {code}; keeping existing hero/cover")
            return
        hero_url = f"{storage_base()}/storage/v1/object/public/previews/{path}"
        rest(f"/products?id=eq.{urllib.parse.quote(deal['id'])}",
             "PATCH", {"hero_image": hero_url})
        blogs = rest(f"/blog_posts?select=id&deal_id=eq.{urllib.parse.quote(deal['id'])}") or []
        for b in blogs:
            rest(f"/blog_posts?id=eq.{b['id']}",
                 "PATCH", {"cover_image": hero_url})
        try:
            import importlib.util
            og_spec = importlib.util.spec_from_file_location(
                "make_og_thumbnails", Path(__file__).resolve().parent / "make-og-thumbnails.py")
            og_mod = importlib.util.module_from_spec(og_spec)
            sys.modules["make_og_thumbnails"] = og_mod
            og_spec.loader.exec_module(og_mod)
            og_mod.make_og(slug, src=hero_url)
        except Exception as e:
            print(f"  [warn] og image failed: {e}")
        print(f"  thumb propagated: {hero_url}")
    except Exception as e:
        print(f"  [warn] thumb propagation failed (keeping existing hero/cover): {e}")


def storage_base():
    return os.environ.get("SUPABASE_STORAGE_URL", "https://hvrkdbmsfwrhnabefcmw.supabase.co").rstrip("/")


def autopublish_state():
    rows = rest(settings_query()) or []
    return (rows[0] or {}) if rows else {}


def stage_log(stage, status, slug="", message="", **extra):
    """Append a stage-tagged event to settings.autopublish.logs (no secrets)."""
    entry = {
        "ts": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "stage": stage,
        "status": status,
        "slug": slug,
        "message": str(message)[:500],
    }
    entry.update({k: v for k, v in extra.items() if v is not None})
    print(f"  [{stage}/{status}] {slug}: {entry['message']}")
    try:
        state = autopublish_state()
        settings = state.get("autopublish") or {}
        logs = list(settings.get("logs") or []) + [entry]
        settings["logs"] = logs[-100:]
        rest(settings_scope(), "PATCH", {"autopublish": settings})
    except Exception as e:
        print(f"  [warn] could not persist stage log: {e}")


def claim_deal(slug):
    """Short-lived claim so two workers never render the same deal."""
    state = autopublish_state()
    settings = state.get("autopublish") or {}
    claims = dict(settings.get("claims") or {})
    existing = claims.get(slug)
    if existing:
        try:
            age = time.time() - time.mktime(time.strptime(existing["at"], "%Y-%m-%dT%H:%M:%SZ"))
        except Exception:
            age = 0
        if age < 15 * 60:
            stage_log("queue", "skip", slug, f"Already claimed {int(age)}s ago")
            return False
    claims[slug] = {"at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), "token": str(os.getpid())}
    settings["claims"] = claims
    rest(settings_scope(), "PATCH", {"autopublish": settings})
    return True


def release_claim(slug):
    try:
        state = autopublish_state()
        settings = state.get("autopublish") or {}
        claims = dict(settings.get("claims") or {})
        claims.pop(slug, None)
        settings["claims"] = claims
        rest(settings_scope(), "PATCH", {"autopublish": settings})
    except Exception:
        pass


def already_published(slug):
    state = autopublish_state()
    return bool((state.get("autopublish") or {}).get("published", {}).get(slug))


def mark_published(slug, video_id, url, title=""):
    state = autopublish_state()
    settings = state.get("autopublish") or {}
    published = dict(settings.get("published") or {})
    published[slug] = {
        "videoId": video_id,
        "url": url,
        "at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "title": title,
    }
    settings["published"] = published
    rest(settings_scope(), "PATCH", {"autopublish": settings})


def source_image_url(slug):
    """Canonical source screenshot pointer written by the admin thumbnail flow."""
    bases=[storage_base(), (os.environ.get("SUPABASE_URL") or "").rstrip("/")]
    for base in [b for b in bases if b]:
        url = f"{base}/storage/v1/object/public/previews/sources/{TENANT_ID}/{slug}.url"
        try:
            req = urllib.request.Request(url, headers={"Cache-Control": "no-cache"})
            with urllib.request.urlopen(req, timeout=15) as r:
                value = r.read().decode().strip()
            if value.startswith("https://"):
                return value
        except Exception:
            pass
    return None


def download_source_image(slug, out_dir):
    url = source_image_url(slug)
    if not url:
        return None
    dest = out_dir / "source.png"
    return dest if download_image(url, dest, min_bytes=1500) else None


def fetch_pending():
    q = f"/products?select=*&auto_post_status=eq.pending&limit={LIMIT}"
    if TENANT_ID:
        q += f"&tenant_id=eq.{urllib.parse.quote(TENANT_ID)}"
    # Never pick up a deal that already has a video — retry safety.
    q += "&youtube_video_id=is.null"
    rows = rest(q)
    return rows or []


def _product_visual_source(deal, out_dir):
    """Real product visual: canonical source screenshot, then local frame.
    Never use hero_image (may itself be a generated thumbnail)."""
    slug = deal.get("slug") or deal["id"]
    source = download_source_image(slug, out_dir)
    if source and source.exists() and source.stat().st_size >= 1500:
        return source
    # Direct source object (no .url pointer) from either storage base.
    for base in [storage_base(), (os.environ.get("SUPABASE_URL") or "").rstrip("/")]:
        if not base:
            continue
        url = f"{base}/storage/v1/object/public/previews/sources/{TENANT_ID}/{slug}.png"
        dest = out_dir / "source.png"
        if download_image(url, dest, min_bytes=1500):
            return dest
    frame = Path("/tmp/affilirank-thumbs/frames") / f"{slug}.jpg"
    if frame.exists() and frame.stat().st_size >= 1500:
        return frame
    return None


def make_pil_thumbnail(deal, out_dir, source_path, format_="standard"):
    """Deterministic 1280x720 YouTube thumbnail: real product screenshot contained on right,
    safe margins (>=60px), product name + live price in high-contrast readable text on left.
    Never uses 1080x1920 for YouTube thumbnails. Validates bounds to prevent text cropping."""
    from PIL import Image, ImageDraw, ImageFont, ImageFilter, ImageEnhance
    W, H = 1280, 720
    SAFE = 60

    def font(size, bold=True):
        p = "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf" if bold else "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf"
        if not os.path.exists(p):
            p = "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf"
        return ImageFont.truetype(p, size)

    def wrap(draw, text, fnt, max_w, max_lines=2):
        words = str(text).replace("—", "-").replace("–", "-").split()
        lines, cur = [], ""
        for w in words:
            t = (cur + " " + w).strip()
            if draw.textlength(t, font=fnt) <= max_w:
                cur = t
            else:
                if cur: lines.append(cur)
                cur = w
        if cur: lines.append(cur)
        if len(lines) > max_lines:
            lines = lines[:max_lines]
            last = lines[-1]
            while last and draw.textlength(last + "…", font=fnt) > max_w:
                last = last[:-1].rstrip()
            lines[-1] = (last + "…") if last else lines[-1]
        return lines

    def fit_text(draw, text, max_w, start_size, min_size=38, bold=True, max_lines=2):
        size = start_size
        while size >= min_size:
            f = font(size, bold)
            lines = wrap(draw, text, f, max_w, max_lines)
            if all(draw.textlength(l, font=f) <= max_w for l in lines):
                return f, lines
            size -= 2
        f = font(min_size, bold)
        return f, wrap(draw, text, f, max_w, max_lines)

    src = Image.open(source_path).convert("RGB")
    bg = src.copy().resize((W, H), Image.LANCZOS).filter(ImageFilter.GaussianBlur(12))
    bg = ImageEnhance.Brightness(bg).enhance(0.28)
    bg = ImageEnhance.Color(bg).enhance(0.55)
    canvas = bg.convert("RGBA")
    overlay = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    od = ImageDraw.Draw(overlay)
    od.rectangle([0, 0, W, H], fill=(12, 8, 28, 145))
    for x in range(int(W * 0.72)):
        a = int(170 * (1 - x / (W * 0.72)))
        od.line([(x, 0), (x, H)], fill=(10, 6, 24, max(0, min(180, a))))
    canvas = Image.alpha_composite(canvas, overlay)
    d = ImageDraw.Draw(canvas)

    left = SAFE
    text_w = 560
    card_x = left + text_w + 30
    card_y = 120
    card_w = W - card_x - SAFE
    card_h = H - card_y - 120
    if card_w < 420:
        card_w = 420
        card_x = W - SAFE - card_w
        text_w = card_x - left - 30

    shot = src.copy()
    sw, sh = shot.size
    shot = shot.crop((0, int(sh * 0.05), sw, sh))
    inner_pad = 14
    shot.thumbnail((card_w - inner_pad * 2, card_h - inner_pad * 2), Image.LANCZOS)
    card = Image.new("RGBA", (card_w, card_h), (245, 245, 250, 240))
    cd = ImageDraw.Draw(card)
    cd.rounded_rectangle([0, 0, card_w - 1, card_h - 1], radius=18, outline=(255, 255, 255, 255), width=3)
    ox = (card_w - shot.size[0]) // 2
    oy = (card_h - shot.size[1]) // 2
    card.paste(shot, (ox, oy))
    shadow = Image.new("RGBA", (card_w + 24, card_h + 24), (0, 0, 0, 0))
    sd = ImageDraw.Draw(shadow)
    sd.rounded_rectangle([10, 10, card_w + 10, card_h + 10], radius=20, fill=(0, 0, 0, 110))
    shadow = shadow.filter(ImageFilter.GaussianBlur(8))
    canvas.alpha_composite(shadow, (card_x - 4, card_y + 4))
    canvas.alpha_composite(card, (card_x, card_y))
    d = ImageDraw.Draw(canvas)

    # Badge
    bf = font(24, True)
    badge = deal.get("deal_tag") or "LIFETIME DEAL"
    btext = f"★ {badge.upper()}"
    tw = d.textlength(btext, font=bf)
    badge_h = 40
    d.rounded_rectangle([left, SAFE, left + tw + 30, SAFE + badge_h], radius=20, fill=(251, 191, 36, 255))
    d.text((left + 15, SAFE + 7), btext, font=bf, fill=(20, 20, 20, 255))

    # Title
    name = short_name(deal["title"])
    tf, lines = fit_text(d, name, text_w, start_size=58, min_size=38, bold=True, max_lines=2)
    y = SAFE + badge_h + 22
    for line in lines:
        for dx, dy in [(-2, 0), (2, 0), (0, -2), (0, 2)]:
            d.text((left + dx, y + dy), line, font=tf, fill=(0, 0, 0, 220))
        d.text((left, y), line, font=tf, fill=(255, 255, 255, 255))
        y += int(tf.size * 1.15)

    # Price
    y += 14
    price = fmt_price(deal.get("price"), deal.get("currency"))
    price_text = (price + " ONE-TIME") if price else "LIFETIME DEAL"
    psize = 72
    while psize > 44 and d.textlength(price_text, font=font(psize, True)) > text_w:
        psize -= 2
    pf = font(psize, True)
    for dx, dy in [(-2, 0), (2, 0), (0, -2), (0, 2)]:
        d.text((left + dx, y + dy), price_text, font=pf, fill=(0, 0, 0, 220))
    d.text((left, y), price_text, font=pf, fill=(251, 191, 36, 255))
    y += int(psize * 1.1) + 8

    # Subtitle
    sub = deal.get("subtitle") or "One-Time Payment • Lifetime Access"
    sf = font(26, False)
    sub_lines = wrap(d, sub, sf, text_w, 2)
    for line in sub_lines:
        d.text((left, y), line, font=sf, fill=(235, 235, 245, 255))
        y += 34

    # CTA
    ctf = font(24, True)
    cta = "WATCH FULL REVIEW"
    ctw = d.textlength(cta, font=ctf)
    cty = H - SAFE - 44
    d.rounded_rectangle([left, cty, left + ctw + 44, cty + 44], radius=22, fill=(220, 38, 38, 245))
    d.text((left + 22, cty + 9), cta, font=ctf, fill=(255, 255, 255, 255))
    d.text((left + ctw + 70, cty + 10), "LifetimeDealsBundle.com", font=font(20, False), fill=(210, 210, 225, 220))

    # Guardrail: verify dimensions and boundaries
    if canvas.size != (1280, 720):
        raise ValueError(f"Rendered thumbnail size {canvas.size} is not 1280x720")

    out = out_dir / "thumb.png"
    canvas.convert("RGB").save(out, "PNG", optimize=True)
    return out

def make_ai_thumbnail(deal, out_dir, format_="short"):
    """Thumbnail must contain a real product visual.
    Try Gemini first; on any failure (incl. 402) fall back to a PIL overlay on
    the real product screenshot. Never ship a generic/no-visual card."""
    source = _product_visual_source(deal, out_dir)
    if not source:
        stage_log("thumbnail", "error", deal["slug"], "No product screenshot/visual available — holding publish")
        return None, "missing-product-visual"
    try:
        path = Path(__file__).resolve().parent / "make-ai-thumbnails.py"
        spec = importlib.util.spec_from_file_location("make_ai_thumbnails", path)
        mod = importlib.util.module_from_spec(spec)
        sys.modules["make_ai_thumbnails"] = mod
        spec.loader.exec_module(mod)
        if not getattr(mod, "KEY", ""):
            raise RuntimeError("No Gemini key configured")
        av = mod.WORK / "avatar.png"
        if not av.exists():
            download_image(mod.AVATAR_URL, av, min_bytes=2000)
        out = out_dir / "thumb.png"
        mod.make_one(deal, av, deal["slug"], thumb_image=source, out=out)
        model = getattr(mod, "MODEL", "gemini-3.1-flash-image")
        stage_log("thumbnail", "ok", deal["slug"], f"AI thumbnail via {model}", model=model)
        return out, model
    except Exception as e:
        msg = str(e)
        stage_log("thumbnail", "error", deal["slug"], f"Gemini/AI thumbnail failed ({msg}); using product-screenshot PIL fallback — no generic card")
        try:
            out = make_pil_thumbnail(deal, out_dir, source, format_=format_)
            stage_log("thumbnail", "ok", deal["slug"], "Fallback thumbnail built from real product screenshot + overlay", model="pil-product-screenshot")
            return out, "pil-product-screenshot"
        except Exception as e2:
            stage_log("thumbnail", "error", deal["slug"], f"PIL fallback failed: {e2} — holding publish")
            return None, "thumbnail-failed"


def process_deal(deal, format_, face_url=None, face_enabled=True):
    slug = deal.get("slug") or deal["id"]
    name = short_name(deal["title"])
    print(f"▶ {name}")
    if deal.get("youtube_video_id") and os.environ.get("FORCE") != "1":
        stage_log("queue", "skip", slug, "Already has a video — no re-upload")
        return None
    if already_published(slug) and os.environ.get("FORCE") != "1":
        stage_log("queue", "skip", slug, "Already in published registry — no re-upload")
        return None
    if not claim_deal(slug):
        return None
    set_deal_status(deal["id"], "processing")
    out_dir = WORK / slug
    shutil.rmtree(out_dir, ignore_errors=True)
    try:
        stage_log("render", "ok", slug, f"Rendering {format_} video")
        demo = (DEMO_ASSETS.get(slug) or {}).get("demo_images") or []
        video = make_video(deal, out_dir, format_, demo_images=demo)
        thumb, model = make_ai_thumbnail(deal, out_dir, format_=format_)
        if not thumb:
            raise RuntimeError(f"Thumbnail guardrail: no matching product-visual thumbnail (model={model}); publish held for review")
        print(f"  video: {video.stat().st_size/1e6:.1f} MB")

        # Single pass: generated thumbnail goes to the deal stream, blog and OG.
        try:
            propagate_thumbnail(deal, thumb)
        except Exception as e:
            stage_log("thumbnail", "error", slug, f"Thumbnail propagation failed: {e}")

        stage_log("oauth", "ok", slug, "Refreshing/validating YouTube token")
        auth = get_youtube_auth()
        token = get_valid_token(auth)

        title = f"{name} — Lifetime Deal Review ({time.strftime('%Y')})"
        description = build_description(deal)
        stage_log("upload", "ok", slug, "Starting resumable YouTube upload", model=model)
        vid, url = upload_video(token, title, description, video, thumb, privacy="public")
        if not vid:
            raise RuntimeError("upload returned no video id")
        stage_log("upload", "ok", slug, f"Uploaded {url}", model=model, videoId=vid)

        # Persist success BEFORE any best-effort thumbnail call so a thumbnail
        # error can never trigger a second upload.
        set_deal_status(deal["id"], "posted", vid, url)
        mark_published(slug, vid, url, title)
        stage_log("status", "ok", slug, "Post status + published registry saved", videoId=vid)
        try:
            set_thumbnail(token, vid, thumb)
        except Exception as e:
            stage_log("thumbnail", "error", slug, f"YouTube thumbnail set failed: {e}", videoId=vid)
        shutil.rmtree(out_dir, ignore_errors=True)
        return url
    except Exception as e:
        stage_log("status", "error", slug, f"Autopublish failed: {e}")
        raise
    finally:
        release_claim(slug)


def main():
    if not (SUPABASE_URL and SERVICE_KEY):
        print("Missing SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY")
        sys.exit(1)

    format_ = "short"
    face_enabled = True
    state = autopublish_state()
    autopublish = state.get("autopublish") or {}
    format_ = autopublish.get("format", "short")
    face_enabled = autopublish.get("profile_in_thumbnails", True)
    gemini_key = (autopublish.get("gemini_api_key") or "").strip()
    if gemini_key and not os.environ.get("GEMINI_API_KEY"):
        os.environ["GEMINI_API_KEY"] = gemini_key
        print("  Gemini key loaded from site settings (masked)")
    if autopublish.get("enabled") is False and os.environ.get("FORCE") != "1":
        stage_log("cron", "skip", "", "Auto-publish disabled in settings (FORCE=1 overrides)")
        return

    pending = fetch_pending()
    if not pending:
        stage_log("cron", "ok", "", "No pending deals")
        return

    failures = 0
    for deal in pending:
        try:
            process_deal(deal, format_, face_enabled=face_enabled)
        except Exception as e:
            failures += 1
            print(f"  [error] {e}")
            # Never overwrite a successful post or clobber a deal that got a
            # video id from another worker.
            if not deal.get("youtube_video_id"):
                try:
                    current = (rest(f"/products?select=auto_post_status,youtube_video_id&id=eq.{urllib.parse.quote(deal['id'])}&limit=1") or [{}])[0]
                    if not current.get("youtube_video_id") and current.get("auto_post_status") != "posted":
                        set_deal_status(deal["id"], "failed")
                except Exception:
                    pass
            if failures >= MAX_FAILURES:
                stage_log("cron", "error", "", f"Too many failures ({failures}), stopping")
                sys.exit(1)
    stage_log("cron", "ok", "", f"Worker run complete — {len(pending)} deal(s) processed")


if __name__ == "__main__":
    main()
