import type { Metadata } from "next";
import { createClient } from "@/lib/supabase/server";
import { normalizeAnime, type Anime, type AnimeRow } from "@/lib/services/normalizeAnime";
import {
  getConfiguredAiProvider,
  sanitizeSearchQuery,
  type SearchMediaFilter,
  type SearchMode,
  type SearchSortOption,
} from "@/lib/search/discovery";
import SearchDiscoveryClient, {
  type SearchUserResult,
} from "./search-client";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Find Your Next Anime — Search & AI Discovery | Nayozu",
  description:
    "Search anime, manga, manhwa, movies, and community members by title, natural language AI discovery, screenshot, or video clip on Nayozu.",
};

const WITH_GENRES = "*, anime_genres(genres(name))";
const PAGE_SIZE = 24;

type Props = {
  searchParams: Promise<{
    q?: string;
    mode?: string;
    type?: string;
    genre?: string;
    year?: string;
    sort?: string;
    page?: string;
  }>;
};

export default async function SearchPage({ searchParams }: Props) {
  const params = await searchParams;

  const rawQ = params.q ?? "";
  const cleanQ = sanitizeSearchQuery(rawQ);

  const initialMode: SearchMode =
    params.mode === "ai" ||
    params.mode === "image" ||
    params.mode === "video"
      ? params.mode
      : "text";

  const activeType: SearchMediaFilter =
    params.type === "anime" ||
    params.type === "movies" ||
    params.type === "manga" ||
    params.type === "users"
      ? params.type
      : "all";

  const activeGenre = (params.genre ?? "").trim().slice(0, 50);
  const rawYear = (params.year ?? "").trim();
  const activeYear = /^\d{4}$/.test(rawYear) ? Number(rawYear) : null;
  const activeSort: SearchSortOption =
    params.sort === "score" ||
    params.sort === "newest" ||
    params.sort === "popularity"
      ? params.sort
      : "relevance";

  const page = Math.max(1, Number.parseInt(params.page ?? "1", 10) || 1);
  const hasCatalogCriteria = Boolean(cleanQ || activeGenre || activeYear);

  const supabase = await createClient();

  // Fetch filter metadata (genres & distinct real release years) in parallel
  const [genresRes, yearsRes] = await Promise.all([
    supabase.from("genres").select("id, name").order("name"),
    supabase
      .from("anime")
      .select("season_year")
      .not("season_year", "is", null)
      .order("season_year", { ascending: false })
      .limit(1000),
  ]);

  const genres = (genresRes.data ?? []) as Array<{ id: string; name: string }>;
  const yearSet = new Set<number>();
  for (const row of yearsRes.data ?? []) {
    const y = Number((row as { season_year?: number | null }).season_year);
    if (Number.isInteger(y) && y >= 1900 && y <= 2100) {
      yearSet.add(y);
    }
  }
  const availableYears = Array.from(yearSet).sort((a, b) => b - a);

  let items: Anime[] = [];
  let total = 0;
  let users: SearchUserResult[] = [];
  let searchError: string | null = null;

  // 1. Real Catalog Search (when query, genre, or year is active and type !== "users")
  if (hasCatalogCriteria && activeType !== "users") {
    const from = (page - 1) * PAGE_SIZE;
    const to = from + PAGE_SIZE - 1;

    const selectStr = activeGenre
      ? "*, genre_filter:anime_genres!inner(genres!inner(name)), anime_genres(genres(name))"
      : WITH_GENRES;

    let query = supabase
      .from("anime")
      .select(selectStr, { count: "exact" });

    if (activeType === "anime") {
      query = query.eq("media_type", "anime").neq("format", "MOVIE");
    } else if (activeType === "movies") {
      query = query.eq("media_type", "anime").eq("format", "MOVIE");
    } else if (activeType === "manga") {
      query = query.eq("media_type", "manga");
    }

    if (activeGenre) {
      query = query.eq("genre_filter.genres.name", activeGenre);
    }
    if (activeYear) {
      query = query.eq("season_year", activeYear);
    }
    if (cleanQ) {
      query = query.or(
        `title_romaji.ilike.%${cleanQ}%,title_english.ilike.%${cleanQ}%`
      );
    }

    const sortColumn =
      activeSort === "score"
        ? "average_score"
        : activeSort === "newest"
        ? "season_year"
        : "popularity";

    query = query
      .order(sortColumn, { ascending: false, nullsFirst: false })
      .order("popularity", { ascending: false, nullsFirst: false })
      .order("id")
      .range(from, to);

    const { data, error, count } = await query;
    if (error) {
      if (error.code === "PGRST103") {
        items = [];
        total = count ?? 0;
      } else {
        searchError = "Could not retrieve catalog search results right now.";
      }
    } else {
      items = ((data ?? []) as unknown as AnimeRow[]).map(normalizeAnime);
      total = count ?? 0;
    }
  }

  // 2. Privacy-safe Discoverable Users Search (F-01 RPC — never leaks private profiles)
  if (cleanQ && (activeType === "all" || activeType === "users")) {
    const rpcRes = await supabase.rpc("search_discoverable_profiles", {
      p_query: cleanQ,
      p_limit: activeType === "users" ? 24 : 6,
    });
    if (!rpcRes.error && Array.isArray(rpcRes.data)) {
      users = rpcRes.data.map((u: Record<string, unknown>) => ({
        id: String(u.id),
        username: String(u.username || ""),
        displayName: typeof u.display_name === "string" ? u.display_name : null,
        avatarUrl: typeof u.avatar_url === "string" ? u.avatar_url : null,
        bio: typeof u.bio === "string" ? u.bio : null,
      }));
    }
  }

  const aiProvider = getConfiguredAiProvider();

  return (
    <SearchDiscoveryClient
      initialMode={initialMode}
      initialQuery={rawQ}
      initialType={activeType}
      initialGenre={activeGenre}
      initialYear={activeYear ? String(activeYear) : ""}
      initialSort={activeSort}
      initialPage={page}
      pageSize={PAGE_SIZE}
      initialItems={items}
      initialTotal={total}
      initialUsers={users}
      initialError={searchError}
      genres={genres}
      availableYears={availableYears}
      aiConfigured={aiProvider !== null}
      aiProviderName={aiProvider}
    />
  );
}
