import Link from "next/link";
import { redirect } from "next/navigation";
import { Lock } from "lucide-react";
import { createClient } from "@/lib/supabase/server";
import {
  canAccessAdminDashboard,
  DEFAULT_PLATFORM_SETTINGS,
  formatRoleLabel,
  resolveEffectiveRole,
  resolveHighestRole,
  sanitizePlatformSettings,
  type AppRole,
  type PlatformSettings,
} from "@/lib/admin/rbac";
import {
  adminSearchUsersAction,
  type AdminAuditLogItem,
  type AdminOverviewStats,
} from "@/lib/actions/adminActions";
import type {
  ModerationReportItem,
} from "@/app/moderation/moderation-client";
import type {
  ReportCategory,
  ReportContentType,
} from "@/lib/actions/communityActions";
import AdminDashboardClient from "./admin-client";

export const dynamic = "force-dynamic";

export const metadata = {
  title: "Admin Dashboard | NAYOZU",
  description:
    "Restricted Nayozu Super Admin and Administrator control center.",
};

export default async function AdminDashboardPage() {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();

  if (!user) {
    redirect("/login?next=/admin");
  }

  const [{ data: roleRows }, { data: activeRestrictions }] = await Promise.all([
    supabase.from("user_roles").select("role").eq("user_id", user.id),
    supabase
      .from("user_restrictions")
      .select("restriction_type, restricted_until")
      .eq("user_id", user.id)
      .eq("status", "active"),
  ]);

  const nowMs = Date.now();
  const isActivelySuspended = (activeRestrictions ?? []).some(
    (r) =>
      r.restriction_type !== "warning" &&
      (!r.restricted_until || new Date(r.restricted_until).getTime() > nowMs)
  );

  const highestRole = resolveHighestRole(
    Array.isArray(roleRows) ? roleRows.map((r) => r.role) : []
  );
  const effectiveRole = resolveEffectiveRole(highestRole, isActivelySuspended);

  // Strict deny-by-default server-side gate
  if (!canAccessAdminDashboard(effectiveRole)) {
    return (
      <div className="mx-auto max-w-xl py-16 text-center">
        <div className="mx-auto flex h-16 w-16 items-center justify-center rounded-3xl border border-rose-500/30 bg-rose-500/10 text-rose-400">
          <Lock className="h-7 w-7" />
        </div>
        <h1 className="mt-4 text-2xl font-extrabold text-white">
          Administrator Access Required
        </h1>
        <p className="mt-2 text-xs leading-relaxed text-slate-400">
          This area is restricted to Nayozu Administrators and Super Admins. Your
          account currently has the{" "}
          <code className="text-slate-200">{formatRoleLabel(effectiveRole)}</code>{" "}
          role.
        </p>
        <div className="mt-6 flex items-center justify-center gap-3">
          <Link
            href="/"
            className="rounded-xl bg-primary px-5 py-2.5 text-xs font-bold text-primary-foreground hover:brightness-110"
          >
            Return Home
          </Link>
          {effectiveRole === "moderator" && (
            <Link
              href="/moderation"
              className="rounded-xl border border-white/15 bg-white/5 px-5 py-2.5 text-xs font-semibold text-slate-200 hover:bg-white/10"
            >
              Moderation Dashboard
            </Link>
          )}
        </div>
      </div>
    );
  }

  const viewerRole = effectiveRole as "admin" | "super_admin";

  const [
    usersRes,
    totalProfilesRes,
    animeSeriesRes,
    animeMoviesRes,
    mangaRes,
    discussionsRes,
    reviewsRes,
    commentsRes,
    pendingReportsRes,
    activeRestRes,
    reportsDataRes,
    logsDataRes,
    platformSettingsRes,
  ] = await Promise.all([
    adminSearchUsersAction({ query: "", limit: 100 }),
    supabase.from("profiles").select("id", { count: "exact", head: true }),
    supabase
      .from("anime")
      .select("id", { count: "exact", head: true })
      .eq("media_type", "anime")
      .neq("format", "MOVIE"),
    supabase
      .from("anime")
      .select("id", { count: "exact", head: true })
      .eq("media_type", "anime")
      .eq("format", "MOVIE"),
    supabase
      .from("anime")
      .select("id", { count: "exact", head: true })
      .eq("media_type", "manga"),
    supabase.from("discussions").select("id", { count: "exact", head: true }),
    supabase.from("anime_reviews").select("id", { count: "exact", head: true }),
    supabase.from("anime_comments").select("id", { count: "exact", head: true }),
    supabase
      .from("content_reports")
      .select("id", { count: "exact", head: true })
      .in("status", ["pending", "reviewing"]),
    supabase
      .from("user_restrictions")
      .select("id, restriction_type, restricted_until")
      .eq("status", "active"),
    supabase
      .from("content_reports")
      .select(
        "id, reporter_id, content_type, content_id, category, reason, explanation, status, resolution_notes, created_at"
      )
      .order("created_at", { ascending: false })
      .limit(50),
    supabase
      .from("moderation_logs")
      .select(
        "id, actor_id, actor_role, action_type, target_type, target_id, reason, metadata, created_at"
      )
      .order("created_at", { ascending: false })
      .limit(100),
    supabase.from("platform_settings").select("key, value"),
  ]);

  const initialUsers = usersRes.success && usersRes.users ? usersRes.users : [];
  const profileMap = new Map<
    string,
    { username: string; displayName: string | null }
  >();
  for (const u of initialUsers) {
    profileMap.set(u.id, { username: u.username, displayName: u.displayName });
  }

  // Compute reliable active users count ONLY when `last_sign_in_at` is returned by admin RPC
  const thirtyDaysAgoMs = nowMs - 30 * 24 * 3600 * 1000;
  const hasSignInTimestamps = initialUsers.some((u) => Boolean(u.lastSignInAt));
  const activeUsersLast30Days = hasSignInTimestamps
    ? initialUsers.filter(
        (u) =>
          u.lastSignInAt && new Date(u.lastSignInAt).getTime() >= thirtyDaysAgoMs
      ).length
    : null;

  const activeSuspensionsCount = (activeRestRes.data ?? []).filter(
    (r) =>
      r.restriction_type !== "warning" &&
      (!r.restricted_until || new Date(r.restricted_until).getTime() > nowMs)
  ).length;

  const stats: AdminOverviewStats = {
    totalUsers: totalProfilesRes.count ?? initialUsers.length,
    activeUsersLast30Days,
    animeSeriesCount: animeSeriesRes.count ?? 0,
    animeMoviesCount: animeMoviesRes.count ?? 0,
    mangaCount: mangaRes.count ?? 0,
    discussionsCount: discussionsRes.count ?? 0,
    reviewsCount: reviewsRes.count ?? 0,
    commentsCount: commentsRes.count ?? 0,
    pendingReportsCount: pendingReportsRes.count ?? 0,
    activeSuspensionsCount,
  };

  // Enrich reports with content previews
  const reports: ModerationReportItem[] = [];
  for (const rep of reportsDataRes.data ?? []) {
    let preview = "[Content deleted or unavailable]";
    let authorId: string | null = null;
    let isHidden = false;
    let isLocked = false;

    if (rep.content_type === "review") {
      const { data: rev } = await supabase
        .from("anime_reviews")
        .select("user_id, title, body, is_hidden")
        .eq("id", rep.content_id)
        .maybeSingle();
      if (rev) {
        authorId = rev.user_id;
        preview = rev.title ? `${rev.title}: ${rev.body}` : rev.body;
        isHidden = Boolean(rev.is_hidden);
      }
    } else if (rep.content_type === "discussion") {
      const { data: disc } = await supabase
        .from("discussions")
        .select("user_id, title, body, is_hidden, is_locked")
        .eq("id", rep.content_id)
        .maybeSingle();
      if (disc) {
        authorId = disc.user_id;
        preview = `${disc.title} — ${disc.body}`;
        isHidden = Boolean(disc.is_hidden);
        isLocked = Boolean(disc.is_locked);
      }
    } else if (rep.content_type === "discussion_reply") {
      const { data: drep } = await supabase
        .from("discussion_replies")
        .select("user_id, body, is_hidden")
        .eq("id", rep.content_id)
        .maybeSingle();
      if (drep) {
        authorId = drep.user_id;
        preview = drep.body;
        isHidden = Boolean(drep.is_hidden);
      }
    } else if (rep.content_type === "comment") {
      const { data: com } = await supabase
        .from("anime_comments")
        .select("user_id, body, is_hidden")
        .eq("id", rep.content_id)
        .maybeSingle();
      if (com) {
        authorId = com.user_id;
        preview = com.body;
        isHidden = Boolean(com.is_hidden);
      }
    } else if (rep.content_type === "profile") {
      authorId = rep.content_id;
      const prof = profileMap.get(rep.content_id);
      preview = prof
        ? `User profile @${prof.username}`
        : `User profile ${rep.content_id}`;
    }

    reports.push({
      id: rep.id,
      contentType: rep.content_type as ReportContentType,
      contentId: rep.content_id,
      category: (rep.category || "other") as ReportCategory,
      reason: rep.reason,
      explanation: rep.explanation ?? null,
      status: rep.status as "pending" | "reviewing" | "resolved" | "dismissed",
      resolutionNotes: rep.resolution_notes ?? null,
      createdAt: rep.created_at,
      reporter: {
        id: rep.reporter_id,
        username:
          profileMap.get(rep.reporter_id)?.username ||
          `user_${rep.reporter_id.slice(0, 6)}`,
      },
      targetAuthor: {
        id: authorId,
        username:
          (authorId ? profileMap.get(authorId)?.username : undefined) ||
          (authorId ? `user_${authorId.slice(0, 6)}` : "unknown"),
      },
      contentPreview: preview.slice(0, 500),
      isHidden,
      isLocked,
    });
  }

  const auditLogs: AdminAuditLogItem[] = (logsDataRes.data ?? []).map((l) => ({
    id: l.id,
    actorId: l.actor_id,
    actorUsername:
      profileMap.get(l.actor_id)?.username || `staff_${l.actor_id.slice(0, 6)}`,
    actorRole: resolveHighestRole([l.actor_role]) as AppRole,
    actionType: l.action_type,
    targetType: l.target_type,
    targetId: l.target_id,
    reason: l.reason ?? null,
    metadata:
      l.metadata && typeof l.metadata === "object"
        ? (l.metadata as Record<string, unknown>)
        : {},
    createdAt: l.created_at,
  }));

  let platformSettings: PlatformSettings = { ...DEFAULT_PLATFORM_SETTINGS };
  let platformSettingsAvailable = false;
  if (!platformSettingsRes.error && Array.isArray(platformSettingsRes.data)) {
    platformSettingsAvailable = true;
    const map = new Map<string, unknown>();
    for (const row of platformSettingsRes.data) {
      map.set(row.key, row.value);
    }
    platformSettings = sanitizePlatformSettings({
      maintenanceMode: map.get("maintenance_mode"),
      registrationEnabled: map.get("registration_enabled"),
      communityPostingEnabled: map.get("community_posting_enabled"),
      watchTogetherEnabled: map.get("watch_together_enabled"),
      announcementBanner: map.get("announcement_banner"),
      defaultNewUserVisibility: map.get("default_new_user_visibility"),
    });
  }

  return (
    <AdminDashboardClient
      viewerId={user.id}
      viewerRole={viewerRole}
      stats={stats}
      initialUsers={initialUsers}
      initialReports={reports}
      initialAuditLogs={auditLogs}
      initialPlatformSettings={platformSettings}
      platformSettingsAvailable={platformSettingsAvailable}
    />
  );
}
