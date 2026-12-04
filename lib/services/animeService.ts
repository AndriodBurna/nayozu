import { createClient } from "@/lib/supabase/client";
import { normalizeAnime, type Anime, type AnimeRow } from "./normalizeAnime";

// Browser client: uses your existing helper, so the env variable names
// are whatever lib/supabase/client.ts already reads. No keys live here.
const supabase = createClient();

const WITH_GENRES = "*, anime_genres(genres(name))";
export const PAGE_SIZE = 24;

type DbError = { message?: string; code?: string; details?: string; hint?: string };

function fail(fn: string, error: DbError): never {
  console.error(`${fn} error:`, error.message, error.code, error.details, error.hint);
  throw error;
}

/** Strip characters that would break a PostgREST .or() filter string. */
const cleanSearch = (s: string) => s.replace(/[%,()\\*]/g, " ").trim();

const toAnimeList = (data: unknown): Anime[] =>
  ((data ?? []) as AnimeRow[]).map(normalizeAnime);

export type MediaType = "anime" | "manga";

export const SERIES_FORMATS = ["TV", "TV_SHORT", "ONA", "OVA", "SPECIAL"] as const;
export const MOVIE_FORMAT = "MOVIE" as const;

/* ------------------------------------------------------------------ */
/* Lists for the home page / carousels                                 */
/* ------------------------------------------------------------------ */

export const getPopularAnime = async (
  limit: number,
  offset = 0,
  mediaType: MediaType = "anime"
): Promise<Anime[]> => {
  const { data, error } = await supabase
    .from("anime")
    .select(WITH_GENRES)
    .eq("media_type", mediaType)
    .order("popularity", { ascending: false, nullsFirst: false })
    .order("id")
    .range(offset, offset + limit - 1);
  if (error) fail("getPopularAnime", error);
  return toAnimeList(data);
};

export const getTopRatedAnime = async (
  limit: number,
  mediaType: MediaType = "anime"
): Promise<Anime[]> => {
  const { data, error } = await supabase
    .from("anime")
    .select(WITH_GENRES)
    .eq("media_type", mediaType)
    .gt("average_score", 0) // also excludes NULL scores
    .order("average_score", { ascending: false, nullsFirst: false })
    .order("popularity", { ascending: false, nullsFirst: false })
    .order("id")
    .limit(limit);
  if (error) fail("getTopRatedAnime", error);
  return toAnimeList(data);
};

export const getRecentAnime = async (
  limit: number,
  mediaType: MediaType = "anime"
): Promise<Anime[]> => {
  const { data, error } = await supabase
    .from("anime")
    .select(WITH_GENRES)
    .eq("media_type", mediaType)
    .not("season_year", "is", null)
    .neq("status", "NOT_YET_RELEASED")
    .order("season_year", { ascending: false, nullsFirst: false })
    .order("popularity", { ascending: false, nullsFirst: false })
    .order("id")
    .limit(limit);
  if (error) fail("getRecentAnime", error);
  return toAnimeList(data);
};

/* ------------------------------------------------------------------ */
/* Single / multiple lookups                                           */
/* ------------------------------------------------------------------ */

export const getAnimeBySlug = async (
  slug: string,
  mediaType?: MediaType
): Promise<Anime | null> => {
  let query = supabase.from("anime").select(WITH_GENRES).eq("slug", slug);
  if (mediaType) {
    query = query.eq("media_type", mediaType);
  }
  const { data, error } = await query.maybeSingle(); // null (not an exception) when the slug doesn't exist
  if (error) fail("getAnimeBySlug", error);
  return data ? normalizeAnime(data as unknown as AnimeRow) : null;
};

/** `id` is the uuid primary key (it was a number in the mock data). */
export const getAnimeById = async (
  id: string,
  mediaType?: MediaType
): Promise<Anime | null> => {
  let query = supabase.from("anime").select(WITH_GENRES).eq("id", id);
  if (mediaType) {
    query = query.eq("media_type", mediaType);
  }
  const { data, error } = await query.maybeSingle();
  if (error) fail("getAnimeById", error);
  return data ? normalizeAnime(data as unknown as AnimeRow) : null;
};

export const getAnimesByIds = async (
  ids: string[],
  mediaType?: MediaType
): Promise<Anime[]> => {
  if (ids.length === 0) return [];
  let query = supabase.from("anime").select(WITH_GENRES).in("id", ids);
  if (mediaType) {
    query = query.eq("media_type", mediaType);
  }
  const { data, error } = await query;
  if (error) fail("getAnimesByIds", error);
  return toAnimeList(data);
};

/**
 * Library, ratings, reviews and comments store the AniList id as text
 * (anime.external_id), so the library page should use this one.
 */
export const getAnimesByExternalIds = async (
  externalIds: Array<string | number>,
  mediaType: MediaType = "anime"
): Promise<Anime[]> => {
  if (externalIds.length === 0) return [];
  const { data, error } = await supabase
    .from("anime")
    .select(WITH_GENRES)
    .eq("media_type", mediaType)
    .in("external_id", externalIds.map(Number));
  if (error) fail("getAnimesByExternalIds", error);
  return toAnimeList(data);
};

