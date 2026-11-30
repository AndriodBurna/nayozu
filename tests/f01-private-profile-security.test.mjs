import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import {
  checkCanInteractWithProfile,
  checkUsernameTaken,
  fetchProfileByUsername,
  fetchProfileCardsByIds,
  searchDiscoverableProfilesRpc,
} from "../lib/profiles/profileAccess.ts";
import {
  getFriendsOverviewWithClient,
  searchUsersForFriendsWithClient,
  sendFriendRequestWithClient,
} from "../lib/friends/friendsService.ts";

const UUID_OWNER = "11111111-1111-4111-8111-111111111111";
const UUID_PRIVATE = "22222222-2222-4222-8222-222222222222";
const UUID_FRIEND = "33333333-3333-4333-8333-333333333333";
const UUID_PENDING = "44444444-4444-4444-8444-444444444444";
const UUID_PUBLIC = "55555555-5555-4555-8555-555555555555";

test("1. profileAccess helpers enforce DB RPC paths and never fall back to public.profiles when RPC exists", async () => {
  let tableTouched = false;
  const strictRpcClient = {
    from() {
      tableTouched = true;
      throw new Error("Direct public.profiles query must NOT be used when RPC succeeds");
    },
    async rpc(name, args) {
      if (name === "get_profile_by_username") {
        if (args.p_username === "private_bob") {
          return {
            data: [
              {
                id: UUID_PRIVATE,
                username: "private_bob",
                display_name: "Private Bob",
                avatar_url: null,
                profile_visibility: "private",
                bio: null,
                created_at: null,
              },
            ],
            error: null,
          };
        }
        return { data: [], error: null };
      }
      if (name === "get_profile_cards_by_ids") {
        assert.ok(Array.isArray(args.p_user_ids) && args.p_user_ids.length <= 200);
        return {
          data: [
            {
              id: UUID_PUBLIC,
              username: "public_alice",
              display_name: "Public Alice",
              avatar_url: null,
              profile_visibility: "public",
            },
          ],
          error: null,
        };
      }
      if (name === "search_discoverable_profiles") {
        return {
          data: [
            {
              id: UUID_PUBLIC,
              username: "public_alice",
              display_name: "Public Alice",
              avatar_url: null,
              bio: "Public bio",
              profile_visibility: "public",
              created_at: "2026-01-01T00:00:00Z",
            },
          ],
          error: null,
        };
      }
      if (name === "is_username_taken") {
        return { data: args.p_username.toLowerCase() === "private_bob", error: null };
      }
      if (name === "can_interact_with_profile") {
        return { data: args.p_target_user_id === UUID_PRIVATE, error: null };
      }
      return { data: null, error: { code: "PGRST202", message: "not found" } };
    },
  };

  // Exact private lookup returns DB-redacted bio=null & created_at=null without touching table
  const priv = await fetchProfileByUsername(strictRpcClient, "private_bob");
  assert.ok(priv);
  assert.equal(priv.bio, null);
  assert.equal(priv.created_at, null);

  // Unknown username returns null WITHOUT falling back to profiles table
  const missing = await fetchProfileByUsername(strictRpcClient, "nonexistent_user");
  assert.equal(missing, null);

  // Cards lookup caps & deduplicates IDs without touching profiles table
  const cards = await fetchProfileCardsByIds(strictRpcClient, [
    UUID_PUBLIC,
    UUID_PUBLIC,
    UUID_PRIVATE,
  ]);
  assert.equal(cards.length, 1);
  assert.equal(cards[0].id, UUID_PUBLIC);
  assert.equal("bio" in cards[0], false);

  // Search RPC
  const search = await searchDiscoverableProfilesRpc(strictRpcClient, {
    query: "alice",
    limit: 20,
  });
  assert.equal(search.usedRpc, true);
  assert.equal(search.rows.length, 1);

  // Boolean RPCs
  assert.equal(await checkUsernameTaken(strictRpcClient, "private_bob"), true);
  assert.equal(await checkUsernameTaken(strictRpcClient, "free_handle"), false);
  assert.equal(await checkCanInteractWithProfile(strictRpcClient, UUID_PRIVATE), true);
  assert.equal(await checkCanInteractWithProfile(strictRpcClient, UUID_PUBLIC), false);
  assert.equal(tableTouched, false, "No direct profiles table fallback should occur when RPCs are present");
});

