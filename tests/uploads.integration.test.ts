import test from "node:test";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import handler from "../api/index";
import type { VercelRequest } from "../lib/http-types";
import { MAX_UPLOAD_BYTES } from "../lib/config";

const tenantA = "00000000-0000-0000-0000-000000000001";
const tenantB = "00000000-0000-0000-0000-000000000002";
const userA = "10000000-0000-0000-0000-000000000001";
const userB = "10000000-0000-0000-0000-000000000002";
const key = (role: string) => `e30.${Buffer.from(JSON.stringify({ role })).toString("base64url")}.signature`;

async function bytes(req: IncomingMessage) {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
}
function json(res: ServerResponse, value: unknown, status = 200) {
  res.writeHead(status, { "Content-Type": "application/json", "Content-Range": "0-0/0" });
  res.end(JSON.stringify(value));
}
async function listen(server: ReturnType<typeof createServer>) {
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}
async function close(server: ReturnType<typeof createServer>) {
  await new Promise<void>((resolve, reject) => server.close(e => e ? reject(e) : resolve()));
}

test("signed uploads handle 260 KB, 5 MiB and 15 MB without sending bytes to the API", async () => {
  const reservations = new Map<string, Record<string, string | number>>();
  const objects = new Map<string, Buffer>();
  const copied: string[] = [];
  let storageLimit = MAX_UPLOAD_BYTES;
  let publicBucket = false;
  let quotaReject = false;
  const supabase = createServer(async (req, res) => {
    try {
      const url = new URL(req.url!, "http://localhost");
      const path = decodeURIComponent(url.pathname);
      const method = req.method;
      if (path === "/auth/v1/user") {
        const token = req.headers.authorization;
        if (token !== "Bearer token-a" && token !== "Bearer token-b") { json(res, {}, 401); return; }
        json(res, { id: token === "Bearer token-a" ? userA : userB, email: "user@example.test" }); return;
      }
      if (path === "/rest/v1/tenant_members") {
        json(res, [{ tenant_id: req.headers.authorization === "Bearer token-a" ? tenantA : tenantB, role: "member" }]); return;
      }
      if (path === "/rest/v1/tenants") {
        const id = url.searchParams.get("id")?.replace("eq.", "") || tenantA;
        const row = { id, name: "Club", slug: "club", created_at: "2026-01-01" };
        json(res, req.headers.accept?.includes("vnd.pgrst.object") ? row : [row]); return;
      }
      if (path === "/rest/v1/pending_uploads") {
        if (method === "GET" || method === "HEAD") { json(res, []); return; }
        if (method === "POST") {
          const row = JSON.parse((await bytes(req)).toString());
          reservations.set(row.id, { ...row, status: "pending" }); json(res, null, 201); return;
        }
        if (method === "PATCH") {
          const update = JSON.parse((await bytes(req)).toString());
          const row = reservations.get((url.searchParams.get("id") || "").replace("eq.", ""));
          const matches = row && ["tenant_id", "user_id", "status"].every(field => {
            const filter = url.searchParams.get(field);
            return !filter || filter === `eq.${row[field]}`;
          });
          if (matches) Object.assign(row, update);
          json(res, matches ? row : null); return;
        }
        json(res, null, 204); return;
      }
      const signPrefix = "/storage/v1/object/upload/sign/campusdrive-files/";
      if (path === "/storage/v1/bucket/campusdrive-files") {
        json(res, { id: "campusdrive-files", public: publicBucket, file_size_limit: storageLimit }); return;
      }
      if (path.startsWith(signPrefix)) {
        const objectPath = path.slice(signPrefix.length);
        if (method === "POST") {
          json(res, { url: `/object/upload/sign/campusdrive-files/${objectPath}?token=local-test` }); return;
        }
        if (method === "PUT" && url.searchParams.get("token") === "local-test") {
          objects.set(objectPath, await bytes(req)); json(res, { Key: objectPath }); return;
        }
      }
      if (path === "/storage/v1/object/copy" && method === "POST") {
        const body = JSON.parse((await bytes(req)).toString());
        const source = objects.get(body.sourceKey);
        if (!source) { json(res, {}, 404); return; }
        objects.set(body.destinationKey, Buffer.from(source));
        copied.push(body.destinationKey); json(res, { Key: body.destinationKey }); return;
      }
      const objectPrefix = "/storage/v1/object/campusdrive-files/";
      if (path.startsWith(objectPrefix) && method === "GET") {
        const data = objects.get(path.slice(objectPrefix.length));
        if (!data) { json(res, {}, 404); return; }
        res.writeHead(200, { "Content-Type": "application/pdf" }); res.end(data); return;
      }
      if (path === "/storage/v1/object/campusdrive-files" && method === "DELETE") {
        const body = JSON.parse((await bytes(req)).toString());
        for (const name of body.prefixes) objects.delete(name);
        json(res, []); return;
      }
      if (path === "/rest/v1/rpc/campusdrive_register_upload") {
        const body = JSON.parse((await bytes(req)).toString());
        assert.equal(body.p_tenant, tenantA);
        assert.equal(body.p_user, userA);
        assert.equal(objects.get(body.p_path)?.length, body.p_size);
        if (quotaReject) {
          json(res, { code: "P0001", message: "quota_exceeded", details: JSON.stringify({
            used_bytes: 14000000, requested_bytes: body.p_size, remaining_bytes: 1000000, quota_bytes: 15000000,
          }) }, 400);
          return;
        }
        json(res, { file_id: "file", version_id: "version", version_number: copied.length, deduplicated: false }); return;
      }
      if (path.startsWith("/rest/v1/")) { json(res, []); return; }
      json(res, {}, 404);
    } catch { json(res, { message: "Mock failure" }, 500); }
  });
  const api = createServer(async (req, res) => {
    const url = new URL(req.url!, "http://localhost");
    (req as VercelRequest).query = Object.fromEntries(url.searchParams);
    await handler(req as VercelRequest, res);
  });
  const original = { ...process.env };
  try {
    const supabaseUrl = await listen(supabase);
    process.env.SUPABASE_URL = supabaseUrl;
    process.env.SUPABASE_ANON_KEY = key("anon");
    process.env.SUPABASE_SERVICE_ROLE_KEY = key("service_role");
    process.env.SUPABASE_STORAGE_BUCKET = "campusdrive-files";
    const apiUrl = await listen(api);
    const post = (path: string, body: unknown, token = "token-a") => fetch(apiUrl + path, {
      method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    for (const size of [260 * 1024, 5 * 1024 * 1024, MAX_UPLOAD_BYTES]) {
      const file = Buffer.alloc(size, 32); file.write("%PDF-1.7\n");
      const prepare = await post(size === MAX_UPLOAD_BYTES ? "/api/uploads/prepare" : "/api/files",
        { filename: "notes.pdf", mimeType: "application/pdf", size, tenantId: tenantB });
      assert.equal(prepare.status, 201);
      const { uploadId, signedUrl } = await prepare.json() as { uploadId: string; signedUrl: string };
      assert.equal(reservations.get(uploadId)?.tenant_id, tenantA);
      const upload = await fetch(signedUrl, { method: "PUT", headers: { "Content-Type": "application/pdf" }, body: file });
      assert.equal(upload.status, 200);
      const forbidden = await post("/api/uploads/complete", { uploadId }, "token-b");
      assert.equal(forbidden.status, 404);
      const complete = await post("/api/uploads/complete", { uploadId });
      assert.equal(complete.status, 201, await complete.text());
      assert.deepEqual(objects.get(copied.at(-1)!), file);
    }
    const before = reservations.size;
    const tooLarge = await post("/api/uploads/prepare", {
      filename: "large.pdf", mimeType: "application/pdf", size: MAX_UPLOAD_BYTES + 1,
    });
    assert.equal(tooLarge.status, 413);
    assert.equal(reservations.size, before);
    const invalid = await post("/api/uploads/prepare", {
      filename: "invalid.pdf", mimeType: "application/pdf", size: 10,
    });
    assert.equal(invalid.status, 201);
    const invalidToken = await invalid.json() as { uploadId: string; signedUrl: string };
    await fetch(invalidToken.signedUrl, { method: "PUT", body: Buffer.from("not-a-pdf!") });
    assert.equal((await post("/api/uploads/complete", { uploadId: invalidToken.uploadId })).status, 400);
    const mismatch = await post("/api/uploads/prepare", {
      filename: "mismatch.pdf", mimeType: "application/pdf", size: 100,
    });
    const mismatchToken = await mismatch.json() as { uploadId: string; signedUrl: string };
    await fetch(mismatchToken.signedUrl, { method: "PUT", body: Buffer.from("%PDF-1.7") });
    assert.equal((await post("/api/uploads/complete", { uploadId: mismatchToken.uploadId })).status, 400);
    publicBucket = true;
    assert.equal((await post("/api/uploads/prepare", {
      filename: "notes.pdf", mimeType: "application/pdf", size: 10,
    })).status, 503);
    publicBucket = false;
    storageLimit = 1024;
    assert.equal((await post("/api/uploads/prepare", {
      filename: "notes.pdf", mimeType: "application/pdf", size: 2048,
    })).status, 413);
    assert.equal(copied.length, 3);
    assert.equal((await fetch(apiUrl + "/api/files", { method: "POST" })).status, 401);
    const multipart = await fetch(apiUrl + "/api/files", { method: "POST",
      headers: { Authorization: "Bearer token-a" }, body: new FormData() });
    assert.equal(multipart.status, 415);
    publicBucket = false;
    storageLimit = MAX_UPLOAD_BYTES;
    quotaReject = true;
    const quotaSize = 1000001;
    const quotaPrepare = await post("/api/files", { filename: "quota.pdf", mimeType: "application/pdf", size: quotaSize });
    assert.equal(quotaPrepare.status, 201);
    const quotaUpload = await quotaPrepare.json() as { uploadId: string; signedUrl: string };
    const quotaFile = Buffer.alloc(quotaSize, 32); quotaFile.write("%PDF-1.7\n");
    assert.equal((await fetch(quotaUpload.signedUrl, { method: "PUT", body: quotaFile })).status, 200);
    const rejected = await post("/api/uploads/complete", { uploadId: quotaUpload.uploadId });
    assert.equal(rejected.status, 413);
    assert.deepEqual((await rejected.json()).details, { used_bytes: 14000000, requested_bytes: quotaSize,
      remaining_bytes: 1000000, quota_bytes: 15000000 });
  } finally {
    await close(api); await close(supabase);
    for (const name of ["SUPABASE_URL", "SUPABASE_ANON_KEY", "SUPABASE_SERVICE_ROLE_KEY", "SUPABASE_STORAGE_BUCKET"]) {
      if (original[name] === undefined) delete process.env[name]; else process.env[name] = original[name];
    }
  }
});
