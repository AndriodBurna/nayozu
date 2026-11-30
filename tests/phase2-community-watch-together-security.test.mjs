import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { createRequire, registerHooks } from "node:module";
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
  createMediaCommentCore,
  deleteMediaCommentCore,
  isReservedWatchRoomKey,
  updateMediaCommentCore,
  upsertReviewCore,
  validateCommentMediaKey,
  validateReviewMediaKey,
} = await import("../lib/community/securityGuards.ts");

const {
  fetchSharedWatchTogetherRooms,
  hashWatchRoomAccessCode,
  pruneWatchRoomActiveParticipantsSnapshot,
  redactPrivateWatchRoomForUnauthorizedViewer,
  serializeWatchRoomPresenceRecord,
  verifyWatchRoomAccessCode,
} = await import("../lib/watch-together/roomService.ts");

const {
  acceptWatchRoomInvitationWithClient,
  getWatchRoomInvitationsForUserWithClient,
} = await import("../lib/friends/friendActivityAndInvitesService.ts");

const require = createRequire(import.meta.url);
const { RealtimeClient } = require("@supabase/realtime-js");

const ROOT = process.cwd();
const readFile = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");

const UUID_HOST = "11111111-1111-4111-8111-111111111111";
const UUID_INVITEE = "22222222-2222-4222-8222-222222222222";
const UUID_STRANGER = "33333333-3333-4333-8333-333333333333";
const UUID_PARTICIPANT = "44444444-4444-4444-8444-444444444444";
const UUID_PRIVATE_ROOM = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const UUID_PUBLIC_ROOM = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const UUID_COMMENT_1 = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const UUID_REVIEW_1 = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";

function makeRoomBody(overrides = {}) {
  return JSON.stringify({
    version: 1,
    roomTitle: "Secret Spoiler Watch Party",
    description: "Private notes and spoilers",
    animeExternalId: "52991",
    animeSlug: "sousou-no-frieren",
    animeTitle: "Sousou no Frieren",
    animeCover: "https://s4.anilist.co/frieren.jpg",
    episodeNumber: 28,
    totalEpisodes: 28,
    language: "sub",
    status: "live",
    privacy: "private",
    accessCodeHash: hashWatchRoomAccessCode("secret99"),
    maxParticipants: 8,
    timerSeconds: 120,
    isPlaying: true,
    timerUpdatedAt: "2026-11-29T12:00:00.000Z",
    lastHeartbeatAt: "2026-11-29T12:00:00.000Z",
    hostPresent: true,
    ...overrides,
  });
}

function createWatchTogetherMockSupabase({
  commentRows = [],
  inviteRows = [],
  friendshipRows = [],
  currentUserId = null,
}) {
  return {
    auth: {
      getUser: async () => ({
        data: { user: currentUserId ? { id: currentUserId } : null },
        error: null,
      }),
    },
    rpc: async () => ({ data: [], error: null }),
    from: (table) => {
      if (table === "user_blocks") {
        return { select: () => ({ or: async () => ({ data: [], error: null }) }) };
      }
      if (table === "friendships") {
        return {
          select: () => ({
            eq: (_col, statusVal) => ({
              or: async () => ({
                data: friendshipRows.filter(
                  (f) =>
                    f.status === statusVal &&
                    (f.requester_id === currentUserId || f.addressee_id === currentUserId)
                ),
                error: null,
              }),
            }),
          }),
        };
      }
      if (table === "anime") {
        return {
          select: () => ({
            in: async () => ({
              data: [
                {
                  external_id: 52991,
                  slug: "sousou-no-frieren",
                  title_romaji: "Sousou no Frieren",
                  title_english: "Frieren: Beyond Journey's End",
                  cover_image_url: "https://s4.anilist.co/frieren.jpg",
                  episodes: 28,
                  status: "FINISHED",
                  media_type: "anime",
                },
              ],
              error: null,
            }),
          }),
        };
      }
      if (table === "profiles") {
        return {
          select: () => ({
            in: async (_col, ids) => ({
              data: ids.map((id) => ({
                id,
                username: `user_${id.slice(0, 4)}`,
                display_name: `User ${id.slice(0, 4)}`,
                avatar_url: null,
                profile_visibility: "public",
              })),
              error: null,
            }),
          }),
        };
      }
      if (table === "watch_room_invitations") {
        const filters = {};
        const builder = {
          select: () => builder,
          eq: (col, val) => {
            filters[col] = val;
            return builder;
          },
          in: async (col, vals) => ({
            data: inviteRows.filter(
              (r) =>
                (!filters.invitee_id || r.invitee_id === filters.invitee_id) &&
                (!filters.status || r.status === filters.status) &&
                vals.includes(r[col])
            ),
            error: null,
          }),
        };
        return builder;
      }
      if (table === "anime_comments") {
        const state = { isNullParent: false, inParents: null };
        const builder = {
          select: () => builder,
          eq: () => builder,
          is: (col, val) => {
            if (col === "parent_comment_id" && val === null) state.isNullParent = true;
            return builder;
          },
          in: (col, vals) => {
            if (col === "parent_comment_id") state.inParents = vals;
            return builder;
          },
          order: () => builder,
          limit: async () => ({
            data: commentRows.filter((r) => {
              if (state.isNullParent) return r.parent_comment_id === null;
              if (state.inParents) return state.inParents.includes(r.parent_comment_id);
              return true;
            }),
            error: null,
          }),
        };
        return builder;
      }
      throw new Error(`Unexpected table: ${table}`);
    },
  };
}

// ============================================================================
// ISSUE A — Watch Together Private Room Data Leakage & Invite Code Hardening
// ============================================================================

