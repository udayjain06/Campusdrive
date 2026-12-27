import type { VercelRequest, VercelResponse } from "../http-types";
import { Readable } from "stream";
import { randomUUID } from "crypto";
import { pipeline } from "stream/promises";
import type { AuthContext } from "../types";
import { CONFIG, isAllowedFileType } from "../config";
import { getSupabaseAdmin } from "../supabase";
import { requireTenantContext } from "../auth";
import {
  contentDisposition,
  getQueryParam,
  HttpError,
  sanitizeFilename,
  sendJson,
  setCorsHeaders,
} from "../http";
import {
  computeSha256,
  generateShareToken,
  getTenantUsage,
  logActivity,
  pruneOldVersions,
  recordUsageSnapshot,
  syncAndCleanupStorageObject,
} from "../storage";

/**
 * GET /api/files
 * Lists all files belonging strictly to the authenticated user's tenant.
 */
export async function handleListFiles(
  req: VercelRequest,
  res: VercelResponse
): Promise<void> {
  const ctx = await requireTenantContext(req);
  const supabase = getSupabaseAdmin();

  const { data: files, error } = await supabase
    .from("files")
    .select(
      `
      id,
      tenant_id,
      name,
      latest_version_number,
      current_version_id,
      created_by_email,
      created_at,
      updated_at,
      file_versions!file_versions_file_id_fkey (
        id,
        version_number,
        mime_type,
        size_bytes,
        sha256_hash,
        uploaded_by_email,
        created_at
      )
    `
    )
    .eq("tenant_id", ctx.tenantId)
    .order("updated_at", { ascending: false });

  if (error) {
    throw new HttpError(500, `Failed to list files: ${error.message}`);
  }

  const formatted = (files || []).map((f) => {
    const versions = (
      (f.file_versions || []) as Array<{
        id: string;
        version_number: number;
        mime_type: string;
        size_bytes: number;
        sha256_hash: string;
        uploaded_by_email: string;
        created_at: string;
      }>
    ).sort((a, b) => b.version_number - a.version_number);

    const current =
      versions.find((v) => v.id === f.current_version_id) || versions[0] || null;

    return {
      id: f.id,
      name: f.name,
      latest_version_number: f.latest_version_number,
      version_count: versions.length,
      size_bytes: current ? Number(current.size_bytes) : 0,
      mime_type: current?.mime_type || "application/octet-stream",
      sha256_hash: current?.sha256_hash || "",
      uploaded_by_email: current?.uploaded_by_email || f.created_by_email,
      created_at: f.created_at,
      updated_at: f.updated_at,
      current_version_id: current?.id || null,
    };
  });

  const usage = await getTenantUsage(ctx.tenantId);

  sendJson(res, 200, {
    tenant_id: ctx.tenantId,
    files: formatted,
    usage,
  });
}

