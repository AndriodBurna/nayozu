"use server";

import { revalidatePath } from "next/cache";
import { createClient } from "@/lib/supabase/server";
import {
  canAccessAdminDashboard,
  canManagePlatformSettings,
  evaluateRoleChangePermission,
  resolveEffectiveRole,
  resolveHighestRole,
  sanitizeAuditMetadata,
  sanitizePlatformSettings,
  type AppRole,
  type PlatformSettings,
} from "@/lib/admin/rbac";
import {
  enforceUserRateLimit,
  formatRateLimitError,
} from "@/lib/security/rateLimit";

export interface AdminUserDirectoryItem {
  id: string;
  username: string;
  displayName: string | null;
  avatarUrl: string | null;
  profileVisibility: "public" | "private";
  email: string | null;
  createdAt: string | null;
  lastSignInAt: string | null;
  role: AppRole;
  activeRestrictionId: string | null;
  activeRestrictionType: string | null;
  activeRestrictionUntil: string | null;
}

export interface AdminUserActivitySummary {
  userId: string;
  libraryCount: number;
  ratingsCount: number;
  reviewsCount: number;
  discussionsCount: number;
  commentsCount: number;
  reportsFiledCount: number;
  restrictions: Array<{
    id: string;
    restrictionType: string;
    status: string;
    reason: string;
    restrictedUntil: string | null;
    createdAt: string;
  }>;
}

export interface AdminAuditLogItem {
  id: string;
  actorId: string;
  actorUsername: string;
  actorRole: AppRole;
  actionType: string;
  targetType: string;
  targetId: string;
  reason: string | null;
  metadata: Record<string, unknown>;
  createdAt: string;
}

export interface AdminOverviewStats {
  totalUsers: number;
  activeUsersLast30Days: number | null;
  animeSeriesCount: number;
  animeMoviesCount: number;
  mangaCount: number;
  discussionsCount: number;
  reviewsCount: number;
  commentsCount: number;
  pendingReportsCount: number;
  activeSuspensionsCount: number;
}

type AdminAuthContext =
  | {
      authorized: true;
      userId: string;
      role: "admin" | "super_admin";
    }
  | {
      authorized: false;
      error: string;
    };

async function requireActiveAdmin(
  supabase: Awaited<ReturnType<typeof createClient>>,
  options?: { requireSuperAdmin?: boolean }
): Promise<AdminAuthContext> {
  const {
    data: { user },
    error: authError,
  } = await supabase.auth.getUser();

  if (authError || !user) {
    return { authorized: false, error: "Authentication required." };
  }

  const [{ data: roleRows }, { data: restrictions }] = await Promise.all([
    supabase.from("user_roles").select("role").eq("user_id", user.id),
    supabase
      .from("user_restrictions")
      .select("restriction_type, restricted_until")
      .eq("user_id", user.id)
      .eq("status", "active"),
  ]);

  const nowMs = Date.now();
  const isSuspended = (restrictions ?? []).some(
    (r) =>
      r.restriction_type !== "warning" &&
      (!r.restricted_until || new Date(r.restricted_until).getTime() > nowMs)
  );

  const highestRole = resolveHighestRole(
    Array.isArray(roleRows) ? roleRows.map((r) => r.role) : []
  );
  const effectiveRole = resolveEffectiveRole(highestRole, isSuspended);

  if (isSuspended) {
    return {
      authorized: false,
      error: "Administrative privileges are suspended while an active restriction is on your account.",
    };
  }

  if (options?.requireSuperAdmin) {
    if (!canManagePlatformSettings(effectiveRole)) {
      return {
        authorized: false,
        error: "Super Admin privileges are required for this action.",
      };
    }
    return { authorized: true, userId: user.id, role: "super_admin" };
  }

  if (!canAccessAdminDashboard(effectiveRole)) {
    return {
      authorized: false,
      error: "Administrator or Super Admin privileges are required.",
    };
  }

  return {
    authorized: true,
    userId: user.id,
    role: effectiveRole as "admin" | "super_admin",
  };
}

/**
 * Search registered users by username, display name, or email (Admins & Super Admins only).
 * Uses `public.admin_list_users` RPC when migration is applied, with safe fallback to
 * `public.profiles` + `public.user_roles` + `public.user_restrictions` if RPC is pending.
 */
