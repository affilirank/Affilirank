-- 0010_previews_bucket.sql
-- Ensure deal thumbnail/OG storage is reproducible and publicly readable.
-- Thumbnails are public assets (posters/OG images) but writes must remain
-- service-role only.

-- Buckets (idempotent). Public = true so /storage/v1/object/public/... URLs work.
insert into storage.buckets (id, name, public)
values ('previews', 'previews', true)
on conflict (id) do update
  set public = true,
      name = excluded.name;

insert into storage.buckets (id, name, public)
values ('thumbs', 'thumbs', true)
on conflict (id) do update
  set public = true,
      name = excluded.name;

-- Public read policies (idempotent). No anon/authenticated insert/update/delete
-- policies are created: writes remain service-role only (service role bypasses RLS).
do $$
begin
  if not exists (
    select 1
    from pg_policies
    where schemaname = 'storage'
      and tablename = 'objects'
      and policyname = 'Public read previews'
  ) then
    create policy "Public read previews"
      on storage.objects
      for select
      to public
      using (bucket_id = 'previews');
  end if;

  if not exists (
    select 1
    from pg_policies
    where schemaname = 'storage'
      and tablename = 'objects'
      and policyname = 'Public read thumbs'
  ) then
    create policy "Public read thumbs"
      on storage.objects
      for select
      to public
      using (bucket_id = 'thumbs');
  end if;
end $$;
