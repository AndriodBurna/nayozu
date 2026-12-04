"use client";

import { useMemo, useState, useTransition } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  Activity,
  AlertTriangle,
  Ban,
  CheckCircle2,
  Clapperboard,
  Crown,
  Eye,
  EyeOff,
  Film,
  Flag,
  History,
  Loader2,
  Lock,
  MessageSquare,
  RotateCcw,
  Search,
  Settings,
  ShieldAlert,
  ShieldCheck,
  Sliders,
  Unlock,
  Users,
  X,
  XCircle,
} from "lucide-react";
import { cn } from "@/lib/utils";
import {
  canManagePlatformSettings,
  evaluateRestrictionPermission,
  evaluateRoleChangePermission,
  formatRoleLabel,
  type AppRole,
  type PlatformSettings,
} from "@/lib/admin/rbac";
import {
  adminInspectUserActivityAction,
  adminSearchUsersAction,
  adminUpdatePlatformSettingsAction,
  adminUpdateUserRoleAction,
  type AdminAuditLogItem,
  type AdminOverviewStats,
  type AdminUserActivitySummary,
  type AdminUserDirectoryItem,
} from "@/lib/actions/adminActions";
import {
  issueUserRestrictionAction,
  moderateContentAction,
  resolveReportAction,
  revokeUserRestrictionAction,
} from "@/lib/actions/communityActions";
import type { ModerationReportItem } from "@/app/moderation/moderation-client";

type AdminTab = "overview" | "users" | "moderation" | "settings" | "audit";

interface PendingConfirmation {
  title: string;
  description: string;
  confirmLabel: string;
  destructive?: boolean;
  onConfirm: () => Promise<void>;
}

interface AdminDashboardClientProps {
  viewerId: string;
  viewerRole: "admin" | "super_admin";
  stats: AdminOverviewStats;
  initialUsers: AdminUserDirectoryItem[];
  initialReports: ModerationReportItem[];
  initialAuditLogs: AdminAuditLogItem[];
  initialPlatformSettings: PlatformSettings;
  platformSettingsAvailable: boolean;
}

