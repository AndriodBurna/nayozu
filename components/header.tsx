"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  Flame,
  Bell,
  PanelRight,
  Menu,
  User as UserIcon,
  Users,
  UserPlus,
  UserCheck,
  Bookmark,
  Glasses,
  Heart,
  History,
  Settings,
  LogOut,
  Loader2,
  Library,
  Star,
  MessageSquare,
  MessageCircle,
  ShieldAlert,
  ShieldCheck,
  Crown,
  Globe,
  Tv,
} from "lucide-react";
import SearchBar from "@/components/search-bar";
import AccentSettings from "@/components/accent-settings";
import { useShell } from "@/components/shell-context";
import {
  canAccessAdminDashboard,
  canAccessModerationDashboard,
  formatRoleLabel,
} from "@/lib/admin/rbac";
import {
  getUserNotificationsAction,
  markAllNotificationsReadAction,
  markNotificationReadAction,
} from "@/lib/actions/friendActions";
import type { UserNotificationDTO } from "@/lib/friends/friendsService";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";

export default function Header() {
  const router = useRouter();
  const {
    user,
    userRole,
    signOut,
    rightOpen,
    toggleRight,
    toggleLeft,
    immersiveMode,
  } = useShell();
  const [signingOut, setSigningOut] = useState(false);
  const [notifications, setNotifications] = useState<UserNotificationDTO[]>([]);
  const [unreadCount, setUnreadCount] = useState<number>(0);
  const [incomingRequestsCount, setIncomingRequestsCount] = useState<number>(0);

  const currentUserId = user?.id ?? null;

  const refreshNotifications = useCallback(async () => {
    if (!currentUserId) {
      setNotifications([]);
      setUnreadCount(0);
      setIncomingRequestsCount(0);
      return;
    }
    try {
      const res = await getUserNotificationsAction();
      if (res.success) {
        setNotifications(res.notifications);
        setUnreadCount(res.unreadCount);
        setIncomingRequestsCount(res.incomingFriendRequestsCount);
      }
    } catch {
      /* ignore */
    }
  }, [currentUserId]);

  useEffect(() => {
    void refreshNotifications();
  }, [refreshNotifications]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const handleUpdated = () => {
      void refreshNotifications();
    };
    window.addEventListener("nayozu:friends-updated", handleUpdated);
    window.addEventListener("nayozu:watch-rooms-updated", handleUpdated);
    return () => {
      window.removeEventListener("nayozu:friends-updated", handleUpdated);
      window.removeEventListener("nayozu:watch-rooms-updated", handleUpdated);
    };
  }, [refreshNotifications]);

  const handleNotificationClick = async (n: UserNotificationDTO) => {
    if (!n.isRead) {
      setNotifications((prev) =>
        prev.map((item) => (item.id === n.id ? { ...item, isRead: true } : item))
      );
      setUnreadCount((prev) => Math.max(0, prev - 1));
      void markNotificationReadAction({ notificationId: n.id });
    }
    const rawLink = (n.linkUrl || "").trim();
    const safeLink =
      rawLink.startsWith("/") && !rawLink.startsWith("//") && !rawLink.includes("\\")
        ? rawLink
        : "/profile?tab=friends";
    router.push(safeLink);
  };

  const handleMarkAllRead = async () => {
    setNotifications((prev) => prev.map((item) => ({ ...item, isRead: true })));
    setUnreadCount(0);
    await markAllNotificationsReadAction();
  };

  const badgeTotal = unreadCount + incomingRequestsCount;

  const displayName =
    (user?.user_metadata?.display_name as string | undefined) ||
    (user?.user_metadata?.username as string | undefined) ||
    user?.email?.split("@")[0] ||
    "Account";
  const username =
    (user?.user_metadata?.username as string | undefined) ||
    user?.email?.split("@")[0] ||
    "user";
  const avatarUrl =
    (user?.user_metadata?.avatar_url as string | undefined) || "";
  const canModerate = canAccessModerationDashboard(userRole);
  const canAdmin = canAccessAdminDashboard(userRole);
  const isSuperAdmin = userRole === "super_admin";

  const handleSignOut = async () => {
    if (signingOut) return;
    setSigningOut(true);
    try {
      await signOut();
      router.push("/");
      router.refresh();
    } finally {
      setSigningOut(false);
    }
  };

  return (
    <header
      data-immersive-hidden={immersiveMode ? "true" : undefined}
      style={immersiveMode ? { display: "none" } : undefined}
      className="sticky top-0 z-40 flex h-16 w-full items-center justify-between border-b border-[#1a1f30] bg-[#0b0e17]/95 px-4 backdrop-blur-md md:px-6"
    >
      {/* Mobile Menu Toggle & Logo */}
      <div className="flex items-center gap-3">
        <button
          type="button"
          onClick={toggleLeft}
          className="flex h-9 w-9 items-center justify-center rounded-xl text-zinc-400 hover:bg-[#151a2a] hover:text-white transition-colors md:hidden"
          aria-label="Toggle navigation menu"
        >
          <Menu className="h-5 w-5" />
        </button>

        <Link href="/" className="flex items-center gap-2">
          <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-primary text-primary-foreground shadow-md transition-colors">
            <Flame className="h-5 w-5 fill-current" />
          </div>
          <span className="text-lg font-bold tracking-tight text-white">
            NAYOZU
          </span>
        </Link>
      </div>

      {/* Center Search Bar */}
      <div className="hidden flex-1 max-w-md mx-4 md:block">
        <SearchBar />
      </div>

      {/* Right Action Icons & User Controls */}
      <div className="flex items-center gap-2">
        {/* Notifications Bell: Strictly Displayed Only for Authenticated Users */}
        {user && (
          <DropdownMenu
            onOpenChange={(open) => {
              if (open) void refreshNotifications();
            }}
          >
            <DropdownMenuTrigger asChild>
              <button
                type="button"
                data-tour="header-notifications"
                className="relative rounded-xl p-2 text-zinc-400 hover:bg-[#151a2a] hover:text-white transition-colors"
                aria-label="Notifications"
                title="Notifications"
              >
                <Bell className="h-4 w-4" />
                {badgeTotal > 0 && (
                  <span className="absolute -top-0.5 -right-0.5 flex h-4 min-w-4 items-center justify-center rounded-full bg-primary px-1 text-[10px] font-bold text-primary-foreground">
                    {badgeTotal > 9 ? "9+" : badgeTotal}
                  </span>
                )}
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent
              align="end"
              className="w-72 rounded-2xl border border-[#1e253d] bg-[#101423] p-2 text-zinc-200 shadow-2xl"
            >
              <div className="flex items-center justify-between px-2 py-1.5">
                <span className="text-xs font-bold text-white">
                  Activity &amp; Notifications
                </span>
                {unreadCount > 0 && (
                  <button
                    type="button"
                    onClick={() => void handleMarkAllRead()}
                    className="text-[11px] font-semibold text-primary hover:underline"
                  >
                    Mark all read
                  </button>
                )}
              </div>
              <DropdownMenuSeparator className="bg-white/10" />

              {incomingRequestsCount > 0 && (
                <>
                  <DropdownMenuItem
                    asChild
                    className="rounded-xl text-xs cursor-pointer focus:bg-[#181e33] focus:text-white"
                  >
                    <Link
                      href="/profile?tab=friends&subtab=incoming"
                      className="flex items-center justify-between gap-2 text-primary font-semibold"
                    >
                      <span className="flex items-center gap-2">
                        <UserPlus className="h-3.5 w-3.5 text-primary" />
                        <span>
                          {incomingRequestsCount} Pending Friend Request
                          {incomingRequestsCount === 1 ? "" : "s"}
                        </span>
                      </span>
                      <span className="rounded-full bg-primary/20 px-1.5 py-0.2 text-[10px] font-bold">
                        View
                      </span>
                    </Link>
                  </DropdownMenuItem>
                  <DropdownMenuSeparator className="bg-white/10" />
                </>
              )}

              {notifications.length > 0 && (
                <>
                  <div className="max-h-52 overflow-y-auto space-y-1 py-1">
                    {notifications.slice(0, 6).map((n) => (
                      <DropdownMenuItem
                        key={n.id}
                        onSelect={(e) => {
                          e.preventDefault();
                          void handleNotificationClick(n);
                        }}
                        className={`rounded-xl text-xs cursor-pointer flex items-start gap-2.5 p-2 focus:bg-[#181e33] focus:text-white ${
                          !n.isRead ? "bg-primary/10 border border-primary/25" : ""
                        }`}
                      >
                        {n.notificationType === "friend_request_accepted" ? (
                          <UserCheck className="h-3.5 w-3.5 shrink-0 text-emerald-400 mt-0.5" />
                        ) : n.notificationType === "watch_room_invite_received" ? (
                          <Tv className="h-3.5 w-3.5 shrink-0 text-primary mt-0.5" />
                        ) : (
                          <UserPlus className="h-3.5 w-3.5 shrink-0 text-primary mt-0.5" />
                        )}
                        <div className="min-w-0 flex-1">
                          <p className="font-semibold text-white leading-snug">
                            {n.title}
                          </p>
                          {n.body && (
                            <p className="text-[11px] text-zinc-400 line-clamp-2 mt-0.5">
                              {n.body}
                            </p>
                          )}
                        </div>
                      </DropdownMenuItem>
                    ))}
                  </div>
                  <DropdownMenuSeparator className="bg-white/10" />
                </>
              )}

              <DropdownMenuItem
                asChild
                className="rounded-xl text-xs cursor-pointer focus:bg-[#181e33] focus:text-white"
              >
                <Link
                  href="/profile?tab=friends"
                  className="flex items-center gap-2"
                >
                  <Users className="h-3.5 w-3.5 text-primary" />
                  <span>Friends &amp; Requests</span>
                </Link>
              </DropdownMenuItem>
              <DropdownMenuItem
                asChild
                className="rounded-xl text-xs cursor-pointer focus:bg-[#181e33] focus:text-white"
              >
                <Link
                  href="/profile?tab=my-discussions"
                  className="flex items-center gap-2"
                >
                  <MessageSquare className="h-3.5 w-3.5 text-primary" />
                  <span>Check Discussion Replies</span>
                </Link>
              </DropdownMenuItem>
              <DropdownMenuItem
                asChild
                className="rounded-xl text-xs cursor-pointer focus:bg-[#181e33] focus:text-white"
              >
                <Link
                  href="/profile?tab=my-comments"
                  className="flex items-center gap-2"
                >
                  <MessageCircle className="h-3.5 w-3.5 text-primary" />
                  <span>Check Episode &amp; Chapter Comments</span>
                </Link>
              </DropdownMenuItem>
              <DropdownMenuItem
                asChild
                className="rounded-xl text-xs cursor-pointer focus:bg-[#181e33] focus:text-white"
              >
                <Link
                  href="/settings"
                  className="flex items-center gap-2 text-zinc-400"
                >
                  <Settings className="h-3.5 w-3.5" />
                  <span>Notification Preferences</span>
                </Link>
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        )}

        {/* Accent Color Settings Dropdown */}
        <AccentSettings />

        {/* Toggle Right Panel Button */}
        <button
          type="button"
          onClick={toggleRight}
          data-right-panel-trigger="true"
          data-tour="right-panel-toggle"
          aria-expanded={rightOpen}
          aria-controls="community-activity-panel"
          className="flex h-9 w-9 items-center justify-center rounded-xl text-zinc-400 hover:bg-[#151a2a] hover:text-white transition-colors"
          title="Toggle Community Panel"
          aria-label="Toggle Community Panel"
        >
          <PanelRight className="h-5 w-5" />
        </button>

        {/* Authentication or Account Menu */}
        {user ? (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <button
                type="button"
                className="ml-1 flex h-9 w-9 items-center justify-center overflow-hidden rounded-full border border-primary/40 bg-[#151a2a] text-xs font-bold text-white transition-colors hover:border-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
                aria-label="Open account menu"
                title={displayName}
              >
                {avatarUrl ? (
                  // eslint-disable-next-line @next/next/no-img-element
                  <img
                    src={avatarUrl}
                    alt={displayName}
                    className="h-full w-full object-cover"
                  />
                ) : (
                  <span>{displayName.charAt(0).toUpperCase()}</span>
                )}
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent
              align="end"
              className="w-60 rounded-2xl border border-[#1e253d] bg-[#101423] p-1.5 text-zinc-200 shadow-2xl"
            >
              <DropdownMenuLabel className="px-2.5 py-2">
                <div className="flex items-center justify-between gap-2">
                  <p className="truncate text-xs font-bold text-white">
                    {displayName}
                  </p>
                  {userRole && userRole !== "user" && (
                    <span
                      className={`rounded px-1.5 py-0.5 text-[9px] font-bold uppercase ${
                        isSuperAdmin
                          ? "bg-amber-400/20 text-amber-300"
                          : "bg-primary/20 text-primary"
                      }`}
                    >
                      {formatRoleLabel(userRole)}
                    </span>
                  )}
                </div>
                <p className="truncate text-[11px] font-normal text-zinc-400">
                  @{username}
                </p>
                {user.email && (
                  <p className="truncate text-[10px] font-normal text-zinc-500 mt-0.5">
                    {user.email}
                  </p>
                )}
              </DropdownMenuLabel>
              <DropdownMenuSeparator className="bg-white/10" />
              <DropdownMenuItem
                asChild
                className="rounded-xl text-xs cursor-pointer focus:bg-[#181e33] focus:text-white"
              >
                <Link href="/profile" className="flex items-center gap-2">
                  <UserIcon className="h-3.5 w-3.5 text-primary" />
                  My Profile
                </Link>
              </DropdownMenuItem>
              <DropdownMenuItem
                asChild
                className="rounded-xl text-xs cursor-pointer focus:bg-[#181e33] focus:text-white"
              >
                <Link
                  href={`/u/${encodeURIComponent(username)}`}
                  className="flex items-center gap-2"
                >
                  <Globe className="h-3.5 w-3.5 text-zinc-400" />
                  Public Profile
                </Link>
              </DropdownMenuItem>
              <DropdownMenuItem
                asChild
                className="rounded-xl text-xs cursor-pointer focus:bg-[#181e33] focus:text-white"
              >
                <Link href="/library" className="flex items-center gap-2">
                  <Library className="h-3.5 w-3.5 text-zinc-400" />
                  My Library
                </Link>
              </DropdownMenuItem>
              <DropdownMenuItem
                asChild
                className="rounded-xl text-xs cursor-pointer focus:bg-[#181e33] focus:text-white"
              >
                <Link href="/watchlist" className="flex items-center gap-2">
                  <Bookmark className="h-3.5 w-3.5 text-zinc-400" />
                  Watchlist
                </Link>
              </DropdownMenuItem>
              <DropdownMenuItem
                asChild
                className="rounded-xl text-xs cursor-pointer focus:bg-[#181e33] focus:text-white"
              >
                <Link href="/reading-list" className="flex items-center gap-2">
                  <Glasses className="h-3.5 w-3.5 text-zinc-400" />
                  Reading List
                </Link>
              </DropdownMenuItem>
              <DropdownMenuItem
                asChild
                className="rounded-xl text-xs cursor-pointer focus:bg-[#181e33] focus:text-white"
              >
                <Link href="/favorites" className="flex items-center gap-2">
                  <Heart className="h-3.5 w-3.5 text-zinc-400" />
                  Favorites
                </Link>
              </DropdownMenuItem>
              <DropdownMenuItem
                asChild
                className="rounded-xl text-xs cursor-pointer focus:bg-[#181e33] focus:text-white"
              >
                <Link href="/history" className="flex items-center gap-2">
                  <History className="h-3.5 w-3.5 text-zinc-400" />
                  History
                </Link>
              </DropdownMenuItem>
              <DropdownMenuSeparator className="bg-white/10" />
              <DropdownMenuItem
                asChild
                className="rounded-xl text-xs cursor-pointer focus:bg-[#181e33] focus:text-white"
              >
                <Link
                  href="/profile?tab=my-reviews"
                  className="flex items-center gap-2"
                >
                  <Star className="h-3.5 w-3.5 text-amber-400" />
                  My Reviews
                </Link>
              </DropdownMenuItem>
              <DropdownMenuItem
                asChild
                className="rounded-xl text-xs cursor-pointer focus:bg-[#181e33] focus:text-white"
              >
                <Link
                  href="/profile?tab=my-discussions"
                  className="flex items-center gap-2"
                >
                  <MessageSquare className="h-3.5 w-3.5 text-primary" />
                  My Discussions
                </Link>
              </DropdownMenuItem>
              <DropdownMenuItem
                asChild
                className="rounded-xl text-xs cursor-pointer focus:bg-[#181e33] focus:text-white"
              >
                <Link
                  href="/profile?tab=my-comments"
                  className="flex items-center gap-2"
                >
                  <MessageCircle className="h-3.5 w-3.5 text-sky-400" />
                  My Comments
                </Link>
              </DropdownMenuItem>
              {canAdmin && (
                <DropdownMenuItem
                  asChild
                  className="rounded-xl text-xs cursor-pointer focus:bg-[#181e33] focus:text-white"
                >
                  <Link href="/admin" className="flex items-center gap-2">
                    {isSuperAdmin ? (
                      <Crown className="h-3.5 w-3.5 text-amber-400" />
                    ) : (
                      <ShieldCheck className="h-3.5 w-3.5 text-sky-400" />
                    )}
                    {isSuperAdmin ? "Super Admin" : "Admin Dashboard"}
                  </Link>
                </DropdownMenuItem>
              )}
              {canModerate && (
                <DropdownMenuItem
                  asChild
                  className="rounded-xl text-xs cursor-pointer focus:bg-[#181e33] focus:text-white"
                >
                  <Link href="/moderation" className="flex items-center gap-2">
                    <ShieldAlert className="h-3.5 w-3.5 text-amber-300" />
                    Moderation
                  </Link>
                </DropdownMenuItem>
              )}
              <DropdownMenuItem
                asChild
                className="rounded-xl text-xs cursor-pointer focus:bg-[#181e33] focus:text-white"
              >
                <Link href="/settings" className="flex items-center gap-2">
                  <Settings className="h-3.5 w-3.5 text-zinc-400" />
                  Settings
                </Link>
              </DropdownMenuItem>
              <DropdownMenuSeparator className="bg-white/10" />
              <DropdownMenuItem
                onSelect={(e) => {
                  e.preventDefault();
                  void handleSignOut();
                }}
                disabled={signingOut}
                className="rounded-xl text-xs text-red-400 cursor-pointer focus:bg-red-500/15 focus:text-red-300"
              >
                {signingOut ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <LogOut className="h-3.5 w-3.5" />
                )}
                <span>{signingOut ? "Signing out..." : "Sign out"}</span>
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        ) : (
          <div data-tour="header-auth" className="flex items-center gap-2 ml-1">
            <Link
              href="/login"
              className="rounded-xl px-2.5 py-1.5 text-xs font-semibold text-zinc-300 hover:bg-[#151a2a] hover:text-white transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
            >
              Sign in
            </Link>
            <Link
              href="/register"
              className="rounded-xl bg-primary px-3.5 py-1.5 text-xs font-semibold text-primary-foreground transition-all hover:brightness-110 shadow-md shadow-primary/20 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
            >
              Get started
            </Link>
          </div>
        )}
      </div>
    </header>
  );
}
