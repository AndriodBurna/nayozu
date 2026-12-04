/**
 * Nayozu — Role-Based Access Control (RBAC), Super Admin Hierarchy & Audit Sanitization
 *
 * Pure, dependency-free authorization rules shared across server actions,
 * route gates, UI capability hints, and automated security tests.
 *
 * SECURITY INVARIANT:
 * - Never authorize Super Admin or staff privileges using client-side email checks.
 * - All authoritative role decisions MUST read `public.user_roles` and active
 *   `public.user_restrictions` on the server / database.
 */

export type AppRole = "user" | "moderator" | "admin" | "super_admin";

export const APP_ROLES: readonly AppRole[] = Object.freeze([
  "user",
  "moderator",
  "admin",
  "super_admin",
]);

/**
 * Designated initial owner email used ONLY for one-time database migration bootstrap
 * (verified against confirmed `auth.users` in SQL). NEVER use this for runtime email checks.
 */
export const INITIAL_SUPER_ADMIN_EMAIL = "manueldante692@gmail.com";

export const ROLE_RANK: Readonly<Record<AppRole, number>> = Object.freeze({
  user: 0,
  moderator: 1,
  admin: 2,
  super_admin: 3,
});

export function isAppRole(value: unknown): value is AppRole {
  return (
    value === "user" ||
    value === "moderator" ||
    value === "admin" ||
    value === "super_admin"
  );
}

/**
 * Resolves the highest effective role from an array of database `user_roles.role` values.
 * Defaults strictly to `"user"` (deny-by-default).
 */
export function resolveHighestRole(
  roles: ReadonlyArray<string | null | undefined> | null | undefined
): AppRole {
  if (!Array.isArray(roles) || roles.length === 0) return "user";
  let highest: AppRole = "user";
  for (const raw of roles) {
    if (isAppRole(raw) && ROLE_RANK[raw] > ROLE_RANK[highest]) {
      highest = raw;
    }
  }
  return highest;
}

/**
 * Returns the effective role after accounting for active suspensions.
 * Actively suspended staff immediately lose elevated privileges.
 */
export function resolveEffectiveRole(
  role: AppRole | null | undefined,
  isActivelySuspended: boolean
): AppRole {
  if (!role || !isAppRole(role) || isActivelySuspended) {
    return "user";
  }
  return role;
}

export function hasMinimumRole(
  role: AppRole | null | undefined,
  minRole: AppRole
): boolean {
  if (!role || !isAppRole(role)) return false;
  return ROLE_RANK[role] >= ROLE_RANK[minRole];
}

export function canAccessModerationDashboard(
  role: AppRole | null | undefined
): boolean {
  return hasMinimumRole(role, "moderator");
}

export function canAccessAdminDashboard(
  role: AppRole | null | undefined
): boolean {
  return hasMinimumRole(role, "admin");
}

export function canManagePlatformSettings(
  role: AppRole | null | undefined
): boolean {
  return role === "super_admin";
}

export function canViewAuditLogs(role: AppRole | null | undefined): boolean {
  return hasMinimumRole(role, "moderator");
}

export interface RoleChangeDecision {
  allowed: boolean;
  reason?: string;
}

/**
 * Evaluates whether `actorRole` may change `targetUserId` from `targetCurrentRole` to `nextRole`.
 *
 * Hierarchy rules (deny-by-default):
 * - Unauthenticated, `user`, and `moderator` actors can never change roles.
 * - Nobody may modify their own role (prevents self-promotion and accidental self-lockout).
 * - Nobody may demote or modify a `super_admin` via standard role management.
 * - `super_admin` assignment cannot be performed via ordinary UI/admin escalation;
 *   only `super_admin` may grant/revoke `admin` or `moderator`.
 * - `admin` may only toggle `user` <-> `moderator` for non-admin/non-super-admin accounts.
 */
export function evaluateRoleChangePermission(input: {
  actorId: string | null | undefined;
  actorRole: AppRole | null | undefined;
  actorSuspended?: boolean;
  targetUserId: string | null | undefined;
  targetCurrentRole: AppRole;
  nextRole: AppRole;
}): RoleChangeDecision {
  const actorId = (input.actorId ?? "").trim();
  const targetUserId = (input.targetUserId ?? "").trim();
  const effectiveActorRole = resolveEffectiveRole(
    input.actorRole,
    Boolean(input.actorSuspended)
  );

  if (!actorId || !targetUserId) {
    return { allowed: false, reason: "Authentication and a valid target user are required." };
  }

  if (effectiveActorRole !== "admin" && effectiveActorRole !== "super_admin") {
    return {
      allowed: false,
      reason: "Administrator or Super Admin privileges are required to manage user roles.",
    };
  }

  if (actorId === targetUserId) {
    return {
      allowed: false,
      reason: "You cannot modify your own privileged role.",
    };
  }

  if (!isAppRole(input.nextRole)) {
    return { allowed: false, reason: "Invalid target role." };
  }

  if (input.nextRole === "super_admin") {
    return {
      allowed: false,
      reason: "Super Admin privileges cannot be assigned through standard role escalation.",
    };
  }

  if (input.targetCurrentRole === "super_admin") {
    return {
      allowed: false,
      reason: "Super Admin accounts cannot be modified or demoted here.",
    };
  }

  if (effectiveActorRole === "admin") {
    if (input.targetCurrentRole === "admin") {
      return {
        allowed: false,
        reason: "Only a Super Admin can modify another administrator's role.",
      };
    }
    if (input.nextRole === "admin") {
      return {
        allowed: false,
        reason: "Only a Super Admin can grant administrator privileges.",
      };
    }
    // Admin may assign or revoke moderator for regular users / moderators
    return { allowed: true };
  }

  // effectiveActorRole === "super_admin": may manage user, moderator, admin
  return { allowed: true };
}

