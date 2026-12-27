-- Optional, explicitly authorized administration script. Never run automatically.
-- Align the private bucket's per-file limit with the application (15 MB decimal).
-- Run as postgres only if the bucket limit needs adjustment.
begin;
do $$
begin
  if current_user <> 'postgres' then
    raise exception 'Run this script as postgres';
  end if;
  if not exists (select 1 from storage.buckets where id = 'campusdrive-files' and public = false) then
    raise exception 'The campusdrive-files bucket must exist and be private';
  end if;
  update storage.buckets set file_size_limit = 15000000
    where id = 'campusdrive-files';
end $$;
commit;