test("1. [Mocked Supabase] Issue A: Private room title, description, participants, and chat messages are redacted for guests and uninvited users, while authorized members see them", async () => {
  const nowMs = Date.parse("2026-11-29T12:00:30.000Z");
  const recentIso = "2026-11-29T12:00:10.000Z";

  const commentRows = [
    {
      id: UUID_PRIVATE_ROOM,
      user_id: UUID_HOST,
      anime_id: "watch_room",
      media_type: "watch_room",
      parent_comment_id: null,
      body: makeRoomBody({ privacy: "private" }),
      is_hidden: false,
      created_at: "2026-11-29T11:55:00.000Z",
      updated_at: recentIso,
    },
    {
      id: UUID_PUBLIC_ROOM,
      user_id: UUID_HOST,
      anime_id: "watch_room",
      media_type: "watch_room",
      parent_comment_id: null,
      body: makeRoomBody({
        roomTitle: "Public Frieren Watch",
        description: "Open to everyone",
        privacy: "public",
        accessCodeHash: null,
      }),
      is_hidden: false,
      created_at: "2026-11-29T11:55:00.000Z",
      updated_at: recentIso,
    },
    // Private chat message that must NEVER leak to guests or uninvited users
    {
      id: "e1111111-1111-4111-8111-111111111111",
      user_id: UUID_HOST,
      anime_id: "watch_room",
      media_type: "watch_room",
      parent_comment_id: UUID_PRIVATE_ROOM,
      body: "TOP SECRET PRIVATE CHAT MESSAGE",
      is_hidden: false,
      created_at: recentIso,
      updated_at: recentIso,
    },
    // Verified active participant presence row in private room
    {
      id: "e2222222-2222-4222-8222-222222222222",
      user_id: UUID_PARTICIPANT,
      anime_id: "watch_room",
      media_type: "watch_room",
      parent_comment_id: UUID_PRIVATE_ROOM,
      body: serializeWatchRoomPresenceRecord({
        status: "active",
        sessionKey: `user:${UUID_PARTICIPANT}`,
        lastSeenAt: recentIso,
      }),
      is_hidden: false,
      created_at: recentIso,
      updated_at: recentIso,
    },
  ];

  const inviteRows = [
    {
      room_id: UUID_PRIVATE_ROOM,
      host_id: UUID_HOST,
      invitee_id: UUID_INVITEE,
      status: "accepted",
      expires_at: "2026-11-29T14:00:00.000Z",
    },
  ];

  const friendshipRows = [
    {
      requester_id: UUID_HOST,
      addressee_id: UUID_INVITEE,
      status: "accepted",
    },
  ];

  // 1a. Guest (unauthenticated): private room is redacted; public room remains visible
  const guestRes = await fetchSharedWatchTogetherRooms(
    createWatchTogetherMockSupabase({ commentRows, inviteRows, currentUserId: null }),
    { currentUserId: null, nowMs, cleanupOwnStaleRooms: false }
  );
  const guestPrivate = guestRes.lobbyRooms.find((r) => r.id === UUID_PRIVATE_ROOM);
  const guestPublic = guestRes.lobbyRooms.find((r) => r.id === UUID_PUBLIC_ROOM);
  assert.ok(guestPrivate);
  assert.equal(guestPrivate.roomTitle, "Private Watch Room");
  assert.equal(guestPrivate.description, null);
  assert.deepEqual(guestPrivate.chatMessages, []);
  assert.deepEqual(guestPrivate.participants, []);
  assert.equal(guestPrivate.isPrivateLocked, true);
  assert.ok(guestPublic && guestPublic.roomTitle === "Public Frieren Watch");
  assert.ok(
    !guestRes.drawerRooms.some((r) => r.id === UUID_PRIVATE_ROOM),
    "Private room must never appear in drawerRooms"
  );

  // 1b. Uninvited authenticated stranger: private room is STILL redacted
  const strangerRes = await fetchSharedWatchTogetherRooms(
    createWatchTogetherMockSupabase({ commentRows, inviteRows, currentUserId: UUID_STRANGER }),
    { currentUserId: UUID_STRANGER, nowMs, cleanupOwnStaleRooms: false }
  );
  const strangerPrivate = strangerRes.lobbyRooms.find((r) => r.id === UUID_PRIVATE_ROOM);
  assert.equal(strangerPrivate.roomTitle, "Private Watch Room");
  assert.equal(strangerPrivate.description, null);
  assert.deepEqual(strangerPrivate.chatMessages, []);
  assert.deepEqual(strangerPrivate.participants, []);
  assert.equal(strangerPrivate.isPrivateLocked, true);

  // 1c. Expired invitation does NOT unlock private room
  const expiredInviteRes = await fetchSharedWatchTogetherRooms(
    createWatchTogetherMockSupabase({
      commentRows,
      inviteRows: [
        {
          room_id: UUID_PRIVATE_ROOM,
          invitee_id: UUID_STRANGER,
          status: "accepted",
          expires_at: "2026-11-29T11:00:00.000Z", // expired
        },
      ],
      currentUserId: UUID_STRANGER,
    }),
    { currentUserId: UUID_STRANGER, nowMs, cleanupOwnStaleRooms: false }
  );
  assert.deepEqual(
    expiredInviteRes.lobbyRooms.find((r) => r.id === UUID_PRIVATE_ROOM)?.chatMessages,
    []
  );

  // 1d. Host, accepted friend invitee, and active verified participant DO see full private room details
  for (const authorizedUserId of [UUID_HOST, UUID_INVITEE, UUID_PARTICIPANT]) {
    const res = await fetchSharedWatchTogetherRooms(
      createWatchTogetherMockSupabase({
        commentRows,
        inviteRows,
        friendshipRows,
        currentUserId: authorizedUserId,
      }),
      { currentUserId: authorizedUserId, nowMs, cleanupOwnStaleRooms: false }
    );
    const priv = res.lobbyRooms.find((r) => r.id === UUID_PRIVATE_ROOM);
    assert.equal(priv.roomTitle, "Secret Spoiler Watch Party");
    assert.equal(priv.description, "Private notes and spoilers");
    assert.equal(priv.chatMessages.length, 1);
    assert.equal(priv.chatMessages[0].body, "TOP SECRET PRIVATE CHAT MESSAGE");
    assert.equal(priv.isPrivateLocked, false);
  }

  // 1e. Unfriended user with stale accepted invitation loses private room access immediately
  const unfriendedRes = await fetchSharedWatchTogetherRooms(
    createWatchTogetherMockSupabase({
      commentRows,
      inviteRows,
      friendshipRows: [],
      currentUserId: UUID_INVITEE,
    }),
    { currentUserId: UUID_INVITEE, nowMs, cleanupOwnStaleRooms: false }
  );
  const unfriendedPriv = unfriendedRes.lobbyRooms.find((r) => r.id === UUID_PRIVATE_ROOM);
  assert.equal(unfriendedPriv.roomTitle, "Private Watch Room");
  assert.equal(unfriendedPriv.isPrivateLocked, true);
  assert.deepEqual(unfriendedPriv.chatMessages, []);
});

