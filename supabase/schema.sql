-- CampusDrive Database Schema (Supabase Postgres + Private Storage)
-- Run this script once in the Supabase SQL Editor.

-- Enable pgcrypto for gen_random_uuid()
create extension if not exists pgcrypto;

-- 1. Tenants (ABES clubs and departments)
create table if not exists public.tenants (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  slug text not null unique,
  invite_code text not null unique,
  created_at timestamptz not null default now()
);

-- 2. Tenant Members (roles: owner | member)
create table if not exists public.tenant_members (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  email text not null,
  full_name text not null default '',
  role text not null check (role in ('owner', 'member')),
  created_at timestamptz not null default now(),
  unique (tenant_id, user_id)
);

create index if not exists idx_tenant_members_user on public.tenant_members(user_id);
create index if not exists idx_tenant_members_tenant on public.tenant_members(tenant_id);

-- 3. Deduplicated Storage Objects (scoped per tenant for strict isolation)
create table if not exists public.storage_objects (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  sha256_hash text not null,
  storage_path text not null unique,
  size_bytes bigint not null check (size_bytes >= 0),
  mime_type text not null,
  ref_count integer not null default 0 check (ref_count >= 0),
  created_at timestamptz not null default now(),
  unique (tenant_id, sha256_hash)
);

create index if not exists idx_storage_objects_tenant on public.storage_objects(tenant_id);

-- 4. Logical Files
create table if not exists public.files (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  name text not null,
  latest_version_number integer not null default 0,
  current_version_id uuid,
  created_by uuid not null references auth.users(id) on delete restrict,
  created_by_email text not null default '',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (tenant_id, name)
);

create index if not exists idx_files_tenant on public.files(tenant_id);

-- 5. File Versions (only latest 3 versions kept per file)
create table if not exists public.file_versions (
  id uuid primary key default gen_random_uuid(),
  file_id uuid not null references public.files(id) on delete cascade,
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  version_number integer not null check (version_number >= 1),
  storage_object_id uuid not null references public.storage_objects(id) on delete restrict,
  original_filename text not null,
  mime_type text not null,
  size_bytes bigint not null check (size_bytes >= 0),
  sha256_hash text not null,
  uploaded_by uuid not null references auth.users(id) on delete restrict,
  uploaded_by_email text not null default '',
  created_at timestamptz not null default now(),
  unique (file_id, version_number)
);

create index if not exists idx_file_versions_file on public.file_versions(file_id, version_number desc);
create index if not exists idx_file_versions_tenant on public.file_versions(tenant_id);
create index if not exists idx_file_versions_storage_object on public.file_versions(storage_object_id);

-- Add FK from files.current_version_id to file_versions.id
do $$
begin
  if not exists (
    select 1 from pg_constraint where conname = 'fk_files_current_version'
  ) then
    alter table public.files
      add constraint fk_files_current_version
      foreign key (current_version_id) references public.file_versions(id)
      on delete set null;
  end if;
end $$;

-- 6. Expiring Share Links
create table if not exists public.share_links (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  file_id uuid not null references public.files(id) on delete cascade,
  version_id uuid not null references public.file_versions(id) on delete cascade,
  token text not null unique,
  created_by uuid not null references auth.users(id) on delete restrict,
  created_by_email text not null default '',
  expires_at timestamptz not null,
  download_count integer not null default 0,
  created_at timestamptz not null default now()
);

create index if not exists idx_share_links_token on public.share_links(token);
create index if not exists idx_share_links_tenant on public.share_links(tenant_id);

-- 7. Activity Log per tenant
create table if not exists public.activity_logs (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  user_id uuid references auth.users(id) on delete set null,
  user_email text not null default '',
  action text not null check (action in (
    'upload', 'download', 'share', 'restore', 'delete',
    'tenant_created', 'member_joined', 'version_pruned', 'invite_rotated'
  )),
  file_id uuid,
  file_name text,
  details jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

create index if not exists idx_activity_logs_tenant_time on public.activity_logs(tenant_id, created_at desc);

-- 8. Usage Snapshots (powers the usage-over-time chart)
create table if not exists public.usage_snapshots (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  used_bytes bigint not null default 0 check (used_bytes >= 0),
  file_count integer not null default 0 check (file_count >= 0),
  recorded_at timestamptz not null default now()
);

create index if not exists idx_usage_snapshots_tenant_time on public.usage_snapshots(tenant_id, recorded_at asc);

-- =============================================================================
-- Row Level Security (Defense in Depth)
-- Backend API uses SUPABASE_SERVICE_ROLE_KEY server-side and enforces tenant_id
-- checks on every route. Enabling RLS ensures direct browser access using the
-- anon/authenticated key can never leak another tenant's rows.
-- =============================================================================

alter table public.tenants enable row level security;
alter table public.tenant_members enable row level security;
alter table public.storage_objects enable row level security;
alter table public.files enable row level security;
alter table public.file_versions enable row level security;
alter table public.share_links enable row level security;
alter table public.activity_logs enable row level security;
alter table public.usage_snapshots enable row level security;

-- Helper function to check membership for RLS policies
create or replace function public.is_tenant_member(p_tenant_id uuid)
returns boolean
language sql
security definer
stable
set search_path = ''
as $$
  select exists (
    select 1
    from public.tenant_members
    where tenant_id = p_tenant_id
      and user_id = auth.uid()
  );
$$;
alter function public.is_tenant_member(uuid) owner to postgres;
revoke all on function public.is_tenant_member(uuid) from public, anon, authenticated;
grant execute on function public.is_tenant_member(uuid) to authenticated, service_role;

-- Tenants: members can read their own tenant
drop policy if exists "tenants_select_member" on public.tenants;
create policy "tenants_select_member" on public.tenants
  for select using (public.is_tenant_member(id));

-- Tenant members: members can see others in their tenant
drop policy if exists "tenant_members_select_member" on public.tenant_members;
create policy "tenant_members_select_member" on public.tenant_members
  for select using (public.is_tenant_member(tenant_id));

-- Files: members can read only their tenant's files
drop policy if exists "files_select_member" on public.files;
create policy "files_select_member" on public.files
  for select using (public.is_tenant_member(tenant_id));

-- File versions: members can read only their tenant's versions
drop policy if exists "file_versions_select_member" on public.file_versions;
create policy "file_versions_select_member" on public.file_versions
  for select using (public.is_tenant_member(tenant_id));

-- Storage objects: members can read only their tenant's metadata
drop policy if exists "storage_objects_select_member" on public.storage_objects;
create policy "storage_objects_select_member" on public.storage_objects
  for select using (public.is_tenant_member(tenant_id));

-- Share links: members can read only their tenant's links
drop policy if exists "share_links_select_member" on public.share_links;
create policy "share_links_select_member" on public.share_links
  for select using (public.is_tenant_member(tenant_id));

-- Activity logs: members can read only their tenant's logs
drop policy if exists "activity_logs_select_member" on public.activity_logs;
create policy "activity_logs_select_member" on public.activity_logs
  for select using (public.is_tenant_member(tenant_id));

-- Usage snapshots: members can read only their tenant's snapshots
drop policy if exists "usage_snapshots_select_member" on public.usage_snapshots;
create policy "usage_snapshots_select_member" on public.usage_snapshots
  for select using (public.is_tenant_member(tenant_id));

-- =============================================================================
-- Private Storage Bucket
-- All uploads go through the server-side API using the service role key.
-- No public read/write policies are added to storage.objects.
-- =============================================================================
insert into storage.buckets (id, name, public)
values ('campusdrive-files', 'campusdrive-files', false)
on conflict (id) do nothing;
