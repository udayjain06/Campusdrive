-- Local migration for decimal 15 MB and transactional quota details.
-- Apply only after explicit deployment and database authorization.
begin;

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
  if p_size < 1 or p_size > 15000000 or p_hash !~ '^[0-9a-f]{64}$'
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
     and used_bytes + p_size > 15000000 then
    raise exception using errcode = 'P0001', message = 'quota_exceeded',
      detail = pg_catalog.json_build_object(
        'used_bytes', used_bytes, 'requested_bytes', p_size,
        'remaining_bytes', greatest(0, 15000000 - used_bytes), 'quota_bytes', 15000000
      )::text;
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

commit;
