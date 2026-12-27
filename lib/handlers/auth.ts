import type { VercelRequest, VercelResponse } from "@vercel/node";
import { CONFIG } from "../config";
import { getPublicSupabaseConfig, getSupabaseAdmin } from "../supabase";
import { requireUser, requireTenantContext } from "../auth";
import { HttpError, readJsonBody, sendJson, slugify } from "../http";
import {
  generateInviteCode,
  getTenantUsage,
  logActivity,
  recordUsageSnapshot,
} from "../storage";

export async function handlePublicConfig(
  _req: VercelRequest,
  res: VercelResponse
): Promise<void> {
  const pub = getPublicSupabaseConfig();
  sendJson(res, 200, {
    configured: pub.configured,
    supabaseUrl: pub.supabaseUrl,
    supabaseAnonKey: pub.supabaseAnonKey,
    parameters: {
      quotaBytes: CONFIG.quotaBytes,
      shareExpiryMinutes: CONFIG.shareExpiryMinutes,
      versionsKept: CONFIG.versionsKept,
      allowedExtensions: CONFIG.allowedExtensions,
      allowedTypesLabel: CONFIG.allowedTypesLabel,
    },
  });
}

export async function handleMe(
  req: VercelRequest,
  res: VercelResponse
): Promise<void> {
  const user = await requireUser(req);
  const supabase = getSupabaseAdmin();

  const { data: membership, error } = await supabase
    .from("tenant_members")
    .select(
      `
      role,
      tenant_id,
      tenants (
        id,
        name,
        slug,
        invite_code,
        created_at
      )
    `
    )
    .eq("user_id", user.userId)
    .order("created_at", { ascending: true })
    .limit(1)
    .maybeSingle();

  if (error) {
    throw new HttpError(500, `Failed to load membership: ${error.message}`);
  }

  if (!membership || !membership.tenants) {
    sendJson(res, 200, {
      user: {
        id: user.userId,
        email: user.email,
        full_name: user.fullName,
      },
      tenant: null,
      role: null,
      usage: null,
    });
    return;
  }

  const tenant = Array.isArray(membership.tenants)
    ? membership.tenants[0]
    : membership.tenants;
  const usage = await getTenantUsage(tenant.id);

  sendJson(res, 200, {
    user: {
      id: user.userId,
      email: user.email,
      full_name: user.fullName,
    },
    tenant: {
      id: tenant.id,
      name: tenant.name,
      slug: tenant.slug,
      created_at: tenant.created_at,
      ...(membership.role === "owner" ? { invite_code: tenant.invite_code } : {}),
    },
    role: membership.role,
    usage,
  });
}

/**
 * POST /api/auth/signup-tenant
 * Authenticated user creates a new tenant and becomes its owner.
 */
export async function handleCreateTenant(
  req: VercelRequest,
  res: VercelResponse
): Promise<void> {
  const user = await requireUser(req);
  const body = await readJsonBody<{ tenantName?: string; fullName?: string }>(req);

  const tenantName = (body.tenantName || "").trim();
  if (tenantName.length < 2 || tenantName.length > 80) {
    throw new HttpError(
      400,
      "Tenant name must be between 2 and 80 characters."
    );
  }

  const supabase = getSupabaseAdmin();

  // Check if user already belongs to a tenant
  const { data: existing } = await supabase
    .from("tenant_members")
    .select("tenant_id")
    .eq("user_id", user.userId)
    .limit(1)
    .maybeSingle();

  if (existing) {
    throw new HttpError(
      409,
      "Your account already belongs to a tenant."
    );
  }

  const baseSlug = slugify(tenantName);
  const randomSuffix = Math.random().toString(36).slice(2, 6);
  const slug = `${baseSlug}-${randomSuffix}`;
  const inviteCode = generateInviteCode();

  const { data: tenant, error: tenantErr } = await supabase
    .from("tenants")
    .insert({
      name: tenantName,
      slug,
      invite_code: inviteCode,
    })
    .select("id, name, slug, invite_code, created_at")
    .single();

  if (tenantErr || !tenant) {
    throw new HttpError(
      500,
      `Failed to create tenant: ${tenantErr?.message || "Unknown error"}`
    );
  }

  const displayName = (body.fullName || user.fullName || "").trim();

  const { error: memberErr } = await supabase.from("tenant_members").insert({
    tenant_id: tenant.id,
    user_id: user.userId,
    email: user.email,
    full_name: displayName,
    role: "owner",
  });

  if (memberErr) {
    await supabase.from("tenants").delete().eq("id", tenant.id);
    throw new HttpError(
      500,
      `Failed to assign tenant owner: ${memberErr.message}`
    );
  }

  await logActivity({
    tenantId: tenant.id,
    userId: user.userId,
    userEmail: user.email,
    action: "tenant_created",
    details: { tenant_name: tenant.name },
  });

  await recordUsageSnapshot(tenant.id);

  sendJson(res, 201, {
    tenant: {
      id: tenant.id,
      name: tenant.name,
      slug: tenant.slug,
      invite_code: tenant.invite_code,
      created_at: tenant.created_at,
    },
    role: "owner",
  });
}