/** Verify and copy a tenant's signed-upload staging object into permanent storage. */
export async function saveUpload(
  ctx: AuthContext, upload: { filename: string; mimeType: string; buffer: Buffer }, uploadId: string
) {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(uploadId)) {
    throw new HttpError(400, "Invalid upload identifier.");
  }
  const safeName = sanitizeFilename(upload.filename).slice(0, 255);
  const typeCheck = isAllowedFileType(safeName, upload.mimeType);
  if (!typeCheck.allowed) throw new HttpError(400, `File type not allowed. Allowed types: ${CONFIG.allowedTypesLabel}.`);
  const sizeBytes = upload.buffer.length;
  if (!sizeBytes) throw new HttpError(400, "Cannot upload an empty file.");
  if (sizeBytes > CONFIG.maxUploadBytes) throw new HttpError(413, "File exceeds the 15 MB upload limit.");
  if (!matchesFileSignature(upload.buffer, typeCheck.ext)) {
    throw new HttpError(400, "The file contents do not match its extension.");
  }
  const sha256 = computeSha256(upload.buffer);
  const db = getSupabaseAdmin();
  // A unique path makes it safe to remove the staged object when deduplication wins.
  const path = `${ctx.tenantId}/${sha256}-${randomUUID()}.${typeCheck.ext}`;
  const source = `pending/${ctx.tenantId}/${uploadId}`;
  const { error: copyError } = await db.storage.from(CONFIG.storageBucket).copy(source, path);
  if (copyError) throw new HttpError(503, "Unable to finalize the private storage file. Please retry.");
  const { data, error } = await db.rpc("campusdrive_register_upload", {
    p_tenant: ctx.tenantId, p_user: ctx.userId, p_name: safeName, p_hash: sha256,
    p_size: sizeBytes, p_mime: typeCheck.canonicalMime, p_path: path,
  });
  if (error || !data) {
    // A PostgreSQL error confirms rollback. Network errors may have committed.
    if (error?.code && /^[0-9A-Z]{5}$/.test(error.code)) {
      await db.storage.from(CONFIG.storageBucket).remove([path]);
    }
    if (error?.message.includes("quota_exceeded")) {
      // The registration transaction supplies the values from its locked quota check.
      let details: Record<string, unknown> | undefined;
      try {
        const parsed = JSON.parse(error.details || "null");
        if (parsed && ["used_bytes", "requested_bytes", "remaining_bytes", "quota_bytes"]
          .every((key) => Number.isSafeInteger(parsed[key]) && parsed[key] >= 0)) details = parsed;
      } catch { /* Older database functions may omit structured details. */ }
      if (!details) {
        const usage = await getTenantUsage(ctx.tenantId);
        details = { used_bytes: usage.used_bytes, requested_bytes: sizeBytes,
          remaining_bytes: usage.remaining_bytes, quota_bytes: usage.quota_bytes };
      }
      throw new HttpError(413, "Workspace storage quota exceeded.", details);
    }
    if (error?.code === "42501") throw new HttpError(403, "Workspace membership required.");
    throw new HttpError(503, "Unable to register the file. Please retry.");
  }
  const result = data as { file_id: string; version_id: string; version_number: number; deduplicated: boolean };
  if (result.deduplicated) await db.storage.from(CONFIG.storageBucket).remove([path]);
  let prunedCount = 0;
  try {
    prunedCount = await pruneOldVersions({ fileId: result.file_id, tenantId: ctx.tenantId,
      fileName: safeName, userId: ctx.userId, userEmail: ctx.email });
    await logActivity({ tenantId: ctx.tenantId, userId: ctx.userId, userEmail: ctx.email,
      action: "upload", fileId: result.file_id, fileName: safeName,
      details: { version: result.version_number, size_bytes: sizeBytes,
        deduplicated: result.deduplicated, pruned_old_versions: prunedCount } });
    await recordUsageSnapshot(ctx.tenantId);
  } catch { console.warn("[CampusDrive] Post-upload maintenance failed."); }
  let usage = null;
  try { usage = await getTenantUsage(ctx.tenantId); } catch { /* File is already committed. */ }
  return { file: { id: result.file_id, name: safeName, version_number: result.version_number,
    current_version_id: result.version_id, size_bytes: sizeBytes, mime_type: typeCheck.canonicalMime,
    sha256_hash: sha256, deduplicated: result.deduplicated, pruned_old_versions: prunedCount,
    created_at: new Date().toISOString() }, usage };
}

/** Basic format checks complement extension and MIME validation. */
export function matchesFileSignature(buffer: Buffer, ext: string): boolean {
  if (ext === "pdf") return buffer.subarray(0, 1024).includes(Buffer.from("%PDF-"));
  if (ext === "png") return buffer.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]));
  if (ext === "jpg" || ext === "jpeg") return buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
  if (ext === "docx") return buffer.subarray(0, 4).equals(Buffer.from([0x50,0x4b,0x03,0x04]));
  return false;
}

/**
 * GET /api/files/:id
 * Returns file metadata + version history strictly within the caller's tenant.
 */
