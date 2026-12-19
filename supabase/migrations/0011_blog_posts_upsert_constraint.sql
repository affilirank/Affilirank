-- 0011_blog_posts_upsert_constraint.sql
-- Publishing a deal syncs its generated blog post via upsert keyed on
-- (tenant_id, deal_id). Ensure that composite unique index exists; a bare
-- deal_id unique constraint was intentionally dropped for multi-tenancy.

create unique index if not exists blog_posts_tenant_deal_key
  on public.blog_posts (tenant_id, deal_id);

create unique index if not exists blog_posts_tenant_slug_key
  on public.blog_posts (tenant_id, slug);