/**
 * Evaluates whether `actorRole` may issue or revoke a restriction on `targetUserId`.
 */
export function evaluateRestrictionPermission(input: {
  actorId: string | null | undefined;
  actorRole: AppRole | null | undefined;
  actorSuspended?: boolean;
  targetUserId: string | null | undefined;
  targetRole: AppRole;
  issuerRole?: AppRole | null;
}): RoleChangeDecision {
  const actorId = (input.actorId ?? "").trim();
  const targetUserId = (input.targetUserId ?? "").trim();
  const effectiveActorRole = resolveEffectiveRole(
    input.actorRole,
    Boolean(input.actorSuspended)
  );

  if (!actorId || !targetUserId) {
    return { allowed: false, reason: "Authentication and a valid target user are required." };
  }

  if (effectiveActorRole === "user") {
    return { allowed: false, reason: "Moderator or administrator access is required." };
  }

  if (actorId === targetUserId) {
    return { allowed: false, reason: "You cannot restrict or unrestrict your own account." };
  }

  if (input.targetRole === "super_admin") {
    return { allowed: false, reason: "Cannot restrict a Super Admin account." };
  }

  if (ROLE_RANK[input.targetRole] >= ROLE_RANK[effectiveActorRole]) {
    return {
      allowed: false,
      reason: "You cannot apply or modify restrictions on an account with equal or higher privileges.",
    };
  }

  if (
    input.issuerRole &&
    ROLE_RANK[input.issuerRole] > ROLE_RANK[effectiveActorRole]
  ) {
    return {
      allowed: false,
      reason: "Only a higher-privileged administrator can modify this restriction.",
    };
  }

  return { allowed: true };
}

/**
 * Global platform settings schema & sanitizer (strictly separated from user preferences).
 */
export interface PlatformSettings {
  maintenanceMode: boolean;
  registrationEnabled: boolean;
  communityPostingEnabled: boolean;
  watchTogetherEnabled: boolean;
  announcementBanner: string;
  defaultNewUserVisibility: "public" | "private";
}

export const DEFAULT_PLATFORM_SETTINGS: Readonly<PlatformSettings> = Object.freeze({
  maintenanceMode: false,
  registrationEnabled: true,
  communityPostingEnabled: true,
  watchTogetherEnabled: true,
  announcementBanner: "",
  defaultNewUserVisibility: "public",
});

export function sanitizePlatformSettings(
  raw: Partial<Record<keyof PlatformSettings | string, unknown>> | null | undefined
): PlatformSettings {
  const obj = raw && typeof raw === "object" ? raw : {};
  const rawBanner =
    typeof obj.announcementBanner === "string"
      ? obj.announcementBanner.replace(/[\x00-\x1f\x7f]/g, " ").trim().slice(0, 280)
      : DEFAULT_PLATFORM_SETTINGS.announcementBanner;

  return {
    maintenanceMode:
      typeof obj.maintenanceMode === "boolean"
        ? obj.maintenanceMode
        : DEFAULT_PLATFORM_SETTINGS.maintenanceMode,
    registrationEnabled:
      typeof obj.registrationEnabled === "boolean"
        ? obj.registrationEnabled
        : DEFAULT_PLATFORM_SETTINGS.registrationEnabled,
    communityPostingEnabled:
      typeof obj.communityPostingEnabled === "boolean"
        ? obj.communityPostingEnabled
        : DEFAULT_PLATFORM_SETTINGS.communityPostingEnabled,
    watchTogetherEnabled:
      typeof obj.watchTogetherEnabled === "boolean"
        ? obj.watchTogetherEnabled
        : DEFAULT_PLATFORM_SETTINGS.watchTogetherEnabled,
    announcementBanner: rawBanner,
    defaultNewUserVisibility:
      obj.defaultNewUserVisibility === "private" ? "private" : "public",
  };
}

const SENSITIVE_KEY_PATTERN =
  /pass(word|phrase)?|secret|token|cookie|session|auth|api[_-]?key|service[_-]?role|credential|private[_-]?key/i;

/**
 * Strips any sensitive keys or overly long strings from metadata before writing
 * an entry to `public.moderation_logs`.
 */
export function sanitizeAuditMetadata(
  raw: Record<string, unknown> | null | undefined
): Record<string, unknown> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return {};
  }
  const clean: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (!key || SENSITIVE_KEY_PATTERN.test(key)) {
      continue;
    }
    if (
      typeof value === "boolean" ||
      typeof value === "number" ||
      value === null
    ) {
      clean[key] = value;
    } else if (typeof value === "string") {
      clean[key] = value.replace(/[\x00-\x1f\x7f]/g, " ").slice(0, 240);
    } else if (Array.isArray(value)) {
      clean[key] = value
        .slice(0, 20)
        .map((item) =>
          typeof item === "string"
            ? item.replace(/[\x00-\x1f\x7f]/g, " ").slice(0, 120)
            : typeof item === "number" || typeof item === "boolean"
            ? item
            : null
        );
    } else if (value && typeof value === "object") {
      clean[key] = sanitizeAuditMetadata(value as Record<string, unknown>);
    }
  }
  return clean;
}

export function formatRoleLabel(role: AppRole | string | null | undefined): string {
  switch (role) {
    case "super_admin":
      return "Super Admin";
    case "admin":
      return "Admin";
    case "moderator":
      return "Moderator";
    default:
      return "User";
  }
}
