/**
 * Canonical schema contract, validation, aggregation, and testable behavioral cores
 * for `public.anime_ratings` (F-02 reconciliation).
 *
 * Canonical database schema (`20261014150836_create_anime_ratings_table.sql`):
 *   - Table: `public.anime_ratings`
 *   - Column: `rating integer not null check (rating >= 1 and rating <= 10)`
 *   - Unique index: `idx_anime_ratings_user_id_anime_id (user_id, anime_id)`
 */

export const ANIME_RATINGS_TABLE = "anime_ratings" as const;
export const ANIME_RATING_COLUMN = "rating" as const;

export const MIN_ANIME_RATING = 1;
export const MAX_ANIME_RATING = 10;

export type RatingMediaType = "anime" | "manga";

/**
 * Canonical row shape matching `public.anime_ratings`.
 */
export interface AnimeRatingRow {
  id: string;
  user_id: string;
  anime_id: string;
  rating: number;
  created_at: string;
  updated_at: string;
}

export interface AnimeRatingUpsertPayload {
  user_id: string;
  anime_id: string;
  rating: number;
  updated_at: string;
}

export interface RatingAggregate {
  averageScore: number | null;
  ratingCount: number;
}

export interface RatingsSupabaseLike {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  from: (table: string) => any;
}

/**
 * Strictly validates a 1–10 whole-number rating value matching the database
 * constraint `check (rating >= 1 and rating <= 10)`.
 * Rejects booleans, empty strings, NaN, Infinity, non-integers (e.g. 8.5), and out-of-range values.
 */
export function validateRatingValue(value: unknown): number | null {
  if (value === null || value === undefined || typeof value === "boolean") {
    return null;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!/^\d+$/.test(trimmed)) return null;
    const parsed = Number(trimmed);
    if (
      !Number.isInteger(parsed) ||
      parsed < MIN_ANIME_RATING ||
      parsed > MAX_ANIME_RATING
    ) {
      return null;
    }
    return parsed;
  }
  if (typeof value === "number") {
    if (
      !Number.isFinite(value) ||
      !Number.isInteger(value) ||
      value < MIN_ANIME_RATING ||
      value > MAX_ANIME_RATING
    ) {
      return null;
    }
    return value;
  }
  return null;
}

/**
 * Validates and canonicalizes a media key for `public.anime_ratings`.
 * Accepts positive numeric external IDs (`"16498"`) or `"manga:<digits>"`;
 * strictly rejects `"community"`, `"watch_room"`, and malformed keys.
 */
export function validateRatingMediaKey(
  externalId: string | number | null | undefined,
  mediaType: RatingMediaType = "anime"
): string | null {
  if (externalId === null || externalId === undefined) return null;
  const raw = String(externalId).trim();
  if (!raw) return null;
  const lower = raw.toLowerCase();
  if (
    lower === "community" ||
    lower === "watch_room" ||
    lower === "anime:watch_room" ||
    lower === "manga:watch_room" ||
    lower.startsWith("watch_room:")
  ) {
    return null;
  }

  const stripped = raw.replace(/^(anime|manga):/i, "");
  if (!/^\d+$/.test(stripped)) return null;
  const numeric = Number(stripped);
  if (!Number.isSafeInteger(numeric) || numeric <= 0) return null;

  return mediaType === "manga" ? `manga:${stripped}` : stripped;
}

/**
 * Computes community rating count and 1-decimal average from canonical `rating` rows.
 * Returns `{ averageScore: null, ratingCount: 0 }` for unrated titles.
 */
export function computeRatingAggregate(
  rows: Array<{ rating?: number | string | null }> | null | undefined
): RatingAggregate {
  if (!Array.isArray(rows) || rows.length === 0) {
    return { averageScore: null, ratingCount: 0 };
  }

  let sum = 0;
  let count = 0;
  for (const row of rows) {
    const val = validateRatingValue(row?.rating);
    if (val !== null) {
      sum += val;
      count += 1;
    }
  }

  if (count === 0) {
    return { averageScore: null, ratingCount: 0 };
  }

  return {
    averageScore: Number((sum / count).toFixed(1)),
    ratingCount: count,
  };
}

/**
 * Behavioral core for `submitRatingAction`:
 * validates media key & integer 1–10 rating, upserts canonical `rating` column
 * on `(user_id, anime_id)`, and recomputes the title's aggregate rating.
 */