export async function handleGetFile(
  req: VercelRequest,
  res: VercelResponse,
  fileId: string
): Promise<void> {
  const ctx = await requireTenantContext(req);
  const supabase = getSupabaseAdmin();

  const { data: file, error } = await supabase
    .from("files")
    .select(
      "id, tenant_id, name, latest_version_number, current_version_id, created_by_email, created_at, updated_at"
    )
    .eq("id", fileId)
    .eq("tenant_id", ctx.tenantId)
    .maybeSingle();

  if (error) {
    throw new HttpError(500, `Failed to load file: ${error.message}`);
  }
  if (!file) {
    throw new HttpError(404, "File not found in your tenant.");
  }

  const { data: versions } = await supabase
    .from("file_versions")
    .select(
      "id, version_number, original_filename, mime_type, size_bytes, sha256_hash, uploaded_by_email, created_at"
    )
    .eq("file_id", file.id)
    .eq("tenant_id", ctx.tenantId)
    .order("version_number", { ascending: false });

  sendJson(res, 200, {
    file,
    versions: versions || [],
  });
}

/**
 * GET /api/files/:id/versions
 */
export async function handleGetFileVersions(
  req: VercelRequest,
  res: VercelResponse,
  fileId: string
): Promise<void> {
  const ctx = await requireTenantContext(req);
  const supabase = getSupabaseAdmin();

  const { data: file } = await supabase
    .from("files")
    .select("id, name, current_version_id")
    .eq("id", fileId)
    .eq("tenant_id", ctx.tenantId)
    .maybeSingle();

  if (!file) {
    throw new HttpError(404, "File not found in your tenant.");
  }

  const { data: versions, error } = await supabase
    .from("file_versions")
    .select(
      "id, version_number, original_filename, mime_type, size_bytes, sha256_hash, uploaded_by_email, created_at"
    )
    .eq("file_id", file.id)
    .eq("tenant_id", ctx.tenantId)
    .order("version_number", { ascending: false });

  if (error) {
    throw new HttpError(500, `Failed to load versions: ${error.message}`);
  }

  sendJson(res, 200, {
    file_id: file.id,
    file_name: file.name,
    current_version_id: file.current_version_id,
    versions_kept_limit: CONFIG.versionsKept,
    versions: versions || [],
  });
}

/**
 * POST /api/files/:id/versions/:versionId/restore
 * Restores an older version by creating a new latest version pointing to its
 * existing deduplicated storage object (0 extra bytes).
 */
export async function handleRestoreVersion(
  req: VercelRequest,
  res: VercelResponse,
  fileId: string,
  versionId: string
): Promise<void> {
  const ctx = await requireTenantContext(req);
  const supabase = getSupabaseAdmin();

  const { data: file } = await supabase
    .from("files")
    .select("id, name, latest_version_number")
    .eq("id", fileId)
    .eq("tenant_id", ctx.tenantId)
    .maybeSingle();

  if (!file) {
    throw new HttpError(404, "File not found in your tenant.");
  }

  const { data: sourceVersion } = await supabase
    .from("file_versions")
    .select(
      "id, version_number, storage_object_id, original_filename, mime_type, size_bytes, sha256_hash"
    )
    .eq("id", versionId)
    .eq("file_id", file.id)
    .eq("tenant_id", ctx.tenantId)
    .maybeSingle();

  if (!sourceVersion) {
    throw new HttpError(404, "Version not found for this file.");
  }

  const nextVersion = Number(file.latest_version_number) + 1;

  const { data: restored, error: insErr } = await supabase
    .from("file_versions")
    .insert({
      file_id: file.id,
      tenant_id: ctx.tenantId,
      version_number: nextVersion,
      storage_object_id: sourceVersion.storage_object_id,
      original_filename: sourceVersion.original_filename,
      mime_type: sourceVersion.mime_type,
      size_bytes: sourceVersion.size_bytes,
      sha256_hash: sourceVersion.sha256_hash,
      uploaded_by: ctx.userId,
      uploaded_by_email: ctx.email,
    })
    .select("id, version_number, size_bytes, mime_type, created_at")
    .single();

  if (insErr || !restored) {
    throw new HttpError(
      500,
      `Failed to restore version: ${insErr?.message}`
    );
  }

  await supabase
    .from("files")
    .update({
      latest_version_number: nextVersion,
      current_version_id: restored.id,
      updated_at: new Date().toISOString(),
    })
    .eq("id", file.id)
    .eq("tenant_id", ctx.tenantId);

  await syncAndCleanupStorageObject(sourceVersion.storage_object_id);

  await pruneOldVersions({
    fileId: file.id,
    tenantId: ctx.tenantId,
    fileName: file.name,
    userId: ctx.userId,
    userEmail: ctx.email,
  });

  await logActivity({
    tenantId: ctx.tenantId,
    userId: ctx.userId,
    userEmail: ctx.email,
    action: "restore",
    fileId: file.id,
    fileName: file.name,
    details: {
      restored_from_version: sourceVersion.version_number,
      new_version: nextVersion,
    },
  });

  await recordUsageSnapshot(ctx.tenantId);
  const usage = await getTenantUsage(ctx.tenantId);

  sendJson(res, 200, {
    file_id: file.id,
    restored_from_version: sourceVersion.version_number,
    version: restored,
    usage,
  });
}

