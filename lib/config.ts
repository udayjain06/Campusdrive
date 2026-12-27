/**
 * CampusDrive - Single System Configuration File
 * All hackathon system parameters live here so they are easy to find and change.
 */

// Decimal megabytes, as stated in the problem. The database migration uses the same limit.
export const MAX_UPLOAD_BYTES = 15_000_000;

export const CONFIG = {
  /** Roll number & problem metadata for GET /health */
  rollNo: "2500320101255",
  problem: 3,

  /** Storage quota per tenant: 15 MB (15,000,000 bytes) */
  quotaBytes: MAX_UPLOAD_BYTES,
  maxUploadBytes: MAX_UPLOAD_BYTES,

  /** Expiring share-link lifetime: 10 minutes */
  shareExpiryMinutes: 10,
  shareExpiryMs: 10 * 60 * 1000,

  /** Maximum number of file versions retained per file (older versions auto-deleted) */
  versionsKept: 3,

  /** Allowed file extensions and corresponding MIME types */
  allowedExtensions: [".pdf", ".png", ".jpg", ".jpeg", ".docx"] as const,
  allowedMimeTypes: {
    pdf: ["application/pdf"],
    png: ["image/png"],
    jpg: ["image/jpeg", "image/pjpeg"],
    jpeg: ["image/jpeg", "image/pjpeg"],
    docx: [
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      "application/octet-stream",
    ],
  } as Record<string, string[]>,

  /** Human-readable list of allowed types for error messages and UI */
  allowedTypesLabel: "PDF, PNG, JPG, and DOCX",

  /** Private Supabase Storage bucket name */
  storageBucket: process.env.SUPABASE_STORAGE_BUCKET || "campusdrive-files",
} as const;

export function getCanonicalMimeType(ext: string, providedMime?: string): string {
  const cleanExt = ext.replace(/^\./, "").toLowerCase();
  if (cleanExt === "pdf") return "application/pdf";
  if (cleanExt === "png") return "image/png";
  if (cleanExt === "jpg" || cleanExt === "jpeg") return "image/jpeg";
  if (cleanExt === "docx") {
    return "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
  }
  return providedMime || "application/octet-stream";
}

export function isAllowedFileType(filename: string, mimeType?: string): {
  allowed: boolean;
  ext: string;
  canonicalMime: string;
} {
  const dotIdx = filename.lastIndexOf(".");
  if (dotIdx < 0) {
    return { allowed: false, ext: "", canonicalMime: "" };
  }
  const ext = filename.slice(dotIdx + 1).toLowerCase();
  const normalizedExt = ext === "jpeg" ? "jpg" : ext;
  const allowedMimes = CONFIG.allowedMimeTypes[ext];
  if (!allowedMimes) {
    return { allowed: false, ext: normalizedExt, canonicalMime: "" };
  }

  // Validate MIME when client provides a non-generic value
  const cleanMime = (mimeType || "").split(";")[0].trim().toLowerCase();
  if (cleanMime && cleanMime !== "application/octet-stream") {
    if (!allowedMimes.includes(cleanMime)) {
      return { allowed: false, ext: normalizedExt, canonicalMime: "" };
    }
  }

  return {
    allowed: true,
    ext: normalizedExt,
    canonicalMime: getCanonicalMimeType(ext, cleanMime),
  };
}