export async function adminSearchUsersAction(input: {
  query?: string;
  limit?: number;
}): Promise<{
  success: boolean;
  users?: AdminUserDirectoryItem[];
  error?: string;
}> {
  const supabase = await createClient();
  const auth = await requireActiveAdmin(supabase);
  if (!auth.authorized) {
    return { success: false, error: auth.error };
  }

  const cleanQuery = (input.query ?? "").trim().slice(0, 100);
  const safeLimit = Math.min(Math.max(Math.floor(Number(input.limit) || 100), 1), 200);

  const rpcRes = await supabase.rpc("admin_list_users", {
    p_search: cleanQuery,
    p_limit: safeLimit,
  });

  if (!rpcRes.error && Array.isArray(rpcRes.data)) {
    const users: AdminUserDirectoryItem[] = rpcRes.data.map(
      (row: Record<string, unknown>) => ({
        id: String(row.id),
        username: String(row.username || `user_${String(row.id).slice(0, 6)}`),
        displayName: typeof row.display_name === "string" ? row.display_name : null,
        avatarUrl: typeof row.avatar_url === "string" ? row.avatar_url : null,
        profileVisibility:
          row.profile_visibility === "private" ? "private" : "public",
        email: typeof row.email === "string" ? row.email : null,
        createdAt: typeof row.created_at === "string" ? row.created_at : null,
        lastSignInAt:
          typeof row.last_sign_in_at === "string" ? row.last_sign_in_at : null,
        role: resolveHighestRole([typeof row.role === "string" ? row.role : "user"]),
        activeRestrictionId:
          typeof row.active_restriction_id === "string"
            ? row.active_restriction_id
            : null,
        activeRestrictionType:
          typeof row.active_restriction_type === "string"
            ? row.active_restriction_type
            : null,
        activeRestrictionUntil:
          typeof row.active_restriction_until === "string"
            ? row.active_restriction_until
            : null,
      })
    );
    return { success: true, users };
  }

  // Fallback when migration RPC is not yet applied on remote DB
  let profileQuery = supabase
    .from("profiles")
    .select("id, username, display_name, avatar_url, profile_visibility, created_at")
    .order("created_at", { ascending: false })
    .limit(safeLimit);

  if (cleanQuery) {
    const safePattern = cleanQuery.replace(/[%,()\\*]/g, " ").trim();
    if (safePattern) {
      profileQuery = profileQuery.or(
        `username.ilike.%${safePattern}%,display_name.ilike.%${safePattern}%`
      );
    }
  }

  const [{ data: profiles }, { data: roles }, { data: restrictions }] =
    await Promise.all([
      profileQuery,
      supabase.from("user_roles").select("user_id, role"),
      supabase
        .from("user_restrictions")
        .select("id, user_id, restriction_type, restricted_until, status")
        .eq("status", "active"),
    ]);

  const rolesByUser = new Map<string, string[]>();
  for (const r of roles ?? []) {
    const list = rolesByUser.get(r.user_id) ?? [];
    list.push(r.role);
    rolesByUser.set(r.user_id, list);
  }

  const nowMs = Date.now();
  const activeRestByUser = new Map<
    string,
    { id: string; type: string; until: string | null }
  >();
  for (const r of restrictions ?? []) {
    if (
      r.restriction_type !== "warning" &&
      (!r.restricted_until || new Date(r.restricted_until).getTime() > nowMs)
    ) {
      if (!activeRestByUser.has(r.user_id)) {
        activeRestByUser.set(r.user_id, {
          id: r.id,
          type: r.restriction_type,
          until: r.restricted_until ?? null,
        });
      }
    }
  }

  const users: AdminUserDirectoryItem[] = (profiles ?? []).map((p) => {
    const rest = activeRestByUser.get(p.id);
    return {
      id: p.id,
      username: p.username,
      displayName: p.display_name ?? null,
      avatarUrl: p.avatar_url ?? null,
      profileVisibility: p.profile_visibility === "private" ? "private" : "public",
      email: null,
      createdAt: p.created_at ?? null,
      lastSignInAt: null,
      role: resolveHighestRole(rolesByUser.get(p.id)),
      activeRestrictionId: rest?.id ?? null,
      activeRestrictionType: rest?.type ?? null,
      activeRestrictionUntil: rest?.until ?? null,
    };
  });

  return { success: true, users };
}

