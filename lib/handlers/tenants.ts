import type { VercelRequest, VercelResponse } from "../http-types";
import { getSupabaseAdmin } from "../supabase";
import { requireTenantContext } from "../auth";
import { getQueryParam, HttpError, sendJson } from "../http";
import { getTenantUsage } from "../storage";

/**
 * GET /api/tenants/:id/usage
 * Strictly tenant-isolated quota & usage-over-time endpoint.
 */
export async function handleGetUsage(
  req: VercelRequest,
  res: VercelResponse,
  tenantId: string
): Promise<void> {
  const ctx = await requireTenantContext(req);

  if (ctx.tenantId !== tenantId) {
    throw new HttpError(
      403,
      "Tenant isolation enforced: you cannot view another tenant's usage."
    );
  }

  const usage = await getTenantUsage(ctx.tenantId);
  sendJson(res, 200, usage);
}

/**
 * GET /api/tenants/:id/activity
 */
export async function handleGetActivity(
  req: VercelRequest,
  res: VercelResponse,
  tenantId: string
): Promise<void> {
  const ctx = await requireTenantContext(req);

  if (ctx.tenantId !== tenantId) {
    throw new HttpError(
      403,
      "Tenant isolation enforced: you cannot view another tenant's activity log."
    );
  }

  const limitRaw = Number(getQueryParam(req, "limit") || "50");
  const limit = Number.isFinite(limitRaw)
    ? Math.min(200, Math.max(1, Math.floor(limitRaw)))
    : 50;

  const supabase = getSupabaseAdmin();
  const { data, error } = await supabase
    .from("activity_logs")
    .select("id, user_email, action, file_id, file_name, details, created_at")
    .eq("tenant_id", ctx.tenantId)
    .order("created_at", { ascending: false })
    .limit(limit);

  if (error) {
    throw new HttpError(500, `Failed to load activity log: ${error.message}`);
  }

  sendJson(res, 200, {
    tenant_id: ctx.tenantId,
    activity: data || [],
  });
}

/**
 * GET /api/tenants/:id/members
 */
export async function handleGetMembers(
  req: VercelRequest,
  res: VercelResponse,
  tenantId: string
): Promise<void> {
  const ctx = await requireTenantContext(req);

  if (ctx.tenantId !== tenantId) {
    throw new HttpError(
      403,
      "Tenant isolation enforced: you cannot view another tenant's members."
    );
  }

  const supabase = getSupabaseAdmin();
  const { data, error } = await supabase
    .from("tenant_members")
    .select("id, user_id, email, full_name, role, created_at")
    .eq("tenant_id", ctx.tenantId)
    .order("created_at", { ascending: true });

  if (error) {
    throw new HttpError(500, `Failed to load members: ${error.message}`);
  }

  sendJson(res, 200, {
    tenant_id: ctx.tenantId,
    members: data || [],
  });
}
