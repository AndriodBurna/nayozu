/**
 * Server-side security guards & testable behavioral cores for community reviews
 * and media comments (Phase 2 remediation):
 * - Blocks writing into or modifying the reserved `watch_room` namespace via media comments/reviews.
 * - Prevents review authors from un-hiding or overwriting moderator-hidden reviews.
 * - Enforces ownership, active restrictions, and parent-comment namespace consistency.
 */

import {
  ANIME_RATINGS_TABLE,
  validateRatingValue,
} from "@/lib/community/ratingsCore";

export const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isValidUuid(value: string | null | undefined): boolean {
  if (!value || typeof value !== "string") return false;
  return UUID_PATTERN.test(value.trim());
}

/**
 * Checks whether an identifier targets the reserved Watch Together namespace (`watch_room`).
 */
export function isReservedWatchRoomKey(
  value: string | number | null | undefined
): boolean {
  if (value === null || value === undefined) return false;
  const normalized = String(value).trim().toLowerCase();
  if (!normalized) return false;
  return (
    normalized === "watch_room" ||
    normalized === "anime:watch_room" ||
    normalized === "manga:watch_room" ||
    normalized.startsWith("watch_room:")
  );
}

/**
 * Validates and canonicalizes a media key for media comments (`anime_comments`).
 * Permits numeric anime external IDs, `manga:<digits>`, or `"community"`.
 * Strictly rejects `watch_room` and malformed identifiers.
 */
export function validateCommentMediaKey(
  externalId: string | number | null | undefined,
  mediaType: "anime" | "manga" = "anime"
): string | null {
  if (externalId === null || externalId === undefined) return null;
  const raw = String(externalId).trim();
  if (!raw || isReservedWatchRoomKey(raw)) return null;

  if (raw.toLowerCase() === "community") {
    return "community";
  }

  const stripped = raw.startsWith("manga:")
    ? raw.slice("manga:".length)
    : raw.startsWith("anime:")
      ? raw.slice("anime:".length)
      : raw;

  if (!/^\d{1,12}$/.test(stripped)) {
    return null;
  }

  return mediaType === "manga" ? `manga:${stripped}` : stripped;
}

/**
 * Validates and canonicalizes a media key for reviews and ratings.
 * Strictly requires a numeric anime external ID or `manga:<digits>` (rejects `community` and `watch_room`).
 */
export function validateReviewMediaKey(
  externalId: string | number | null | undefined,
  mediaType: "anime" | "manga" = "anime"
): string | null {
  const key = validateCommentMediaKey(externalId, mediaType);
  if (!key || key === "community") return null;
  return key;
}

export interface GuardedSupabaseLike {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  from: (table: string) => any;
}

export interface ReviewUpsertInput {
  externalId: string | number;
  mediaType?: "anime" | "manga";
  title?: string | null;
  body: string;
  score?: number | null;
}

export interface ReviewUpsertResult {
  success: boolean;
  error?: string;
  reviewId?: string;
}

/**
 * Behavioral core for `upsertReviewAction`.
 * Never sets `is_hidden: false` on updates and blocks editing moderator-hidden reviews.
 */
