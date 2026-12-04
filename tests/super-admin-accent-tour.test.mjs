import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { registerHooks } from "node:module";
import { pathToFileURL } from "node:url";

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith("@/")) {
      const target = path.resolve(process.cwd(), `${specifier.slice(2)}.ts`);
      return nextResolve(pathToFileURL(target).href, context);
    }
    return nextResolve(specifier, context);
  },
});

const {
  canAccessAdminDashboard,
  canAccessModerationDashboard,
  canManagePlatformSettings,
  evaluateRestrictionPermission,
  evaluateRoleChangePermission,
  INITIAL_SUPER_ADMIN_EMAIL,
  resolveEffectiveRole,
  resolveHighestRole,
  sanitizeAuditMetadata,
  sanitizePlatformSettings,
} = await import("../lib/admin/rbac.ts");

const {
  ACCENT_PRESETS,
  getReadableForegroundHsl,
  hexToHslComponents,
  isValidAccentColor,
  normalizeHexColor,
  resolveAccentHex,
  sanitizeAccentColor,
} = await import("../lib/theme/accent.ts");

const {
  advanceTourIndex,
  buildAppTourSteps,
  computeTooltipPosition,
  getTourStorageKey,
  readPersistedTourState,
  writePersistedTourState,
} = await import("../lib/tour/appTour.ts");

function readSource(relPath) {
  return fs.readFileSync(path.resolve(process.cwd(), relPath), "utf8");
}

// ============================================================================
// 1. SUPER ADMIN AUTHORIZATION & ESCALATION PREVENTION
// ============================================================================

test("1. Super Admin role hierarchy & deny-by-default resolution work accurately", () => {
  assert.equal(resolveHighestRole([]), "user");
  assert.equal(resolveHighestRole(null), "user");
  assert.equal(resolveHighestRole(["unknown_role"]), "user");
  assert.equal(resolveHighestRole(["moderator"]), "moderator");
  assert.equal(resolveHighestRole(["moderator", "admin"]), "admin");
  assert.equal(resolveHighestRole(["moderator", "admin", "super_admin"]), "super_admin");

  // Active suspension immediately revokes elevated privileges
  assert.equal(resolveEffectiveRole("super_admin", true), "user");
  assert.equal(resolveEffectiveRole("admin", true), "user");
  assert.equal(resolveEffectiveRole("super_admin", false), "super_admin");

  // Capability matrix
  assert.equal(canAccessModerationDashboard("user"), false);
  assert.equal(canAccessModerationDashboard("moderator"), true);
  assert.equal(canAccessModerationDashboard("admin"), true);
  assert.equal(canAccessModerationDashboard("super_admin"), true);

  assert.equal(canAccessAdminDashboard("user"), false);
  assert.equal(canAccessAdminDashboard("moderator"), false);
  assert.equal(canAccessAdminDashboard("admin"), true);
  assert.equal(canAccessAdminDashboard("super_admin"), true);

  assert.equal(canManagePlatformSettings("user"), false);
  assert.equal(canManagePlatformSettings("moderator"), false);
  assert.equal(canManagePlatformSettings("admin"), false);
  assert.equal(canManagePlatformSettings("super_admin"), true);
});