export async function submitRatingCore(params: {
  supabase: RatingsSupabaseLike;
  userId: string;
  input: {
    externalId: string | number;
    mediaType?: RatingMediaType;
    score: number;
  };
  nowIso?: string;
}): Promise<{
  success: boolean;
  error?: string;
  averageScore?: number | null;
  ratingCount?: number;
  userScore?: number;
}> {
  const { supabase, userId, input } = params;
  const mediaType: RatingMediaType =
    input.mediaType === "manga" ? "manga" : "anime";
  const mediaKey = validateRatingMediaKey(input.externalId, mediaType);
  const rating = validateRatingValue(input.score);

  if (!mediaKey) {
    return { success: false, error: "Invalid media identifier." };
  }
  if (rating === null) {
    return {
      success: false,
      error: "Rating score must be a whole number between 1 and 10.",
    };
  }

  const now = params.nowIso ?? new Date().toISOString();
  const payload: AnimeRatingUpsertPayload = {
    user_id: userId,
    anime_id: mediaKey,
    rating,
    updated_at: now,
  };

  const { error } = await supabase
    .from(ANIME_RATINGS_TABLE)
    .upsert(payload, { onConflict: "user_id,anime_id" });

  if (error) {
    return {
      success: false,
      error: "Failed to save rating. Please try again.",
    };
  }

  const { data: allRatings, error: aggError } = await supabase
    .from(ANIME_RATINGS_TABLE)
    .select(ANIME_RATING_COLUMN)
    .eq("anime_id", mediaKey);

  if (aggError) {
    return {
      success: true,
      averageScore: rating,
      ratingCount: 1,
      userScore: rating,
    };
  }

  const { averageScore, ratingCount } = computeRatingAggregate(allRatings);
  return {
    success: true,
    averageScore,
    ratingCount,
    userScore: rating,
  };
}

/**
 * Behavioral core for `removeRatingAction`:
 * deletes the authenticated user's rating row and recomputes the title's aggregate.
 */
export async function removeRatingCore(params: {
  supabase: RatingsSupabaseLike;
  userId: string;
  input: {
    externalId: string | number;
    mediaType?: RatingMediaType;
  };
}): Promise<{
  success: boolean;
  error?: string;
  averageScore?: number | null;
  ratingCount?: number;
}> {
  const { supabase, userId, input } = params;
  const mediaType: RatingMediaType =
    input.mediaType === "manga" ? "manga" : "anime";
  const mediaKey = validateRatingMediaKey(input.externalId, mediaType);
  if (!mediaKey) {
    return { success: false, error: "Invalid media identifier." };
  }

  const { error } = await supabase
    .from(ANIME_RATINGS_TABLE)
    .delete()
    .eq("user_id", userId)
    .eq("anime_id", mediaKey);

  if (error) {
    return { success: false, error: "Failed to remove rating." };
  }

  const { data: allRatings } = await supabase
    .from(ANIME_RATINGS_TABLE)
    .select(ANIME_RATING_COLUMN)
    .eq("anime_id", mediaKey);

  const { averageScore, ratingCount } = computeRatingAggregate(allRatings);
  return { success: true, averageScore, ratingCount };
}

/**
 * Fetches canonical `rating` rows for a media key and builds aggregate & per-user map.
 */
export async function fetchMediaRatingsCore(params: {
  supabase: RatingsSupabaseLike;
  mediaKey: string;
  currentUserId: string | null;
}): Promise<{
  averageScore: number | null;
  ratingCount: number;
  userScore: number | null;
  scoreByUser: Map<string, number>;
}> {
  const { supabase, mediaKey, currentUserId } = params;
  const { data: ratingsRows } = await supabase
    .from(ANIME_RATINGS_TABLE)
    .select(`user_id, ${ANIME_RATING_COLUMN}`)
    .eq("anime_id", mediaKey);

  const rows: Array<{ user_id?: string; rating?: number | string | null }> =
    Array.isArray(ratingsRows) ? ratingsRows : [];
  const { averageScore, ratingCount } = computeRatingAggregate(rows);

  const scoreByUser = new Map<string, number>();
  for (const r of rows) {
    const val = validateRatingValue(r?.rating);
    if (r?.user_id && val !== null) {
      scoreByUser.set(r.user_id, val);
    }
  }

  const userScore = currentUserId
    ? scoreByUser.get(currentUserId) ?? null
    : null;

  return {
    averageScore,
    ratingCount,
    userScore,
    scoreByUser,
  };
}
