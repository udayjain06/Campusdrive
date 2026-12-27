-- Read-only inspection. Run in the Supabase SQL editor as postgres.
select current_user, session_user;

select n.nspname as schema_name, c.relname, c.relrowsecurity as rls_enabled,
       c.relforcerowsecurity as force_rls, pg_get_userbyid(c.relowner) as owner
from pg_class c join pg_namespace n on n.oid = c.relnamespace
where n.nspname = 'public' and c.relname in
  ('tenants','tenant_members','files','file_versions','storage_objects',
   'share_links','activity_logs','usage_snapshots')
order by c.relname;

select r.rolname, c.relname,
       has_table_privilege(r.rolname, c.oid, 'SELECT') as table_select,
       has_table_privilege(r.rolname, c.oid, 'INSERT') as table_insert,
       has_table_privilege(r.rolname, c.oid, 'UPDATE') as table_update,
       has_table_privilege(r.rolname, c.oid, 'DELETE') as table_delete
from pg_roles r cross join pg_class c join pg_namespace n on n.oid = c.relnamespace
where r.rolname in ('anon','authenticated','service_role') and n.nspname = 'public'
  and c.relname in ('tenants','tenant_members','files','file_versions','storage_objects',
    'share_links','activity_logs','usage_snapshots')
order by r.rolname, c.relname;

select p.proname, pg_get_userbyid(p.proowner) as owner, p.prosecdef as security_definer,
       p.proconfig as settings, r.rolsuper, r.rolbypassrls
from pg_proc p join pg_namespace n on n.oid = p.pronamespace
join pg_roles r on r.oid = p.proowner
where n.nspname = 'public' and p.proname = 'is_tenant_member';

select schemaname, tablename, policyname, permissive, roles, cmd, qual, with_check
from pg_policies where schemaname = 'public' and tablename in
  ('tenants','tenant_members','files','file_versions','storage_objects',
   'share_links','activity_logs','usage_snapshots')
  or schemaname = 'storage' and tablename = 'objects'
order by schemaname, tablename, policyname;

select id, public, file_size_limit from storage.buckets where id = 'campusdrive-files';
