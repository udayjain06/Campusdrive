import type { VercelRequest, VercelResponse } from "@vercel/node";
import { CONFIG, isAllowedFileType } from "../config";
import { getSupabaseAdmin } from "../supabase";
import { requireTenantContext } from "../auth";
import {
  formatBytes,
  getQueryParam,
  HttpError,
  parseMultipartUpload,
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

/**
 * POST /api/files
 * Uploads a file to Supabase private Storage with:
 * - Allowed type validation (PDF, PNG, JPG, DOCX)
 * - Per-tenant SHA-256 deduplication
 * - Strict 15 MB quota enforcement with exact byte numbers
 * - Automatic versioning (keep latest 3; prune older versions & orphaned blobs)
 */
export async function handleUploadFile(
  req: VercelRequest,
  res: VercelResponse
): Promise<void> {
  const ctx = await requireTenantContext(req);
  const upload = await parseMultipartUpload(req);

  const safeName = sanitizeFilename(upload.fields.name || upload.filename);
  const typeCheck = isAllowedFileType(safeName, upload.mimeType);

  if (!typeCheck.allowed) {
    throw new HttpError(
      400,
      `File type not allowed for "${safeName}". Allowed types: ${CONFIG.allowedTypesLabel}.`,
      {
        filename: safeName,
        allowed_types: CONFIG.allowedExtensions,
      }
    );
  }

  const sizeBytes = upload.buffer.length;
  if (sizeBytes === 0) {
    throw new HttpError(400, "Cannot upload an empty file (0 bytes).");
  }

  const sha256 = computeSha256(upload.buffer);
  const supabase = getSupabaseAdmin();

  // Check if identical content already exists in THIS tenant (deduplication)
  const { data: existingObj } = await supabase
    .from("storage_objects")
    .select("id, storage_path, size_bytes, ref_count")
    .eq("tenant_id", ctx.tenantId)
    .eq("sha256_hash", sha256)
    .maybeSingle();

  const deduplicated = Boolean(existingObj);
  const additionalBytes = deduplicated ? 0 : sizeBytes;

  // Enforce 15 MB quota with exact numbers
  const usageBefore = await getTenantUsage(ctx.tenantId);
  const projectedBytes = usageBefore.used_bytes + additionalBytes;

  if (projectedBytes > CONFIG.quotaBytes) {
    const overBy = projectedBytes - CONFIG.quotaBytes;
    throw new HttpError(
      413,
      `Quota exceeded! Used: ${usageBefore.used_bytes} bytes (${formatBytes(usageBefore.used_bytes)}), ` +
        `Remaining: ${usageBefore.remaining_bytes} bytes (${formatBytes(usageBefore.remaining_bytes)}), ` +
        `Upload size: ${sizeBytes} bytes (${formatBytes(sizeBytes)}), ` +
        `Quota limit: ${CONFIG.quotaBytes} bytes (${formatBytes(CONFIG.quotaBytes)}). ` +
        `Exceeds quota by ${overBy} bytes (${formatBytes(overBy)}).`,
      {
        used_bytes: usageBefore.used_bytes,
        remaining_bytes: usageBefore.remaining_bytes,
        upload_bytes: sizeBytes,
        quota_bytes: CONFIG.quotaBytes,
        exceeds_by_bytes: overBy,
      }
    );
  }

  let storageObjectId: string;
  let storagePath: string;

  if (existingObj) {
    storageObjectId = existingObj.id;
    storagePath = existingObj.storage_path;
  } else {
    storagePath = `${ctx.tenantId}/${sha256}.${typeCheck.ext}`;

    // Upload binary directly to private Supabase Storage bucket
    const { error: storageErr } = await supabase.storage
      .from(CONFIG.storageBucket)
      .upload(storagePath, upload.buffer, {
        contentType: typeCheck.canonicalMime,
        upsert: true,
      });

    if (storageErr) {
      throw new HttpError(
        500,
        `Failed to upload file to cloud object storage: ${storageErr.message}`
      );
    }

    const { data: insertedObj, error: objErr } = await supabase
      .from("storage_objects")
      .insert({
        tenant_id: ctx.tenantId,
        sha256_hash: sha256,
        storage_path: storagePath,
        size_bytes: sizeBytes,
        mime_type: typeCheck.canonicalMime,
        ref_count: 1,
      })
      .select("id")
      .single();

    if (objErr || !insertedObj) {
      throw new HttpError(
        500,
        `Failed to record storage object metadata: ${objErr?.message}`
      );
    }
    storageObjectId = insertedObj.id;
  }

  // Upsert logical file entry (same name in same tenant -> new version)
  const { data: existingFile } = await supabase
    .from("files")
    .select("id, latest_version_number")
    .eq("tenant_id", ctx.tenantId)
    .eq("name", safeName)
    .maybeSingle();

  let fileId: string;
  let nextVersion: number;

  if (existingFile) {
    fileId = existingFile.id;
    nextVersion = Number(existingFile.latest_version_number) + 1;
  } else {
    nextVersion = 1;
    const { data: newFile, error: fileErr } = await supabase
      .from("files")
      .insert({
        tenant_id: ctx.tenantId,
        name: safeName,
        latest_version_number: 0,
        created_by: ctx.userId,
        created_by_email: ctx.email,
      })
      .select("id")
      .single();

    if (fileErr || !newFile) {
      throw new HttpError(
        500,
        `Failed to create file record: ${fileErr?.message}`
      );
    }
    fileId = newFile.id;
  }

  const { data: newVersion, error: verErr } = await supabase
    .from("file_versions")
    .insert({
      file_id: fileId,
      tenant_id: ctx.tenantId,
      version_number: nextVersion,
      storage_object_id: storageObjectId,
      original_filename: safeName,
      mime_type: typeCheck.canonicalMime,
      size_bytes: sizeBytes,
      sha256_hash: sha256,
      uploaded_by: ctx.userId,
      uploaded_by_email: ctx.email,
    })
    .select(
      "id, version_number, mime_type, size_bytes, sha256_hash, uploaded_by_email, created_at"
    )
    .single();

  if (verErr || !newVersion) {
    throw new HttpError(
      500,
      `Failed to create file version: ${verErr?.message}`
    );
  }

  // Update file pointer
  await supabase
    .from("files")
    .update({
      latest_version_number: nextVersion,
      current_version_id: newVersion.id,
      updated_at: new Date().toISOString(),
    })
    .eq("id", fileId)
    .eq("tenant_id", ctx.tenantId);

  // Sync ref_count if deduplicated
  await syncAndCleanupStorageObject(storageObjectId);

  // Enforce version retention (keep latest 3)
  const prunedCount = await pruneOldVersions({
    fileId,
    tenantId: ctx.tenantId,
    fileName: safeName,
    userId: ctx.userId,
    userEmail: ctx.email,
  });

  await logActivity({
    tenantId: ctx.tenantId,
    userId: ctx.userId,
    userEmail: ctx.email,
    action: "upload",
    fileId,
    fileName: safeName,
    details: {
      version: nextVersion,
      size_bytes: sizeBytes,
      deduplicated,
      pruned_old_versions: prunedCount,
    },
  });

  await recordUsageSnapshot(ctx.tenantId);
  const usageAfter = await getTenantUsage(ctx.tenantId);

  sendJson(res, 201, {
    file: {
      id: fileId,
      name: safeName,
      version_number: nextVersion,
      current_version_id: newVersion.id,
      size_bytes: sizeBytes,
      mime_type: typeCheck.canonicalMime,
      sha256_hash: sha256,
      deduplicated,
      pruned_old_versions: prunedCount,
      created_at: newVersion.created_at,
    },
    usage: usageAfter,
  });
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

  const buffer = Buffer.from(await blob.arrayBuffer());
  const disposition = isPreview ? "inline" : "attachment";
  const safeHeaderName = file.name.replace(/"/g, "");

  setCorsHeaders(res);
  res.statusCode = 200;
  res.setHeader("Content-Type", version.mime_type || "application/octet-stream");
  res.setHeader(
    "Content-Disposition",
    `${disposition}; filename="${safeHeaderName}"`
  );
  res.setHeader("Content-Length", String(buffer.length));
  res.setHeader("Cache-Control", "no-store");
  res.end(buffer);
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
