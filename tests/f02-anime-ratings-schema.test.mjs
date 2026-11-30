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
  ANIME_RATINGS_TABLE,
  ANIME_RATING_COLUMN,
  computeRatingAggregate,
  fetchMediaRatingsCore,
  removeRatingCore,
  submitRatingCore,
  validateRatingMediaKey,
  validateRatingValue,
} = await import("../lib/community/ratingsCore.ts");

const { upsertReviewCore } = await import("../lib/community/securityGuards.ts");
const { getFriendActivityFeedWithClient } = await import(
  "../lib/friends/friendActivityAndInvitesService.ts"
);

const ALLOWED_COLUMNS = new Set([
  "id",
  "user_id",
  "anime_id",
  "rating",
  "created_at",
  "updated_at",
]);

/**
 * Strict schema- and RLS-enforcing mock for `public.anime_ratings`.
 * Throws PostgreSQL-equivalent error 42703 if any query references a non-existent
 * column such as `score`, enforces unique `(user_id, anime_id)`, CHECK (1..10),
 * and RLS policies (`auth.uid() = user_id` + `not is_user_actively_restricted`).
 */
function createStrictRatingsMockDb(initialRows = []) {
  const rows = initialRows.map((r) => ({ ...r }));
  let nextId = 1;

  function validateSelectCols(selectStr) {
    const cols = String(selectStr || "*")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    for (const col of cols) {
      if (col === "*") continue;
      if (!ALLOWED_COLUMNS.has(col)) {
        return {
          code: "42703",
          message: `column anime_ratings.${col} does not exist`,
        };
      }
    }
    return null;
  }

  function validatePayloadCols(payload) {
    for (const key of Object.keys(payload)) {
      if (!ALLOWED_COLUMNS.has(key)) {
        return {
          code: "42703",
          message: `column "${key}" of relation "anime_ratings" does not exist`,
        };
      }
    }
    return null;
  }

  function createClientAs(actor) {
    // actor: { uid: string | null, restricted?: boolean }
    return {
      from(table) {
        assert.equal(table, "anime_ratings");
        return {
          select(cols) {
            const colErr = validateSelectCols(cols);
            const filters = [];
            const chain = {
              eq(col, val) {
                filters.push((row) => row[col] === val);
                return chain;
              },
              in(col, vals) {
                const set = new Set(vals);
                filters.push((row) => set.has(row[col]));
                return chain;
              },
              limit(n) {
                chain._limit = n;
                return chain;
              },
              then(resolve) {
                if (colErr) {
                  return Promise.resolve({ data: null, error: colErr }).then(resolve);
                }
                let matched = rows.filter((r) => filters.every((fn) => fn(r)));
                if (typeof chain._limit === "number") {
                  matched = matched.slice(0, chain._limit);
                }
                const selectedCols = String(cols)
                  .split(",")
                  .map((c) => c.trim())
                  .filter(Boolean);
                const projected = matched.map((r) => {
                  if (selectedCols.includes("*")) return { ...r };
                  const out = {};
                  for (const c of selectedCols) out[c] = r[c];
                  return out;
                });
                return Promise.resolve({ data: projected, error: null }).then(resolve);
              },
            };
            return chain;
          },

          async upsert(payload, opts) {
            const colErr = validatePayloadCols(payload);
            if (colErr) return { data: null, error: colErr };

            // RLS: authenticated owner & not actively restricted
            if (!actor.uid || actor.uid !== payload.user_id || actor.restricted) {
              return {
                data: null,
                error: {
                  code: "42501",
                  message: 'new row violates row-level security policy for table "anime_ratings"',
                },
              };
            }

            // DB CHECK constraint: integer 1..10
            if (
              typeof payload.rating !== "number" ||
              !Number.isInteger(payload.rating) ||
              payload.rating < 1 ||
              payload.rating > 10
            ) {
              return {
                data: null,
                error: {
                  code: "23514",
                  message: 'new row for relation "anime_ratings" violates check constraint "anime_ratings_rating_check"',
                },
              };
            }

            assert.equal(opts?.onConflict, "user_id,anime_id");
            const existingIdx = rows.findIndex(
              (r) => r.user_id === payload.user_id && r.anime_id === payload.anime_id
            );
            const now = payload.updated_at || new Date().toISOString();
            if (existingIdx >= 0) {
              rows[existingIdx] = {
                ...rows[existingIdx],
                rating: payload.rating,
                updated_at: now,
              };
            } else {
              rows.push({
                id: `rating-row-${nextId++}`,
                user_id: payload.user_id,
                anime_id: payload.anime_id,
                rating: payload.rating,
                created_at: now,
                updated_at: now,
              });
            }
            return { data: null, error: null };
          },

          delete() {
            const filters = {};
            const chain = {
              eq(col, val) {
                filters[col] = val;
                return chain;
              },
              then(resolve) {
                if (!actor.uid) {
                  return Promise.resolve({
                    data: null,
                    error: { code: "42501", message: "RLS denied" },
                  }).then(resolve);
                }
                // RLS DELETE: USING (auth.uid() = user_id) -> can only delete own rows
                for (let i = rows.length - 1; i >= 0; i--) {
                  const r = rows[i];
                  const matchesFilters = Object.entries(filters).every(
                    ([k, v]) => r[k] === v
                  );
                  if (matchesFilters && r.user_id === actor.uid) {
                    rows.splice(i, 1);
                  }
                }
                return Promise.resolve({ data: null, error: null }).then(resolve);
              },
            };
            return chain;
          },
        };
      },
    };
  }

  return { rows, createClientAs };
}

