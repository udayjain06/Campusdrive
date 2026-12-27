import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { VercelRequest, VercelResponse } from "../lib/http-types";
import handler from "../api/index";

const key = (role: string) => `e30.${Buffer.from(JSON.stringify({ role })).toString("base64url")}.signature`;

test("API verifies sessions, uses user-scoped membership and denies other tenants", async () => {
  const requests: Array<{ path: string; authorization?: string }> = [];
  let membershipFails = false;
  const server = createServer((req, res) => {
    const url = new URL(req.url!, "http://localhost");
    const authorization = req.headers.authorization;
    requests.push({ path: url.pathname, authorization });
    const reply = (data: unknown, status = 200) => {
      res.writeHead(status, { "Content-Type": "application/json", "Content-Range": "0-0/0" });
      res.end(JSON.stringify(data));
    };
    if (url.pathname === "/auth/v1/user") {
      if (authorization !== "Bearer user-one" && authorization !== "Bearer user-two") {
        reply({ message: "Invalid JWT" }, 401); return;
      }
      reply({ id: authorization.endsWith("one") ? "user-one" : "user-two",
        email: "user@example.test", user_metadata: { full_name: "User" } }); return;
    }
    if (url.pathname === "/rest/v1/tenant_members") {
      if (membershipFails) { reply({ code: "42501", message: "permission denied for table tenant_members" }, 403); return; }
      assert.ok(authorization === "Bearer user-one" || authorization === "Bearer user-two");
      reply(authorization === "Bearer user-one" ? [{ tenant_id: "tenant-one", role: "owner" }] : []); return;
    }
    if (url.pathname === "/rest/v1/tenants") {
      const tenant = { id: "tenant-one", name: "Club", slug: "club", created_at: "2026-01-01", invite_code: "CD-TEST" };
      reply(req.headers.accept?.includes("vnd.pgrst.object") ? tenant : [tenant]); return;
    }
    reply([]);
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as AddressInfo;
  const original = { ...process.env };
  process.env.SUPABASE_URL = `http://127.0.0.1:${address.port}`;
  process.env.SUPABASE_ANON_KEY = key("anon");
  process.env.SUPABASE_SERVICE_ROLE_KEY = key("service_role");
  process.env.SUPABASE_STORAGE_BUCKET = "campusdrive-files";
  const call = async (path: string, token?: string) => {
    let body = "";
    const response = { statusCode: 200, setHeader() {}, end(value = "") { body = String(value); } };
    const req = { method: "GET", url: path, headers: token ? { authorization: `Bearer ${token}` } : {}, query: {} };
    await handler(req as unknown as VercelRequest, response as unknown as VercelResponse);
    return { status: response.statusCode, body: JSON.parse(body) };
  };
  try {
    assert.equal((await call("/api/me")).status, 401);
    assert.equal((await call("/api/me", "expired")).status, 401);
    const owner = await call("/api/me", "user-one");
    assert.equal(owner.status, 200);
    assert.equal(owner.body.tenant.id, "tenant-one");
    assert.equal(owner.body.tenant.invite_code, "CD-TEST");
    assert.ok(requests.some(r => r.path === "/rest/v1/tenant_members" && r.authorization === "Bearer user-one"));
    const unassigned = await call("/api/me", "user-two");
    assert.equal(unassigned.status, 200);
    assert.equal(unassigned.body.tenant, null);
    assert.equal((await call("/api/tenants/other/members", "user-one")).status, 403);
    assert.equal((await call("/api/files", "user-two")).status, 403);
    membershipFails = true;
    const failure = await call("/api/me", "user-one");
    assert.equal(failure.status, 503);
    assert.doesNotMatch(failure.body.error, /permission denied/);
  } finally {
    for (const name of ["SUPABASE_URL", "SUPABASE_ANON_KEY", "SUPABASE_SERVICE_ROLE_KEY", "SUPABASE_STORAGE_BUCKET"]) {
      if (original[name] === undefined) delete process.env[name]; else process.env[name] = original[name];
    }
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
});
