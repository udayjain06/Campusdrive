import type { VercelRequest, VercelResponse } from "../lib/http-types";
import { CONFIG } from "../lib/config";
import {
  getRequestPath,
  handleError,
  sendJson,
  setCorsHeaders,
} from "../lib/http";
import {
  handleCreateTenant,
  handleJoinTenant,
  handleMe,
  handlePublicConfig,
  handleRotateInvite,
} from "../lib/handlers/auth";
import {
  handleGetActivity,
  handleGetMembers,
  handleGetUsage,
} from "../lib/handlers/tenants";
import {
  handleCreateShareLink,
  handleDeleteFile,
  handleDownloadFile,
  handleGetFile,
  handleGetFileVersions,
  handleListFiles,
  handleRestoreVersion,
} from "../lib/handlers/files";
import { handleShareDownload } from "../lib/handlers/share";
import { handlePrepareUpload, handleCompleteUpload } from "../lib/handlers/uploads";
import { requireTenantContext } from "../lib/auth";
import { HttpError } from "../lib/http";

// Read small JSON requests directly. File bytes go to Supabase Storage.
export const config = {
  api: {
    bodyParser: false,
  },
};

export default async function handler(
  req: VercelRequest,
  res: VercelResponse
): Promise<void> {
  setCorsHeaders(res);
  if (req.method === "OPTIONS") {
    res.statusCode = 204;
    res.end();
    return;
  }

  try {
    const method = (req.method || "GET").toUpperCase();
    const path = getRequestPath(req);

    // Fallback health route if ever routed through index
    if ((path === "/health" || path === "/api/health") && method === "GET") {
      const sha = (process.env.VERCEL_GIT_COMMIT_SHA || "localdev").slice(0, 7);
      sendJson(res, 200, {
        roll_no: CONFIG.rollNo,
        problem: CONFIG.problem,
        commit: sha,
      });
      return;
    }

    // Public config for frontend Supabase Auth initialization
    if (path === "/api/auth/config" && method === "GET") {
      await handlePublicConfig(req, res);
      return;
    }

    // Auth & tenant onboarding routes
    if (path === "/api/me" && method === "GET") {
      await handleMe(req, res);
      return;
    }
    if (path === "/api/auth/signup-tenant" && method === "POST") {
      await handleCreateTenant(req, res);
      return;
    }
    if (path === "/api/auth/join-tenant" && method === "POST") {
      await handleJoinTenant(req, res);
      return;
    }

    // Public expiring share download: GET /s/:token
    const shareMatch = path.match(/^\/s\/([^/]+)$/);
    if (shareMatch && method === "GET") {
      await handleShareDownload(req, res, decodeURIComponent(shareMatch[1]));
      return;
    }

    // Tenant routes
    const usageMatch = path.match(/^\/api\/tenants\/([^/]+)\/usage$/);
    if (usageMatch && method === "GET") {
      await handleGetUsage(req, res, decodeURIComponent(usageMatch[1]));
      return;
    }
    const activityMatch = path.match(/^\/api\/tenants\/([^/]+)\/activity$/);
    if (activityMatch && method === "GET") {
      await handleGetActivity(req, res, decodeURIComponent(activityMatch[1]));
      return;
    }
    const membersMatch = path.match(/^\/api\/tenants\/([^/]+)\/members$/);
    if (membersMatch && method === "GET") {
      await handleGetMembers(req, res, decodeURIComponent(membersMatch[1]));
      return;
    }
    const inviteRotateMatch = path.match(
      /^\/api\/tenants\/([^/]+)\/invite\/rotate$/
    );
    if (inviteRotateMatch && method === "POST") {
      await handleRotateInvite(
        req,
        res,
        decodeURIComponent(inviteRotateMatch[1])
      );
      return;
    }

    // Files collection routes
    if (path === "/api/files" && method === "GET") {
      await handleListFiles(req, res);
      return;
    }
    if (path === "/api/files" && method === "POST") {
      await requireTenantContext(req);
      throw new HttpError(410, "This upload client is outdated. Reload CampusDrive to upload securely.");
    }
    if (path === "/api/uploads/prepare" && method === "POST") {
      await handlePrepareUpload(req, res);
      return;
    }
    if (path === "/api/uploads/complete" && method === "POST") {
      await handleCompleteUpload(req, res);
      return;
    }

    // Single file action routes
    const restoreMatch = path.match(
      /^\/api\/files\/([^/]+)\/versions\/([^/]+)\/restore$/
    );
    if (restoreMatch && method === "POST") {
      await handleRestoreVersion(
        req,
        res,
        decodeURIComponent(restoreMatch[1]),
        decodeURIComponent(restoreMatch[2])
      );
      return;
    }

    const versionsMatch = path.match(/^\/api\/files\/([^/]+)\/versions$/);
    if (versionsMatch && method === "GET") {
      await handleGetFileVersions(
        req,
        res,
        decodeURIComponent(versionsMatch[1])
      );
      return;
    }

    const downloadMatch = path.match(/^\/api\/files\/([^/]+)\/download$/);
    if (downloadMatch && method === "GET") {
      await handleDownloadFile(req, res, decodeURIComponent(downloadMatch[1]));
      return;
    }

    const shareCreateMatch = path.match(/^\/api\/files\/([^/]+)\/share$/);
    if (shareCreateMatch && method === "POST") {
      await handleCreateShareLink(
        req,
        res,
        decodeURIComponent(shareCreateMatch[1])
      );
      return;
    }

    const fileMatch = path.match(/^\/api\/files\/([^/]+)$/);
    if (fileMatch) {
      const id = decodeURIComponent(fileMatch[1]);
      if (method === "GET") {
        await handleGetFile(req, res, id);
        return;
      }
      if (method === "DELETE") {
        await handleDeleteFile(req, res, id);
        return;
      }
    }

    sendJson(res, 404, {
      error: `Route not found: ${method} ${path}`,
    });
  } catch (err) {
    handleError(res, err);
  }
}