test("1. Migration schema defines canonical public.anime_ratings.rating and never score", () => {
  assert.equal(ANIME_RATINGS_TABLE, "anime_ratings");
  assert.equal(ANIME_RATING_COLUMN, "rating");

  const migrationsDir = path.join(process.cwd(), "supabase", "migrations");
  const files = fs
    .readdirSync(migrationsDir)
    .filter((f) => f.endsWith(".sql"))
    .sort();

  const createFile = path.join(
    migrationsDir,
    "20261014150836_create_anime_ratings_table.sql"
  );
  const createSql = fs.readFileSync(createFile, "utf8");
  assert.match(
    createSql,
    /create table public\.anime_ratings[\s\S]*rating integer not null check \(rating >= 1 and rating <= 10\)/i
  );
  assert.match(
    createSql,
    /create unique index idx_anime_ratings_user_id_anime_id\s+on public\.anime_ratings \(user_id, anime_id\)/i
  );

  for (const file of files) {
    const sql = fs.readFileSync(path.join(migrationsDir, file), "utf8");
    if (!sql.toLowerCase().includes("anime_ratings")) continue;
    assert.equal(
      /alter table\s+public\.anime_ratings[\s\S]*\bscore\b/i.test(sql),
      false,
      `Migration ${file} must not define/rename score column on anime_ratings`
    );
    assert.equal(
      /create table\s+public\.anime_ratings[\s\S]*\bscore\b/i.test(sql),
      false,
      `Migration ${file} must not define score column on anime_ratings`
    );
  }
});

