import type { VercelRequest, VercelResponse } from "../http-types";
import { randomBytes } from "crypto";
import { CONFIG } from "../config";
import { getPublicSupabaseConfig, getSupabaseAdmin, getSupabaseForToken } from "../supabase";
import { loadMembership, requireUser, requireTenantContext } from "../auth";
import { HttpError, readJsonBody, sendJson, slugify } from "../http";
import { generateInviteCode, getTenantUsage, logActivity, recordUsageSnapshot } from "../storage";

export async function handlePublicConfig(_req: VercelRequest, res: VercelResponse) {
  const pub = getPublicSupabaseConfig();
  sendJson(res, 200, {
    ...pub,
    parameters: {
      quotaBytes: CONFIG.quotaBytes, maxUploadBytes: CONFIG.maxUploadBytes, shareExpiryMinutes: CONFIG.shareExpiryMinutes,
      versionsKept: CONFIG.versionsKept, allowedExtensions: CONFIG.allowedExtensions,
      allowedTypesLabel: CONFIG.allowedTypesLabel,
    },
  });
}

export async function handleMe(req: VercelRequest, res: VercelResponse) {
  const user = await requireUser(req);
  const membership = await loadMembership(user);
  const identity = { id: user.userId, email: user.email, full_name: user.fullName };
  if (!membership) {
    sendJson(res, 200, { user: identity, tenant: null, role: null, usage: null });
    return;
  }
  const usage = await getTenantUsage(membership.tenant.id);
  sendJson(res, 200, {
    user: identity,
    tenant: { ...membership.tenant, ...(membership.inviteCode ? { invite_code: membership.inviteCode } : {}) },
    role: membership.role, usage,
  });
}

function onboardingError(code?: string, message?: string): never {
  if (message?.includes("membership_exists")) throw new HttpError(409, "Your account already belongs to a workspace.");
  if (code === "P0002") throw new HttpError(404, "Invalid invite code. Check the code with your workspace owner.");
  if (code === "22023") throw new HttpError(400, "Your account or workspace details are invalid.");
  throw new HttpError(503, "Workspace setup is temporarily unavailable. Please retry.");
}

export async function handleCreateTenant(req: VercelRequest, res: VercelResponse) {
  const user = await requireUser(req);
  const body = await readJsonBody<{ tenantName?: unknown }>(req);
  const name = typeof body.tenantName === "string" ? body.tenantName.trim() : "";
  if (name.length < 2 || name.length > 80) throw new HttpError(400, "Workspace name must be between 2 and 80 characters.");
  const client = getSupabaseForToken(user.token);
  let id: string | null = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    const { data, error } = await client.rpc("campusdrive_create_tenant", {
      p_name: name, p_slug: `${slugify(name)}-${randomBytes(6).toString("hex")}`, p_invite_code: generateInviteCode(),
    });
    if (!error) { id = data as string; break; }
    if (error.code !== "23505") onboardingError(error.code, error.message);
  }
  if (!id) throw new HttpError(503, "Could not generate a workspace identifier. Please retry.");
  await logActivity({ tenantId: id, userId: user.userId, userEmail: user.email,
    action: "tenant_created", details: { tenant_name: name } });
  await recordUsageSnapshot(id);
  sendJson(res, 201, { tenant_id: id, role: "owner" });
}

export async function handleJoinTenant(req: VercelRequest, res: VercelResponse) {
  const user = await requireUser(req);
  const body = await readJsonBody<{ inviteCode?: unknown }>(req);
  const code = typeof body.inviteCode === "string" ? body.inviteCode.trim().toUpperCase() : "";
  if (!code || code.length > 100) throw new HttpError(400, "A valid invite code is required.");
  const { data: id, error } = await getSupabaseForToken(user.token)
    .rpc("campusdrive_join_tenant", { p_invite_code: code });
  if (error) onboardingError(error.code, error.message);
  await logActivity({ tenantId: id as string, userId: user.userId, userEmail: user.email, action: "member_joined" });
  sendJson(res, 200, { tenant_id: id, role: "member" });
}

export async function handleRotateInvite(req: VercelRequest, res: VercelResponse, tenantId: string) {
  const ctx = await requireTenantContext(req);
  if (ctx.tenantId !== tenantId || ctx.role !== "owner") throw new HttpError(403, "Only the workspace owner can rotate its invite code.");
  const code = generateInviteCode();
  const { error } = await getSupabaseAdmin().from("tenants").update({ invite_code: code }).eq("id", ctx.tenantId);
  if (error) throw new HttpError(503, "Unable to rotate the invite code. Please retry.");
  await logActivity({ tenantId: ctx.tenantId, userId: ctx.userId, userEmail: ctx.email, action: "invite_rotated" });
  sendJson(res, 200, { invite_code: code });
}
