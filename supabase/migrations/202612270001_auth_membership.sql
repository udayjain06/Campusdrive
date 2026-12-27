-- Apply as postgres in the Supabase SQL editor after the original schema.
-- Transactional and repeatable. Existing tenant and user rows are preserved.
begin;

do $$
begin
  if current_user <> 'postgres' then
    raise exception 'Run this migration as postgres';
  end if;
  if not exists (select 1 from pg_catalog.pg_roles
                 where rolname = 'postgres' and (rolsuper or rolbypassrls)) then
    raise exception 'postgres must be a trusted RLS-bypassing role';
  end if;
end $$;

create or replace function public.is_tenant_member(p_tenant_id uuid)
returns boolean
language sql stable security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.tenant_members
    where tenant_id = p_tenant_id and user_id = (select auth.uid())
  );
$$;
alter function public.is_tenant_member(uuid) owner to postgres;
revoke all on function public.is_tenant_member(uuid) from public, anon, authenticated;
grant execute on function public.is_tenant_member(uuid) to authenticated, service_role;

-- Restrictive policies also constrain any pre-existing permissive SELECT policy.
-- Remove table and column grants before installing the intended read-only grants.
do $$
declare
  t text;
  cols text;
  predicate text;
begin
  foreach t in array array['tenants','tenant_members','storage_objects','files',
    'file_versions','share_links','activity_logs','usage_snapshots'] loop
    execute format('alter table public.%I enable row level security', t);
    select string_agg(quote_ident(a.attname), ', ' order by a.attnum) into cols
      from pg_catalog.pg_attribute a
      where a.attrelid = format('public.%I', t)::regclass and a.attnum > 0 and not a.attisdropped;
    execute format('revoke all privileges on table public.%I from public, anon, authenticated', t);
    execute format('revoke all privileges (%s) on table public.%I from public, anon, authenticated', cols, t);
    execute format('grant select, insert, update, delete on table public.%I to service_role', t);
    predicate := case when t = 'tenants' then 'public.is_tenant_member(id)'
                      else 'public.is_tenant_member(tenant_id)' end;
    execute format('drop policy if exists %I on public.%I', t || '_select_member', t);
    execute format('drop policy if exists campusdrive_member_guard on public.%I', t);
    execute format('create policy %I on public.%I for select to authenticated using (%s)',
                   t || '_select_member', t, predicate);
    execute format('create policy campusdrive_member_guard on public.%I as restrictive for select to authenticated using (%s)',
                   t, predicate);
    if t = 'tenants' then
      grant select (id, name, slug, created_at) on public.tenants to authenticated;
    else
      execute format('grant select on table public.%I to authenticated', t);
    end if;
  end loop;
end $$;
grant usage on schema public to authenticated, service_role;

-- The user identity is taken from the verified JWT. The lock serializes
-- concurrent create/join requests for the same user.
create or replace function public.campusdrive_create_tenant(
  p_name text, p_slug text, p_invite_code text
) returns uuid
language plpgsql security definer
set search_path = ''
as $$
declare
  uid uuid := auth.uid();
  email_value text;
  name_value text;
  new_id uuid;
begin
  if uid is null then raise exception using errcode = '42501', message = 'authentication_required'; end if;
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(uid::text, 0));
  if exists (select 1 from public.tenant_members where user_id = uid) then
    raise exception using errcode = 'P0001', message = 'membership_exists';
  end if;
  if p_name is null or length(trim(p_name)) not between 2 and 80
     or p_slug is null or length(p_slug) not between 1 and 80
     or p_invite_code is null or length(p_invite_code) not between 8 and 100 then
    raise exception using errcode = '22023', message = 'invalid_workspace';
  end if;
  select u.email, coalesce(nullif(u.raw_user_meta_data->>'full_name', ''), split_part(u.email, '@', 1))
    into email_value, name_value from auth.users u where u.id = uid;
  if email_value is null then raise exception using errcode = '22023', message = 'invalid_user'; end if;
  insert into public.tenants(name, slug, invite_code)
    values (trim(p_name), p_slug, p_invite_code) returning id into new_id;
  insert into public.tenant_members(tenant_id, user_id, email, full_name, role)
    values (new_id, uid, email_value, coalesce(name_value, ''), 'owner');
  return new_id;
end $$;

create or replace function public.campusdrive_join_tenant(p_invite_code text)
returns uuid language plpgsql security definer
set search_path = ''
as $$
declare
  uid uuid := auth.uid();
  email_value text;
  name_value text;
  target_id uuid;
begin
  if uid is null then raise exception using errcode = '42501', message = 'authentication_required'; end if;
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(uid::text, 0));
  if exists (select 1 from public.tenant_members where user_id = uid) then
    raise exception using errcode = 'P0001', message = 'membership_exists';
  end if;
  select id into target_id from public.tenants where invite_code = upper(trim(p_invite_code)) for share;
  if target_id is null then raise exception using errcode = 'P0002', message = 'invalid_invite'; end if;
  select u.email, coalesce(nullif(u.raw_user_meta_data->>'full_name', ''), split_part(u.email, '@', 1))
    into email_value, name_value from auth.users u where u.id = uid;
  if email_value is null then raise exception using errcode = '22023', message = 'invalid_user'; end if;
  insert into public.tenant_members(tenant_id, user_id, email, full_name, role)
    values (target_id, uid, email_value, coalesce(name_value, ''), 'member');
  return target_id;
