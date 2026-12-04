import { createClient } from "@/lib/supabase/server";
import { normalizeAnime, type Anime, type AnimeRow } from "@/lib/services/normalizeAnime";
import {
  sanitizeSearchQuery,
  type AiSearchCriteria,
} from "@/lib/search/discovery";

const WITH_GENRES = "*, anime_genres(genres(name))";

/**
 * Queries ONLY real records from Supabase `public.anime` matching AI-extracted criteria.
 * Never fabricates titles, scores, episode counts, or availability.
 */
export async function queryRealCatalogByCriteria(
  criteria: AiSearchCriteria,
  limit = 12
): Promise<Anime[]> {
  const supabase = await createClient();
  const safeLimit = Math.min(Math.max(limit, 1), 24);
  const collected = new Map<string, Anime>();

  const applyBaseFilters = <T extends ReturnType<typeof supabase.from>>(
    q: ReturnType<T["select"]>
  ) => {
    let next = q;
    if (criteria.mediaType === "movies") {
      next = next.eq("media_type", "anime").eq("format", "MOVIE");
    } else if (criteria.mediaType === "anime") {
      next = next.eq("media_type", "anime");
    } else if (criteria.mediaType === "manga") {
      next = next.eq("media_type", "manga");
    }
    if (criteria.maxEpisodes && criteria.mediaType !== "manga" && criteria.mediaType !== "movies") {
      next = next.lte("episodes", criteria.maxEpisodes).gt("episodes", 0);
    }
    if (criteria.minScore) {
      next = next.gte("average_score", criteria.minScore);
    }
    return next;
  };

  // 1. Direct candidate title matches (highest precision)
  for (const rawTitle of criteria.candidateTitles.slice(0, 5)) {
    const clean = sanitizeSearchQuery(rawTitle);
    if (!clean) continue;
    const base = applyBaseFilters(supabase.from("anime").select(WITH_GENRES));
    const { data } = await base
      .or(`title_romaji.ilike.%${clean}%,title_english.ilike.%${clean}%`)
      .order("popularity", { ascending: false, nullsFirst: false })
      .limit(4);

    for (const row of (data ?? []) as unknown as AnimeRow[]) {
      const normalized = normalizeAnime(row);
      if (!collected.has(normalized.id)) {
        collected.set(normalized.id, normalized);
      }
      if (collected.size >= safeLimit) break;
    }
    if (collected.size >= safeLimit) break;
  }

  // 2. Genre-filtered matches when criteria specify genres
  if (collected.size < safeLimit && criteria.genres.length > 0) {
    const genreName = criteria.genres[0];
    const genreSelect =
      "*, genre_filter:anime_genres!inner(genres!inner(name)), anime_genres(genres(name))";
    let q = applyBaseFilters(supabase.from("anime").select(genreSelect)).ilike(
      "genre_filter.genres.name",
      genreName
    );
    if (criteria.keywords.length > 0) {
      const kw = sanitizeSearchQuery(criteria.keywords[0]);
      if (kw) {
        q = q.or(
          `title_romaji.ilike.%${kw}%,title_english.ilike.%${kw}%,synopsis.ilike.%${kw}%`
        );
      }
    }
    const { data } = await q
      .order("average_score", { ascending: false, nullsFirst: false })
      .order("popularity", { ascending: false, nullsFirst: false })
      .limit(safeLimit);

    for (const row of (data ?? []) as unknown as AnimeRow[]) {
      const normalized = normalizeAnime(row);
      if (!collected.has(normalized.id)) {
        collected.set(normalized.id, normalized);
      }
      if (collected.size >= safeLimit) break;
    }
  }

  // 3. Keyword synopsis/title matches for remaining slots
  if (collected.size < safeLimit && criteria.keywords.length > 0) {
    for (const rawKw of criteria.keywords.slice(0, 3)) {
      const kw = sanitizeSearchQuery(rawKw);
      if (!kw || kw.length < 3) continue;
      const base = applyBaseFilters(supabase.from("anime").select(WITH_GENRES));
      const { data } = await base
        .or(`title_romaji.ilike.%${kw}%,title_english.ilike.%${kw}%,synopsis.ilike.%${kw}%`)
        .order("popularity", { ascending: false, nullsFirst: false })
        .limit(6);

      for (const row of (data ?? []) as unknown as AnimeRow[]) {
        const normalized = normalizeAnime(row);
        if (!collected.has(normalized.id)) {
          collected.set(normalized.id, normalized);
        }
        if (collected.size >= safeLimit) break;
      }
      if (collected.size >= safeLimit) break;
    }
  }

  return Array.from(collected.values()).slice(0, safeLimit);
}
