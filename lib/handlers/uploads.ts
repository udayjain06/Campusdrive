import { randomUUID } from "crypto";
import type { VercelRequest, VercelResponse } from "../http-types";
import { requireTenantContext } from "../auth";
import { CONFIG, isAllowedFileType } from "../config";
import { HttpError, readJsonBody, sanitizeFilename, sendJson } from "../http";
import { getSupabaseAdmin } from "../supabase";
import { saveUpload } from "./files";

const pathFor = (tenantId: string, id: string) => `pending/${tenantId}/${id}`;
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Bound memory even if a signed upload contains more bytes than declared. */
export async function readReservedUpload(stream: ReadableStream<Uint8Array>, expected: number): Promise<Buffer> {
  if (!Number.isSafeInteger(expected) || expected < 1 || expected > CONFIG.maxUploadBytes) {
    await stream.cancel();
    throw new HttpError(400, "Invalid upload reservation size.");
  }
  const reader = stream.getReader();
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > expected) {
        await reader.cancel();
        throw new HttpError(400, "The uploaded file size does not match the reservation.");
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }
  if (size !== expected) throw new HttpError(400, "The uploaded file size does not match the reservation.");
  return Buffer.concat(chunks, size);
}

// Clean expired temporary objects opportunistically. Signed URLs last two hours.
async function cleanExpiredUploads() {
  const db = getSupabaseAdmin();
  const { data } = await db.from("pending_uploads").select("id, tenant_id")
    .lt("expires_at", new Date().toISOString()).limit(20);
  if (!data?.length) return;
  for (const row of data) {
    const { error } = await db.storage.from(CONFIG.storageBucket).remove([pathFor(row.tenant_id, row.id)]);
    if (!error) await db.from("pending_uploads").delete().eq("id", row.id);
  }
}

export async function handlePrepareUpload(req: VercelRequest, res: VercelResponse) {
  const ctx = await requireTenantContext(req);
  const contentType = req.headers["content-type"];
  if (typeof contentType !== "string" || contentType.split(";")[0].trim().toLowerCase() !== "application/json") {
    throw new HttpError(415, "Send JSON file metadata; upload file bytes to the signed storage URL.");
  }
  const body = await readJsonBody<{ filename?: unknown; mimeType?: unknown; size?: unknown }>(req);
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new HttpError(400, "Invalid upload metadata.");
  const filename = typeof body.filename === "string" ? sanitizeFilename(body.filename).slice(0, 255) : "";
  const mime = typeof body.mimeType === "string" ? body.mimeType : "";
  const size = typeof body.size === "number" ? body.size : 0;
  const type = isAllowedFileType(filename, mime);
  if (!Number.isSafeInteger(size) || size < 1) throw new HttpError(400, "Choose a non-empty file.");
  if (size > CONFIG.maxUploadBytes) throw new HttpError(413, "File exceeds the 15 MB upload limit.");
  if (!type.allowed) throw new HttpError(400, "Choose an allowed file type.");
  const db = getSupabaseAdmin();
  const { data: bucket, error: bucketError } = await db.storage.getBucket(CONFIG.storageBucket);
  if (bucketError || !bucket || bucket.public !== false) {
    throw new HttpError(503, "The private storage bucket is unavailable. Contact the administrator.");
  }
  if (typeof bucket.file_size_limit === "number" && size > bucket.file_size_limit) {
    throw new HttpError(413, `Supabase Storage limits files to ${bucket.file_size_limit} bytes.`);
  }
  await cleanExpiredUploads();
  const { count, error: countError } = await db.from("pending_uploads")
    .select("id", { count: "exact", head: true }).eq("user_id", ctx.userId)
    .in("status", ["pending", "processing"]).gt("expires_at", new Date().toISOString());
  if (countError) throw new HttpError(503, "Upload preparation is unavailable. Please retry.");
  if ((count || 0) >= 5) throw new HttpError(429, "Too many unfinished uploads. Please try again later.");
  const id = randomUUID();
  const { error: insertError } = await db.from("pending_uploads").insert({
    id, tenant_id: ctx.tenantId, user_id: ctx.userId, filename, mime_type: type.canonicalMime,
    size_bytes: size, expires_at: new Date(Date.now() + 125 * 60 * 1000).toISOString(),
  });
  if (insertError) throw new HttpError(503, "Upload preparation is unavailable. Please retry.");
  const { data, error } = await db.storage.from(CONFIG.storageBucket)
    .createSignedUploadUrl(pathFor(ctx.tenantId, id), { upsert: false });
  if (error || !data) {
    await db.from("pending_uploads").delete().eq("id", id);
    throw new HttpError(503, "Unable to authorize the storage upload. Please retry.");
  }
  sendJson(res, 201, { uploadId: id, signedUrl: data.signedUrl, mimeType: type.canonicalMime });
}

export async function handleCompleteUpload(req: VercelRequest, res: VercelResponse) {
  const ctx = await requireTenantContext(req);
  const body = await readJsonBody<{ uploadId?: unknown }>(req);
  if (typeof body.uploadId !== "string" || !uuidPattern.test(body.uploadId)) {
    throw new HttpError(400, "Invalid upload identifier.");
  }
  const id = body.uploadId;
  const db = getSupabaseAdmin();
  // Claim the reservation once, and bind it to both user and tenant.
  const { data: row, error: claimError } = await db.from("pending_uploads")
    .update({ status: "processing" }).eq("id", id).eq("tenant_id", ctx.tenantId)
    .eq("user_id", ctx.userId).eq("status", "pending")
    .gt("expires_at", new Date().toISOString()).select("*").maybeSingle();
  if (claimError) throw new HttpError(503, "Unable to complete the upload. Please retry.");
  if (!row) throw new HttpError(404, "Upload not found or already completed.");
  try {
    const { data: stream, error } = await db.storage.from(CONFIG.storageBucket)
      .download(pathFor(ctx.tenantId, id), {}, { cache: "no-store" }).asStream();
    if (error || !stream) throw new HttpError(400, "The uploaded file could not be found. Please retry.");
    const buffer = await readReservedUpload(stream, Number(row.size_bytes));
    const result = await saveUpload(ctx, {
      filename: row.filename, mimeType: row.mime_type,
      buffer,
    }, id);
    await db.from("pending_uploads").update({ status: "completed" }).eq("id", id);
    // Keep the reservation until the signed URL expires so replayed objects can be cleaned.
    await db.storage.from(CONFIG.storageBucket).remove([pathFor(ctx.tenantId, id)]);
    sendJson(res, 201, result);
  } catch (error) {
    await db.from("pending_uploads").update({ status: "pending" }).eq("id", id).eq("status", "processing");
    throw error;
  }
}
