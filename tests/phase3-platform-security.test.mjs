import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import {
  findFriendshipBetweenUsersWithClient,
  removeFriendWithClient,
  searchUsersForFriendsWithClient,
} from "../lib/friends/friendsService.ts";

test("1. removeFriendWithClient revokes BOTH pending and accepted Watch Together invitations", async () => {
  const deletedInviteStatuses = [];
  const mockClient = {
    from(table) {
      if (table === "friendships") {
        const chain = {
          select() { return chain; },
          eq() { return chain; },
          or() { return chain; },
          delete() { return { eq: async () => ({ error: null }) }; },
          maybeSingle: async () => ({
            data: {
              id: "11111111-1111-4111-8111-111111111111",
              requester_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
              addressee_id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
              status: "accepted",
              created_at: new Date().toISOString(),
              updated_at: new Date().toISOString(),
              responded_at: new Date().toISOString(),
            },
            error: null,
          }),
        };
        return chain;
      }
      if (table === "watch_room_invitations") {
        return {
          delete() {
            return {
              in(_col, vals) {
                deletedInviteStatuses.push(...vals);
                return { or: async () => ({ error: null }) };
              },
              eq(_col, val) {
                deletedInviteStatuses.push(val);
                return { or: async () => ({ error: null }) };
              },
            };
          },
        };
      }
      return {
        delete() {
          return { or: async () => ({ error: null }) };
        },
      };
    },
  };

  const res = await removeFriendWithClient(mockClient, {
    viewerId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    friendUserId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
  });

  assert.equal(res.success, true);
  assert.ok(deletedInviteStatuses.includes("pending"), "Must delete pending invitations on unfriend");
  assert.ok(deletedInviteStatuses.includes("accepted"), "Must delete accepted invitations on unfriend");
});

test("2. friendsService prevents PostgREST .or() filter injection in findFriendship & searchUsersForFriends", async () => {
  let orCalled = false;
  let capturedOrFilter = "";

  const mockClient = {
    rpc: async () => ({ data: [], error: null }),
    from(table) {
      const chain = {
        select() { return chain; },
        eq() { return chain; },
        in() { return chain; },
        limit: async () => ({ data: [], error: null }),
        maybeSingle: async () => ({ data: null, error: null }),
        or(filter) {
          orCalled = true;
          if (table === "profiles") {
            capturedOrFilter = filter;
            return { limit: async () => ({ data: [], error: null }) };
          }
          return chain;
        },
      };
      return chain;
    },
  };

  // Malicious PostgREST injection attempt in userB must short-circuit BEFORE calling .or()
  const injected = await findFriendshipBetweenUsersWithClient(
    mockClient,
    "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    "bbbb),requester_id.neq.0000"
  );
  assert.equal(injected, null);
  assert.equal(orCalled, false, "Malformed ID must never reach PostgREST .or()");

  // Search query containing PostgREST filter metacharacters must be stripped
  await searchUsersForFriendsWithClient(mockClient, {
    viewerId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    query: "alice,id.neq.0000)(*",
  });
  assert.ok(
    !capturedOrFilter.includes("id.neq"),
    `PostgREST filter injection chars must be stripped; got: ${capturedOrFilter}`
  );
  assert.ok(!capturedOrFilter.includes("(") && !capturedOrFilter.includes(")"));
});

test("3. Phase E moderation, auth, watch-together, header, and settings hardening contracts", () => {
  const communitySrc = fs.readFileSync(
    path.join(process.cwd(), "lib", "actions", "communityActions.ts"),
    "utf8"
  );
  // Multi-row role resolution (no .maybeSingle() inside getCurrentUserRole)
  assert.ok(communitySrc.includes('if (roles.includes("admin")) return "admin"'));
  // Suspended moderators locked out in requireModeratorOrAdmin
  assert.ok(communitySrc.includes("Moderation privileges are suspended while an active restriction is on your account"));
  // manageUserRoleAction deletes rows for 'user' and upserts on 'user_id,role'
  assert.ok(communitySrc.includes('onConflict: "user_id,role"'));
  assert.ok(!communitySrc.includes('onConflict: "user_id"'));
  // resolveReportAction uses real schema column resolver_id (not nonexistent resolved_by)
  assert.ok(communitySrc.includes("resolver_id: mod.userId"));
  assert.ok(!communitySrc.includes("resolved_by:"));
  // revokeUserRestrictionAction blocks self-revocation and non-admin revocation of admin/staff restrictions
  assert.ok(communitySrc.includes("You cannot revoke a restriction on your own account."));
  assert.ok(communitySrc.includes("Only administrators can revoke administrator-issued restrictions."));
  // Cross-discussion parent reply linking check
  assert.ok(communitySrc.includes("parentReply.discussion_id !== cleanDiscussionId"));
  // Suspended users blocked from submitting reports
  assert.ok(communitySrc.includes("Your account is currently restricted from submitting reports."));

  const authSrc = fs.readFileSync(
    path.join(process.cwd(), "lib", "actions", "authActions.ts"),
    "utf8"
  );
  assert.ok(
    authSrc.indexOf("NEXT_PUBLIC_SITE_URL") < authSrc.indexOf('hdrs.get("host")'),
    "getAppOrigin must prefer NEXT_PUBLIC_SITE_URL before reading request Host header"
  );
  assert.ok(!authSrc.includes('hdrs.get("x-forwarded-host")'), "getAppOrigin must not trust spoofable x-forwarded-host");

  const wtSrc = fs.readFileSync(
    path.join(process.cwd(), "app", "watch-together", "actions.ts"),
    "utf8"
  );
  assert.ok(
    wtSrc.includes("Your account is currently suspended from joining Watch Together rooms."),
    "verifyWatchRoomAccessAction must deny restricted users instead of falling through"
  );

  const headerSrc = fs.readFileSync(
    path.join(process.cwd(), "components", "header.tsx"),
    "utf8"
  );
  assert.ok(
    headerSrc.includes('rawLink.startsWith("/") && !rawLink.startsWith("//")'),
    "Header notification navigation must sanitize linkUrl against open redirects"
  );

  const settingsSrc = fs.readFileSync(
    path.join(process.cwd(), "app", "settings", "actions.ts"),
    "utf8"
  );
  assert.ok(
    settingsSrc.includes('if (parsed.protocol !== "https:") return false;'),
    "External avatarUrl must require https:// and reject cleartext/internal hosts"
  );

  const migration22Path = path.join(
    process.cwd(),
    "supabase",
    "migrations",
    "20261130000000_phase3_platform_security_and_indexes.sql"
  );
  assert.ok(fs.existsSync(migration22Path), "Phase 3 SQL migration must exist");
  const m22Sql = fs.readFileSync(migration22Path, "utf8");
  assert.ok(m22Sql.includes("can_issue_user_restriction"));
  assert.ok(m22Sql.includes("can_update_user_restriction"));
  assert.ok(m22Sql.includes("cleanup_accepted_watch_invites_on_unfriend"));
  assert.ok(m22Sql.includes("idx_anime_comments_watch_room_top_active"));
  assert.ok(m22Sql.includes("idx_anime_comments_watch_room_presence_lookup"));
});
