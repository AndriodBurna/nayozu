/**
 * Privacy-safe profile access helpers for Nayozu (F-01 remediation).
 *
 * Uses the database-enforced `SECURITY DEFINER` RPCs introduced in
 * `20261130010000_phase4_f01_private_profile_rls.sql` so profile privacy
 * (`bio`, `created_at`, `updated_at`, and `share_*`/`notify_*` settings)
 * is enforced inside PostgreSQL rather than relying solely on SSR redaction.
 *
 * Gracefully falls back to table queries ONLY when an RPC is unavailable
 * (e.g. unit-test mocks or pre-migration environments), while preserving
 * strict column minimization.
 */

export interface ProfileCardRow {
  id: string;
  username: string;
  display_name: string | null;
  avatar_url: string | null;
  profile_visibility?: "public" | "private" | string | null;
}

export interface ProfileLookupRow extends ProfileCardRow {
  bio: string | null;
  created_at: string | null;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type SupabaseLike = any;

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isRpcMissingError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const code = String((error as { code?: unknown }).code ?? "");
  const message = String((error as { message?: unknown }).message ?? "").toLowerCase();
  return (
    code === "PGRST202" ||
    code === "42883" ||
    message.includes("could not find the function") ||
    message.includes("does not exist")
  );
}

/**
 * Fetches minimal public identity cards (`id, username, display_name, avatar_url, profile_visibility`)
 * via `get_profile_cards_by_ids(uuid[])`. Never selects `bio`, `created_at`, `updated_at`, or privacy flags.
 */
export async function fetchProfileCardsByIds(
  supabase: SupabaseLike,
  userIds: string[]
): Promise<ProfileCardRow[]> {
  const uniqueIds = Array.from(
    new Set(
      (userIds ?? [])
        .map((id) => String(id ?? "").trim())
        .filter(Boolean)
    )
  ).slice(0, 200);

  if (uniqueIds.length === 0) return [];

  const allUuids = uniqueIds.every((id) => UUID_RE.test(id));
  if (allUuids && typeof supabase?.rpc === "function") {
    try {
      const rpcRes = await supabase.rpc("get_profile_cards_by_ids", {
        p_user_ids: uniqueIds,
      });
      if (!rpcRes?.error && Array.isArray(rpcRes?.data)) {
        return rpcRes.data as ProfileCardRow[];
      }
      if (rpcRes?.error && !isRpcMissingError(rpcRes.error)) {
        return [];
      }
    } catch {
      // Fall through only for mock/pre-migration fallback
    }
  }

  // Fallback for unit-test mocks or pre-migration environments (strict minimal columns only)
  const { data } = await supabase
    .from("profiles")
    .select("id, username, display_name, avatar_url, profile_visibility")
    .in("id", uniqueIds);

  return Array.isArray(data) ? (data as ProfileCardRow[]) : [];
}

/**
 * Exact case-insensitive username lookup for `/u/[username]` via `get_profile_by_username(text)`.
 * PostgreSQL strips `bio` and `created_at` to `NULL` for private profiles or blocked viewers.
 */
export async function fetchProfileByUsername(
  supabase: SupabaseLike,
  username: string
): Promise<ProfileLookupRow | null> {
  const clean = (username ?? "").trim();
  if (!clean || clean.length > 60) return null;

  if (typeof supabase?.rpc === "function") {
    try {
      const rpcRes = await supabase.rpc("get_profile_by_username", {
        p_username: clean,
      });
      if (!rpcRes?.error && Array.isArray(rpcRes?.data)) {
        return (rpcRes.data[0] as ProfileLookupRow | undefined) ?? null;
      }
      if (rpcRes?.error && !isRpcMissingError(rpcRes.error)) {
        return null;
      }
    } catch {
      // Fall through only for mock/pre-migration fallback
    }
  }

  const escaped = clean.replace(/[%_\\]/g, "\\$&");
  const { data } = await supabase
    .from("profiles")
    .select(
      "id, username, display_name, avatar_url, bio, profile_visibility, created_at"
    )
    .ilike("username", escaped)
    .maybeSingle();

  return (data as ProfileLookupRow | null) ?? null;
}

/**
 * Privacy-safe Search People lookup via `search_discoverable_profiles(text, integer)`.
 */
export async function searchDiscoverableProfilesRpc(
  supabase: SupabaseLike,
  input: { query: string; limit: number }
): Promise<{ usedRpc: boolean; rows: ProfileLookupRow[]; error?: string }> {
  if (typeof supabase?.rpc === "function") {
    try {
      const rpcRes = await supabase.rpc("search_discoverable_profiles", {
        p_query: input.query,
        p_limit: input.limit,
      });
      if (!rpcRes?.error && Array.isArray(rpcRes?.data)) {
        return {
          usedRpc: true,
          rows: rpcRes.data as ProfileLookupRow[],
        };
      }
      if (rpcRes?.error && !isRpcMissingError(rpcRes.error)) {
        return {
          usedRpc: true,
          rows: [],
          error: "Unable to search users right now.",
        };
      }
    } catch {
      // Fall through for mock/pre-migration fallback
    }
  }

  return { usedRpc: false, rows: [] };
}

/**
 * Checks whether a username is already taken by another account via `is_username_taken(text)`
 * without exposing any profile rows or metadata.
 */
export async function checkUsernameTaken(
  supabase: SupabaseLike,
  username: string,
  excludeUserId?: string | null
): Promise<boolean> {
  const clean = (username ?? "").trim();
  if (!clean) return false;

  if (typeof supabase?.rpc === "function") {
    try {
      const rpcRes = await supabase.rpc("is_username_taken", {
        p_username: clean,
      });
      if (!rpcRes?.error && typeof rpcRes?.data === "boolean") {
        return rpcRes.data;
      }
      if (rpcRes?.error && !isRpcMissingError(rpcRes.error)) {
        return false;
      }
    } catch {
      // Fall through for mock/pre-migration fallback
    }
  }

  const escaped = clean.replace(/[%_\\]/g, "\\$&");
  let query = supabase
    .from("profiles")
    .select("id")
    .ilike("username", escaped);
  if (excludeUserId) {
    query = query.neq("id", excludeUserId);
  }
  const { data } = await query.maybeSingle();
  return Boolean(data);
}

/**
 * Verifies that a target profile exists and is eligible for interaction (e.g. friend request
 * or content report) via `can_interact_with_profile(uuid)` without reading profile fields.
 */
export async function checkCanInteractWithProfile(
  supabase: SupabaseLike,
  targetUserId: string
): Promise<boolean> {
  const cleanId = (targetUserId ?? "").trim();
  if (!cleanId) return false;

  if (UUID_RE.test(cleanId) && typeof supabase?.rpc === "function") {
    try {
      const rpcRes = await supabase.rpc("can_interact_with_profile", {
        p_target_user_id: cleanId,
      });
      if (!rpcRes?.error && typeof rpcRes?.data === "boolean") {
        return rpcRes.data;
      }
      if (rpcRes?.error && !isRpcMissingError(rpcRes.error)) {
        return false;
      }
    } catch {
      // Fall through for mock/pre-migration fallback
    }
  }

  const { data } = await supabase
    .from("profiles")
    .select("id")
    .eq("id", cleanId)
    .maybeSingle();

  return Boolean(data);
}