export default function AdminDashboardClient({
  viewerId,
  viewerRole,
  stats,
  initialUsers,
  initialReports,
  initialAuditLogs,
  initialPlatformSettings,
  platformSettingsAvailable,
}: AdminDashboardClientProps) {
  const router = useRouter();
  const isSuperAdmin = canManagePlatformSettings(viewerRole);
  const [isPending, startTransition] = useTransition();

  const [activeTab, setActiveTab] = useState<AdminTab>("overview");
  const [feedback, setFeedback] = useState<{
    type: "success" | "error";
    text: string;
  } | null>(null);
  const [confirmModal, setConfirmModal] = useState<PendingConfirmation | null>(
    null
  );

  // User Management state
  const [users, setUsers] = useState<AdminUserDirectoryItem[]>(initialUsers);
  const [userSearch, setUserSearch] = useState("");
  const [searchingUsers, setSearchingUsers] = useState(false);
  const [inspectedUser, setInspectedUser] =
    useState<AdminUserDirectoryItem | null>(null);
  const [inspectedActivity, setInspectedActivity] =
    useState<AdminUserActivitySummary | null>(null);
  const [loadingActivity, setLoadingActivity] = useState(false);

  // Suspension modal state
  const [suspendTarget, setSuspendTarget] =
    useState<AdminUserDirectoryItem | null>(null);
  const [suspendType, setSuspendType] = useState<
    "warning" | "temporary_suspension" | "permanent_suspension"
  >("temporary_suspension");
  const [suspendHours, setSuspendHours] = useState(24);
  const [suspendReason, setSuspendReason] = useState("");

  // Moderation state
  const [reportFilter, setReportFilter] = useState<string>("open");
  const [notesByReport, setNotesByReport] = useState<Record<string, string>>(
    {}
  );

  // Platform settings state
  const [platformSettings, setPlatformSettings] = useState<PlatformSettings>(
    initialPlatformSettings
  );

  // Audit log filter
  const [auditFilter, setAuditFilter] = useState("");

  const filteredReports = useMemo(() => {
    return initialReports.filter((r) => {
      if (reportFilter === "open") {
        return r.status === "pending" || r.status === "reviewing";
      }
      if (reportFilter === "all") return true;
      return r.status === reportFilter;
    });
  }, [initialReports, reportFilter]);

  const filteredLogs = useMemo(() => {
    const q = auditFilter.trim().toLowerCase();
    if (!q) return initialAuditLogs;
    return initialAuditLogs.filter(
      (l) =>
        l.actorUsername.toLowerCase().includes(q) ||
        l.actionType.toLowerCase().includes(q) ||
        l.targetType.toLowerCase().includes(q) ||
        (l.reason || "").toLowerCase().includes(q)
    );
  }, [initialAuditLogs, auditFilter]);

  const handleUserSearch = async (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    setSearchingUsers(true);
    setFeedback(null);
    try {
      const res = await adminSearchUsersAction({
        query: userSearch,
        limit: 120,
      });
      if (!res.success || !res.users) {
        setFeedback({
          type: "error",
          text: res.error || "Could not search user directory.",
        });
        return;
      }
      setUsers(res.users);
    } finally {
      setSearchingUsers(false);
    }
  };

  const handleInspectUser = async (target: AdminUserDirectoryItem) => {
    setInspectedUser(target);
    setInspectedActivity(null);
    setLoadingActivity(true);
    try {
      const res = await adminInspectUserActivityAction({
        targetUserId: target.id,
      });
      if (res.success && res.activity) {
        setInspectedActivity(res.activity);
      } else {
        setFeedback({
          type: "error",
          text: res.error || "Failed to load user activity.",
        });
      }
    } finally {
      setLoadingActivity(false);
    }
  };

  const requestRoleChange = (target: AdminUserDirectoryItem, nextRole: AppRole) => {
    setConfirmModal({
      title: `Change role for @${target.username}?`,
      description: `This will change @${target.username} from ${formatRoleLabel(
        target.role
      )} to ${formatRoleLabel(nextRole)} and record an entry in the security audit log.`,
      confirmLabel: `Set ${formatRoleLabel(nextRole)}`,
      destructive: nextRole === "user" || nextRole === "admin",
      onConfirm: async () => {
        const res = await adminUpdateUserRoleAction({
          targetUserId: target.id,
          role: nextRole,
        });
        if (!res.success) {
          setFeedback({
            type: "error",
            text: res.error || "Role update denied.",
          });
          return;
        }
        setUsers((prev) =>
          prev.map((u) => (u.id === target.id ? { ...u, role: nextRole } : u))
        );
        setFeedback({
          type: "success",
          text: `Updated @${target.username} to ${formatRoleLabel(nextRole)}.`,
        });
        router.refresh();
      },
    });
  };

  const handleIssueSuspension = (e: React.FormEvent) => {
    e.preventDefault();
    if (!suspendTarget) return;
    const target = suspendTarget;
    const reason = suspendReason.trim();
    if (reason.length < 3) {
      setFeedback({
        type: "error",
        text: "Please provide a reason of at least 3 characters.",
      });
      return;
    }

    setConfirmModal({
      title: `Confirm ${suspendType.replace(/_/g, " ")} for @${target.username}`,
      description: `Apply ${suspendType.replace(/_/g, " ")} to @${target.username}? Reason: "${reason}"`,
      confirmLabel: "Apply Restriction",
      destructive: suspendType !== "warning",
      onConfirm: async () => {
        const res = await issueUserRestrictionAction({
          targetUserId: target.id,
          restrictionType: suspendType,
          reason,
          durationHours:
            suspendType === "temporary_suspension" ? suspendHours : null,
        });
        if (!res.success) {
          setFeedback({
            type: "error",
            text: res.error || "Could not apply account restriction.",
          });
          return;
        }
        setSuspendTarget(null);
        setSuspendReason("");
        setFeedback({
          type: "success",
          text: `Applied ${suspendType.replace(/_/g, " ")} to @${target.username}.`,
        });
        await handleUserSearch();
        router.refresh();
      },
    });
  };

  const requestRestoreAccount = (target: AdminUserDirectoryItem) => {
    if (!target.activeRestrictionId) return;
    const restrictionId = target.activeRestrictionId;
    setConfirmModal({
      title: `Restore @${target.username}?`,
      description: `Revoke the active ${target.activeRestrictionType?.replace(
        /_/g,
        " "
      )} and restore full account access for @${target.username}.`,
      confirmLabel: "Restore Account",
      onConfirm: async () => {
        const res = await revokeUserRestrictionAction({
          restrictionId,
          reason: "Account restored from Admin Dashboard",
        });
        if (!res.success) {
          setFeedback({
            type: "error",
            text: res.error || "Failed to restore account.",
          });
          return;
        }
        setFeedback({
          type: "success",
          text: `Restored @${target.username}.`,
        });
        await handleUserSearch();
        router.refresh();
      },
    });
  };

  const handleSavePlatformSettings = () => {
    if (!isSuperAdmin) return;
    const executeSave = async () => {
      const res = await adminUpdatePlatformSettingsAction(platformSettings);
      if (!res.success) {
        setFeedback({
          type: "error",
          text: res.error || "Failed to save platform settings.",
        });
        return;
      }
      if (res.settings) setPlatformSettings(res.settings);
      setFeedback({
        type: "success",
        text: "Global platform settings saved and logged to the security audit trail.",
      });
      router.refresh();
    };

    if (
      platformSettings.maintenanceMode ||
      !platformSettings.registrationEnabled
    ) {
      setConfirmModal({
        title: "Confirm Global Platform Change",
        description:
          "You are updating a high-impact global platform toggle (Maintenance Mode or Registration Access). Proceed?",
        confirmLabel: "Save Platform Settings",
        destructive: true,
        onConfirm: executeSave,
      });
    } else {
      startTransition(() => {
        void executeSave();
      });
    }
  };

  const executeConfirmedAction = () => {
    if (!confirmModal) return;
    const action = confirmModal.onConfirm;
    setConfirmModal(null);
    startTransition(() => {
      void action();
    });
  };

  const roleBadgeClass = (role: AppRole) => {
    switch (role) {
      case "super_admin":
        return "border-amber-400/40 bg-amber-400/15 text-amber-300";
      case "admin":
        return "border-sky-400/40 bg-sky-400/15 text-sky-300";
      case "moderator":
        return "border-primary/40 bg-primary/15 text-primary";
      default:
        return "border-white/10 bg-white/5 text-zinc-400";
    }
  };

  const tabs: Array<{
    id: AdminTab;
    label: string;
    icon: typeof Activity;
    badge?: number;
  }> = [
    { id: "overview", label: "Overview", icon: Activity },
    { id: "users", label: "Users & Roles", icon: Users, badge: stats.totalUsers },
    {
      id: "moderation",
      label: "Moderation",
      icon: Flag,
      badge: stats.pendingReportsCount,
    },
    { id: "settings", label: "Platform Settings", icon: Sliders },
    {
      id: "audit",
      label: "Security & Audit Logs",
      icon: History,
      badge: initialAuditLogs.length,
    },
  ];

  return (
    <div className="mx-auto w-full max-w-6xl space-y-6 pb-16">
      {/* Header Banner */}
      <section className="relative overflow-hidden rounded-3xl border border-[#1e253d] bg-gradient-to-br from-[#12172a] via-[#101424] to-[#0c101d] p-6 md:p-8 shadow-2xl">
        <div className="flex flex-col gap-4 md:flex-row md:items-center md:justify-between">
          <div className="space-y-2">
            <div className="inline-flex items-center gap-2 rounded-full border border-white/10 bg-white/5 px-3 py-1 text-[11px] font-bold uppercase tracking-wider text-zinc-200">
              {isSuperAdmin ? (
                <>
                  <Crown className="h-3.5 w-3.5 text-amber-400" />
                  <span className="text-amber-300">Super Admin Control Center</span>
                </>
              ) : (
                <>
                  <ShieldCheck className="h-3.5 w-3.5 text-sky-400" />
                  <span className="text-sky-300">Administrator Dashboard</span>
                </>
              )}
            </div>
            <h1 className="text-2xl md:text-3xl font-extrabold tracking-tight text-white">
              Nayozu Administration
            </h1>
            <p className="max-w-2xl text-xs sm:text-sm text-zinc-400 leading-relaxed">
              Manage registered accounts, enforce community moderation policies,
              inspect audit trails, and configure global platform settings with
              server-verified RBAC.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2.5">
            <Link
              href="/moderation"
              className="inline-flex items-center gap-2 rounded-xl border border-white/10 bg-white/5 px-4 py-2 text-xs font-semibold text-zinc-200 hover:bg-white/10 transition-colors"
            >
              <ShieldAlert className="h-3.5 w-3.5 text-amber-400" />
              Moderation Queue
            </Link>
            <Link
              href="/settings"
              className="inline-flex items-center gap-2 rounded-xl border border-white/10 bg-white/5 px-4 py-2 text-xs font-semibold text-zinc-200 hover:bg-white/10 transition-colors"
            >
              <Settings className="h-3.5 w-3.5 text-zinc-400" />
              Personal Settings
            </Link>
          </div>
        </div>
      </section>

      {/* Feedback Banner */}
      {feedback && (
        <div
          role="status"
          className={cn(
            "flex items-center justify-between gap-3 rounded-2xl border px-4 py-3 text-xs font-medium",
            feedback.type === "success"
              ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-200"
              : "border-rose-500/30 bg-rose-500/10 text-rose-200"
          )}
        >
          <div className="flex items-center gap-2">
            {feedback.type === "success" ? (
              <CheckCircle2 className="h-4 w-4 text-emerald-400 shrink-0" />
            ) : (
              <XCircle className="h-4 w-4 text-rose-400 shrink-0" />
            )}
            <span>{feedback.text}</span>
          </div>
          <button
            type="button"
            onClick={() => setFeedback(null)}
            className="text-[11px] underline opacity-80 hover:opacity-100"
          >
            Dismiss
          </button>
        </div>
      )}

      {/* Navigation Tabs */}
      <nav
        aria-label="Admin sections"
        className="flex flex-wrap items-center gap-2 border-b border-[#1c2338] pb-3"
      >
        {tabs.map((tab) => {
          const Icon = tab.icon;
          const active = activeTab === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              onClick={() => {
                setFeedback(null);
                setActiveTab(tab.id);
              }}
              className={cn(
                "inline-flex items-center gap-2 rounded-xl px-4 py-2 text-xs font-semibold transition-all",
                active
                  ? "bg-primary text-primary-foreground shadow-md shadow-primary/25"
                  : "border border-[#1c2338] bg-[#101422] text-zinc-400 hover:border-white/15 hover:text-white"
              )}
            >
              <Icon className="h-3.5 w-3.5" aria-hidden="true" />
              <span>{tab.label}</span>
              {typeof tab.badge === "number" && (
                <span
                  className={cn(
                    "rounded-full px-1.5 py-0.5 text-[10px] font-bold",
                    active
                      ? "bg-black/20 text-primary-foreground"
                      : "bg-white/10 text-zinc-300"
                  )}
                >
                  {tab.badge}
                </span>
              )}
            </button>
          );
        })}
      </nav>

      {/* ================================================================== */}
      {/* TAB 1: OVERVIEW                                                    */}
      {/* ================================================================== */}
      {activeTab === "overview" && (
        <div className="space-y-6">
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
            <div className="rounded-2xl border border-[#1d243b] bg-[#101422] p-5">
              <div className="flex items-center justify-between text-xs text-zinc-400">
                <span>Registered Users</span>
                <Users className="h-4 w-4 text-primary" />
              </div>
              <p className="mt-2 text-3xl font-extrabold text-white">
                {stats.totalUsers.toLocaleString()}
              </p>
              <p className="mt-1 text-[11px] text-zinc-500">
                {stats.activeUsersLast30Days !== null
                  ? `${stats.activeUsersLast30Days.toLocaleString()} signed in (30d)`
                  : "Apply Super Admin migration for 30d sign-in counts"}
              </p>
            </div>

            <div className="rounded-2xl border border-[#1d243b] bg-[#101422] p-5">
              <div className="flex items-center justify-between text-xs text-zinc-400">
                <span>Anime &amp; Manga Catalog</span>
                <Film className="h-4 w-4 text-sky-400" />
              </div>
              <p className="mt-2 text-3xl font-extrabold text-white">
                {stats.animeSeriesCount.toLocaleString()}
              </p>
              <p className="mt-1 text-[11px] text-zinc-500">
                Series/OVAs · {stats.mangaCount.toLocaleString()} Manga/Manhwa
              </p>
            </div>

            <div className="rounded-2xl border border-[#1d243b] bg-[#101422] p-5">
              <div className="flex items-center justify-between text-xs text-zinc-400">
                <span>Anime Film Catalog</span>
                <Clapperboard className="h-4 w-4 text-amber-400" />
              </div>
              <p className="mt-2 text-3xl font-extrabold text-white">
                {stats.animeMoviesCount.toLocaleString()}
              </p>
              <p className="mt-1 text-[11px] text-zinc-500">
                Feature-length anime films indexed
              </p>
            </div>

            <div className="rounded-2xl border border-[#1d243b] bg-[#101422] p-5">
              <div className="flex items-center justify-between text-xs text-zinc-400">
                <span>Pending Reports</span>
                <Flag className="h-4 w-4 text-rose-400" />
              </div>
              <p className="mt-2 text-3xl font-extrabold text-white">
                {stats.pendingReportsCount.toLocaleString()}
              </p>
              <p className="mt-1 text-[11px] text-zinc-500">
                {stats.activeSuspensionsCount} active account suspensions
              </p>
            </div>
          </div>

          <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
            <div className="rounded-2xl border border-[#1d243b] bg-[#101422] p-5 space-y-1">
              <div className="flex items-center gap-2 text-xs text-zinc-400">
                <MessageSquare className="h-4 w-4 text-primary" />
                <span>Community Discussions</span>
              </div>
              <p className="text-2xl font-extrabold text-white">
                {stats.discussionsCount.toLocaleString()}
              </p>
            </div>
            <div className="rounded-2xl border border-[#1d243b] bg-[#101422] p-5 space-y-1">
              <div className="flex items-center gap-2 text-xs text-zinc-400">
                <CheckCircle2 className="h-4 w-4 text-emerald-400" />
                <span>Member Reviews</span>
              </div>
              <p className="text-2xl font-extrabold text-white">
                {stats.reviewsCount.toLocaleString()}
              </p>
            </div>
            <div className="rounded-2xl border border-[#1d243b] bg-[#101422] p-5 space-y-1">
              <div className="flex items-center gap-2 text-xs text-zinc-400">
                <Activity className="h-4 w-4 text-sky-400" />
                <span>Media Comments</span>
              </div>
              <p className="text-2xl font-extrabold text-white">
                {stats.commentsCount.toLocaleString()}
              </p>
            </div>
          </div>
        </div>
      )}

      {/* ================================================================== */}
      {/* TAB 2: USER MANAGEMENT & ROLES                                     */}
      {/* ================================================================== */}
      {activeTab === "users" && (
        <div className="space-y-5">
          <form
            onSubmit={handleUserSearch}
            className="flex flex-col gap-3 rounded-2xl border border-[#1d243b] bg-[#101422] p-4 sm:flex-row sm:items-center"
          >
            <div className="relative flex-1">
              <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-zinc-500" />
              <input
                type="search"
                value={userSearch}
                onChange={(e) => setUserSearch(e.target.value)}
                placeholder="Search by username, display name, or email..."
                className="w-full rounded-xl border border-white/10 bg-[#151a2c] py-2 pl-9 pr-3 text-xs text-white placeholder:text-zinc-500"
              />
            </div>
            <button
              type="submit"
              disabled={searchingUsers}
              className="inline-flex items-center justify-center gap-2 rounded-xl bg-primary px-4 py-2 text-xs font-bold text-primary-foreground hover:brightness-110 disabled:opacity-60"
            >
              {searchingUsers && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
              Search Users
            </button>
          </form>

          <div className="space-y-2.5">
            {users.length === 0 ? (
              <div className="rounded-2xl border border-[#1d243b] bg-[#101422] p-10 text-center text-xs text-zinc-400">
                No matching user accounts found.
              </div>
            ) : (
              users.map((u) => {
                const isSelf = u.id === viewerId;
                const canRestrict = evaluateRestrictionPermission({
                  actorId: viewerId,
                  actorRole: viewerRole,
                  targetUserId: u.id,
                  targetRole: u.role,
                }).allowed;

                return (
                  <div
                    key={u.id}
                    className="flex flex-col gap-4 rounded-2xl border border-[#1d243b] bg-[#101422] p-4 lg:flex-row lg:items-center lg:justify-between"
                  >
                    <div className="min-w-0 space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <p className="text-sm font-bold text-white">
                          {u.displayName || `@${u.username}`}
                        </p>
                        <span className="text-xs text-zinc-400">
                          @{u.username}
                        </span>
                        <span
                          className={cn(
                            "rounded-md border px-2 py-0.5 text-[10px] font-bold uppercase tracking-wider",
                            roleBadgeClass(u.role)
                          )}
                        >
                          {formatRoleLabel(u.role)}
                        </span>
                        {u.activeRestrictionId && (
                          <span className="rounded-md border border-rose-500/40 bg-rose-500/15 px-2 py-0.5 text-[10px] font-bold uppercase text-rose-300">
                            Suspended
                          </span>
                        )}
                        {u.profileVisibility === "private" && (
                          <span className="rounded-md border border-white/10 bg-white/5 px-1.5 py-0.5 text-[10px] text-zinc-400">
                            Private Profile
                          </span>
                        )}
                      </div>
                      <p className="text-[11px] text-zinc-500">
                        {u.email ? `${u.email} · ` : ""}
                        Joined{" "}
                        {u.createdAt
                          ? new Date(u.createdAt).toLocaleDateString()
                          : "Unknown"}
                        {u.lastSignInAt
                          ? ` · Last sign-in ${new Date(
                              u.lastSignInAt
                            ).toLocaleDateString()}`
                          : ""}
                      </p>
                    </div>

                    <div className="flex flex-wrap items-center gap-2">
                      {/* Role Controls (respects 4-tier hierarchy) */}
                      {(["user", "moderator", "admin"] as const).map((r) => {
                        const allowed =
                          u.role !== r &&
                          evaluateRoleChangePermission({
                            actorId: viewerId,
                            actorRole: viewerRole,
                            targetUserId: u.id,
                            targetCurrentRole: u.role,
                            nextRole: r,
                          }).allowed;

                        return (
                          <button
                            key={r}
                            type="button"
                            disabled={isPending || !allowed}
                            onClick={() => requestRoleChange(u, r)}
                            className={cn(
                              "rounded-lg border px-2.5 py-1 text-[11px] font-semibold transition-colors",
                              u.role === r
                                ? "border-primary/60 bg-primary/20 text-primary"
                                : allowed
                                ? "border-white/10 bg-white/5 text-zinc-300 hover:border-primary/40 hover:text-white"
                                : "border-white/5 bg-white/[0.02] text-zinc-600 cursor-not-allowed"
                            )}
                          >
                            {formatRoleLabel(r)}
                          </button>
                        );
                      })}

                      {/* Suspend / Restore */}
                      {u.activeRestrictionId && canRestrict ? (
                        <button
                          type="button"
                          disabled={isPending}
                          onClick={() => requestRestoreAccount(u)}
                          className="inline-flex items-center gap-1 rounded-lg border border-emerald-500/40 bg-emerald-500/15 px-2.5 py-1 text-[11px] font-semibold text-emerald-300 hover:bg-emerald-500/25"
                        >
                          <RotateCcw className="h-3 w-3" />
                          Restore
                        </button>
                      ) : (
                        !isSelf &&
                        canRestrict && (
                          <button
                            type="button"
                            disabled={isPending}
                            onClick={() => {
                              setSuspendTarget(u);
                              setSuspendType("temporary_suspension");
                              setSuspendHours(24);
                              setSuspendReason("");
                            }}
                            className="inline-flex items-center gap-1 rounded-lg border border-rose-500/35 bg-rose-500/10 px-2.5 py-1 text-[11px] font-semibold text-rose-300 hover:bg-rose-500/20"
                          >
                            <Ban className="h-3 w-3" />
                            Restrict
                          </button>
                        )
                      )}

                      <button
                        type="button"
                        onClick={() => void handleInspectUser(u)}
                        className="inline-flex items-center gap-1 rounded-lg border border-white/10 bg-white/5 px-2.5 py-1 text-[11px] font-semibold text-zinc-300 hover:bg-white/10 hover:text-white"
                      >
                        <Activity className="h-3 w-3" />
                        Inspect
                      </button>
                    </div>
                  </div>
                );
              })
            )}
          </div>

          {/* User Activity Inspector Card */}
          {inspectedUser && (
            <div className="rounded-3xl border border-primary/30 bg-[#12172a] p-6 space-y-4">
              <div className="flex items-center justify-between gap-2 border-b border-white/10 pb-3">
                <div>
                  <h3 className="text-base font-bold text-white">
                    Account Activity: @{inspectedUser.username}
                  </h3>
                  <p className="text-xs text-zinc-400">
                    ID: <code>{inspectedUser.id}</code>
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => setInspectedUser(null)}
                  className="rounded-lg p-1.5 text-zinc-400 hover:bg-white/10 hover:text-white"
                  aria-label="Close account inspector"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>

              {loadingActivity || !inspectedActivity ? (
                <div className="flex items-center gap-2 py-4 text-xs text-zinc-400">
                  <Loader2 className="h-4 w-4 animate-spin text-primary" />
                  Loading verified account activity...
                </div>
              ) : (
                <div className="space-y-4">
                  <div className="grid grid-cols-2 gap-3 sm:grid-cols-6">
                    {[
                      ["Library", inspectedActivity.libraryCount],
                      ["Ratings", inspectedActivity.ratingsCount],
                      ["Reviews", inspectedActivity.reviewsCount],
                      ["Discussions", inspectedActivity.discussionsCount],
                      ["Comments", inspectedActivity.commentsCount],
                      ["Reports Filed", inspectedActivity.reportsFiledCount],
                    ].map(([label, val]) => (
                      <div
                        key={String(label)}
                        className="rounded-xl border border-white/10 bg-[#0e1220] p-3 text-center"
                      >
                        <p className="text-[11px] text-zinc-400">{label}</p>
                        <p className="mt-1 text-lg font-extrabold text-white">
                          {val}
                        </p>
                      </div>
                    ))}
                  </div>

                  {inspectedActivity.restrictions.length > 0 && (
                    <div className="space-y-2">
                      <p className="text-xs font-bold text-zinc-300">
                        Restriction History
                      </p>
                      {inspectedActivity.restrictions.map((r) => (
                        <div
                          key={r.id}
                          className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-white/10 bg-[#0e1220] px-3.5 py-2.5 text-xs"
                        >
                          <div>
                            <span className="font-semibold text-white">
                              {r.restrictionType.replace(/_/g, " ")}
                            </span>{" "}
                            <span className="text-zinc-400">({r.status})</span>
                            <p className="text-[11px] text-zinc-400 mt-0.5">
                              {r.reason}
                            </p>
                          </div>
                          <span className="text-[11px] text-zinc-500">
                            {new Date(r.createdAt).toLocaleString()}
                          </span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {/* ================================================================== */}
      {/* TAB 3: COMMUNITY MODERATION (REUSES EXISTING MODERATION ACTIONS)   */}
      {/* ================================================================== */}
      {activeTab === "moderation" && (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-2">
              {["open", "resolved", "dismissed", "all"].map((st) => (
                <button
                  key={st}
                  type="button"
                  onClick={() => setReportFilter(st)}
                  className={cn(
                    "rounded-xl px-3 py-1.5 text-xs font-semibold capitalize transition-colors",
                    reportFilter === st
                      ? "bg-primary/20 text-primary border border-primary/40"
                      : "border border-white/10 bg-[#101422] text-zinc-400 hover:text-white"
                  )}
                >
                  {st}
                </button>
              ))}
            </div>
            <Link
              href="/moderation"
              className="text-xs font-semibold text-primary hover:underline"
            >
              Open Full Moderation Console →
            </Link>
          </div>

          {filteredReports.length === 0 ? (
            <div className="rounded-2xl border border-[#1d243b] bg-[#101422] p-10 text-center text-xs text-zinc-400">
              No reports matching this filter.
            </div>
          ) : (
            <div className="space-y-3">
              {filteredReports.map((rep) => (
                <div
                  key={rep.id}
                  className="rounded-2xl border border-[#1d243b] bg-[#101422] p-5 space-y-3"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-2 text-xs">
                      <span className="rounded-md bg-rose-500/15 border border-rose-500/30 px-2 py-0.5 text-[10px] font-bold uppercase text-rose-300">
                        {rep.category.replace(/_/g, " ")}
                      </span>
                      <span className="rounded-md bg-white/10 px-2 py-0.5 text-[10px] font-semibold uppercase text-zinc-200">
                        {rep.contentType.replace(/_/g, " ")}
                      </span>
                      <span className="text-zinc-400">
                        Reported by <strong className="text-white">@{rep.reporter.username}</strong>{" "}
                        against <strong className="text-white">@{rep.targetAuthor.username}</strong>
                      </span>
                    </div>
                    <span className="text-[11px] text-zinc-500">
                      {new Date(rep.createdAt).toLocaleString()}
                    </span>
                  </div>

                  <p className="rounded-xl border border-white/5 bg-[#0d101c] p-3 text-xs text-zinc-300 leading-relaxed">
                    {rep.contentPreview}
                  </p>

                  <div className="flex flex-wrap items-center gap-2">
                    <input
                      type="text"
                      value={notesByReport[rep.id] ?? rep.resolutionNotes ?? ""}
                      onChange={(e) =>
                        setNotesByReport((prev) => ({
                          ...prev,
                          [rep.id]: e.target.value,
                        }))
                      }
                      placeholder="Optional resolution notes..."
                      className="min-w-[200px] flex-1 rounded-xl border border-white/10 bg-[#151a2c] px-3 py-1.5 text-xs text-white"
                    />

                    {rep.contentType !== "profile" && (
                      <button
                        type="button"
                        disabled={isPending}
                        onClick={() =>
                          startTransition(async () => {
                            const res = await moderateContentAction({
                              targetType: rep.contentType as
                                | "review"
                                | "discussion"
                                | "discussion_reply"
                                | "comment",
                              targetId: rep.contentId,
                              action: rep.isHidden ? "restore" : "hide",
                              reason:
                                notesByReport[rep.id] ||
                                "Moderated via Admin Dashboard",
                            });
                            setFeedback({
                              type: res.success ? "success" : "error",
                              text: res.success
                                ? rep.isHidden
                                  ? "Content restored."
                                  : "Content hidden."
                                : res.error || "Moderation action failed.",
                            });
                            router.refresh();
                          })
                        }
                        className="inline-flex items-center gap-1 rounded-xl border border-white/10 bg-white/5 px-3 py-1.5 text-xs font-semibold text-zinc-200 hover:bg-white/10"
                      >
                        {rep.isHidden ? (
                          <Eye className="h-3.5 w-3.5" />
                        ) : (
                          <EyeOff className="h-3.5 w-3.5" />
                        )}
                        {rep.isHidden ? "Unhide" : "Hide"}
                      </button>
                    )}

                    {rep.contentType === "discussion" && (
                      <button
                        type="button"
                        disabled={isPending}
                        onClick={() =>
                          startTransition(async () => {
                            const res = await moderateContentAction({
                              targetType: "discussion",
                              targetId: rep.contentId,
                              action: rep.isLocked ? "unlock" : "lock",
                              reason:
                                notesByReport[rep.id] ||
                                "Thread lock toggled via Admin Dashboard",
                            });
                            setFeedback({
                              type: res.success ? "success" : "error",
                              text: res.success
                                ? rep.isLocked
                                  ? "Discussion unlocked."
                                  : "Discussion locked."
                                : res.error || "Could not update discussion lock.",
                            });
                            router.refresh();
                          })
                        }
                        className="inline-flex items-center gap-1 rounded-xl border border-white/10 bg-white/5 px-3 py-1.5 text-xs font-semibold text-zinc-200 hover:bg-white/10"
                      >
                        {rep.isLocked ? (
                          <Unlock className="h-3.5 w-3.5" />
                        ) : (
                          <Lock className="h-3.5 w-3.5" />
                        )}
                        {rep.isLocked ? "Unlock" : "Lock"}
                      </button>
                    )}

                    {(["resolved", "dismissed"] as const).map((nextStatus) => (
                      <button
                        key={nextStatus}
                        type="button"
                        disabled={isPending || rep.status === nextStatus}
                        onClick={() =>
                          startTransition(async () => {
                            const res = await resolveReportAction({
                              reportId: rep.id,
                              status: nextStatus,
                              resolutionNotes: notesByReport[rep.id],
                            });
                            setFeedback({
                              type: res.success ? "success" : "error",
                              text: res.success
                                ? `Report marked ${nextStatus}.`
                                : res.error || "Could not update report.",
                            });
                            router.refresh();
                          })
                        }
                        className="rounded-xl border border-primary/40 bg-primary/15 px-3 py-1.5 text-xs font-semibold capitalize text-primary hover:bg-primary/25 disabled:opacity-50"
                      >
                        {nextStatus}
                      </button>
                    ))}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* ================================================================== */}
      {/* TAB 4: GLOBAL PLATFORM SETTINGS (SUPER ADMIN WRITE ONLY)           */}
      {/* ================================================================== */}
      {activeTab === "settings" && (
        <div className="rounded-3xl border border-[#1d243b] bg-[#101422] p-6 space-y-6">
          <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between border-b border-white/10 pb-4">
            <div>
              <h2 className="text-lg font-bold text-white">
                Global Platform Settings
              </h2>
              <p className="text-xs text-zinc-400">
                Site-wide configuration stored in{" "}
                <code>public.platform_settings</code> — strictly separated from
                personal user preferences.
              </p>
            </div>
            <span
              className={cn(
                "inline-flex items-center gap-1.5 self-start rounded-full border px-3 py-1 text-[11px] font-bold",
                isSuperAdmin
                  ? "border-amber-400/40 bg-amber-400/15 text-amber-300"
                  : "border-white/10 bg-white/5 text-zinc-400"
              )}
            >
              {isSuperAdmin ? (
                <>
                  <Crown className="h-3.5 w-3.5" />
                  Super Admin Editable
                </>
              ) : (
                <>
                  <Lock className="h-3.5 w-3.5" />
                  Read-Only (Super Admin Required)
                </>
              )}
            </span>
          </div>

          {!platformSettingsAvailable && (
            <div className="rounded-2xl border border-amber-500/30 bg-amber-500/10 p-4 text-xs text-amber-200">
              <strong className="font-bold">Migration Notice:</strong>{" "}
              <code>public.platform_settings</code> is not yet present in the
              connected database. Apply{" "}
              <code>20261204000000_super_admin_system.sql</code> to enable live
              persistence.
            </div>
          )}

          <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
            {(
              [
                [
                  "maintenanceMode",
                  "Maintenance Mode",
                  "Pause standard access and display a maintenance notice.",
                ],
                [
                  "registrationEnabled",
                  "Open User Registration",
                  "Allow new visitors to create Nayozu accounts.",
                ],
                [
                  "communityPostingEnabled",
                  "Community Posting",
                  "Allow members to publish discussions, reviews, and comments.",
                ],
                [
                  "watchTogetherEnabled",
                  "Watch Together Rooms",
                  "Enable Watch Together rooms and friend invitations.",
                ],
              ] as const
            ).map(([key, label, desc]) => (
              <label
                key={key}
                className="flex items-start justify-between gap-4 rounded-2xl border border-white/10 bg-[#14192a] p-4 cursor-pointer"
              >
                <div className="space-y-1">
                  <p className="text-xs font-bold text-white">{label}</p>
                  <p className="text-[11px] text-zinc-400">{desc}</p>
                </div>
                <input
                  type="checkbox"
                  disabled={!isSuperAdmin || isPending}
                  checked={Boolean(platformSettings[key])}
                  onChange={(e) =>
                    setPlatformSettings((prev) => ({
                      ...prev,
                      [key]: e.target.checked,
                    }))
                  }
                  className="mt-1 h-4 w-4 accent-[hsl(var(--primary))]"
                />
              </label>
            ))}
          </div>

          <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
            <div className="space-y-1.5">
              <label className="text-xs font-semibold text-zinc-300">
                Global Announcement Banner (optional)
              </label>
              <input
                type="text"
                maxLength={280}
                disabled={!isSuperAdmin || isPending}
                value={platformSettings.announcementBanner}
                onChange={(e) =>
                  setPlatformSettings((prev) => ({
                    ...prev,
                    announcementBanner: e.target.value,
                  }))
                }
                placeholder="Leave blank to hide announcement banner..."
                className="w-full rounded-xl border border-white/10 bg-[#14192a] px-3 py-2 text-xs text-white disabled:opacity-60"
              />
            </div>

            <div className="space-y-1.5">
              <label className="text-xs font-semibold text-zinc-300">
                Default New User Profile Visibility
              </label>
              <select
                disabled={!isSuperAdmin || isPending}
                value={platformSettings.defaultNewUserVisibility}
                onChange={(e) =>
                  setPlatformSettings((prev) => ({
                    ...prev,
                    defaultNewUserVisibility:
                      e.target.value === "private" ? "private" : "public",
                  }))
                }
                className="w-full rounded-xl border border-white/10 bg-[#14192a] px-3 py-2 text-xs text-white disabled:opacity-60"
              >
                <option value="public">Public</option>
                <option value="private">Private</option>
              </select>
            </div>
          </div>

          {isSuperAdmin && (
            <div className="flex justify-end pt-2">
              <button
                type="button"
                disabled={isPending}
                onClick={handleSavePlatformSettings}
                className="inline-flex items-center gap-2 rounded-xl bg-primary px-5 py-2.5 text-xs font-bold text-primary-foreground shadow-md shadow-primary/25 hover:brightness-110 disabled:opacity-60"
              >
                {isPending && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                Save Global Platform Settings
              </button>
            </div>
          )}
        </div>
      )}

      {/* ================================================================== */}
      {/* TAB 5: SECURITY & AUDIT LOGS                                       */}
      {/* ================================================================== */}
      {activeTab === "audit" && (
        <div className="rounded-3xl border border-[#1d243b] bg-[#101422] p-6 space-y-4">
          <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between border-b border-white/10 pb-4">
            <div>
              <h2 className="text-base font-bold text-white">
                Security &amp; Privileged Audit Trail ({filteredLogs.length})
              </h2>
              <p className="text-xs text-zinc-400">
                Append-only log of role updates, restrictions, content
                moderation, and global platform changes. Sensitive tokens and
                passwords are never recorded.
              </p>
            </div>
            <input
              type="search"
              value={auditFilter}
              onChange={(e) => setAuditFilter(e.target.value)}
              placeholder="Filter logs by actor, action, target..."
              className="w-full sm:w-64 rounded-xl border border-white/10 bg-[#151a2c] px-3 py-1.5 text-xs text-white"
            />
          </div>

          {filteredLogs.length === 0 ? (
            <p className="py-8 text-center text-xs text-zinc-400">
              No audit log entries match this filter.
            </p>
          ) : (
            <div className="space-y-2">
              {filteredLogs.map((log) => (
                <div
                  key={log.id}
                  className="flex flex-col gap-2 rounded-xl border border-white/10 bg-[#14192a] px-4 py-3 text-xs sm:flex-row sm:items-center sm:justify-between"
                >
                  <div className="space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-bold text-white">
                        @{log.actorUsername}
                      </span>
                      <span
                        className={cn(
                          "rounded border px-1.5 py-0.5 text-[10px] font-bold uppercase",
                          roleBadgeClass(log.actorRole)
                        )}
                      >
                        {formatRoleLabel(log.actorRole)}
                      </span>
                      <span className="rounded bg-white/10 px-2 py-0.5 font-mono text-[11px] text-zinc-200">
                        {log.actionType}
                      </span>
                      <span className="text-zinc-400">
                        on {log.targetType} ({log.targetId.slice(0, 12)})
                      </span>
                    </div>
                    {log.reason && (
                      <p className="text-[11px] text-zinc-400">{log.reason}</p>
                    )}
                  </div>
                  <span className="shrink-0 text-[11px] text-zinc-500">
                    {new Date(log.createdAt).toLocaleString()}
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Restriction Dialog */}
      {suspendTarget && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Restrict user account"
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 backdrop-blur-sm"
        >
          <form
            onSubmit={handleIssueSuspension}
            className="w-full max-w-md rounded-3xl border border-[#242c47] bg-[#121626] p-6 space-y-4 shadow-2xl"
          >
            <div className="flex items-center justify-between">
              <h3 className="text-base font-bold text-white">
                Restrict @{suspendTarget.username}
              </h3>
              <button
                type="button"
                onClick={() => setSuspendTarget(null)}
                className="rounded-lg p-1 text-zinc-400 hover:bg-white/10 hover:text-white"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="space-y-1.5">
              <label className="text-xs font-semibold text-zinc-300">
                Action Type
              </label>
              <select
                value={suspendType}
                onChange={(e) =>
                  setSuspendType(
                    e.target.value as
                      | "warning"
                      | "temporary_suspension"
                      | "permanent_suspension"
                  )
                }
                className="w-full rounded-xl border border-white/10 bg-[#181e33] px-3 py-2 text-xs text-white"
              >
                <option value="warning">Warning (Account remains active)</option>
                <option value="temporary_suspension">Temporary Suspension</option>
                <option value="permanent_suspension">Permanent Suspension</option>
              </select>
            </div>

            {suspendType === "temporary_suspension" && (
              <div className="space-y-1.5">
                <label className="text-xs font-semibold text-zinc-300">
                  Duration (Hours)
                </label>
                <input
                  type="number"
                  min={1}
                  max={87600}
                  value={suspendHours}
                  onChange={(e) => setSuspendHours(Number(e.target.value) || 24)}
                  className="w-full rounded-xl border border-white/10 bg-[#181e33] px-3 py-2 text-xs text-white"
                />
              </div>
            )}

            <div className="space-y-1.5">
              <label className="text-xs font-semibold text-zinc-300">
                Reason (recorded in audit log)
              </label>
              <textarea
                rows={3}
                required
                minLength={3}
                maxLength={500}
                value={suspendReason}
                onChange={(e) => setSuspendReason(e.target.value)}
                placeholder="Explain the policy reason for this action..."
                className="w-full rounded-xl border border-white/10 bg-[#181e33] px-3 py-2 text-xs text-white"
              />
            </div>

            <div className="flex items-center justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setSuspendTarget(null)}
                className="rounded-xl border border-white/10 bg-white/5 px-4 py-2 text-xs font-semibold text-zinc-300 hover:bg-white/10"
              >
                Cancel
              </button>
              <button
                type="submit"
                className="rounded-xl bg-rose-600 px-4 py-2 text-xs font-bold text-white hover:bg-rose-500"
              >
                Review &amp; Confirm
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Confirmation Dialog for Destructive / Privileged Operations */}
      {confirmModal && (
        <div
          role="alertdialog"
          aria-modal="true"
          aria-label={confirmModal.title}
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 backdrop-blur-sm"
        >
          <div className="w-full max-w-md rounded-3xl border border-[#242c47] bg-[#121626] p-6 space-y-4 shadow-2xl">
            <div className="flex items-start gap-3">
              <div
                className={cn(
                  "flex h-10 w-10 shrink-0 items-center justify-center rounded-2xl",
                  confirmModal.destructive
                    ? "bg-rose-500/15 text-rose-400"
                    : "bg-primary/15 text-primary"
                )}
              >
                <AlertTriangle className="h-5 w-5" />
              </div>
              <div className="space-y-1">
                <h3 className="text-base font-bold text-white">
                  {confirmModal.title}
                </h3>
                <p className="text-xs leading-relaxed text-zinc-400">
                  {confirmModal.description}
                </p>
              </div>
            </div>

            <div className="flex items-center justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setConfirmModal(null)}
                className="rounded-xl border border-white/10 bg-white/5 px-4 py-2 text-xs font-semibold text-zinc-300 hover:bg-white/10"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={isPending}
                onClick={executeConfirmedAction}
                className={cn(
                  "rounded-xl px-4 py-2 text-xs font-bold transition-colors disabled:opacity-60",
                  confirmModal.destructive
                    ? "bg-rose-600 text-white hover:bg-rose-500"
                    : "bg-primary text-primary-foreground hover:brightness-110"
                )}
              >
                {confirmModal.confirmLabel}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