test("2. [Unit] Issue A: Salted scrypt invite code hashing, constant-time verification, legacy compatibility, and avatar URL sanitization", () => {
  const hash1 = hashWatchRoomAccessCode("MyCode123");
  const hash2 = hashWatchRoomAccessCode("MyCode123");
  assert.ok(hash1.startsWith("scrypt$v1$"), "New invite hashes must use salted scrypt");
  assert.notEqual(hash1, hash2, "Random salt must produce distinct hashes for the same code");
  assert.equal(verifyWatchRoomAccessCode("mycode123", hash1), true);
  assert.equal(verifyWatchRoomAccessCode("wrongcode", hash1), false);
  assert.equal(verifyWatchRoomAccessCode("", hash1), false);

  // Backward-compatible constant-time verification for legacy SHA-256 hashes
  const legacySha256 = crypto.createHash("sha256").update("oldcode").digest("hex");
  assert.equal(verifyWatchRoomAccessCode("OldCode", legacySha256), true);
  assert.equal(verifyWatchRoomAccessCode("wrong", legacySha256), false);

  // Public room is untouched by redaction helper
  const pubRoom = { privacy: "public", roomTitle: "Open Room", chatMessages: [{ id: "1" }] };
  assert.equal(redactPrivateWatchRoomForUnauthorizedViewer(pubRoom), pubRoom);

  // Malicious javascript: / data: avatarUrl in liveRealtimeParticipants is stripped
  const sanitized = pruneWatchRoomActiveParticipantsSnapshot({
    existing: [],
    liveRealtimeParticipants: [
      {
        key: `user:${UUID_HOST}`,
        userId: UUID_HOST,
        username: "host",
        avatarUrl: "javascript:alert(1)",
        role: "host",
        lastSeenAt: "2026-11-29T12:00:00.000Z",
      },
      {
        key: `user:${UUID_INVITEE}`,
        userId: UUID_INVITEE,
        username: "friend",
        avatarUrl: "https://example.supabase.co/storage/v1/object/public/avatars/u.png",
        role: "viewer",
        lastSeenAt: "2026-11-29T12:00:00.000Z",
      },
    ],
    hostId: UUID_HOST,
    maxParticipants: 8,
    nowIso: "2026-11-29T12:00:00.000Z",
  });
  assert.equal(sanitized[0].avatarUrl, null);
  assert.equal(
    sanitized[1].avatarUrl,
    "https://example.supabase.co/storage/v1/object/public/avatars/u.png"
  );
});

// ============================================================================
// ISSUE B — `createMediaCommentAction` / `update` / `delete` Namespace Isolation
// ============================================================================

