export type TenantRole = "owner" | "member";

export type ActivityAction =
  | "upload"
  | "download"
  | "share"
  | "restore"
  | "delete"
  | "tenant_created"
  | "member_joined"
  | "version_pruned"
  | "invite_rotated";

export interface AuthContext {
  userId: string;
  email: string;
  fullName: string;
  tenantId: string;
  tenantName: string;
  tenantSlug: string;
  role: TenantRole;
  inviteCode?: string;
}

export interface TenantUsage {
  tenant_id: string;
  tenant_name: string;
  used_bytes: number;
  quota_bytes: number;
  remaining_bytes: number;
  percent_used: number;
  logical_bytes: number;
  saved_bytes: number;
  file_count: number;
  version_count: number;
  unique_object_count: number;
  history: Array<{
    recorded_at: string;
    used_bytes: number;
    file_count: number;
  }>;
}