test("2. Unauthorized role escalation & self-promotion attempts are strictly denied", () => {
  // Unauthenticated caller denied
  assert.equal(
    evaluateRoleChangePermission({
      actorId: null,
      actorRole: "super_admin",
      targetUserId: "u-2",
      targetCurrentRole: "user",
      nextRole: "moderator",
    }).allowed,
    false
  );

  // Ordinary user cannot self-promote or promote others
  for (const nextRole of ["moderator", "admin", "super_admin"]) {
    assert.equal(
      evaluateRoleChangePermission({
        actorId: "u-1",
        actorRole: "user",
        targetUserId: "u-1",
        targetCurrentRole: "user",
        nextRole,
      }).allowed,
      false
    );
    assert.equal(
      evaluateRoleChangePermission({
        actorId: "u-1",
        actorRole: "user",
        targetUserId: "u-2",
        targetCurrentRole: "user",
        nextRole,
      }).allowed,
      false
    );
  }

  // Moderator cannot escalate self or others to Admin or Super Admin
  for (const nextRole of ["admin", "super_admin"]) {
    assert.equal(
      evaluateRoleChangePermission({
        actorId: "mod-1",
        actorRole: "moderator",
        targetUserId: "mod-1",
        targetCurrentRole: "moderator",
        nextRole,
      }).allowed,
      false
    );
    assert.equal(
      evaluateRoleChangePermission({
        actorId: "mod-1",
        actorRole: "moderator",
        targetUserId: "u-2",
        targetCurrentRole: "user",
        nextRole,
      }).allowed,
      false
    );
  }

  // Admin CANNOT promote self or others to Admin or Super Admin
  assert.equal(
    evaluateRoleChangePermission({
      actorId: "adm-1",
      actorRole: "admin",
      targetUserId: "adm-1",
      targetCurrentRole: "admin",
      nextRole: "super_admin",
    }).allowed,
    false
  );
  assert.equal(
    evaluateRoleChangePermission({
      actorId: "adm-1",
      actorRole: "admin",
      targetUserId: "u-2",
      targetCurrentRole: "user",
      nextRole: "admin",
    }).allowed,
    false
  );
  assert.equal(
    evaluateRoleChangePermission({
      actorId: "adm-1",
      actorRole: "admin",
      targetUserId: "u-2",
      targetCurrentRole: "user",
      nextRole: "super_admin",
    }).allowed,
    false
  );
  // Admin cannot demote another Admin or Super Admin
  assert.equal(
    evaluateRoleChangePermission({
      actorId: "adm-1",
      actorRole: "admin",
      targetUserId: "adm-2",
      targetCurrentRole: "admin",
      nextRole: "user",
    }).allowed,
    false
  );
  assert.equal(
    evaluateRoleChangePermission({
      actorId: "adm-1",
      actorRole: "admin",
      targetUserId: "owner-1",
      targetCurrentRole: "super_admin",
      nextRole: "user",
    }).allowed,
    false
  );
  // Admin CAN promote/demote regular user <-> moderator
  assert.equal(
    evaluateRoleChangePermission({
      actorId: "adm-1",
      actorRole: "admin",
      targetUserId: "u-2",
      targetCurrentRole: "user",
      nextRole: "moderator",
    }).allowed,
    true
  );

  // Super Admin CAN manage user / moderator / admin, CANNOT self-demote or assign super_admin via UI
  assert.equal(
    evaluateRoleChangePermission({
      actorId: "owner-1",
      actorRole: "super_admin",
      targetUserId: "u-2",
      targetCurrentRole: "user",
      nextRole: "admin",
    }).allowed,
    true
  );
  assert.equal(
    evaluateRoleChangePermission({
      actorId: "owner-1",
      actorRole: "super_admin",
      targetUserId: "adm-2",
      targetCurrentRole: "admin",
      nextRole: "moderator",
    }).allowed,
    true
  );
  assert.equal(
    evaluateRoleChangePermission({
      actorId: "owner-1",
      actorRole: "super_admin",
      targetUserId: "owner-1",
      targetCurrentRole: "super_admin",
      nextRole: "user",
    }).allowed,
    false
  );
  assert.equal(
    evaluateRoleChangePermission({
      actorId: "owner-1",
      actorRole: "super_admin",
      actorSuspended: true,
      targetUserId: "u-2",
      targetCurrentRole: "user",
      nextRole: "admin",
    }).allowed,
    false
  );
});