/**
 * GET /api/files/:id/download?versionId=...&preview=1
 * Streams file from private Supabase Storage after verifying tenant isolation.
 */
export async function handleDownloadFile(
  req: VercelRequest,
  res: VercelResponse,
  fileId: string
): Promise<void> {
  const ctx = await requireTenantContext(req);
  const supabase = getSupabaseAdmin();

  const { data: file } = await supabase
    .from("files")
    .select("id, name, current_version_id")
    .eq("id", fileId)
    .eq("tenant_id", ctx.tenantId)
    .maybeSingle();

  if (!file) {
    throw new HttpError(404, "File not found in your tenant.");
  }

  const versionId = getQueryParam(req, "versionId") || file.current_version_id;
  if (!versionId) {
    throw new HttpError(404, "No versions available for this file.");
  }

  const { data: version } = await supabase
    .from("file_versions")
    .select(
      `
      id,
      version_number,
      original_filename,
      mime_type,
      size_bytes,
      storage_objects (
        storage_path
      )
    `
    )
    .eq("id", versionId)
    .eq("file_id", file.id)
    .eq("tenant_id", ctx.tenantId)
    .maybeSingle();

  if (!version || !version.storage_objects) {
    throw new HttpError(404, "Requested file version not found.");
  }

  const storageObj = Array.isArray(version.storage_objects)
    ? version.storage_objects[0]
    : version.storage_objects;

  const { data: blob, error: dlErr } = await supabase.storage
    .from(CONFIG.storageBucket)
    .download(storageObj.storage_path);

  if (dlErr || !blob) {
    throw new HttpError(
      500,
      `Failed to retrieve file from cloud storage: ${dlErr?.message || "Missing object"}`
    );
  }

  const isPreview = getQueryParam(req, "preview") === "1";

  await logActivity({
    tenantId: ctx.tenantId,
    userId: ctx.userId,
    userEmail: ctx.email,
    action: "download",
    fileId: file.id,
    fileName: file.name,
    details: {
      version: version.version_number,
      preview: isPreview,
    },
  });

  setCorsHeaders(res);
  res.statusCode = 200;
  res.setHeader("Content-Type", version.mime_type || "application/octet-stream");
  res.setHeader(
    "Content-Disposition",
    contentDisposition(file.name, isPreview)
  );
  res.setHeader("Cache-Control", "no-store");
  await pipeline(Readable.from(blob.stream() as unknown as AsyncIterable<Uint8Array>), res);
}

/**
 * DELETE /api/files/:id
 * Deletes a file, all its versions, and frees unreferenced storage immediately.
 */