test("3. [Mocked Supabase] Issue B: Media comment actions cannot create, reply to, update, or delete Watch Together `watch_room` records", async () => {
  assert.equal(isReservedWatchRoomKey("watch_room"), true);
  assert.equal(isReservedWatchRoomKey("WATCH_ROOM"), true);
  assert.equal(isReservedWatchRoomKey("manga:watch_room"), true);
  assert.equal(validateCommentMediaKey("watch_room", "anime"), null);
  assert.equal(validateCommentMediaKey("watch_room", "manga"), null);
  assert.equal(validateReviewMediaKey("watch_room", "anime"), null);
  assert.equal(validateCommentMediaKey("16498", "anime"), "16498");
  assert.equal(validateCommentMediaKey("16498", "manga"), "manga:16498");
  assert.equal(validateCommentMediaKey("community", "anime"), "community");

  const insertedRows = [];
  const updatedRows = [];
  const deletedIds = [];

  const existingComments = [
    {
      id: UUID_PRIVATE_ROOM,
      user_id: UUID_HOST,
      anime_id: "watch_room",
      media_type: "watch_room",
      is_hidden: false,
      episode_number: null,
      chapter_number: null,
    },
    {
      id: UUID_COMMENT_1,
      user_id: UUID_HOST,
      anime_id: "16498",
      media_type: "anime",
      is_hidden: false,
      episode_number: 1,
      chapter_number: null,
    },
    {
      id: "e3333333-3333-4333-8333-333333333333",
      user_id: UUID_HOST,
      anime_id: "16498",
      media_type: "anime",
      is_hidden: true,
      episode_number: 1,
      chapter_number: null,
    },
  ];

  const mockSupabase = {
    from: (table) => {
      assert.equal(table, "anime_comments");
      let mode = "select";
      let payload = null;
      let targetId = null;

      const builder = {
        select: () => builder,
        insert: (row) => {
          mode = "insert";
          payload = row;
          return builder;
        },
        update: (row) => {
          mode = "update";
          payload = row;
          return builder;
        },
        delete: () => {
          mode = "delete";
          return builder;
        },
        eq: (col, val) => {
          if (col === "id") targetId = val;
          if (mode === "update") {
            updatedRows.push({ id: targetId, payload });
            return Promise.resolve({ error: null });
          }
          if (mode === "delete") {
            deletedIds.push(targetId);
            return Promise.resolve({ error: null });
          }
          return builder;
        },
        maybeSingle: async () => ({
          data: existingComments.find((c) => c.id === targetId) ?? null,
          error: null,
        }),
        single: async () => {
          const row = { id: "new-comment-id", ...payload };
          insertedRows.push(row);
          return { data: row, error: null };
        },
      };
      return builder;
    },
  };

  // Exploit 1: Direct insert into `watch_room` namespace -> BLOCKED
  const directWatchRoom = await createMediaCommentCore({
    supabase: mockSupabase,
    userId: UUID_STRANGER,
    input: {
      externalId: "watch_room",
      mediaType: "anime",
      body: makeRoomBody({ privacy: "public" }),
    },
    checkBlockedBetween: async () => false,
  });
  assert.equal(directWatchRoom.success, false);
  assert.equal(insertedRows.length, 0);

  // Exploit 2: Cross-namespace reply attaching a normal anime comment to a private Watch Room ID -> BLOCKED
  const crossNamespaceReply = await createMediaCommentCore({
    supabase: mockSupabase,
    userId: UUID_STRANGER,
    input: {
      externalId: "16498",
      mediaType: "anime",
      parentCommentId: UUID_PRIVATE_ROOM,
      body: serializeWatchRoomPresenceRecord({
        status: "active",
        sessionKey: `user:${UUID_STRANGER}`,
        lastSeenAt: "2026-11-29T12:00:00.000Z",
      }),
    },
    checkBlockedBetween: async () => false,
  });
  assert.equal(crossNamespaceReply.success, false);
  assert.match(crossNamespaceReply.error || "", /Watch Together room/i);
  assert.equal(insertedRows.length, 0);

  // Exploit 3: Replying to a comment belonging to a different anime -> BLOCKED
  const mismatchReply = await createMediaCommentCore({
    supabase: mockSupabase,
    userId: UUID_STRANGER,
    input: {
      externalId: "99999",
      mediaType: "anime",
      parentCommentId: UUID_COMMENT_1,
      body: "Wrong anime reply",
    },
    checkBlockedBetween: async () => false,
  });
  assert.equal(mismatchReply.success, false);

  // Exploit 4: Updating or deleting a Watch Together room record via comment actions -> BLOCKED (even by host!)
  const updateRoomAsComment = await updateMediaCommentCore({
    supabase: mockSupabase,
    userId: UUID_HOST,
    role: "user",
    commentId: UUID_PRIVATE_ROOM,
    body: "Corrupted room JSON",
  });
  assert.equal(updateRoomAsComment.success, false);
  assert.equal(updatedRows.length, 0);

  const deleteRoomAsComment = await deleteMediaCommentCore({
    supabase: mockSupabase,
    userId: UUID_HOST,
    role: "user",
    commentId: UUID_PRIVATE_ROOM,
  });
  assert.equal(deleteRoomAsComment.success, false);
  assert.equal(deletedIds.length, 0);

  // Exploit 5: Non-moderator editing a hidden comment -> BLOCKED
  const editHiddenComment = await updateMediaCommentCore({
    supabase: mockSupabase,
    userId: UUID_HOST,
    role: "user",
    commentId: "e3333333-3333-4333-8333-333333333333",
    body: "Trying to edit moderated comment",
  });
  assert.equal(editHiddenComment.success, false);
  assert.equal(updatedRows.length, 0);

  // Legitimate media comment & reply still work normally
  const legitReply = await createMediaCommentCore({
    supabase: mockSupabase,
    userId: UUID_INVITEE,
    input: {
      externalId: "16498",
      mediaType: "anime",
      parentCommentId: UUID_COMMENT_1,
      body: "Great episode!",
    },
    checkBlockedBetween: async () => false,
  });
  assert.equal(legitReply.success, true);
  assert.equal(insertedRows.length, 1);
  assert.equal(insertedRows[0].anime_id, "16498");
});

// ============================================================================
// ISSUE C — `upsertReviewAction` Moderation Integrity
// ============================================================================

test("4. [Mocked Supabase] Issue C: Users can edit normal reviews, cannot unhide or edit moderated reviews, cannot change moderator fields, and cannot violate ownership", async () => {
  const reviewsTable = [
    {
      id: UUID_REVIEW_1,
      user_id: UUID_HOST,
      anime_id: "16498",
      title: "Original Title",
      body: "Original review body that is long enough.",
      is_hidden: false,
    },
    {
      id: "dddddddd-dddd-4ddd-8ddd-ddddddddddd2",
      user_id: UUID_HOST,
      anime_id: "52991",
      title: "Moderated Review",
      body: "Abusive review hidden by moderator.",
      is_hidden: true,
    },
    {
      id: "dddddddd-dddd-4ddd-8ddd-ddddddddddd3",
      user_id: UUID_INVITEE,
      anime_id: "101922",
      title: "Other User Review",
      body: "Owned by another user.",
      is_hidden: false,
    },
  ];

  const updatePayloads = [];
  const upsertCalled = [];

  const mockSupabase = {
    from: (table) => {
      if (table === "anime_ratings") {
        return { upsert: async () => ({ error: null }) };
      }
      assert.equal(table, "anime_reviews");
      let mode = "select";
      let payload = null;
      const filters = {};

      const builder = {
        select: () => builder,
        upsert: (row) => {
          upsertCalled.push(row);
          return builder;
        },
        insert: (row) => {
          mode = "insert";
          payload = row;
          return builder;
        },
        update: (row) => {
          mode = "update";
          payload = row;
          return builder;
        },
        eq: (col, val) => {
          filters[col] = val;
          return builder;
        },
        maybeSingle: async () => {
          if (mode === "select") {
            const found = reviewsTable.find(
              (r) =>
                (!filters.user_id || r.user_id === filters.user_id) &&
                (!filters.anime_id || r.anime_id === filters.anime_id)
            );
            return { data: found ?? null, error: null };
          }
          if (mode === "update") {
            updatePayloads.push({ filters: { ...filters }, payload: { ...payload } });
            const idx = reviewsTable.findIndex(
              (r) =>
                r.id === filters.id &&
                r.user_id === filters.user_id &&
                (filters.is_hidden === undefined || r.is_hidden === filters.is_hidden)
            );
            if (idx === -1) return { data: null, error: null };
            reviewsTable[idx] = { ...reviewsTable[idx], ...payload };
            return { data: { id: reviewsTable[idx].id }, error: null };
          }
          return { data: null, error: null };
        },
        single: async () => {
          if (mode === "insert") {
            const newRow = { id: "new-review-id", ...payload };
            reviewsTable.push(newRow);
            return { data: { id: newRow.id }, error: null };
          }
          return { data: null, error: new Error("Unexpected single()") };
        },
      };
      return builder;
    },
  };

  // 4a. Editing a normal visible review succeeds WITHOUT setting `is_hidden`
  const editVisible = await upsertReviewCore({
    supabase: mockSupabase,
    userId: UUID_HOST,
    input: {
      externalId: 16498,
      mediaType: "anime",
      title: "Updated Title",
      body: "Updated normal review body with plenty of detail.",
    },
  });
  assert.equal(editVisible.success, true);
  assert.equal(editVisible.reviewId, UUID_REVIEW_1);
  assert.equal(upsertCalled.length, 0, "Must use explicit update/insert, never unguarded upsert");
  assert.equal(
    "is_hidden" in updatePayloads[0].payload,
    false,
    "User review update payload must NEVER touch moderator-controlled `is_hidden`"
  );
  assert.equal(reviewsTable[0].title, "Updated Title");

  // 4b. Editing / attempting to unhide a moderator-hidden review is BLOCKED
  const editHidden = await upsertReviewCore({
    supabase: mockSupabase,
    userId: UUID_HOST,
    input: {
      externalId: 52991,
      mediaType: "anime",
      title: "Trying to Unhide",
      body: "Attempting to bypass moderation by re-submitting my review.",
    },
  });
  assert.equal(editHidden.success, false);
  assert.match(editHidden.error || "", /hidden by a moderator/i);
  assert.equal(
    reviewsTable[1].is_hidden,
    true,
    "Moderated review must remain hidden (is_hidden = true)"
  );
  assert.equal(reviewsTable[1].title, "Moderated Review");

  // 4c. Ownership violation if lookup returns another user's row is BLOCKED
  const foreignRowSupabase = {
    from: () => ({
      select: () => ({
        eq: () => ({
          eq: () => ({
            maybeSingle: async () => ({ data: reviewsTable[2], error: null }),
          }),
        }),
      }),
    }),
  };
  const ownershipViolation = await upsertReviewCore({
    supabase: foreignRowSupabase,
    userId: UUID_HOST,
    input: {
      externalId: 101922,
      mediaType: "anime",
      title: "Hijack",
      body: "Trying to overwrite someone else's review.",
    },
  });
  assert.equal(ownershipViolation.success, false);
  assert.match(ownershipViolation.error || "", /permission/i);

  // 4d. Creating a brand-new review works normally
  const newReview = await upsertReviewCore({
    supabase: mockSupabase,
    userId: UUID_HOST,
    input: {
      externalId: 21,
      mediaType: "anime",
      title: "Brand New Review",
      body: "This is a fresh review for a title not yet reviewed.",
    },
  });
  assert.equal(newReview.success, true);
  assert.equal(newReview.reviewId, "new-review-id");
});