export async function upsertReviewCore(params: {
  supabase: GuardedSupabaseLike;
  userId: string;
  input: ReviewUpsertInput;
  nowIso?: string;
}): Promise<ReviewUpsertResult> {
  const { supabase, userId, input } = params;
  const mediaType: "anime" | "manga" =
    input.mediaType === "manga" ? "manga" : "anime";
  const mediaKey = validateReviewMediaKey(input.externalId, mediaType);
  const cleanTitle = (input.title ?? "").trim();
  const cleanBody = (input.body ?? "").trim();

  if (!mediaKey) {
    return {
      success: false,
      error: "Please select a valid anime or manga title to review.",
    };
  }
  if (cleanBody.length < 10) {
    return {
      success: false,
      error: "Review body must be at least 10 characters long.",
    };
  }
  if (cleanBody.length > 5000) {
    return {
      success: false,
      error: "Review body cannot exceed 5,000 characters.",
    };
  }
  if (cleanTitle.length > 160) {
    return {
      success: false,
      error: "Review title cannot exceed 160 characters.",
    };
  }

  const now = params.nowIso ?? new Date().toISOString();

  // Check whether an existing review already exists for this user + title
  const { data: existingReview, error: lookupError } = await supabase
    .from("anime_reviews")
    .select("id, user_id, is_hidden")
    .eq("user_id", userId)
    .eq("anime_id", mediaKey)
    .maybeSingle();

  if (lookupError) {
    return {
      success: false,
      error: "Failed to verify existing review state. Please try again.",
    };
  }

  if (existingReview) {
    if (existingReview.user_id !== userId) {
      return {
        success: false,
        error: "You do not have permission to edit this review.",
      };
    }
    if (existingReview.is_hidden === true) {
      return {
        success: false,
        error:
          "This review has been hidden by a moderator and cannot be edited or republished.",
      };
    }
  }

  if (input.score !== undefined && input.score !== null) {
    const rating = validateRatingValue(input.score);
    if (rating === null) {
      return {
        success: false,
        error: "Rating score must be a whole number between 1 and 10.",
      };
    }
    const { error: ratingError } = await supabase
      .from(ANIME_RATINGS_TABLE)
      .upsert(
        {
          user_id: userId,
          anime_id: mediaKey,
          rating,
          updated_at: now,
        },
        { onConflict: "user_id,anime_id" }
      );
    if (ratingError) {
      return {
        success: false,
        error: "Failed to save rating. Please try again.",
      };
    }
  }

  if (existingReview) {
    // Explicit UPDATE of ONLY user-editable fields; never touches moderator-controlled `is_hidden`.
    const { data: updated, error: updateError } = await supabase
      .from("anime_reviews")
      .update({
        title: cleanTitle || null,
        body: cleanBody,
        updated_at: now,
      })
      .eq("id", existingReview.id)
      .eq("user_id", userId)
      .eq("is_hidden", false)
      .select("id")
      .maybeSingle();

    if (updateError || !updated) {
      return {
        success: false,
        error: "Failed to update your review. Please try again.",
      };
    }

    return { success: true, reviewId: updated.id };
  }

  const { data: inserted, error: insertError } = await supabase
    .from("anime_reviews")
    .insert({
      user_id: userId,
      anime_id: mediaKey,
      title: cleanTitle || null,
      body: cleanBody,
      is_hidden: false,
      created_at: now,
      updated_at: now,
    })
    .select("id")
    .single();

  if (insertError || !inserted) {
    return {
      success: false,
      error: "Failed to save your review. Please try again.",
    };
  }

  return { success: true, reviewId: inserted.id };
}

export interface MediaCommentCreateInput {
  externalId: string | number;
  mediaType?: "anime" | "manga";
  episodeNumber?: number | null;
  chapterNumber?: number | null;
  parentCommentId?: string | null;
  body: string;
  isSpoiler?: boolean;
}

/**
 * Behavioral core for validating & inserting a media comment into `public.anime_comments`.
 * Strictly prevents creating rows in the `watch_room` namespace or attaching replies to `watch_room` rows.
 */
export async function createMediaCommentCore(params: {
  supabase: GuardedSupabaseLike;
  userId: string;
  input: MediaCommentCreateInput;
  checkBlockedBetween: (userA: string, userB: string) => Promise<boolean>;
  nowIso?: string;
}): Promise<{
  success: boolean;
  error?: string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  inserted?: any;
}> {
  const { supabase, userId, input, checkBlockedBetween } = params;
  const mediaType: "anime" | "manga" =
    input.mediaType === "manga" ? "manga" : "anime";

  if (isReservedWatchRoomKey(input.externalId)) {
    return {
      success: false,
      error: "Invalid media identifier: reserved namespace.",
    };
  }

  const mediaKey = validateCommentMediaKey(input.externalId, mediaType);
  const cleanBody = (input.body ?? "").trim();

  if (!mediaKey) {
    return { success: false, error: "Invalid media identifier." };
  }
  if (!cleanBody) {
    return { success: false, error: "Comment cannot be empty." };
  }
  if (cleanBody.length > 2000) {
    return {
      success: false,
      error: "Comment cannot exceed 2,000 characters.",
    };
  }

  let epNum: number | null =
    typeof input.episodeNumber === "number" && input.episodeNumber >= 1
      ? Math.floor(input.episodeNumber)
      : null;
  let chNum: number | null =
    typeof input.chapterNumber === "number" && input.chapterNumber >= 0
      ? Number(input.chapterNumber)
      : null;

  const cleanParentId = input.parentCommentId?.trim() || null;
  if (cleanParentId) {
    if (!isValidUuid(cleanParentId)) {
      return { success: false, error: "Invalid parent comment ID." };
    }

    const { data: parent } = await supabase
      .from("anime_comments")
      .select(
        "id, user_id, anime_id, media_type, is_hidden, episode_number, chapter_number"
      )
      .eq("id", cleanParentId)
      .maybeSingle();

    if (!parent || parent.is_hidden) {
      return {
        success: false,
        error: "The comment you are replying to is no longer available.",
      };
    }

    if (
      isReservedWatchRoomKey(parent.anime_id) ||
      parent.media_type === "watch_room"
    ) {
      return {
        success: false,
        error: "Cannot post a media comment reply inside a Watch Together room.",
      };
    }

    if (parent.anime_id !== mediaKey) {
      return {
        success: false,
        error: "Parent comment does not belong to this media item.",
      };
    }

    const blocked = await checkBlockedBetween(userId, parent.user_id);
    if (blocked) {
      return {
        success: false,
        error: "You cannot reply to this user due to block settings.",
      };
    }

    epNum = parent.episode_number ?? epNum;
    chNum = parent.chapter_number ?? chNum;
  }

  const now = params.nowIso ?? new Date().toISOString();
  const { data: inserted, error } = await supabase
    .from("anime_comments")
    .insert({
      user_id: userId,
      anime_id: mediaKey,
      media_type: mediaKey === "community" ? "community" : mediaType,
      episode_number: epNum,
      chapter_number: chNum,
      parent_comment_id: cleanParentId,
      body: cleanBody,
      is_spoiler: Boolean(input.isSpoiler),
      is_hidden: false,
      created_at: now,
      updated_at: now,
    })
    .select(
      "id, user_id, anime_id, media_type, episode_number, chapter_number, parent_comment_id, body, is_spoiler, is_hidden, created_at, updated_at"
    )
    .single();

  if (error || !inserted) {
    return {
      success: false,
      error: "Failed to save comment. Please try again.",
    };
  }

  return { success: true, inserted };
}

