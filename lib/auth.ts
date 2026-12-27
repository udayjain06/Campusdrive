import type { VercelRequest } from "@vercel/node";
import { getSupabaseAdmin } from "./supabase";
import { HttpError } from "./http";
import type { AuthContext, TenantRole } from "./types";

export interface AuthenticatedUser {
  userId: string;
  email: string;
  fullName: string;
}

function extractBearerToken(req: VercelRequest): string {
  const header = req.headers.authorization || req.headers.Authorization;
  const value = Array.isArray(header) ? header[0] : header;
  if (!value || !value.toLowerCase().startsWith("bearer ")) {
    throw new HttpError(401, "Authentication required. Missing Bearer token.");
  }
  const token = value.slice(7).trim();
  if (!token) {
    throw new HttpError(401, "Authentication required. Empty Bearer token.");
  }
  return token;
}

/**
 * Verifies the Supabase JWT access token against Supabase Auth.
 */
export async function requireUser(
  req: VercelRequest
): Promise<AuthenticatedUser> {
  const token = extractBearerToken(req);
  const supabase = getSupabaseAdmin();
  const { data, error } = await supabase.auth.getUser(token);

  if (error || !data?.user) {
    throw new HttpError(401, "Invalid or expired session token.");
  }

  const user = data.user;
  const fullName =
    (user.user_metadata?.full_name as string | undefined) ||
    (user.user_metadata?.name as string | undefined) ||
    user.email?.split("@")[0] ||
    "User";

  return {
    userId: user.id,
    email: user.email || "",
    fullName,
  };
}

/**
 * Verifies the user AND confirms membership in a tenant.
 * Returns the full tenant context (role, tenantId, name, slug).
 */
export async function requireTenantContext(
  req: VercelRequest
): Promise<AuthContext> {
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
        invite_code
      )
    `
    )
    .eq("user_id", user.userId)
    .order("created_at", { ascending: true })
    .limit(1)
    .maybeSingle();

  if (error) {
    throw new HttpError(500, `Failed to load tenant membership: ${error.message}`);
  }

  if (!membership || !membership.tenants) {
    throw new HttpError(
      403,
      "No tenant assigned to this account. Create a tenant or join with an invite code."
    );
  }

  const tenant = Array.isArray(membership.tenants)
    ? membership.tenants[0]
    : membership.tenants;

  return {
    userId: user.userId,
    email: user.email,
    fullName: user.fullName,
    tenantId: tenant.id,
    tenantName: tenant.name,
    tenantSlug: tenant.slug,
    role: membership.role as TenantRole,
    inviteCode: membership.role === "owner" ? tenant.invite_code : undefined,
  };
}