test("2. friendsService works under strict F-01 public.profiles RLS (strangers & pending users blocked on base table)", async () => {
  // Simulate strict F-01 RLS: direct `profiles` table returns ONLY owner (UUID_OWNER) and accepted friend (UUID_FRIEND)
  const visibleBaseProfiles = new Map([
    [
      UUID_OWNER,
      {
        id: UUID_OWNER,
        username: "owner_me",
        display_name: "Owner Me",
        avatar_url: null,
        bio: "My own bio",
        profile_visibility: "private",
        created_at: "2026-01-01T00:00:00Z",
      },
    ],
    [
      UUID_FRIEND,
      {
        id: UUID_FRIEND,
        username: "best_friend",
        display_name: "Best Friend",
        avatar_url: null,
        bio: "Friend private bio visible to accepted friend",
        profile_visibility: "private",
        created_at: "2026-01-02T00:00:00Z",
      },
    ],
  ]);

  const strictRlsClient = {
    async rpc(name, args) {
      if (name === "get_bidirectional_blocked_user_ids") return { data: [], error: null };
      if (name === "is_blocked_between") return { data: false, error: null };
      if (name === "is_user_actively_restricted") return { data: false, error: null };
      if (name === "create_verified_friend_notification") return { data: true, error: null };
      if (name === "can_interact_with_profile") {
        return { data: args.p_target_user_id === UUID_PRIVATE, error: null };
      }
      if (name === "search_discoverable_profiles") {
        // DB excludes private strangers; returns public user + pending friend with bio=null
        return {
          data: [
            {
              id: UUID_PUBLIC,
              username: "public_alice",
              display_name: "Public Alice",
              avatar_url: null,
              bio: "Public bio",
              profile_visibility: "public",
              created_at: "2026-01-03T00:00:00Z",
            },
            {
              id: UUID_PENDING,
              username: "pending_private",
              display_name: "Pending Private",
              avatar_url: null,
              bio: null,
              profile_visibility: "private",
              created_at: null,
            },
          ],
          error: null,
        };
      }
      if (name === "get_profile_cards_by_ids") {
        const ids = new Set(args.p_user_ids ?? []);
        const out = [];
        if (ids.has(UUID_PENDING)) {
          out.push({
            id: UUID_PENDING,
            username: "pending_private",
            display_name: "Pending Private",
            avatar_url: null,
            profile_visibility: "private",
          });
        }
        return { data: out, error: null };
      }
      return { data: null, error: { code: "PGRST202", message: "missing" } };
    },
    from(table) {
      if (table === "profiles") {
        let eqId = null;
        let inIds = null;
        const b = {
          select() { return b; },
          eq(_c, v) { eqId = v; return b; },
          in(_c, v) { inIds = v; return b; },
          maybeSingle: async () => ({
            data: eqId ? visibleBaseProfiles.get(eqId) ?? null : null,
            error: null,
          }),
          then(resolve) {
            const list = (inIds ?? [])
              .map((id) => visibleBaseProfiles.get(id))
              .filter(Boolean);
            return Promise.resolve({ data: list, error: null }).then(resolve);
          },
        };
        return b;
      }
      if (table === "user_restrictions" || table === "user_blocks" || table === "user_notifications") {
        const b = {
          select() { return b; },
          eq() { return b; },
          in() { return b; },
          or() { return b; },
          order() { return b; },
          limit: async () => ({ data: [], error: null }),
          maybeSingle: async () => ({ data: null, error: null }),
          then(resolve) {
            return Promise.resolve({ data: [], error: null }).then(resolve);
          },
        };
        return b;
      }
      if (table === "friendships") {
        let isInsert = false;
        const rows = [
          {
            id: "f-accepted-1",
            requester_id: UUID_OWNER,
            addressee_id: UUID_FRIEND,
            status: "accepted",
            created_at: "2026-01-05T00:00:00Z",
            updated_at: "2026-01-05T00:00:00Z",
            responded_at: "2026-01-05T00:00:00Z",
          },
          {
            id: "f-pending-1",
            requester_id: UUID_PENDING,
            addressee_id: UUID_OWNER,
            status: "pending",
            created_at: "2026-01-06T00:00:00Z",
            updated_at: "2026-01-06T00:00:00Z",
            responded_at: null,
          },
        ];
        const b = {
          select() { return b; },
          insert() { isInsert = true; return b; },
          eq() { return b; },
          or() { return b; },
          order() { return b; },
          maybeSingle: async () => ({
            data: isInsert ? { id: "f-new-1" } : null,
            error: null,
          }),
          then(resolve) {
            return Promise.resolve({ data: rows, error: null }).then(resolve);
          },
        };
        return b;
      }
      throw new Error(`Unexpected table ${table}`);
    },
  };

  // 2a. Sending a friend request to a private user succeeds via can_interact_with_profile even though profiles table hides them
  const sendRes = await sendFriendRequestWithClient(strictRlsClient, {
    viewerId: UUID_OWNER,
    targetUserId: UUID_PRIVATE,
  });
  assert.equal(sendRes.success, true);
  assert.equal(sendRes.status, "pending_outgoing");

  // 2b. Search People returns public profile with bio + pending private profile with bio=null
  const searchRes = await searchUsersForFriendsWithClient(strictRlsClient, {
    viewerId: UUID_OWNER,
    query: "p",
  });
  assert.equal(searchRes.success, true);
  const pubItem = searchRes.results.find((r) => r.id === UUID_PUBLIC);
  const pendItem = searchRes.results.find((r) => r.id === UUID_PENDING);
  assert.ok(pubItem && pubItem.bio === "Public bio");
  assert.ok(pendItem && pendItem.bio === null && pendItem.createdAt === null);

  // 2c. Friends overview shows accepted friend's private bio (via profiles RLS) AND pending requester's identity card (bio=null via card RPC)
  const overview = await getFriendsOverviewWithClient(strictRlsClient, UUID_OWNER);
  assert.equal(overview.success, true);
  assert.equal(overview.data.friends.length, 1);
  assert.equal(overview.data.friends[0].bio, "Friend private bio visible to accepted friend");
  assert.equal(overview.data.incomingRequests.length, 1);
  assert.equal(overview.data.incomingRequests[0].username, "pending_private");
  assert.equal(overview.data.incomingRequests[0].bio, null);
});