end $$;
alter function public.campusdrive_create_tenant(text,text,text) owner to postgres;
alter function public.campusdrive_join_tenant(text) owner to postgres;
revoke all on function public.campusdrive_create_tenant(text,text,text) from public, anon, authenticated;
revoke all on function public.campusdrive_join_tenant(text) from public, anon, authenticated;
grant execute on function public.campusdrive_create_tenant(text,text,text) to authenticated;
grant execute on function public.campusdrive_join_tenant(text) to authenticated;

-- Temporary signed-upload reservations are server-only.
create table if not exists public.pending_uploads (
  id uuid primary key,
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  filename text not null,
  mime_type text not null,
  size_bytes bigint not null check (size_bytes > 0),
  status text not null default 'pending' check (status in ('pending','processing','completed')),
  expires_at timestamptz not null,
  created_at timestamptz not null default now()
);
create index if not exists idx_pending_uploads_user on public.pending_uploads(user_id, expires_at);
alter table public.pending_uploads enable row level security;
revoke all on public.pending_uploads from public, anon, authenticated;
grant select, insert, update, delete on public.pending_uploads to service_role;

-- Serialize quota checks and file/version creation within each tenant.
-- Only the server may call this after verifying and storing the file bytes.
create or replace function public.campusdrive_register_upload(
  p_tenant uuid, p_user uuid, p_name text, p_hash text,
  p_size bigint, p_mime text, p_path text
) returns jsonb language plpgsql security definer
set search_path = ''
as $$
declare
  object_id uuid;
  file_id_value uuid;
  version_id_value uuid;
  version_num integer;
  used_bytes bigint;
  user_email text;
  dedup boolean;
begin
  perform pg_catalog.pg_advisory_xact_lock(832170, pg_catalog.hashtext(p_tenant::text));
  if not exists (select 1 from public.tenant_members where tenant_id = p_tenant and user_id = p_user) then
    raise exception using errcode = '42501', message = 'membership_required';
  end if;
  if p_size < 1 or p_size > 15728640 or p_hash !~ '^[0-9a-f]{64}$'
     or length(p_name) not between 1 and 255
     or p_mime not in ('application/pdf','image/png','image/jpeg',
       'application/vnd.openxmlformats-officedocument.wordprocessingml.document')
     or p_path not like p_tenant::text || '/%' then
    raise exception using errcode = '22023', message = 'invalid_upload';
  end if;
  select email into user_email from auth.users where id = p_user;
  select id into object_id from public.storage_objects
    where tenant_id = p_tenant and sha256_hash = p_hash;
  dedup := object_id is not null;
  select coalesce(sum(o.size_bytes), 0) into used_bytes from public.storage_objects o
    where o.tenant_id = p_tenant and exists (
      select 1 from public.file_versions v where v.storage_object_id = o.id and v.tenant_id = p_tenant
    );
  if not exists (select 1 from public.file_versions where storage_object_id = object_id)
     and used_bytes + p_size > 15728640 then
    raise exception using errcode = 'P0001', message = 'quota_exceeded';
  end if;
  if not dedup then
    insert into public.storage_objects(tenant_id, sha256_hash, storage_path, size_bytes, mime_type, ref_count)
      values (p_tenant, p_hash, p_path, p_size, p_mime, 0) returning id into object_id;
  end if;
  select id, latest_version_number into file_id_value, version_num from public.files
    where tenant_id = p_tenant and name = p_name for update;
  if file_id_value is null then
    insert into public.files(tenant_id, name, created_by, created_by_email)
      values (p_tenant, p_name, p_user, coalesce(user_email, '')) returning id into file_id_value;
    version_num := 0;
  end if;
  version_num := version_num + 1;
  insert into public.file_versions(file_id, tenant_id, version_number, storage_object_id,
      original_filename, mime_type, size_bytes, sha256_hash, uploaded_by, uploaded_by_email)
    values (file_id_value, p_tenant, version_num, object_id, p_name, p_mime, p_size,
      p_hash, p_user, coalesce(user_email, '')) returning id into version_id_value;
  update public.files set latest_version_number = version_num, current_version_id = version_id_value,
    updated_at = now() where id = file_id_value and tenant_id = p_tenant;
  update public.storage_objects set ref_count = (
    select count(*) from public.file_versions where storage_object_id = object_id
  ) where id = object_id;
  return jsonb_build_object('file_id', file_id_value, 'version_id', version_id_value,
    'version_number', version_num, 'deduplicated', dedup);
end $$;
alter function public.campusdrive_register_upload(uuid,uuid,text,text,bigint,text,text) owner to postgres;
revoke all on function public.campusdrive_register_upload(uuid,uuid,text,text,bigint,text,text)
  from public, anon, authenticated;
grant execute on function public.campusdrive_register_upload(uuid,uuid,text,text,bigint,text,text) to service_role;

-- The application uses server-authorized, short-lived signed URLs for uploads.
-- Restrict direct client access to this bucket even if another policy is broad.
insert into storage.buckets (id, name, public)
values ('campusdrive-files', 'campusdrive-files', false)
on conflict (id) do update set public = false;
-- Bound even direct signed uploads to the application quota.
update storage.buckets set file_size_limit = least(coalesce(file_size_limit, 15728640), 15728640)
where id = 'campusdrive-files';
drop policy if exists campusdrive_private_bucket_guard on storage.objects;
create policy campusdrive_private_bucket_guard on storage.objects as restrictive
  for all to anon, authenticated
  using (bucket_id <> 'campusdrive-files')
  with check (bucket_id <> 'campusdrive-files');

notify pgrst, 'reload schema';
commit;