export async function handleDeleteFile(
  req: VercelRequest,
  res: VercelResponse,
  fileId: string
): Promise<void> {
  const ctx = await requireTenantContext(req);
  const supabase = getSupabaseAdmin();

  const { data: file } = await supabase
    .from("files")
    .select("id, name")
    .eq("id", fileId)
    .eq("tenant_id", ctx.tenantId)
    .maybeSingle();

  if (!file) {
    throw new HttpError(404, "File not found in your tenant.");
  }

  const { data: versions } = await supabase
    .from("file_versions")
    .select("storage_object_id")
    .eq("file_id", file.id)
    .eq("tenant_id", ctx.tenantId);

  const affectedObjects = new Set(
    (versions || []).map((v) => v.storage_object_id)
  );

  // Deleting the file cascades to file_versions and share_links
  const { error: delErr } = await supabase
    .from("files")
    .delete()
    .eq("id", file.id)
    .eq("tenant_id", ctx.tenantId);

  if (delErr) {
    throw new HttpError(500, `Failed to delete file: ${delErr.message}`);
  }

  let freedBytes = 0;
  for (const objId of affectedObjects) {
    const result = await syncAndCleanupStorageObject(objId);
    freedBytes += result.freedBytes;
  }

  await logActivity({
    tenantId: ctx.tenantId,
    userId: ctx.userId,
    userEmail: ctx.email,
    action: "delete",
    fileId: file.id,
    fileName: file.name,
    details: { freed_bytes: freedBytes },
  });

  await recordUsageSnapshot(ctx.tenantId);
  const usage = await getTenantUsage(ctx.tenantId);

  sendJson(res, 200, {
    deleted: true,
    file_id: file.id,
    freed_bytes: freedBytes,
    usage,
  });
}

/**
 * POST /api/files/:id/share
 * Creates a public expiring share link (10 minutes by default).
 */
export async function handleCreateShareLink(
  req: VercelRequest,
  res: VercelResponse,
  fileId: string
): Promise<void> {
  const ctx = await requireTenantContext(req);
  const supabase = getSupabaseAdmin();

  const { data: file } = await supabase
    .from("files")
    .select("id, name, current_version_id, latest_version_number")
    .eq("id", fileId)
    .eq("tenant_id", ctx.tenantId)
    .maybeSingle();

  if (!file || !file.current_version_id) {
    throw new HttpError(404, "File not found in your tenant.");
  }

  const token = generateShareToken();
  const expiresAt = new Date(Date.now() + CONFIG.shareExpiryMs).toISOString();

  const { data: link, error } = await supabase
    .from("share_links")
    .insert({
      tenant_id: ctx.tenantId,
      file_id: file.id,
      version_id: file.current_version_id,
      token,
      created_by: ctx.userId,
      created_by_email: ctx.email,
      expires_at: expiresAt,
    })
    .select("id, token, expires_at, created_at")
    .single();

  if (error || !link) {
    throw new HttpError(
      500,
      `Failed to create share link: ${error?.message}`
    );
  }

  await logActivity({
    tenantId: ctx.tenantId,
    userId: ctx.userId,
    userEmail: ctx.email,
    action: "share",
    fileId: file.id,
    fileName: file.name,
    details: {
      expires_at: link.expires_at,
      expiry_minutes: CONFIG.shareExpiryMinutes,
      version: file.latest_version_number,
    },
  });

  const protoHeader = req.headers["x-forwarded-proto"];
  const proto = Array.isArray(protoHeader)
    ? protoHeader[0]
    : protoHeader || "https";
  const hostHeader = req.headers["x-forwarded-host"] || req.headers.host;
  const host = Array.isArray(hostHeader) ? hostHeader[0] : hostHeader;
  const sharePath = `/s/${link.token}`;
  const shareUrl = host ? `${proto}://${host}${sharePath}` : sharePath;

  sendJson(res, 201, {
    id: link.id,
    token: link.token,
    share_path: sharePath,
    share_url: shareUrl,
    expires_at: link.expires_at,
    expiry_minutes: CONFIG.shareExpiryMinutes,
  });
}