export const getGenres = async (): Promise<Array<{ id: string; name: string }>> => {
  const { data, error } = await supabase.from("genres").select("id, name").order("name");
  if (error) fail("getGenres", error);
  return data ?? [];
};

/**
 * Fetches distinct non-null release years (`season_year`) backed by actual catalog rows.
 */
export const getAvailableReleaseYears = async (params?: {
  mediaType?: MediaType;
  format?: string;
  excludeStatuses?: readonly string[];
}): Promise<number[]> => {
  let query = supabase
    .from("anime")
    .select("season_year")
    .eq("media_type", params?.mediaType ?? "anime")
    .not("season_year", "is", null)
    .order("season_year", { ascending: false });

  if (params?.format) {
    query = query.eq("format", params.format);
  }
  if (params?.excludeStatuses && params.excludeStatuses.length > 0) {
    for (const st of params.excludeStatuses) {
      query = query.neq("status", st);
    }
  }

  const { data, error } = await query;
  if (error) fail("getAvailableReleaseYears", error);

  const years = new Set<number>();
  for (const row of data ?? []) {
    const y = Number((row as { season_year?: number | null }).season_year);
    if (Number.isInteger(y) && y >= 1900 && y <= 2100) {
      years.add(y);
    }
  }
  return Array.from(years).sort((a, b) => b - a);
};

/* ------------------------------------------------------------------ */
/* Browse page: search + genre + year filter + sort + pagination       */
/* ------------------------------------------------------------------ */

export interface AnimePageParams {
  page: number;
  pageSize?: number;
  search?: string;
  genre?: string; // genre NAME, e.g. "Action"
  year?: number; // exact release year (`season_year`)
  sort?: string; // "popularity" | "score" | "newest" | "release_date"
  mediaType?: MediaType;
  format?: string;
  formats?: readonly string[];
  excludeFormats?: readonly string[];
  status?: string;
  excludeStatuses?: readonly string[];
}

export const getAnimePage = async ({
  page,
  pageSize = PAGE_SIZE,
  search,
  genre,
  year,
  sort = "popularity",
  mediaType = "anime",
  format,
  formats,
  excludeFormats,
  status,
  excludeStatuses,
}: AnimePageParams): Promise<{ items: Anime[]; total: number }> => {
  const from = (Math.max(page, 1) - 1) * pageSize;
  const to = from + pageSize - 1;

  // When filtering by genre we embed the junction a SECOND time under an
  // alias, only for filtering. That keeps the card's genre list complete
  // (otherwise the embed would only contain the one genre we filtered on).
  const select = genre
    ? "*, genre_filter:anime_genres!inner(genres!inner(name)), anime_genres(genres(name))"
    : WITH_GENRES;

  let query = supabase
    .from("anime")
    .select(select, { count: "exact" })
    .eq("media_type", mediaType);

  if (genre) query = query.eq("genre_filter.genres.name", genre);
  if (typeof year === "number" && Number.isInteger(year) && year >= 1900 && year <= 2100) {
    query = query.eq("season_year", year);
  }
  if (format) {
    query = query.eq("format", format);
  } else if (formats && formats.length > 0) {
    query = query.in("format", [...formats]);
  }
  if (excludeFormats && excludeFormats.length > 0) {
    for (const fmt of excludeFormats) {
      query = query.neq("format", fmt);
    }
  }
  if (status) {
    query = query.eq("status", status);
  }
  if (excludeStatuses && excludeStatuses.length > 0) {
    for (const st of excludeStatuses) {
      query = query.neq("status", st);
    }
  }

  const term = search ? cleanSearch(search) : "";
  if (term) {
    query = query.or(`title_romaji.ilike.%${term}%,title_english.ilike.%${term}%`);
  }

  if (sort === "release_date") {
    // Nearest known release year first, unknown (NULL) dates last, ties broken by popularity
    query = query
      .order("season_year", { ascending: true, nullsFirst: false })
      .order("popularity", { ascending: false, nullsFirst: false })
      .order("id")
      .range(from, to);
  } else {
    const column =
      sort === "score" ? "average_score" : sort === "newest" ? "season_year" : "popularity";

    // nullsFirst:false matters: Postgres puts NULLs FIRST on descending sorts.
    // The final .order("id") keeps pagination stable when values tie.
    query = query
      .order(column, { ascending: false, nullsFirst: false })
      .order("popularity", { ascending: false, nullsFirst: false })
      .order("id")
      .range(from, to);
  }

  const { data, error, count } = await query;

  if (error) {
    // Requested a page beyond the end: treat as empty, not as a crash.
    if (error.code === "PGRST103") return { items: [], total: count ?? 0 };
    fail("getAnimePage", error);
  }

  return { items: toAnimeList(data), total: count ?? 0 };
};