/**
 * Behavioral core for updating/deleting a media comment.
 * Rejects `watch_room` records and blocks non-moderators from editing hidden comments.
 */
export async function updateMediaCommentCore(params: {
  supabase: GuardedSupabaseLike;
  userId: string;
  role: "user" | "moderator" | "admin";
  commentId: string;
  body: string;
  isSpoiler?: boolean;
  nowIso?: string;
}): Promise<{ success: boolean; error?: string }> {
  const { supabase, userId, role, commentId, body, isSpoiler } = params;
  const cleanId = (commentId ?? "").trim();
  const cleanBody = (body ?? "").trim();

  if (!cleanId) return { success: false, error: "Invalid comment ID." };
  if (!cleanBody || cleanBody.length > 2000) {
    return {
      success: false,
      error: "Comment must be between 1 and 2,000 characters.",
    };
  }

  const { data: existing } = await supabase
    .from("anime_comments")
    .select("id, user_id, anime_id, media_type, is_hidden")
    .eq("id", cleanId)
    .maybeSingle();

  if (!existing) return { success: false, error: "Comment not found." };

  if (
    isReservedWatchRoomKey(existing.anime_id) ||
    existing.media_type === "watch_room"
  ) {
    return {
      success: false,
      error: "Watch Together room records cannot be modified via media comment actions.",
    };
  }

  if (existing.user_id !== userId && role === "user") {
    return { success: false, error: "You can only edit your own comments." };
  }

  if (existing.is_hidden === true && role === "user") {
    return {
      success: false,
      error: "Hidden comments cannot be edited.",
    };
  }

  const { error } = await supabase
    .from("anime_comments")
    .update({
      body: cleanBody,
      is_spoiler: typeof isSpoiler === "boolean" ? isSpoiler : undefined,
      updated_at: params.nowIso ?? new Date().toISOString(),
    })
    .eq("id", cleanId);

  if (error) return { success: false, error: "Failed to update comment." };
  return { success: true };
}

export async function deleteMediaCommentCore(params: {
  supabase: GuardedSupabaseLike;
  userId: string;
  role: "user" | "moderator" | "admin";
  commentId: string;
}): Promise<{ success: boolean; error?: string }> {
  const { supabase, userId, role, commentId } = params;
  const cleanId = (commentId ?? "").trim();
  if (!cleanId) return { success: false, error: "Invalid comment ID." };

  const { data: existing } = await supabase
    .from("anime_comments")
    .select("id, user_id, anime_id, media_type, is_hidden")
    .eq("id", cleanId)
    .maybeSingle();

  if (!existing) return { success: false, error: "Comment not found." };

  if (
    isReservedWatchRoomKey(existing.anime_id) ||
    existing.media_type === "watch_room"
  ) {
    return {
      success: false,
      error: "Watch Together room records cannot be deleted via media comment actions.",
    };
  }

  if (existing.user_id !== userId && role === "user") {
    return { success: false, error: "You can only delete your own comments." };
  }

  if (existing.is_hidden === true && role === "user") {
    return {
      success: false,
      error: "Hidden comments cannot be deleted.",
    };
  }

  const { error } = await supabase
    .from("anime_comments")
    .delete()
    .eq("id", cleanId);

  if (error) return { success: false, error: "Failed to delete comment." };
  return { success: true };
}
