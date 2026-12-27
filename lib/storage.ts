import crypto from "crypto";
import { CONFIG } from "./config";
import { getSupabaseAdmin } from "./supabase";
import { HttpError } from "./http";
import type { ActivityAction, TenantUsage } from "./types";

export function computeSha256(buffer: Buffer): string {
  return crypto.createHash("sha256").update(buffer).digest("hex");
}

export function generateInviteCode(): string {
  const raw = crypto.randomBytes(12).toString("hex").toUpperCase();
  return `CD-${raw.match(/.{4}/g)!.join("-")}`;
}

export function generateShareToken(): string {
  return crypto.randomBytes(24).toString("base64url");
}

/**
 * Computes exact storage quota metrics for a tenant.
 * Deduplicated bytes = sum of size_bytes over unique storage_objects with ref_count > 0.
 * Logical bytes = sum of size_bytes over all stored file_versions.
 */
export async function getTenantUsage(tenantId: string): Promise<TenantUsage> {
  const supabase = getSupabaseAdmin();

  const [tenantRes, objectsRes, versionsRes, filesRes, snapshotsRes] =
    await Promise.all([
      supabase.from("tenants").select("id, name").eq("id", tenantId).single(),
      supabase
        .from("storage_objects")
        .select("size_bytes, ref_count")
        .eq("tenant_id", tenantId)
        .gt("ref_count", 0),
      supabase
        .from("file_versions")
        .select("size_bytes")
        .eq("tenant_id", tenantId),
      supabase
        .from("files")
        .select("id", { count: "exact", head: true })
        .eq("tenant_id", tenantId),
      supabase
        .from("usage_snapshots")
        .select("recorded_at, used_bytes, file_count")
        .eq("tenant_id", tenantId)
        .order("recorded_at", { ascending: true })
        .limit(100),
    ]);

  if (tenantRes.error || !tenantRes.data) {
    throw new HttpError(404, "Tenant not found.");
  }
  if (objectsRes.error) {
    throw new HttpError(500, `Failed to load storage usage: ${objectsRes.error.message}`);
  }
  if (versionsRes.error) {
    throw new HttpError(500, `Failed to load version usage: ${versionsRes.error.message}`);
  }
  if (filesRes.error || snapshotsRes.error) {
    throw new HttpError(503, "Unable to load workspace usage. Please retry.");
  }

  const usedBytes = (objectsRes.data || []).reduce(
    (sum, row) => sum + Number(row.size_bytes || 0),
    0
  );
  const logicalBytes = (versionsRes.data || []).reduce(
    (sum, row) => sum + Number(row.size_bytes || 0),
    0
  );
  const quotaBytes = CONFIG.quotaBytes;
  const remainingBytes = Math.max(0, quotaBytes - usedBytes);
  const percentUsed =
    quotaBytes > 0 ? Math.min(100, Number(((usedBytes / quotaBytes) * 100).toFixed(2))) : 0;

  return {
    tenant_id: tenantRes.data.id,
    tenant_name: tenantRes.data.name,
    used_bytes: usedBytes,
    quota_bytes: quotaBytes,
    remaining_bytes: remainingBytes,
    percent_used: percentUsed,
    logical_bytes: logicalBytes,
    saved_bytes: Math.max(0, logicalBytes - usedBytes),
    file_count: filesRes.count ?? 0,
    version_count: (versionsRes.data || []).length,
    unique_object_count: (objectsRes.data || []).length,
    history: (snapshotsRes.data || []).map((s) => ({
      recorded_at: s.recorded_at,
      used_bytes: Number(s.used_bytes),
      file_count: Number(s.file_count),
    })),
  };
}

export async function recordUsageSnapshot(tenantId: string): Promise<void> {
  const supabase = getSupabaseAdmin();
  try {
    const usage = await getTenantUsage(tenantId);
    const { error } = await supabase.from("usage_snapshots").insert({
      tenant_id: tenantId,
      used_bytes: usage.used_bytes,
      file_count: usage.file_count,
    });
    if (error) console.warn("[CampusDrive] Failed to record usage snapshot.");
  } catch (err) {
    console.warn("[CampusDrive] Failed to record usage snapshot:", err);
  }
}