test("2. Application codebase has zero remaining anime_ratings queries referencing score", () => {
  const roots = ["app", "components", "lib"];
  const offending = [];

  function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.name.endsWith(".ts") || entry.name.endsWith(".tsx")) {
        const src = fs.readFileSync(full, "utf8");
        const queryRegex = /\.from\(\s*(?:["']anime_ratings["']|ANIME_RATINGS_TABLE)\s*\)([\s\S]{0,300})/g;
        let match;
        while ((match = queryRegex.exec(src)) !== null) {
          const snippet = match[1];
          // Check only up to the end of the statement (semicolon or next .from()
          const bounded = snippet.split(/;|\.from\(/)[0];
          if (
            /\.select\([^)]*\bscore\b/i.test(bounded) ||
            /\.upsert\(\s*\{[^}]*\bscore\b/i.test(bounded) ||
            /\.insert\(\s*\{[^}]*\bscore\b/i.test(bounded) ||
            /\.update\(\s*\{[^}]*\bscore\b/i.test(bounded)
          ) {
            offending.push({ file: path.relative(process.cwd(), full), snippet: bounded.trim() });
          }
        }
      }
    }
  }

  for (const r of roots) walk(path.join(process.cwd(), r));
  assert.deepEqual(
    offending,
    [],
    `Found anime_ratings queries still referencing non-existent score column: ${JSON.stringify(offending)}`
  );
});

test("3. validateRatingValue & validateRatingMediaKey enforce strict 1..10 integer & key rules", () => {
  for (let i = 1; i <= 10; i++) {
    assert.equal(validateRatingValue(i), i);
    assert.equal(validateRatingValue(String(i)), i);
  }

  const invalidValues = [
    0,
    -1,
    11,
    100,
    8.5,
    1.1,
    9.99,
    NaN,
    Infinity,
    -Infinity,
    "",
    "  ",
    "0",
    "11",
    "8.5",
    "ten",
    null,
    undefined,
    true,
    false,
    {},
    [],
  ];
  for (const val of invalidValues) {
    assert.equal(
      validateRatingValue(val),
      null,
      `Expected invalid rating value ${JSON.stringify(val)} to be rejected`
    );
  }

  assert.equal(validateRatingMediaKey(16498, "anime"), "16498");
  assert.equal(validateRatingMediaKey("16498", "anime"), "16498");
  assert.equal(validateRatingMediaKey("30002", "manga"), "manga:30002");
  assert.equal(validateRatingMediaKey("manga:30002", "manga"), "manga:30002");

  assert.equal(validateRatingMediaKey("watch_room", "anime"), null);
  assert.equal(validateRatingMediaKey("community", "anime"), null);
  assert.equal(validateRatingMediaKey("0", "anime"), null);
  assert.equal(validateRatingMediaKey("-5", "anime"), null);
  assert.equal(validateRatingMediaKey("abc", "anime"), null);
  assert.equal(validateRatingMediaKey("", "anime"), null);
});

test("4. Full rating lifecycle: unrated, create, update without duplicates, multi-user aggregate, remove", async () => {
  const db = createStrictRatingsMockDb();
  const userA = "11111111-1111-4111-8111-111111111111";
  const userB = "22222222-2222-4222-8222-222222222222";
  const clientA = db.createClientAs({ uid: userA });
  const clientB = db.createClientAs({ uid: userB });

  // 4a. Unrated anime returns null average & 0 count
  const initial = await fetchMediaRatingsCore({
    supabase: clientA,
    mediaKey: "16498",
    currentUserId: userA,
  });
  assert.equal(initial.averageScore, null);
  assert.equal(initial.ratingCount, 0);
  assert.equal(initial.userScore, null);

  // 4b. User A creates a rating (8/10)
  const createA = await submitRatingCore({
    supabase: clientA,
    userId: userA,
    input: { externalId: 16498, mediaType: "anime", score: 8 },
  });
  assert.equal(createA.success, true);
  assert.equal(createA.averageScore, 8);
  assert.equal(createA.ratingCount, 1);
  assert.equal(createA.userScore, 8);
  assert.equal(db.rows.length, 1);
  assert.equal(db.rows[0].rating, 8);
  assert.equal("score" in db.rows[0], false);

  // 4c. User A updates existing rating (8 -> 10): no duplicate rows created
  const updateA = await submitRatingCore({
    supabase: clientA,
    userId: userA,
    input: { externalId: 16498, mediaType: "anime", score: 10 },
  });
  assert.equal(updateA.success, true);
  assert.equal(updateA.averageScore, 10);
  assert.equal(updateA.ratingCount, 1);
  assert.equal(updateA.userScore, 10);
  assert.equal(db.rows.length, 1);
  assert.equal(db.rows[0].rating, 10);

  // 4d. User B rates same anime (7/10): aggregate = (10 + 7) / 2 = 8.5
  const createB = await submitRatingCore({
    supabase: clientB,
    userId: userB,
    input: { externalId: 16498, mediaType: "anime", score: 7 },
  });
  assert.equal(createB.success, true);
  assert.equal(createB.averageScore, 8.5);
  assert.equal(createB.ratingCount, 2);
  assert.equal(createB.userScore, 7);

  // 4e. Manga rating uses separate key manga:16498
  const mangaA = await submitRatingCore({
    supabase: clientA,
    userId: userA,
    input: { externalId: 16498, mediaType: "manga", score: 6 },
  });
  assert.equal(mangaA.success, true);
  assert.equal(mangaA.averageScore, 6);
  assert.equal(mangaA.ratingCount, 1);

  // 4f. Fetch returns accurate aggregate & per-user map
  const fetched = await fetchMediaRatingsCore({
    supabase: clientA,
    mediaKey: "16498",
    currentUserId: userA,
  });
  assert.equal(fetched.averageScore, 8.5);
  assert.equal(fetched.ratingCount, 2);
  assert.equal(fetched.userScore, 10);
  assert.equal(fetched.scoreByUser.get(userB), 7);

  // 4g. Invalid ratings are rejected before mutation
  const badFloat = await submitRatingCore({
    supabase: clientA,
    userId: userA,
    input: { externalId: 16498, mediaType: "anime", score: 8.5 },
  });
  assert.equal(badFloat.success, false);
  const badRange = await submitRatingCore({
    supabase: clientA,
    userId: userA,
    input: { externalId: 16498, mediaType: "anime", score: 11 },
  });
  assert.equal(badRange.success, false);
  assert.equal(db.rows.find((r) => r.user_id === userA && r.anime_id === "16498").rating, 10);

  // 4h. User A removes rating -> aggregate becomes User B's 7.0
  const remA = await removeRatingCore({
    supabase: clientA,
    userId: userA,
    input: { externalId: 16498, mediaType: "anime" },
  });
  assert.equal(remA.success, true);
  assert.equal(remA.averageScore, 7);
  assert.equal(remA.ratingCount, 1);

  // 4i. User B removes rating -> unrated (null, 0)
  const remB = await removeRatingCore({
    supabase: clientB,
    userId: userB,
    input: { externalId: 16498, mediaType: "anime" },
  });
  assert.equal(remB.success, true);
  assert.equal(remB.averageScore, null);
  assert.equal(remB.ratingCount, 0);
});

test("5. Authorization & RLS invariants: anon, cross-user hijack, and restricted user blocked", async () => {
  const userA = "11111111-1111-4111-8111-111111111111";
  const userB = "22222222-2222-4222-8222-222222222222";
  const suspendedUser = "33333333-3333-4333-8333-333333333333";

  const db = createStrictRatingsMockDb([
    {
      id: "existing-1",
      user_id: userA,
      anime_id: "16498",
      rating: 9,
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
    },
  ]);

  // 5a. Anonymous user cannot insert/update/delete ratings
  const anonClient = db.createClientAs({ uid: null });
  const anonWrite = await submitRatingCore({
    supabase: anonClient,
    userId: userA,
    input: { externalId: 16498, mediaType: "anime", score: 1 },
  });
  assert.equal(anonWrite.success, false);
  const anonDel = await removeRatingCore({
    supabase: anonClient,
    userId: userA,
    input: { externalId: 16498, mediaType: "anime" },
  });
  assert.equal(anonDel.success, false);
  assert.equal(db.rows[0].rating, 9);

  // 5b. User B cannot overwrite or delete User A's rating
  const clientB = db.createClientAs({ uid: userB });
  const hijackWrite = await submitRatingCore({
    supabase: clientB,
    userId: userA,
    input: { externalId: 16498, mediaType: "anime", score: 1 },
  });
  assert.equal(hijackWrite.success, false);
  assert.equal(db.rows[0].rating, 9);

  await removeRatingCore({
    supabase: clientB,
    userId: userA,
    input: { externalId: 16498, mediaType: "anime" },
  });
  assert.equal(db.rows.length, 1, "User B must never delete User A's rating");

  // 5c. Suspended user cannot insert/update ratings
  const restrictedClient = db.createClientAs({ uid: suspendedUser, restricted: true });
  const restrictedWrite = await submitRatingCore({
    supabase: restrictedClient,
    userId: suspendedUser,
    input: { externalId: 16498, mediaType: "anime", score: 5 },
  });
  assert.equal(restrictedWrite.success, false);
  assert.equal(db.rows.length, 1);

  // 5d. Anonymous user CAN still read public rating aggregates
  const anonRead = await fetchMediaRatingsCore({
    supabase: anonClient,
    mediaKey: "16498",
    currentUserId: null,
  });
  assert.equal(anonRead.averageScore, 9);
  assert.equal(anonRead.ratingCount, 1);
  assert.equal(anonRead.userScore, null);
});

test("6. upsertReviewCore writes canonical rating column and surfaces rating upsert errors", async () => {
  const userA = "11111111-1111-4111-8111-111111111111";
  const ratingPayloads = [];
  let failRatingUpsert = false;

  const mockSupabase = {
    from(table) {
      if (table === "anime_ratings") {
        return {
          async upsert(payload, opts) {
            ratingPayloads.push({ payload, opts });
            if ("score" in payload) {
              return { error: { code: "42703", message: 'column "score" does not exist' } };
            }
            if (failRatingUpsert) {
              return { error: { code: "42501", message: "RLS denied" } };
            }
            return { error: null };
          },
        };
      }
      assert.equal(table, "anime_reviews");
      const chain = {
        select: () => chain,
        eq: () => chain,
        insert: () => chain,
        maybeSingle: async () => ({ data: null, error: null }),
        single: async () => ({ data: { id: "rev-1" }, error: null }),
      };
      return chain;
    },
  };

  const ok = await upsertReviewCore({
    supabase: mockSupabase,
    userId: userA,
    input: {
      externalId: 16498,
      mediaType: "anime",
      title: "Great show",
      body: "Loved the animation, direction, and pacing throughout.",
      score: 9,
    },
  });
  assert.equal(ok.success, true);
  assert.equal(ratingPayloads.length, 1);
  assert.equal(ratingPayloads[0].payload.rating, 9);
  assert.equal("score" in ratingPayloads[0].payload, false);
  assert.equal(ratingPayloads[0].opts.onConflict, "user_id,anime_id");

  // Non-integer score rejected cleanly
  const badFloat = await upsertReviewCore({
    supabase: mockSupabase,
    userId: userA,
    input: {
      externalId: 16498,
      mediaType: "anime",
      title: "Float score",
      body: "Trying to submit a decimal rating value here.",
      score: 8.5,
    },
  });
  assert.equal(badFloat.success, false);

  // DB error on anime_ratings upsert is NOT silently ignored
  failRatingUpsert = true;
  const errRes = await upsertReviewCore({
    supabase: mockSupabase,
    userId: userA,
    input: {
      externalId: 16498,
      mediaType: "anime",
      title: "RLS failure",
      body: "Review body that is definitely long enough to validate.",
      score: 7,
    },
  });
  assert.equal(errRes.success, false);
  assert.match(errRes.error || "", /failed to save rating/i);
});

test("7. Friend Activity Feed resolves review ratings from canonical anime_ratings.rating", async () => {
  const viewerId = "11111111-1111-4111-8111-111111111111";
  const friendId = "22222222-2222-4222-8222-222222222222";
  const nowIso = "2026-11-30T10:00:00.000Z";
  let animeRatingsSelectCols = "";

  const mockSupabase = {
    async rpc(name) {
      if (name === "get_bidirectional_blocked_user_ids") return { data: [], error: null };
      if (name === "get_permitted_friend_library_activities") return { data: [], error: null };
      return { data: [], error: null };
    },
    from(table) {
      let selectedCols = "*";
      const chain = {
        select(cols) {
          selectedCols = cols;
          if (table === "anime_ratings") animeRatingsSelectCols = cols;
          return chain;
        },
        eq() { return chain; },
        in() { return chain; },
        or() { return chain; },
        is() { return chain; },
        order() { return chain; },
        limit() { return chain; },
        maybeSingle: async () => ({ data: null, error: null }),
        then(resolve) {
          if (table === "friendships") {
            return Promise.resolve({
              data: [
                {
                  id: "f-1",
                  requester_id: viewerId,
                  addressee_id: friendId,
                  status: "accepted",
                  created_at: nowIso,
                  updated_at: nowIso,
                  responded_at: nowIso,
                },
              ],
              error: null,
            }).then(resolve);
          }
          if (table === "profiles") {
            return Promise.resolve({
              data: [
                {
                  id: friendId,
                  username: "friend_one",
                  display_name: "Friend One",
                  avatar_url: null,
                  profile_visibility: "public",
                  share_activity_with_friends: true,
                  share_library_activity_with_friends: true,
                },
              ],
              error: null,
            }).then(resolve);
          }
          if (table === "anime_reviews") {
            return Promise.resolve({
              data: [
                {
                  id: "rev-1",
                  user_id: friendId,
                  anime_id: "154587",
                  title: "Emotional journey",
                  body: "Beautiful soundtrack and character writing.",
                  rating: null, // Forces fallback lookup in anime_ratings!
                  is_hidden: false,
                  created_at: nowIso,
                  updated_at: nowIso,
                },
              ],
              error: null,
            }).then(resolve);
          }
          if (table === "anime_ratings") {
            if (selectedCols.includes("score")) {
              return Promise.resolve({
                data: null,
                error: { code: "42703", message: 'column anime_ratings.score does not exist' },
              }).then(resolve);
            }
            return Promise.resolve({
              data: [
                {
                  user_id: friendId,
                  anime_id: "154587",
                  rating: 9,
                },
              ],
              error: null,
            }).then(resolve);
          }
          if (table === "anime") {
            return Promise.resolve({
              data: [
                {
                  external_id: 154587,
                  slug: "frieren-beyond-journeys-end",
                  title_romaji: "Sousou no Frieren",
                  title_english: "Frieren: Beyond Journey's End",
                  cover_image_url: null,
                  banner_image_url: null,
                  media_type: "anime",
                  episodes: 28,
                  chapters: null,
                },
              ],
              error: null,
            }).then(resolve);
          }
          return Promise.resolve({ data: [], error: null }).then(resolve);
        },
      };
      return chain;
    },
  };

  const feed = await getFriendActivityFeedWithClient(mockSupabase, {
    viewerId,
    nowMs: Date.parse(nowIso) + 60_000,
  });

  assert.equal(feed.success, true);
  assert.ok(animeRatingsSelectCols.includes("rating"));
  assert.equal(animeRatingsSelectCols.includes("score"), false);
  assert.equal(feed.items.length, 1);
  assert.equal(feed.items[0].score, 9);
  assert.match(feed.items[0].description, /\(9\/10\)/);
});

test("8. computeRatingAggregate handles edge cases and rounding accurately", () => {
  assert.deepEqual(computeRatingAggregate([]), { averageScore: null, ratingCount: 0 });
  assert.deepEqual(computeRatingAggregate(null), { averageScore: null, ratingCount: 0 });
  assert.deepEqual(
    computeRatingAggregate([{ rating: 10 }, { rating: 9 }, { rating: 8 }]),
    { averageScore: 9, ratingCount: 3 }
  );
  assert.deepEqual(
    computeRatingAggregate([{ rating: 10 }, { rating: 10 }, { rating: 9 }]),
    { averageScore: 9.7, ratingCount: 3 }
  );
  // Ignores null / out-of-range malformed rows safely
  assert.deepEqual(
    computeRatingAggregate([{ rating: null }, { rating: 0 }, { rating: 11 }, { rating: 7 }]),
    { averageScore: 7, ratingCount: 1 }
  );
});
