import type { VercelRequest, VercelResponse } from "../http-types";
import { Readable } from "stream";
import { pipeline } from "stream/promises";
import { CONFIG } from "../config";
import { getSupabaseAdmin } from "../supabase";
import { contentDisposition, HttpError, setCorsHeaders } from "../http";
import { logActivity } from "../storage";

/**
 * GET /s/:token
 * Public expiring share-link download endpoint.
 * - Valid & unexpired: streams file from private Supabase Storage.
 * - Expired: returns HTTP 410 Gone with a clear message.
 * - Unknown token: returns HTTP 404.
 */
export async function handleShareDownload(
  _req: VercelRequest,
  res: VercelResponse,
  token: string
): Promise<void> {
  if (!token || token.length < 10) {
    throw new HttpError(404, "Share link not found or invalid.");
  }

  const supabase = getSupabaseAdmin();

  const { data: link, error } = await supabase
    .from("share_links")
    .select(
      `
      id,
      tenant_id,
      file_id,
      version_id,
      expires_at,
      download_count,
      files ( name ),
      file_versions (
        version_number,
        mime_type,
        storage_objects (
          storage_path
        )
      )
    `
    )
    .eq("token", token)
    .maybeSingle();

  if (error) {
    throw new HttpError(500, `Failed to verify share link: ${error.message}`);
  }

  if (!link) {
    throw new HttpError(404, "Share link not found or the file was deleted.");
  }

  const expiresAtMs = new Date(link.expires_at).getTime();
  if (Date.now() > expiresAtMs) {
    throw new HttpError(
      410,
      `This share link has expired. Share links are valid for ${CONFIG.shareExpiryMinutes} minutes (expired at ${link.expires_at}).`
    );
  }

  const fileObj = Array.isArray(link.files) ? link.files[0] : link.files;
  const versionObj = Array.isArray(link.file_versions)
    ? link.file_versions[0]
    : link.file_versions;
  const storageObj = versionObj?.storage_objects
    ? Array.isArray(versionObj.storage_objects)
      ? versionObj.storage_objects[0]
      : versionObj.storage_objects
    : null;

  if (!fileObj || !versionObj || !storageObj) {
    throw new HttpError(410, "This shared file is no longer available.");
  }

  const { data: blob, error: dlErr } = await supabase.storage
    .from(CONFIG.storageBucket)
    .download(storageObj.storage_path);

  if (dlErr || !blob) {
    throw new HttpError(
      500,
      `Failed to retrieve shared file: ${dlErr?.message || "Missing object"}`
    );
  }

  await supabase
    .from("share_links")
    .update({ download_count: Number(link.download_count || 0) + 1 })
    .eq("id", link.id);

  await logActivity({
    tenantId: link.tenant_id,
    userId: null,
    userEmail: "public-share-link",
    action: "download",
    fileId: link.file_id,
    fileName: fileObj.name,
    details: {
      via: "share_link",
      version: versionObj.version_number,
    },
  });

  setCorsHeaders(res);
  res.statusCode = 200;
  res.setHeader(
    "Content-Type",
    versionObj.mime_type || "application/octet-stream"
  );
  res.setHeader("Content-Disposition", contentDisposition(fileObj.name));
  res.setHeader("Cache-Control", "no-store");
  await pipeline(Readable.from(blob.stream() as unknown as AsyncIterable<Uint8Array>), res);
}