/**
 * POST /api/auth/join-tenant
 * Authenticated user joins an existing tenant using its invite code as a member.
 */
export async function handleJoinTenant(
  req: VercelRequest,
  res: VercelResponse
): Promise<void> {
  const user = await requireUser(req);
  const body = await readJsonBody<{ inviteCode?: string; fullName?: string }>(req);

  const inviteCode = (body.inviteCode || "").trim().toUpperCase();
  if (!inviteCode) {
    throw new HttpError(400, "Invite code is required.");
  }

  const supabase = getSupabaseAdmin();

  const { data: existing } = await supabase
    .from("tenant_members")
    .select("tenant_id")
    .eq("user_id", user.userId)
    .limit(1)
    .maybeSingle();

  if (existing) {
    throw new HttpError(
      409,
      "Your account already belongs to a tenant."
    );
  }

  const { data: tenant, error: tenantErr } = await supabase
    .from("tenants")
    .select("id, name, slug, created_at")
    .eq("invite_code", inviteCode)
    .maybeSingle();

  if (tenantErr) {
    throw new HttpError(500, `Failed to verify invite code: ${tenantErr.message}`);
  }
  if (!tenant) {
    throw new HttpError(
      404,
      "Invalid invite code. Check the code with your club or department owner."
    );
  }

  const displayName = (body.fullName || user.fullName || "").trim();

  const { error: memberErr } = await supabase.from("tenant_members").insert({
    tenant_id: tenant.id,
    user_id: user.userId,
    email: user.email,
    full_name: displayName,
    role: "member",
  });

  if (memberErr) {
    throw new HttpError(500, `Failed to join tenant: ${memberErr.message}`);
  }

  await logActivity({
    tenantId: tenant.id,
    userId: user.userId,
    userEmail: user.email,
    action: "member_joined",
    details: { full_name: displayName, role: "member" },
  });

  sendJson(res, 200, {
    tenant: {
      id: tenant.id,
      name: tenant.name,
      slug: tenant.slug,
      created_at: tenant.created_at,
    },
    role: "member",
  });
}

/**
 * POST /api/tenants/:id/invite/rotate
 * Owner-only endpoint to regenerate the tenant invite code.
 */
export async function handleRotateInvite(
  req: VercelRequest,
  res: VercelResponse,
  tenantId: string
): Promise<void> {
  const ctx = await requireTenantContext(req);
  if (ctx.tenantId !== tenantId) {
    throw new HttpError(403, "Access denied: cannot modify another tenant.");
  }
  if (ctx.role !== "owner") {
    throw new HttpError(403, "Only the tenant owner can rotate the invite code.");
  }

  const supabase = getSupabaseAdmin();
  const newCode = generateInviteCode();

  const { data, error } = await supabase
    .from("tenants")
    .update({ invite_code: newCode })
    .eq("id", ctx.tenantId)
    .select("invite_code")
    .single();

  if (error || !data) {
    throw new HttpError(500, `Failed to rotate invite code: ${error?.message}`);
  }

  await logActivity({
    tenantId: ctx.tenantId,
    userId: ctx.userId,
    userEmail: ctx.email,
    action: "invite_rotated",
    details: {},
  });

  sendJson(res, 200, { invite_code: data.invite_code });
}