export async function logActivity(params: {
  tenantId: string;
  userId?: string | null;
  userEmail?: string;
  action: ActivityAction;
  fileId?: string | null;
  fileName?: string | null;
  details?: Record<string, unknown>;
}): Promise<void> {
  const supabase = getSupabaseAdmin();
  const { error } = await supabase.from("activity_logs").insert({
    tenant_id: params.tenantId,
    user_id: params.userId ?? null,
    user_email: params.userEmail ?? "",
    action: params.action,
    file_id: params.fileId ?? null,
    file_name: params.fileName ?? null,
    details: params.details ?? {},
  });
  if (error) {
    console.warn("[CampusDrive] Failed to log activity:", error.message);
  }
}

/**
 * Recomputes ref_count for a storage_object and deletes the underlying
 * object from Supabase Storage + DB if zero versions reference it.
 */
export async function syncAndCleanupStorageObject(
  storageObjectId: string
): Promise<{ deleted: boolean; freedBytes: number }> {
  const supabase = getSupabaseAdmin();

  const { count, error: countError } = await supabase
    .from("file_versions")
    .select("id", { count: "exact", head: true })
    .eq("storage_object_id", storageObjectId);

  if (countError) {
    throw new HttpError(
      500,
      `Failed to count references for storage object: ${countError.message}`
    );
  }

  const refCount = count ?? 0;

  if (refCount > 0) {
    await supabase
      .from("storage_objects")
      .update({ ref_count: refCount })
      .eq("id", storageObjectId);
    return { deleted: false, freedBytes: 0 };
  }

  const { data: obj } = await supabase
    .from("storage_objects")
    .select("id, storage_path, size_bytes")
    .eq("id", storageObjectId)
    .maybeSingle();

  if (!obj) {
    return { deleted: false, freedBytes: 0 };
  }

  // Delete metadata first. The foreign key prevents deletion if another request
  // attached a version concurrently. New uploads use unique storage paths.
  const { data: deleted, error: deleteError } = await supabase.from("storage_objects")
    .delete().eq("id", storageObjectId).select("id").maybeSingle();
  if (deleteError || !deleted) return { deleted: false, freedBytes: 0 };

  // Remove the now-unreferenced private object.
  const { error: removeErr } = await supabase.storage
    .from(CONFIG.storageBucket)
    .remove([obj.storage_path]);

  if (removeErr) {
    console.warn(
      "[CampusDrive] Storage remove warning:",
      obj.storage_path,
      removeErr.message
    );
  }

  return { deleted: true, freedBytes: Number(obj.size_bytes || 0) };
}

/**
 * Keeps only the latest CONFIG.versionsKept (3) versions for a file.
 * Older versions are deleted from DB and their unreferenced storage objects
 * are removed from Supabase Storage immediately.
 */
export async function pruneOldVersions(params: {
  fileId: string;
  tenantId: string;
  fileName: string;
  userId: string;
  userEmail: string;
}): Promise<number> {
  const supabase = getSupabaseAdmin();

  const { data: versions, error } = await supabase
    .from("file_versions")
    .select("id, version_number, storage_object_id, size_bytes")
    .eq("file_id", params.fileId)
    .eq("tenant_id", params.tenantId)
    .order("version_number", { ascending: false });

  if (error || !versions) return 0;

  const toDelete = versions.slice(CONFIG.versionsKept);
  if (toDelete.length === 0) return 0;

  const affectedObjects = new Set<string>();
  const deleteIds = toDelete.map((v) => {
    affectedObjects.add(v.storage_object_id);
    return v.id;
  });

  const { error: delErr } = await supabase
    .from("file_versions")
    .delete()
    .in("id", deleteIds);

  if (delErr) {
    console.warn("[CampusDrive] Failed to prune old versions:", delErr.message);
    return 0;
  }

  for (const objId of affectedObjects) {
    await syncAndCleanupStorageObject(objId);
  }

  await logActivity({
    tenantId: params.tenantId,
    userId: params.userId,
    userEmail: params.userEmail,
    action: "version_pruned",
    fileId: params.fileId,
    fileName: params.fileName,
    details: {
      pruned_versions: toDelete.map((v) => v.version_number),
      kept_limit: CONFIG.versionsKept,
    },
  });

  return toDelete.length;
}
