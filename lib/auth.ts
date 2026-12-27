import type { VercelRequest } from "./http-types";
import { getSupabaseAdmin, getSupabaseForToken } from "./supabase";
import { HttpError } from "./http";
import type { AuthContext, TenantRole } from "./types";

export interface AuthenticatedUser {
  userId: string;
  email: string;
  fullName: string;
  token: string;
}

export function extractBearerToken(req: VercelRequest): string {
  const header = req.headers.authorization;
  const value = Array.isArray(header) ? header[0] : header;
  const match = value?.match(/^Bearer\s+(\S+)$/i);
  if (!match) throw new HttpError(401, "Sign in to continue.");
  return match[1];
}

export async function requireUser(req: VercelRequest): Promise<AuthenticatedUser> {
  const token = extractBearerToken(req);
  const client = getSupabaseForToken(token);
  const { data, error } = await client.auth.getUser(token);
  if (error || !data.user) {
    if (error && (error.status === 0 || (error.status ?? 0) >= 500)) {
      throw new HttpError(503, "Authentication is temporarily unavailable. Please retry.");
    }
    throw new HttpError(401, "Your session has expired. Please sign in again.");
  }
  const user = data.user;
  return {
    userId: user.id,
    email: user.email || "",
    fullName: String(user.user_metadata?.full_name || user.user_metadata?.name ||
      user.email?.split("@")[0] || "User"),
    token,
  };
}

/** Read membership with the verified user's JWT so Postgres enforces RLS. */
export async function loadMembership(user: AuthenticatedUser) {
  const client = getSupabaseForToken(user.token);
  const { data: member, error } = await client.from("tenant_members")
    .select("tenant_id, role").eq("user_id", user.userId)
    .order("created_at", { ascending: true }).limit(1).maybeSingle();
  if (error) throw new HttpError(503, "Unable to load your workspace membership. Please retry.");
  if (!member) return null;
  const { data: tenant, error: tenantError } = await client.from("tenants")
    .select("id, name, slug, created_at").eq("id", member.tenant_id).maybeSingle();
  if (tenantError || !tenant) {
    throw new HttpError(503, "Unable to load your workspace. Please retry.");
  }
  // Invite codes are never readable through the authenticated table grant.
  let inviteCode: string | undefined;
  if (member.role === "owner") {
    const { data, error: inviteError } = await getSupabaseAdmin().from("tenants")
      .select("invite_code").eq("id", tenant.id).maybeSingle();
    if (inviteError || !data) throw new HttpError(503, "Unable to load the workspace invite code. Please retry.");
    inviteCode = data.invite_code;
  }
  return { tenant, role: member.role as TenantRole, inviteCode };
}

export async function requireTenantContext(req: VercelRequest): Promise<AuthContext> {
  const user = await requireUser(req);
  const membership = await loadMembership(user);
  if (!membership) throw new HttpError(403, "Create or join a workspace to continue.");
  return {
    userId: user.userId, email: user.email, fullName: user.fullName,
    tenantId: membership.tenant.id, tenantName: membership.tenant.name,
    tenantSlug: membership.tenant.slug, role: membership.role,
    inviteCode: membership.inviteCode,
  };
}