// ============================================================================
// ISSUE D — SQL Migration & SECURITY DEFINER RPC Privilege Verification
// ============================================================================

test("5. [SQL / Migration] Issue D + B + C: Phase 2 migration hardens all Milestone 4 SECURITY DEFINER RPCs, triggers, namespace isolation, and private Watch Room RLS", () => {
  const migrationPath =
    "supabase/migrations/20261129000000_phase2_community_watch_together_security.sql";
  const sql = readFile(migrationPath).toLowerCase();
  const sqlNoComments = sql.replace(/--[^\n]*/g, "");

  // Verify every SECURITY DEFINER function sets search_path = public, pg_temp
  const definerCount = (sqlNoComments.match(/\bsecurity definer\b/g) ?? []).length;
  const lockedSearchPathCount = (
    sqlNoComments.match(/set search_path = public, pg_temp/g) ?? []
  ).length;
  assert.ok(definerCount >= 12, `Expected >= 12 SECURITY DEFINER definitions, got ${definerCount}`);
  assert.ok(
    lockedSearchPathCount >= definerCount,
    `Every SECURITY DEFINER function in the Phase 2 migration must lock search_path = public, pg_temp (found ${lockedSearchPathCount} vs ${definerCount})`
  );

  // Verify anon & PUBLIC revocations on privileged RPCs
  for (const fnSig of [
    "public.is_admin(uuid)",
    "public.is_blocked_between(uuid, uuid)",
    "public.are_users_friends(uuid, uuid)",
    "public.is_user_actively_restricted(uuid)",
    "public.can_reply_to_discussion(uuid, uuid)",
    "public.can_react_to_target(uuid, text, uuid)",
    "public.is_valid_host_watch_room_for_invite(uuid, uuid)",
    "public.can_access_private_watch_room(uuid, uuid)",
    "public.get_private_watch_room_invite_status(uuid)",
    "public.can_access_private_watch_room_realtime_topic(text)",
  ]) {
    assert.ok(
      sql.includes(`revoke all on function ${fnSig} from public, anon`),
      `Migration must revoke PUBLIC and anon EXECUTE on ${fnSig}`
    );
    assert.ok(
      sql.includes(`grant execute on function ${fnSig} to authenticated, service_role`),
      `Migration must grant EXECUTE to authenticated, service_role on ${fnSig}`
    );
  }

  // Verify is_moderator_or_admin remains callable by anon for SELECT RLS, while blocking anon/cross-user probing inside body
  assert.ok(
    sql.includes(
      "grant execute on function public.is_moderator_or_admin(uuid) to anon, authenticated, service_role"
    )
  );
  assert.ok(sql.includes("if auth.role() = 'anon' then"));
  assert.ok(sql.includes("user_uuid is distinct from caller_id"));

  // Verify all trigger functions are revoked from public, anon, AND authenticated
  for (const trigFn of [
    "public.enforce_anime_reviews_moderation_integrity()",
    "public.enforce_discussions_moderation_integrity()",
    "public.enforce_discussion_replies_moderation_integrity()",
    "public.enforce_anime_comments_namespace_and_moderation()",
    "public.handle_new_user()",
  ]) {
    assert.ok(
      sql.includes(`revoke all on function ${trigFn} from public, anon, authenticated`),
      `Trigger function ${trigFn} must be revoked from public, anon, and authenticated`
    );
  }

  // Verify BEFORE INSERT OR UPDATE triggers protect moderation fields on INSERT as well as UPDATE
  assert.ok(sql.includes("before insert or update on public.anime_reviews"));
  assert.ok(sql.includes("before insert or update on public.discussions"));
  assert.ok(sql.includes("before insert or update on public.discussion_replies"));
  assert.ok(sql.includes("before insert or update on public.anime_comments"));

  // Verify symmetric historical backfill, safe JSON parsing (no unguarded child.body::jsonb in WHERE),
  // authoritative p_row_id lookup in can_select_anime_comment_row, and Realtime private topic policies
  assert.ok(sql.includes("where media_type = 'watch_room'"));
  assert.ok(sql.includes("anime_comments_watch_room_namespace_check"));
  assert.ok(sql.includes("check ((anime_id = 'watch_room') = (media_type = 'watch_room'))"));
  assert.ok(!sql.includes("(child.body::jsonb ->> 'type')"), "Must never cast unvalidated child.body::jsonb inside WHERE clause");
  assert.ok(sql.includes("v_child_json := v_child_body::jsonb;"), "Presence JSON parsing must occur inside exception-guarded PL/pgSQL loop");
  assert.ok(sql.includes("public.can_select_anime_comment_row("));
  // Verify author-owned watch_room short-circuit precedes table lookup (prevents Postgres MVCC INSERT ... RETURNING 42501)
  const fnStart = sql.indexOf("create or replace function public.can_select_anime_comment_row(");
  const fnEnd = sql.indexOf("revoke all on function public.can_select_anime_comment_row(");
  const fnBody = sql.slice(fnStart, fnEnd);
  const ownerShortCircuitIdx = fnBody.indexOf("if caller_id is not null and caller_id = p_owner_id then");
  const rowLookupIdx = fnBody.indexOf("from public.anime_comments c");
  assert.ok(
    ownerShortCircuitIdx > 0 && rowLookupIdx > ownerShortCircuitIdx,
    "can_select_anime_comment_row must short-circuit caller_id = p_owner_id before querying public.anime_comments so INSERT ... RETURNING succeeds under MVCC"
  );
  assert.ok(sql.includes("realtime_messages_select_watch_room_private"));
  assert.ok(sql.includes("realtime_messages_insert_watch_room_private"));
});