/**
 * Inspect real activity counts and restriction history for a specific account.
 */
export async function adminInspectUserActivityAction(input: {
  targetUserId: string;
}): Promise<{
  success: boolean;
  activity?: AdminUserActivitySummary;
  error?: string;
}> {
  const cleanUserId = (input.targetUserId ?? "").trim();
  if (!cleanUserId) {
    return { success: false, error: "Invalid target user ID." };
  }

  const supabase = await createClient();
  const auth = await requireActiveAdmin(supabase);
  if (!auth.authorized) {
    return { success: false, error: auth.error };
  }

  const [
    libRes,
    ratingsRes,
    reviewsRes,
    discussionsRes,
    commentsRes,
    reportsRes,
    restrictionsRes,
  ] = await Promise.all([
    supabase
      .from("user_anime_library")
      .select("id", { count: "exact", head: true })
      .eq("user_id", cleanUserId),
    supabase
      .from("anime_ratings")
      .select("id", { count: "exact", head: true })
      .eq("user_id", cleanUserId),
    supabase
      .from("anime_reviews")
      .select("id", { count: "exact", head: true })
      .eq("user_id", cleanUserId),
    supabase
      .from("discussions")
      .select("id", { count: "exact", head: true })
      .eq("user_id", cleanUserId),
    supabase
      .from("anime_comments")
      .select("id", { count: "exact", head: true })
      .eq("user_id", cleanUserId),
    supabase
      .from("content_reports")
      .select("id", { count: "exact", head: true })
      .eq("reporter_id", cleanUserId),
    supabase
      .from("user_restrictions")
      .select("id, restriction_type, status, reason, restricted_until, created_at")
      .eq("user_id", cleanUserId)
      .order("created_at", { ascending: false })
      .limit(20),
  ]);

  return {
    success: true,
    activity: {
      userId: cleanUserId,
      libraryCount: libRes.count ?? 0,
      ratingsCount: ratingsRes.count ?? 0,
      reviewsCount: reviewsRes.count ?? 0,
      discussionsCount: discussionsRes.count ?? 0,
      commentsCount: commentsRes.count ?? 0,
      reportsFiledCount: reportsRes.count ?? 0,
      restrictions: (restrictionsRes.data ?? []).map((r) => ({
        id: r.id,
        restrictionType: r.restriction_type,
        status: r.status,
        reason: r.reason,
        restrictedUntil: r.restricted_until ?? null,
        createdAt: r.created_at,
      })),
    },
  };
}

/**
 * Role management action for `/admin` enforcing the 4-tier RBAC hierarchy server-side.
 * - Ordinary users & moderators: denied.
 * - Admins: may only manage `user` <-> `moderator` for non-admin accounts.
 * - Super Admins: may manage `user`, `moderator`, `admin` (cannot demote self or super_admin).
 */