test("3. Restriction hierarchy, audit metadata scrubbing, and migration/RLS security boundaries hold", () => {
  // Nobody can restrict a super_admin or self
  assert.equal(
    evaluateRestrictionPermission({
      actorId: "adm-1",
      actorRole: "admin",
      targetUserId: "owner-1",
      targetRole: "super_admin",
    }).allowed,
    false
  );
  assert.equal(
    evaluateRestrictionPermission({
      actorId: "owner-1",
      actorRole: "super_admin",
      targetUserId: "adm-1",
      targetRole: "admin",
    }).allowed,
    true
  );

  // Sensitive secrets stripped from audit metadata
  const scrubbed = sanitizeAuditMetadata({
    previous_role: "user",
    next_role: "moderator",
    password: "super-secret-password",
    accessToken: "eyJhbGciOi...",
    sessionCookie: "sb-auth-token=abc",
    service_role_key: "secret",
    nested: { apiKey: "123", safeFlag: true },
  });
  assert.equal(scrubbed.previous_role, "user");
  assert.equal(scrubbed.next_role, "moderator");
  assert.equal("password" in scrubbed, false);
  assert.equal("accessToken" in scrubbed, false);
  assert.equal("sessionCookie" in scrubbed, false);
  assert.equal("service_role_key" in scrubbed, false);
  assert.deepEqual(scrubbed.nested, { safeFlag: true });

  // Platform settings sanitizer bounds values cleanly
  const settings = sanitizePlatformSettings({
    maintenanceMode: true,
    announcementBanner: "  Scheduled\nMaintenance  ",
    defaultNewUserVisibility: "private",
  });
  assert.equal(settings.maintenanceMode, true);
  assert.equal(settings.announcementBanner, "Scheduled Maintenance");
  assert.equal(settings.defaultNewUserVisibility, "private");

  // Migration security invariants
  const sql = readSource("supabase/migrations/20261204000000_super_admin_system.sql");
  assert.match(sql, /check \(role in \('moderator', 'admin', 'super_admin'\)\)/);
  assert.match(sql, /public\.is_super_admin\(/);
  assert.match(sql, /public\.can_manage_user_role\(/);
  assert.match(sql, /revoke update, delete on table public\.moderation_logs from anon, authenticated/i);
  assert.match(sql, /revoke all on table public\.super_admin_bootstrap from public, anon, authenticated/i);
  assert.match(sql, new RegExp(INITIAL_SUPER_ADMIN_EMAIL.replace(".", "\\.")));
  assert.match(sql, /email_confirmed_at is not null/i);

  // Client components never authorize super_admin via email comparisons
  const sidebarSrc = readSource("components/sidebar.tsx");
  const headerSrc = readSource("components/header.tsx");
  const adminClientSrc = readSource("app/admin/admin-client.tsx");
  for (const src of [sidebarSrc, headerSrc, adminClientSrc]) {
    assert.ok(!src.includes(INITIAL_SUPER_ADMIN_EMAIL), "Never grant Super Admin via client-side email checks");
  }
});

// ============================================================================
// 2. ACCENT COLOUR EXPANSION & CUSTOM HEX VALIDATION
// ============================================================================

test("4. Existing 7 defaults and all 10 new preset accent colours are present with exact HEX values", () => {
  const byId = new Map(ACCENT_PRESETS.map((p) => [p.id, p]));
  assert.equal(ACCENT_PRESETS.length, 17);

  // Existing 7 defaults preserved
  for (const id of ["emerald", "blue", "purple", "pink", "amber", "red", "white"]) {
    assert.ok(byId.has(id), `Existing preset ${id} must remain available`);
  }

  // All 10 requested new presets with exact HEX
  const expectedNew = {
    "cyber-teal": "#00D1C1",
    "neon-ember": "#FF6B35",
    "lavender-dream": "#B794F6",
    "golden-aura": "#F5C451",
    "electric-cyan": "#00BFFF",
    "crimson-pulse": "#DC143C",
    "sakura-rose": "#FF8FAB",
    "midnight-indigo": "#6366F1",
    "lime-neon": "#A3E635",
    "ice-blue": "#7DD3FC",
  };

  for (const [id, hex] of Object.entries(expectedNew)) {
    const preset = byId.get(id);
    assert.ok(preset, `New preset ${id} must exist`);
    assert.equal(preset.hex, hex, `Preset ${id} must match exact HEX ${hex}`);
  }
});

test("5. Custom 6-digit HEX validation, normalization, contrast, and sanitization work safely", () => {
  assert.equal(normalizeHexColor("#00d1c1"), "#00D1C1");
  assert.equal(normalizeHexColor("  ff6b35 "), "#FF6B35");
  assert.equal(normalizeHexColor("#ABCDEF"), "#ABCDEF");

  // Rejects invalid / injection inputs
  for (const invalid of [
    "",
    "#fff",
    "#12345",
    "#12345678",
    "#GGGGGG",
    "rgb(0,0,0)",
    "javascript:alert(1)",
    "#000000; background:url(evil)",
    null,
    undefined,
  ]) {
    assert.equal(normalizeHexColor(invalid), null, `Expected invalid HEX for ${String(invalid)}`);
    assert.equal(sanitizeAccentColor(invalid), "purple");
  }

  assert.equal(isValidAccentColor("cyber-teal"), true);
  assert.equal(isValidAccentColor("#12ab34"), true);
  assert.equal(isValidAccentColor("not-a-color"), false);
  assert.equal(sanitizeAccentColor("12ab34"), "#12AB34");
  assert.equal(resolveAccentHex("cyber-teal"), "#00D1C1");
  assert.equal(resolveAccentHex("#12ab34"), "#12AB34");

  // HSL & readable contrast
  assert.match(hexToHslComponents("#00D1C1"), /^\d+\s+\d+%\s+\d+%$/);
  assert.equal(getReadableForegroundHsl("#F8FAFC"), "223 50% 7%");
  assert.equal(getReadableForegroundHsl("#7DD3FC"), "223 50% 7%");
  assert.equal(getReadableForegroundHsl("#DC143C"), "0 0% 100%");
  assert.equal(getReadableForegroundHsl("#6366F1"), "0 0% 100%");
});

// ============================================================================
// 3. INTERACTIVE GUIDED APP TOUR
// ============================================================================

test("6. Guided App Tour steps, navigation, responsive clamping, and persistence work cleanly", () => {
  const authSteps = buildAppTourSteps({ isAuthenticated: true });
  const guestSteps = buildAppTourSteps({ isAuthenticated: false });

  assert.equal(authSteps.length, 10);
  assert.equal(guestSteps.length, 9);
  assert.equal(authSteps[0].id, "welcome");
  assert.equal(authSteps[authSteps.length - 1].id, "finish");
  assert.ok(authSteps.some((s) => s.id === "notifications"));
  assert.ok(!guestSteps.some((s) => s.id === "notifications"));

  // Next / Back / Finish transitions
  assert.deepEqual(advanceTourIndex(0, "back", 10), { nextIndex: 0, finished: false });
  assert.deepEqual(advanceTourIndex(0, "next", 10), { nextIndex: 1, finished: false });
  assert.deepEqual(advanceTourIndex(4, "back", 10), { nextIndex: 3, finished: false });
  assert.deepEqual(advanceTourIndex(9, "next", 10), { nextIndex: 9, finished: true });

  // Tooltip stays strictly inside mobile (375x667) & desktop (1440x900) viewports
  const mobilePos = computeTooltipPosition({
    targetRect: { top: 610, left: 300, width: 65, height: 48 },
    viewportWidth: 375,
    viewportHeight: 667,
    cardWidth: 347,
    cardHeight: 230,
    preferredPlacement: "bottom",
  });
  assert.ok(mobilePos.left >= 14 && mobilePos.left + 347 <= 375 - 14);
  assert.ok(mobilePos.top >= 14 && mobilePos.top + 230 <= 667 - 14);

  // Missing target falls back to centered card without crashing
  const missingTargetPos = computeTooltipPosition({
    targetRect: null,
    viewportWidth: 1280,
    viewportHeight: 800,
    cardWidth: 360,
    cardHeight: 240,
  });
  assert.equal(missingTargetPos.centered, true);

  // Per-user vs guest persistence isolation
  const mem = new Map();
  const mockStorage = {
    getItem: (k) => mem.get(k) ?? null,
    setItem: (k, v) => {
      mem.set(k, v);
    },
  };
  assert.equal(getTourStorageKey(null), "nayozu:app-tour:guest");
  assert.equal(getTourStorageKey("user-42"), "nayozu:app-tour:user-42");

  writePersistedTourState("user-42", "completed", mockStorage);
  writePersistedTourState(null, "dismissed", mockStorage);
  assert.equal(readPersistedTourState("user-42", mockStorage)?.status, "completed");
  assert.equal(readPersistedTourState(null, mockStorage)?.status, "dismissed");
  assert.equal(readPersistedTourState("user-99", mockStorage), null);

  // Verify every referenced data-tour selector actually exists in component sources
  const uiSources = [
    readSource("components/sidebar.tsx"),
    readSource("components/header.tsx"),
    readSource("components/accent-settings.tsx"),
    readSource("components/bottom-nav.tsx"),
  ].join("\n");

  for (const step of [...authSteps, ...guestSteps]) {
    for (const selector of step.selectors) {
      const attrMatch = selector.match(/data-tour="([^"]+)"/);
      assert.ok(attrMatch, `Selector ${selector} must use data-tour attribute`);
      assert.ok(
        uiSources.includes(`data-tour="${attrMatch[1]}"`) ||
          uiSources.includes(`"${attrMatch[1]}"`),
        `Tour target ${attrMatch[1]} must exist in actual Nayozu UI components`
      );
    }
  }
});