// ============================================================================
// ISSUE E — Watch Together `"Broadcast"` Casing Bug & Realtime Authorization
// ============================================================================

test("6. [Behavioral @supabase/realtime-js] Issue E: Proves uppercase 'Broadcast' drops events while lowercase 'broadcast' delivers playback_sync & room_chat, and verifies client fix", () => {
  const client = new RealtimeClient("ws://127.0.0.1:4000/socket", {
    params: { apikey: "test-anon-key" },
  });
  const ch = client.channel("watch-room:test-room");

  let uppercaseSyncHits = 0;
  let lowercaseSyncHits = 0;
  let uppercaseChatHits = 0;
  let lowercaseChatHits = 0;

  // Before fix: uppercase "Broadcast" fails to match incoming Phoenix "broadcast" events
  ch.on("Broadcast", { event: "playback_sync" }, () => {
    uppercaseSyncHits += 1;
  });
  ch.on("Broadcast", { event: "room_chat" }, () => {
    uppercaseChatHits += 1;
  });

  // After fix: lowercase "broadcast" matches incoming events properly
  ch.on("broadcast", { event: "playback_sync" }, () => {
    lowercaseSyncHits += 1;
  });
  ch.on("broadcast", { event: "room_chat" }, () => {
    lowercaseChatHits += 1;
  });

  const phoenixChannel = ch.channelAdapter.getChannel();
  phoenixChannel.trigger("broadcast", {
    event: "playback_sync",
    payload: { senderId: UUID_HOST, episodeNumber: 2, isPlaying: true },
  });
  phoenixChannel.trigger("broadcast", {
    event: "room_chat",
    payload: { id: "msg-1", body: "Hello room!", author: { id: UUID_HOST, username: "host" } },
  });

  assert.equal(uppercaseSyncHits, 0, "Uppercase 'Broadcast' misses playback_sync in realtime-js");
  assert.equal(uppercaseChatHits, 0, "Uppercase 'Broadcast' misses room_chat in realtime-js");
  assert.equal(lowercaseSyncHits, 1, "Lowercase 'broadcast' receives playback_sync");
  assert.equal(lowercaseChatHits, 1, "Lowercase 'broadcast' receives room_chat");

  // Verify watch-together-client.tsx uses lowercase "broadcast", host senderId verification, and private Realtime topic
  const wtClientSrc = readFile("app/watch-together/watch-together-client.tsx");
  assert.ok(
    !wtClientSrc.includes('"Broadcast"'),
    "watch-together-client.tsx must not use broken uppercase 'Broadcast' listener"
  );
  assert.ok(
    wtClientSrc.includes('.on("broadcast", { event: "playback_sync" }'),
    "playback_sync must register on lowercase 'broadcast'"
  );
  assert.ok(
    wtClientSrc.includes('.on("broadcast", { event: "room_chat" }'),
    "room_chat must register on lowercase 'broadcast'"
  );
  assert.ok(
    wtClientSrc.includes("if (data.senderId !== hostId) return;"),
    "playback_sync receiver must reject forged broadcasts not matching room hostId"
  );
  assert.ok(
    wtClientSrc.includes("nayozu:watch-room-private:${roomId}"),
    "Authenticated private watch rooms must use the RLS-protected private Realtime topic"
  );

  // Verify server actions harden heartbeatWatchRoomAction, author.id on chat, and rollback filter
  const wtActionsSrc = readFile("app/watch-together/actions.ts");
  assert.ok(
    wtActionsSrc.includes("Not authorized to send heartbeat for this private room."),
    "heartbeatWatchRoomAction must enforce private room authorization before writing presence"
  );
  assert.ok(
    wtActionsSrc.includes("id: user.id,\n        username: profileRow?.username"),
    "sendWatchRoomChatAction must include author.id so blocked-user live chat filtering works"
  );
  const invitesSvcSrc = readFile("lib/friends/friendActivityAndInvitesService.ts");
  assert.ok(
    invitesSvcSrc.includes('.eq("id", targetPresenceRow.id)'),
    "Invite acceptance rollback must scope UPDATE to the presence row id so user chat messages are never overwritten"
  );
});

