import type { VercelRequest, VercelResponse } from "./http-types";
import Busboy from "busboy";
import { CONFIG } from "./config";

export class HttpError extends Error {
  status: number;
  details?: Record<string, unknown>;

  constructor(
    status: number,
    message: string,
    details?: Record<string, unknown>
  ) {
    super(message);
    this.status = status;
    this.details = details;
  }
}

export function setCorsHeaders(res: VercelResponse): void {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader(
    "Access-Control-Allow-Methods",
    "GET, POST, PUT, PATCH, DELETE, OPTIONS"
  );
  res.setHeader(
    "Access-Control-Allow-Headers",
    "Content-Type, Authorization, X-Requested-With"
  );
}

export function sendJson(
  res: VercelResponse,
  status: number,
  payload: unknown
): void {
  setCorsHeaders(res);
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.end(JSON.stringify(payload));
}

export function handleError(res: VercelResponse, err: unknown): void {
  if (res.headersSent) { res.destroy(); return; }
  if (err instanceof HttpError) {
    sendJson(res, err.status, {
      error: err.message,
      ...(err.details ? { details: err.details } : {}),
    });
    return;
  }

  console.error("[CampusDrive Error]", err instanceof Error ? err.name : "UnknownError");
  sendJson(res, 500, { error: "An unexpected error occurred. Please retry." });
}

export function getRequestPath(req: VercelRequest): string {
  // Vercel rewrite passes the original path in __path
  const queryPath = req.query?.__path;
  if (typeof queryPath === "string" && queryPath.startsWith("/")) {
    return queryPath.replace(/\/+$/, "") || "/";
  }
  if (Array.isArray(queryPath) && queryPath[0]?.startsWith("/")) {
    return queryPath[0].replace(/\/+$/, "") || "/";
  }

  const rawUrl = req.url || "/";
  const parsed = new URL(rawUrl, "http://localhost");
  const fromQuery = parsed.searchParams.get("__path");
  if (fromQuery && fromQuery.startsWith("/")) {
    return fromQuery.replace(/\/+$/, "") || "/";
  }

  return parsed.pathname.replace(/\/+$/, "") || "/";
}

export function getQueryParam(
  req: VercelRequest,
  key: string
): string | undefined {
  const val = req.query?.[key];
  if (typeof val === "string") return val;
  if (Array.isArray(val)) return val[0];
  const parsed = new URL(req.url || "/", "http://localhost");
  return parsed.searchParams.get(key) ?? undefined;
}

export async function readJsonBody<T = Record<string, unknown>>(
  req: VercelRequest
): Promise<T> {
  if (req.body && typeof req.body === "object" && !Buffer.isBuffer(req.body)) {
    return req.body as T;
  }
  if (typeof req.body === "string") {
    try {
      return JSON.parse(req.body) as T;
    } catch {
      throw new HttpError(400, "Invalid JSON request body.");
    }
  }

  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    chunks.push(buffer);
    if (chunks.reduce((sum, part) => sum + part.length, 0) > 65536) {
      throw new HttpError(413, "JSON request is too large.");
    }
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return {} as T;
  try {
    return JSON.parse(raw) as T;
  } catch {
    throw new HttpError(400, "Invalid JSON request body.");
  }
}

export function contentDisposition(name: string, inline = false): string {
  const safe = name.replace(/[^\x20-\x7e]|["\\]/g, "_") || "file";
  return `${inline ? "inline" : "attachment"}; filename="${safe}"; filename*=UTF-8''${encodeURIComponent(name).replace(/'/g, "%27")}`;
}

export interface ParsedFileUpload {
  filename: string;
  mimeType: string;
  buffer: Buffer;
  fields: Record<string, string>;
}

/**
 * Parses multipart/form-data strictly in memory (zero local disk writes).
 */
export function parseMultipartUpload(
  req: VercelRequest
): Promise<ParsedFileUpload> {
  return new Promise((resolve, reject) => {
    const contentType = req.headers["content-type"] || "";
    if (!contentType.toLowerCase().includes("multipart/form-data")) {
      reject(
        new HttpError(400, "Upload must use multipart/form-data encoding.")
      );
      return;
    }

    // Allow slightly more than quotaBytes so we can reject with exact numbers
    // while still bounding memory usage per serverless invocation.
    const hardLimitBytes = CONFIG.quotaBytes + 5 * 1024 * 1024;
    const busboy = Busboy({
      headers: req.headers,
      limits: {
        files: 1,
        fileSize: hardLimitBytes,
      },
    });

    const fields: Record<string, string> = {};
    let fileFound = false;
    let fileTooLarge = false;
    let filename = "";
    let mimeType = "application/octet-stream";
    const chunks: Buffer[] = [];

    busboy.on("field", (name: string, value: string) => {
      fields[name] = value;
    });

    busboy.on(
      "file",
      (
        _fieldname: string,
        fileStream: NodeJS.ReadableStream,
        info: { filename: string; mimeType: string }
      ) => {
        fileFound = true;
        filename = info.filename || "untitled";
        mimeType = info.mimeType || "application/octet-stream";

        fileStream.on("data", (data: Buffer) => {
          chunks.push(data);
        });

        fileStream.on("limit", () => {
          fileTooLarge = true;
        });
      }
    );

    busboy.on("error", (err: unknown) => {
      reject(
        new HttpError(
          400,
          err instanceof Error
            ? `Failed to parse upload: ${err.message}`
            : "Failed to parse upload."
        )
      );
    });

    busboy.on("finish", () => {
      if (!fileFound) {
        reject(new HttpError(400, "No file field found in upload request."));
        return;
      }
      if (fileTooLarge) {
        reject(
          new HttpError(
            413,
            `File exceeds the maximum upload limit for a single tenant (${formatBytes(CONFIG.quotaBytes)}).`
          )
        );
        return;
      }
      resolve({
        filename,
        mimeType,
        buffer: Buffer.concat(chunks),
        fields,
      });
    });

    req.pipe(busboy);
  });
}

export function sanitizeFilename(raw: string): string {
  // Strip directory paths and unsafe characters while keeping extension readable
  const base = raw.split(/[\\/]/).pop() || "file";
  const cleaned = base
    .replace(/[\x00-\x1f\x7f<>:"|?*]/g, "_")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned || "file";
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(2)} KB`;
  const mb = kb / 1024;
  return `${mb.toFixed(2)} MB`;
}

export function slugify(input: string): string {
  return input
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40) || "tenant";
}