export async function adminUpdateUserRoleAction(input: {
  targetUserId: string;
  role: AppRole;
  reason?: string;
}): Promise<{ success: boolean; error?: string }> {
  const cleanUserId = (input.targetUserId ?? "").trim();
  if (!cleanUserId) {
    return { success: false, error: "Invalid user ID." };
  }

  const supabase = await createClient();
  const auth = await requireActiveAdmin(supabase);
  if (!auth.authorized) {
    return { success: false, error: auth.error };
  }

  const rate = await enforceUserRateLimit({
    supabase,
    userId: auth.userId,
    action: "settings_profile_update",
  });
  if (!rate.allowed) {
    return {
      success: false,
      error: formatRateLimitError(rate.retryAfterSeconds, "role updates"),
    };
  }

  const { data: targetRoleRows } = await supabase
    .from("user_roles")
    .select("role")
    .eq("user_id", cleanUserId);

  const targetCurrentRole = resolveHighestRole(
    Array.isArray(targetRoleRows) ? targetRoleRows.map((r) => r.role) : []
  );

  const decision = evaluateRoleChangePermission({
    actorId: auth.userId,
    actorRole: auth.role,
    targetUserId: cleanUserId,
    targetCurrentRole,
    nextRole: input.role,
  });

  if (!decision.allowed) {
    return {
      success: false,
      error: decision.reason || "Insufficient permissions for this role change.",
    };
  }

  if (input.role === "user") {
    const { error } = await supabase
      .from("user_roles")
      .delete()
      .eq("user_id", cleanUserId);

    if (error) {
      return { success: false, error: "Failed to revoke elevated user role." };
    }
  } else {
    const { error: upsertErr } = await supabase.from("user_roles").upsert(
      {
        user_id: cleanUserId,
        role: input.role,
        granted_by: auth.userId,
      },
      { onConflict: "user_id,role" }
    );

    if (upsertErr) {
      return { success: false, error: "Failed to assign role." };
    }

    const { error: cleanupErr } = await supabase
      .from("user_roles")
      .delete()
      .eq("user_id", cleanUserId)
      .neq("role", input.role);

    if (cleanupErr) {
      return { success: false, error: "Failed to finalize role update." };
    }
  }

  const cleanReason =
    (input.reason ?? "").trim().slice(0, 400) ||
    `Role updated from ${targetCurrentRole} to ${input.role}`;

  await supabase.from("moderation_logs").insert({
    actor_id: auth.userId,
    actor_role: auth.role,
    action_type: `admin_set_role_${input.role}`,
    target_type: "user",
    target_id: cleanUserId,
    target_user_id: cleanUserId,
    reason: cleanReason,
    metadata: sanitizeAuditMetadata({
      previous_role: targetCurrentRole,
      next_role: input.role,
    }),
  });

  revalidatePath("/admin");
  revalidatePath("/moderation");
  revalidatePath("/admin/moderation");
  return { success: true };
}

/**
 * Update site-wide platform configuration (`public.platform_settings`).
 * Strictly limited to active `super_admin` accounts.
 */
export async function adminUpdatePlatformSettingsAction(
  input: Partial<PlatformSettings>
): Promise<{
  success: boolean;
  settings?: PlatformSettings;
  error?: string;
}> {
  const supabase = await createClient();
  const auth = await requireActiveAdmin(supabase, { requireSuperAdmin: true });
  if (!auth.authorized) {
    return { success: false, error: auth.error };
  }

  const rate = await enforceUserRateLimit({
    supabase,
    userId: auth.userId,
    action: "settings_profile_update",
  });
  if (!rate.allowed) {
    return {
      success: false,
      error: formatRateLimitError(rate.retryAfterSeconds, "platform setting updates"),
    };
  }

  const sanitized = sanitizePlatformSettings(input);
  const now = new Date().toISOString();

  const rows: Array<{
    key: string;
    value: unknown;
    updated_by: string;
    updated_at: string;
  }> = [
    { key: "maintenance_mode", value: sanitized.maintenanceMode, updated_by: auth.userId, updated_at: now },
    { key: "registration_enabled", value: sanitized.registrationEnabled, updated_by: auth.userId, updated_at: now },
    { key: "community_posting_enabled", value: sanitized.communityPostingEnabled, updated_by: auth.userId, updated_at: now },
    { key: "watch_together_enabled", value: sanitized.watchTogetherEnabled, updated_by: auth.userId, updated_at: now },
    { key: "announcement_banner", value: sanitized.announcementBanner, updated_by: auth.userId, updated_at: now },
    { key: "default_new_user_visibility", value: sanitized.defaultNewUserVisibility, updated_by: auth.userId, updated_at: now },
  ];

  const { error } = await supabase
    .from("platform_settings")
    .upsert(rows, { onConflict: "key" });

  if (error) {
    return {
      success: false,
      error:
        "Failed to persist platform settings. Ensure the Super Admin database migration has been applied.",
    };
  }

  await supabase.from("moderation_logs").insert({
    actor_id: auth.userId,
    actor_role: "super_admin",
    action_type: "update_platform_settings",
    target_type: "platform_settings",
    target_id: "global",
    reason: "Updated global platform configuration",
    metadata: sanitizeAuditMetadata({
      maintenanceMode: sanitized.maintenanceMode,
      registrationEnabled: sanitized.registrationEnabled,
      communityPostingEnabled: sanitized.communityPostingEnabled,
      watchTogetherEnabled: sanitized.watchTogetherEnabled,
      hasAnnouncementBanner: Boolean(sanitized.announcementBanner),
      defaultNewUserVisibility: sanitized.defaultNewUserVisibility,
    }),
  });

  revalidatePath("/admin");
  return { success: true, settings: sanitized };
}