// ============================================================================
// PREFLIGHT REGRESSION — Private Room Invitations Under Strict Phase 2 RLS
// ============================================================================

test("7. [Strict RLS Simulation] Private Watch Together invitations do not auto-expire while pending, reject full rooms without accepting, and accept cleanly under strict anime_comments RLS", async () => {
  const nowIso = "2026-11-29T12:00:30.000Z";
  const nowMs = Date.parse(nowIso);
  const futureExpiry = "2026-11-29T14:00:00.000Z";
  const INV_OPEN = "f1111111-1111-4111-8111-111111111111";
  const INV_FULL = "f2222222-2222-4222-8222-222222222222";
  const ROOM_FULL = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaab";

  const state = {
    invitations: [
      {
        id: INV_OPEN,
        room_id: UUID_PRIVATE_ROOM,
        host_id: UUID_HOST,
        invitee_id: UUID_INVITEE,
        status: "pending",
        room_title_snapshot: "Secret Spoiler Watch Party",
        anime_external_id: "52991",
        anime_slug: "sousou-no-frieren",
        anime_title: "Sousou no Frieren",
        anime_cover: null,
        episode_number: 28,
        room_privacy: "private",
        created_at: "2026-11-29T11:58:00.000Z",
        updated_at: "2026-11-29T11:58:00.000Z",
        responded_at: null,
        expires_at: futureExpiry,
      },
      {
        id: INV_FULL,
        room_id: ROOM_FULL,
        host_id: UUID_HOST,
        invitee_id: UUID_INVITEE,
        status: "pending",
        room_title_snapshot: "Full Private Room",
        anime_external_id: "52991",
        anime_slug: "sousou-no-frieren",
        anime_title: "Sousou no Frieren",
        anime_cover: null,
        episode_number: 28,
        room_privacy: "private",
        created_at: "2026-11-29T11:58:00.000Z",
        updated_at: "2026-11-29T11:58:00.000Z",
        responded_at: null,
        expires_at: futureExpiry,
      },
    ],
    comments: [
      {
        id: UUID_PRIVATE_ROOM,
        user_id: UUID_HOST,
        anime_id: "watch_room",
        media_type: "watch_room",
        parent_comment_id: null,
        body: makeRoomBody({ privacy: "private", maxParticipants: 4 }),
        is_hidden: false,
        created_at: "2026-11-29T11:55:00.000Z",
        updated_at: nowIso,
      },
      {
        id: ROOM_FULL,
        user_id: UUID_HOST,
        anime_id: "watch_room",
        media_type: "watch_room",
        parent_comment_id: null,
        body: makeRoomBody({ privacy: "private", maxParticipants: 2 }),
        is_hidden: false,
        created_at: "2026-11-29T11:55:00.000Z",
        updated_at: nowIso,
      },
      {
        id: "e4444444-4444-4444-8444-444444444444",
        user_id: UUID_PARTICIPANT,
        anime_id: "watch_room",
        media_type: "watch_room",
        parent_comment_id: ROOM_FULL,
        body: serializeWatchRoomPresenceRecord({
          status: "active",
          sessionKey: `user:${UUID_PARTICIPANT}`,
          lastSeenAt: nowIso,
        }),
        is_hidden: false,
        created_at: nowIso,
        updated_at: nowIso,
      },
    ],
    notifications: [
      {
        user_id: UUID_INVITEE,
        dedupe_key: `watch_room_invite_received:${UUID_PRIVATE_ROOM}:${UUID_INVITEE}`,
        is_read: false,
      },
    ],
  };

  // Simulates Phase 2 `can_access_private_watch_room`: STRICTLY requires accepted invite!
  function canInviteeAccessPrivateRoom(roomId) {
    return state.invitations.some(
      (inv) =>
        inv.room_id === roomId &&
        inv.invitee_id === UUID_INVITEE &&
        inv.status === "accepted" &&
        Date.parse(inv.expires_at) > nowMs
    );
  }

  const strictRlsSupabase = {
    rpc: async (fnName, params) => {
      if (fnName === "get_bidirectional_blocked_user_ids") return { data: [], error: null };
      if (fnName === "is_blocked_between") return { data: false, error: null };
      if (fnName === "get_private_watch_room_invite_status") {
        const inv = state.invitations.find((i) => i.id === params.p_invitation_id);
        if (!inv) return { data: [], error: null };
        if (inv.room_id === ROOM_FULL) {
          return {
            data: [{ is_room_active: true, is_stale: false, is_full: true, participant_count: 2, max_participants: 2 }],
            error: null,
          };
        }
        return {
          data: [{ is_room_active: true, is_stale: false, is_full: false, participant_count: 1, max_participants: 4 }],
          error: null,
        };
      }
      return { data: null, error: new Error(`Unexpected RPC ${fnName}`) };
    },
    from: (table) => {
      if (table === "user_blocks" || table === "user_restrictions") {
        const b = {
          select: () => b,
          eq: () => b,
          or: async () => ({ data: [], error: null }),
          then: (resolve) => resolve({ data: [], error: null }),
        };
        return b;
      }
      if (table === "friendships") {
        const b = {
          select: () => b,
          or: () => b,
          eq: () => b,
          maybeSingle: async () => ({
            data: { id: "f1", requester_id: UUID_HOST, addressee_id: UUID_INVITEE, status: "accepted" },
            error: null,
          }),
          then: (resolve) =>
            resolve({
              data: [{ id: "f1", requester_id: UUID_HOST, addressee_id: UUID_INVITEE, status: "accepted" }],
              error: null,
            }),
        };
        return b;
      }
      if (table === "profiles") {
        return {
          select: () => ({
            in: async (_c, ids) => ({
              data: ids.map((id) => ({
                id,
                username: `u_${id.slice(0, 4)}`,
                display_name: `User ${id.slice(0, 4)}`,
                avatar_url: null,
                profile_visibility: "public",
              })),
              error: null,
            }),
          }),
        };
      }
      if (table === "user_notifications") {
        let patch = null;
        const filters = {};
        const b = {
          update: (p) => {
            patch = p;
            return b;
          },
          eq: (c, v) => {
            filters[c] = v;
            return b;
          },
          then: (resolve) => {
            for (const n of state.notifications) {
              if (n.user_id === filters.user_id && n.dedupe_key === filters.dedupe_key) {
                Object.assign(n, patch);
              }
            }
            resolve({ error: null });
          },
        };
        return b;
      }
      if (table === "watch_room_invitations") {
        let mode = "select";
        let patch = null;
        const filters = {};
        let inVals = null;
        const applyFilters = () =>
          state.invitations.filter(
            (r) =>
              (!filters.id || r.id === filters.id) &&
              (!filters.invitee_id || r.invitee_id === filters.invitee_id) &&
              (!filters.status || r.status === filters.status) &&
              (!inVals || inVals.includes(r.id))
          );
        const b = {
          select: () => b,
          update: (p) => {
            mode = "update";
            patch = p;
            return b;
          },
          delete: () => {
            mode = "delete";
            return b;
          },
          eq: (c, v) => {
            filters[c] = v;
            return b;
          },
          in: (_c, vals) => {
            inVals = vals;
            return b;
          },
          order: () => b,
          limit: async () => ({ data: applyFilters(), error: null }),
          maybeSingle: async () => {
            const matched = applyFilters();
            if (mode === "update") {
              if (matched.length === 0) return { data: null, error: null };
              Object.assign(matched[0], patch);
              return { data: { id: matched[0].id, status: matched[0].status }, error: null };
            }
            return { data: matched[0] ?? null, error: null };
          },
          then: (resolve) => {
            if (mode === "update") {
              for (const row of applyFilters()) Object.assign(row, patch);
            } else if (mode === "delete") {
              const ids = new Set(applyFilters().map((r) => r.id));
              state.invitations = state.invitations.filter((r) => !ids.has(r.id));
            }
            resolve({ data: applyFilters(), error: null });
          },
        };
        return b;
      }
      if (table === "anime_comments") {
        let insertPayload = null;
        const filters = {};
        let isNullParent = false;
        let inIds = null;
        let inParents = null;

        const visibleComments = () =>
          state.comments.filter((c) => {
            const targetRoom = c.parent_comment_id ?? c.id;
            return canInviteeAccessPrivateRoom(targetRoom);
          });

        const matchSelect = () =>
          visibleComments().filter(
            (c) =>
              (!filters.id || c.id === filters.id) &&
              (!filters.anime_id || c.anime_id === filters.anime_id) &&
              (!filters.parent_comment_id || c.parent_comment_id === filters.parent_comment_id) &&
              (!isNullParent || c.parent_comment_id === null) &&
              (!inIds || inIds.includes(c.id)) &&
              (!inParents || inParents.includes(c.parent_comment_id))
          );

        const b = {
          select: () => b,
          insert: async (row) => {
            insertPayload = row;
            // Enforce strict Phase 2 trigger: cannot insert into private room until invite is 'accepted'!
            if (!canInviteeAccessPrivateRoom(row.parent_comment_id)) {
              return {
                data: null,
                error: { message: "Not authorized to post or write presence in this private Watch Together room." },
              };
            }
            state.comments.push({ id: `presence-${state.comments.length}`, ...insertPayload });
            return { data: insertPayload, error: null };
          },
          eq: (c, v) => {
            filters[c] = v;
            return b;
          },
          is: (c, v) => {
            if (c === "parent_comment_id" && v === null) isNullParent = true;
            return b;
          },
          in: (c, vals) => {
            if (c === "id") inIds = vals;
            if (c === "parent_comment_id") inParents = vals;
            return b;
          },
          order: () => b,
          limit: async () => ({ data: matchSelect(), error: null }),
          maybeSingle: async () => ({ data: matchSelect()[0] ?? null, error: null }),
          then: (resolve) => resolve({ data: matchSelect(), error: null }),
        };
        return b;
      }
      throw new Error(`Unexpected table: ${table}`);
    },
  };

  // 7a. Listing pending private invitations under strict RLS must NOT auto-expire them, and masks title
  const listed = await getWatchRoomInvitationsForUserWithClient(strictRlsSupabase, {
    viewerId: UUID_INVITEE,
    nowMs,
  });
  assert.equal(listed.success, true);
  assert.equal(listed.incomingInvitations.length, 2);
  const openInvDto = listed.incomingInvitations.find((i) => i.id === INV_OPEN);
  assert.equal(openInvDto?.status, "pending", "Pending private invite must NOT be mistakenly expired under strict RLS");
  assert.equal(openInvDto?.isRoomActive, true);
  assert.equal(openInvDto?.roomTitle, "Private Watch Together Room");

  // 7b. Attempting to accept an invitation to a FULL private room fails WITHOUT flipping status to 'accepted'
  const fullAttempt = await acceptWatchRoomInvitationWithClient(strictRlsSupabase, {
    viewerId: UUID_INVITEE,
    invitationId: INV_FULL,
    nowMs,
  });
  assert.equal(fullAttempt.success, false);
  assert.equal(fullAttempt.lifecycleState, "full");
  assert.equal(
    state.invitations.find((i) => i.id === INV_FULL)?.status,
    "pending",
    "Rejected full-room attempt must NOT transition invitation to 'accepted' or leak private room access"
  );

  // 7c. Accepting an open private room invitation flips status -> 'accepted' BEFORE reading room & inserting presence
  const accepted = await acceptWatchRoomInvitationWithClient(strictRlsSupabase, {
    viewerId: UUID_INVITEE,
    invitationId: INV_OPEN,
    nowMs,
  });
  assert.equal(accepted.success, true, `Expected acceptance to succeed under strict RLS, got: ${accepted.error}`);
  assert.equal(accepted.status, "accepted");
  assert.equal(accepted.participantCount, 2);
  assert.equal(state.invitations.find((i) => i.id === INV_OPEN)?.status, "accepted");
  assert.equal(state.notifications[0].is_read, true);
  assert.ok(
    state.comments.some((c) => c.parent_comment_id === UUID_PRIVATE_ROOM && c.user_id === UUID_INVITEE),
    "Presence row must be inserted after invitation flips to accepted"
  );
});