test("3. F-01 migration and caller boundary invariants hold", () => {
  const migSql = fs.readFileSync(
    path.join(
      process.cwd(),
      "supabase",
      "migrations",
      "20261130010000_phase4_f01_private_profile_rls.sql"
    ),
    "utf8"
  );
  assert.ok(migSql.includes('drop policy if exists "Profiles are viewable by everyone" on public.profiles;'));
  assert.ok(migSql.includes("revoke select on table public.profiles from anon;"));
  assert.ok(migSql.includes("create or replace view public.public_profiles"));
  assert.ok(migSql.includes("create or replace function public.get_profile_by_username"));
  assert.ok(migSql.includes("create or replace function public.get_profile_cards_by_ids"));
  assert.ok(migSql.includes("create or replace function public.search_discoverable_profiles"));
  assert.ok(migSql.includes("create or replace function public.is_username_taken"));
  assert.ok(migSql.includes("create or replace function public.can_interact_with_profile"));
  assert.ok(migSql.includes("enforce_profile_update_immutability"));

  // Community page & ReviewList must no longer rely on direct PostgREST `profiles (` embeds
  const communityPageSrc = fs.readFileSync(
    path.join(process.cwd(), "app", "community", "page.tsx"),
    "utf8"
  );
  assert.ok(!communityPageSrc.includes("profiles ("));
  assert.ok(communityPageSrc.includes("fetchProfileCardsByIds"));

  const reviewListSrc = fs.readFileSync(
    path.join(process.cwd(), "components", "review-list.tsx"),
    "utf8"
  );
  assert.ok(!reviewListSrc.includes("profiles ("));
  assert.ok(reviewListSrc.includes("fetchProfileCardsByIds"));
});
