-- Migrate broken mckq hero_image URLs to verified hvrk public URLs.
-- Safe to run multiple times (only touches rows still pointing at mckq).
-- Review the SELECT output before COMMIT.

begin;

-- Backup affected rows.
create table if not exists _backup_products_hero_image_20261218 (
  backed_up_at timestamptz not null default now(),
  id uuid,
  tenant_id text,
  slug text,
  hero_image text,
  updated_at timestamptz
);

insert into _backup_products_hero_image_20261218 (id, tenant_id, slug, hero_image, updated_at)
select id, tenant_id, slug, hero_image, updated_at
from products
where hero_image like '%mckqmyekgnpzhjdcqqxg.supabase.co%';

-- Preview affected rows.
select id, tenant_id, slug, hero_image
from products
where hero_image like '%mckqmyekgnpzhjdcqqxg.supabase.co%'
order by tenant_id, slug;

-- Map known slugs to verified hvrk files (public, HTTP 200 verified 2026-12-18).
-- Only rows still pointing at mckq are updated.
update products
set hero_image = 'https://hvrkdbmsfwrhnabefcmw.supabase.co/storage/v1/object/public/previews/deals/superaffiliatesai-bundle.png',
    updated_at = now()
where slug = 'superaffiliatesai-bundle'
  and hero_image like '%mckqmyekgnpzhjdcqqxg.supabase.co%';

update products
set hero_image = 'https://hvrkdbmsfwrhnabefcmw.supabase.co/storage/v1/object/public/previews/deals/onemanarmy-deploy-your-ai-army-in-5-minutes.png',
    updated_at = now()
where slug = 'onemanarmy-deploy-your-ai-army-in-5-minutes'
  and hero_image like '%mckqmyekgnpzhjdcqqxg.supabase.co%';

update products
set hero_image = 'https://hvrkdbmsfwrhnabefcmw.supabase.co/storage/v1/object/public/previews/deals/writix-all-inclusive.png',
    updated_at = now()
where slug = 'writix-all-inclusive'
  and hero_image like '%mckqmyekgnpzhjdcqqxg.supabase.co%';

update products
set hero_image = 'https://hvrkdbmsfwrhnabefcmw.supabase.co/storage/v1/object/public/previews/deals/viralrevenueai.png',
    updated_at = now()
where slug = 'viralrevenueai'
  and hero_image like '%mckqmyekgnpzhjdcqqxg.supabase.co%';

update products
set hero_image = 'https://hvrkdbmsfwrhnabefcmw.supabase.co/storage/v1/object/public/previews/deals/callfluent-2-0-bundle-callfluent-ai.png',
    updated_at = now()
where slug = 'callfluent-2-0-bundle-callfluent-ai'
  and hero_image like '%mckqmyekgnpzhjdcqqxg.supabase.co%';

-- NOTE: DB slug is sora-ai-unlimited; verified hvrk file is dont-close-sora-ai-unlimited.png
update products
set hero_image = 'https://hvrkdbmsfwrhnabefcmw.supabase.co/storage/v1/object/public/previews/deals/dont-close-sora-ai-unlimited.png',
    updated_at = now()
where slug = 'sora-ai-unlimited'
  and hero_image like '%mckqmyekgnpzhjdcqqxg.supabase.co%';

update products
set hero_image = 'https://hvrkdbmsfwrhnabefcmw.supabase.co/storage/v1/object/public/previews/deals/contentclaw-bundle.png',
    updated_at = now()
where slug = 'contentclaw-bundle'
  and hero_image like '%mckqmyekgnpzhjdcqqxg.supabase.co%';

update products
set hero_image = 'https://hvrkdbmsfwrhnabefcmw.supabase.co/storage/v1/object/public/previews/deals/signal-droid.png',
    updated_at = now()
where slug = 'signal-droid'
  and hero_image like '%mckqmyekgnpzhjdcqqxg.supabase.co%';

update products
set hero_image = 'https://hvrkdbmsfwrhnabefcmw.supabase.co/storage/v1/object/public/previews/deals/virofeed-ai-live.png',
    updated_at = now()
where slug = 'virofeed-ai-live'
  and hero_image like '%mckqmyekgnpzhjdcqqxg.supabase.co%';

update products
set hero_image = 'https://hvrkdbmsfwrhnabefcmw.supabase.co/storage/v1/object/public/previews/deals/browseragent-bundle.png',
    updated_at = now()
where slug = 'browseragent-bundle'
  and hero_image like '%mckqmyekgnpzhjdcqqxg.supabase.co%';

update products
set hero_image = 'https://hvrkdbmsfwrhnabefcmw.supabase.co/storage/v1/object/public/previews/deals/viralreelai-bundle.png',
    updated_at = now()
where slug = 'viralreelai-bundle'
  and hero_image like '%mckqmyekgnpzhjdcqqxg.supabase.co%';

-- No object exists for these two on hvrk. Point them at the permanent local
-- assets committed in public/deal-thumbnails/ (NOT at another deal's image).
update products
set hero_image = '/deal-thumbnails/personaible-everything-bundle.png',
    updated_at = now()
where slug = 'personaible-everything-bundle-lock-in-everything-at-an-exclusive-60-discount'
  and hero_image like '%mckqmyekgnpzhjdcqqxg.supabase.co%';

update products
set hero_image = '/deal-thumbnails/agentic-agency-bundle.png',
    updated_at = now()
where slug = 'agentic-agency-bundle-complete-local-marketing-system'
  and hero_image like '%mckqmyekgnpzhjdcqqxg.supabase.co%';

-- Show any remaining mckq rows (should only be the 2 missing-file deals, or none).
select id, tenant_id, slug, hero_image
from products
where hero_image like '%mckqmyekgnpzhjdcqqxg.supabase.co%'
order by tenant_id, slug;

commit;
