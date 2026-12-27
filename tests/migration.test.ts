import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { PGlite } from "@electric-sql/pglite";

test("migration enforces onboarding and tenant isolation in PostgreSQL", async () => {
  const db = new PGlite();
  try {
    await db.exec(`
      create role anon;
      create role authenticated;
      create role service_role bypassrls;
      create schema auth;
      create table auth.users (id uuid primary key, email text, raw_user_meta_data jsonb);
      create function auth.uid() returns uuid language sql stable as $$
        select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid
      $$;
      grant usage on schema auth to authenticated, service_role;
      create schema storage;
      create table storage.buckets (id text primary key, name text, public boolean, file_size_limit bigint);
      create table storage.objects (id uuid, bucket_id text);
      alter table storage.objects enable row level security;
    `);
    const schema = (await readFile("supabase/schema.sql", "utf8"))
      .replace("create extension if not exists pgcrypto;", "");
    await db.exec(schema);
    const migration = await readFile("supabase/migrations/202612270001_auth_membership.sql", "utf8");
    await db.exec(migration);
    await db.exec(migration);
    const quotaMigration = await readFile("supabase/migrations/202612270002_decimal_quota.sql", "utf8");
    await db.exec(quotaMigration);
    await db.exec(quotaMigration);
    assert.equal((await db.query<{ file_size_limit: number }>(
      "select file_size_limit::int as file_size_limit from storage.buckets where id = 'campusdrive-files'"
    )).rows[0].file_size_limit, 15 * 1024 * 1024);
    await db.exec(`insert into auth.users values
      ('00000000-0000-0000-0000-000000000001','owner@example.test','{"full_name":"Owner"}'),
      ('00000000-0000-0000-0000-000000000002','member@example.test','{}'),
      ('00000000-0000-0000-0000-000000000003','other@example.test','{}')`);
    const identity = async (id: number) => {
      await db.exec("reset role; set role authenticated;");
      await db.query("select set_config('request.jwt.claim.sub', $1, false)",
        [`00000000-0000-0000-0000-00000000000${id}`]);
    };
    await identity(1);
    assert.equal((await db.query("select * from public.tenant_members")).rows.length, 0);
    const created = await db.query<{ id: string }>(
      "select public.campusdrive_create_tenant('First', 'first', 'CD-AAAA-BBBB') as id");
    const tenantId = created.rows[0].id;
    assert.equal((await db.query("select * from public.tenant_members")).rows.length, 1);
    await assert.rejects(db.query("select invite_code from public.tenants"), /permission denied/i);
    await assert.rejects(db.query("select public.campusdrive_create_tenant('Again','again','CD-CCCC-DDDD')"), /membership_exists/);
    await identity(2);
    assert.equal((await db.query("select * from public.tenant_members")).rows.length, 0);
    await db.query("select public.campusdrive_join_tenant('CD-AAAA-BBBB')");
    assert.equal((await db.query("select * from public.tenant_members")).rows.length, 2);
    assert.equal((await db.query("select id from public.tenants")).rows.length, 1);
    await identity(3);
    await db.query("select public.campusdrive_create_tenant('Other', 'other', 'CD-EEEE-FFFF')");
    assert.equal((await db.query("select * from public.tenant_members")).rows.length, 1);
    assert.equal((await db.query<{ allowed: boolean }>(
      "select public.is_tenant_member($1) as allowed", [tenantId])).rows[0].allowed, false);
    await assert.rejects(db.query("insert into public.tenant_members(tenant_id,user_id,email,role) values ($1,$2,'x','owner')",
      [tenantId, "00000000-0000-0000-0000-000000000003"]), /permission denied/i);
    await db.exec("reset role; set role anon;");
    await assert.rejects(db.query("select * from public.tenant_members"), /permission denied/i);
    await assert.rejects(db.query("select public.campusdrive_join_tenant('CD-AAAA-BBBB')"), /permission denied/i);
    await db.exec("reset role; set role service_role;");
    assert.equal((await db.query("select * from public.tenant_members")).rows.length, 3);
    const register = (user: string, hash: string, size: number, suffix: string) =>
      db.query<{ result: { file_id: string; version_number: number; deduplicated: boolean } }>(
        "select public.campusdrive_register_upload($1,$2,'notes.pdf',$3,$4,'application/pdf',$5) as result",
        [tenantId, user, hash.repeat(64), size, `${tenantId}/${suffix}`]);
    const owner = "00000000-0000-0000-0000-000000000001";
    const first = (await register(owner, "a", 5, "first")).rows[0].result;
    assert.equal(first.version_number, 1);
    assert.equal(first.deduplicated, false);
    const second = (await register(owner, "a", 5, "second")).rows[0].result;
    assert.equal(second.file_id, first.file_id);
    assert.equal(second.version_number, 2);
    assert.equal(second.deduplicated, true);
    await assert.rejects(register(owner, "b", 14999996, "oversize"), (error: Error & { detail?: string }) => {
      assert.match(error.message, /quota_exceeded/);
      assert.deepEqual(JSON.parse(error.detail || "null"), {
        used_bytes: 5, requested_bytes: 14999996, remaining_bytes: 14999995, quota_bytes: 15000000,
      });
      return true;
    });
    assert.equal((await register(owner, "b", 14999995, "boundary")).rows[0].result.deduplicated, false);
    await assert.rejects(register("00000000-0000-0000-0000-000000000003", "c", 5, "other"), /membership_required/);
    await identity(3);
    await assert.rejects(register(owner, "d", 5, "forbidden"), /permission denied/i);
  } finally {
    await db.close();
  }
});
