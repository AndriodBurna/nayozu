import { cache } from "react";
import type { ExternalLink } from "@/lib/services/normalizeAnime";

export interface AnimeCharacterVoiceActor {
  id: number;
  name: string;
  image: string | null;
  language: string;
}

export interface AnimeCharacterCardData {
  id: number;
  name: string;
  image: string | null;
  role: "Main Character" | "Supporting" | "Background";
  voiceActor: AnimeCharacterVoiceActor | null;
}

export interface AnimeStreamingEpisodeMeta {
  number: number;
  title: string;
  thumbnail: string | null;
  url: string | null;
  site: string | null;
}

export interface AnimeRelatedSeasonMeta {
  anilistId: number;
  title: string;
  relationType: "PREQUEL" | "SEQUEL";
  episodes: number | null;
  seasonYear: number | null;
}

export interface AnimeRelationCardData {
  anilistId: number;
  slug: string;
  title: string;
  relationType: string;
  relationLabel: string;
  coverImage: string | null;
  format: string | null;
  episodes: number | null;
  seasonYear: number | null;
  averageScore: number | null;
  status: string | null;
}

export interface AnimeRecommendationCardData {
  anilistId: number;
  slug: string;
  title: string;
  coverImage: string | null;
  format: string | null;
  episodes: number | null;
  seasonYear: number | null;
  averageScore: number | null;
  status: string | null;
}

export interface AnimeNextAiringMeta {
  episode: number;
  airingAt: number;
}

export interface PlaybackAvailability {
  canWatch: boolean;
  mode: "official" | "resolver" | "unreleased" | "unavailable";
  reason: string | null;
}

export interface SeasonEpisodeGroup<T extends { number: number }> {
  seasonNumber: number;
  label: string;
  episodes: T[];
}

export interface AnimeDetailEnrichment {
  durationMinutes: number | null;
  sourceMaterial: string | null;
  studios: string[];
  countryOfOrigin: string | null;
  startDateIso: string | null;
  airedRangeFormatted: string | null;
  nextAiringEpisode: AnimeNextAiringMeta | null;
  titleNative?: string | null;
  synonyms?: string[];
  trailer: {
    id: string;
    site: string;
    thumbnail: string | null;
  } | null;
  characters: AnimeCharacterCardData[];
  streamingEpisodes: AnimeStreamingEpisodeMeta[];
  relations: AnimeRelationCardData[];
  recommendations: AnimeRecommendationCardData[];
  relatedSeasons?: AnimeRelatedSeasonMeta[];
  externalLinks?: ExternalLink[];
}

const FRANCHISE_RELATION_LABELS: Record<string, string> = {
  PREQUEL: "Prequel",
  SEQUEL: "Sequel",
  SIDE_STORY: "Side Story",
  SPIN_OFF: "Spin-Off",
  PARENT: "Parent Story",
  ALTERNATIVE: "Alternative",
  SUMMARY: "Summary",
};

const FRANCHISE_RELATION_ORDER: Record<string, number> = {
  PREQUEL: 1,
  SEQUEL: 2,
  PARENT: 3,
  SIDE_STORY: 4,
  SPIN_OFF: 5,
  ALTERNATIVE: 6,
  SUMMARY: 7,
};

export function formatRelationType(
  rawRelation: string | null | undefined
): string | null {
  if (!rawRelation) return null;
  return FRANCHISE_RELATION_LABELS[rawRelation.toUpperCase()] ?? null;
}

/**
 * Strictly separates metadata availability (episode count, synopsis, episode titles)
 * from actual in-site playback availability.
 *
 * For feature-length movies (`format === "MOVIE"`), playback is NEVER reported as
 * available unless an official authorized stream or a confirmed movie source exists.
 */
export function resolvePlaybackAvailability(params: {
  status: string | null | undefined;
  enableAnimeSdk: boolean;
  videoEpisodesCount: number;
  format?: string | null;
  hasConfirmedMovieSource?: boolean;
}): PlaybackAvailability {
  const normalizedStatus = (params.status || "").toUpperCase();
  const isMovie = String(params.format || "").trim().toUpperCase() === "MOVIE";

  if (normalizedStatus === "NOT_YET_RELEASED") {
    return {
      canWatch: false,
      mode: "unreleased",
      reason: isMovie
        ? "This movie has not been released yet."
        : "This anime has not been released yet.",
    };
  }
  if (params.videoEpisodesCount > 0) {
    return {
      canWatch: true,
      mode: "official",
      reason: null,
    };
  }
  if (isMovie) {
    if (params.hasConfirmedMovieSource === true) {
      return {
        canWatch: true,
        mode: "resolver",
        reason: null,
      };
    }
    return {
      canWatch: false,
      mode: "unavailable",
      reason:
        "No authorized playable movie source is currently available for this title.",
    };
  }
  if (params.enableAnimeSdk) {
    return {
      canWatch: true,
      mode: "resolver",
      reason: null,
    };
  }
  return {
    canWatch: false,
    mode: "unavailable",
    reason: "No playable stream source is currently configured for this title.",
  };
}

export function buildAnimeWatchUrl(params: {
  animeIdOrSlug: string | number;
  seasonNumber?: number | null;
  episodeNumber?: number | null;
  seekSeconds?: number | null;
  format?: string | null;
}): string {
  const idPart = encodeURIComponent(String(params.animeIdOrSlug).trim());
  const query = new URLSearchParams();
  const isMovie = String(params.format || "").trim().toUpperCase() === "MOVIE";
  const seek =
    params.seekSeconds && params.seekSeconds > 0
      ? Math.floor(params.seekSeconds)
      : 0;

  if (isMovie) {
    query.set("format", "movie");
    if (seek > 0) {
      query.set("t", String(seek));
    }
    return `/watch/anime/${idPart}?${query.toString()}`;
  }

  const season =
    params.seasonNumber && params.seasonNumber >= 1
      ? Math.floor(params.seasonNumber)
      : 1;
  const ep =
    params.episodeNumber && params.episodeNumber >= 1
      ? Math.floor(params.episodeNumber)
      : 1;

  query.set("season", String(season));
  query.set("ep", String(ep));
  if (seek > 0) {
    query.set("t", String(seek));
  }
  return `/watch/anime/${idPart}?${query.toString()}`;
}

export function groupEpisodesBySeason<
  T extends { number: number; seasonNumber?: number | null }
>(episodes: T[], episodesPerSeason = 24): SeasonEpisodeGroup<T>[] {
  if (!Array.isArray(episodes) || episodes.length === 0) {
    return [];
  }

  const sorted = [...episodes].sort((a, b) => a.number - b.number);
  const hasExplicitSeasons = sorted.some(
    (ep) => typeof ep.seasonNumber === "number" && ep.seasonNumber > 1
  );

  if (hasExplicitSeasons) {
    const map = new Map<number, T[]>();
    for (const ep of sorted) {
      const sNum =
        typeof ep.seasonNumber === "number" && ep.seasonNumber >= 1
          ? Math.floor(ep.seasonNumber)
          : 1;
      const list = map.get(sNum) ?? [];
      list.push(ep);
      map.set(sNum, list);
    }
    return Array.from(map.entries())
      .sort(([a], [b]) => a - b)
      .map(([seasonNumber, eps]) => ({
        seasonNumber,
        label: `Season ${seasonNumber}`,
        episodes: eps,
      }));
  }

  const safePerSeason = Math.max(episodesPerSeason, 12);
  if (sorted.length <= safePerSeason) {
    return [
      {
        seasonNumber: 1,
        label: "Season 1",
        episodes: sorted,
      },
    ];
  }

  const groups = new Map<number, T[]>();
  for (const ep of sorted) {
    const sNum = Math.floor((Math.max(ep.number, 1) - 1) / safePerSeason) + 1;
    const list = groups.get(sNum) ?? [];
    list.push(ep);
    groups.set(sNum, list);
  }

  return Array.from(groups.entries())
    .sort(([a], [b]) => a - b)
    .map(([seasonNumber, eps]) => {
      const firstEp = eps[0]?.number ?? 1;
      const lastEp = eps[eps.length - 1]?.number ?? firstEp;
      return {
        seasonNumber,
        label: `Season ${seasonNumber} (Ep ${firstEp}–${lastEp})`,
        episodes: eps,
      };
    });
}

const MONTH_NAMES = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
] as const;

export function sanitizeYouTubeVideoId(
  rawId: string | null | undefined
): string | null {
  if (!rawId || typeof rawId !== "string") return null;
  const cleaned = rawId.trim().replace(/[^a-zA-Z0-9_-]/g, "");
  if (cleaned.length < 5 || cleaned.length > 20) return null;
  return cleaned;
}

export function formatSourceMaterial(
  rawSource: string | null | undefined
): string | null {
  if (!rawSource) return null;
  const map: Record<string, string> = {
    ORIGINAL: "Original",
    MANGA: "Manga",
    LIGHT_NOVEL: "Light Novel",
    VISUAL_NOVEL: "Visual Novel",
    VIDEO_GAME: "Video Game",
    OTHER: "Other",
    NOVEL: "Novel",
    DOUJINSHI: "Doujinshi",
    ANIME: "Anime",
    WEB_NOVEL: "Web Novel",
    LIVE_ACTION: "Live Action",
    GAME: "Game",
    COMIC: "Comic",
    MULTIMEDIA_PROJECT: "Multimedia Project",
    PICTURE_BOOK: "Picture Book",
  };
  return (
    map[rawSource.toUpperCase()] ||
    rawSource
      .toLowerCase()
      .replace(/_/g, " ")
      .replace(/\b\w/g, (c) => c.toUpperCase())
  );
}

export function formatFuzzyDate(
  date: {
    year?: number | null;
    month?: number | null;
    day?: number | null;
  } | null | undefined
): string | null {
  if (!date || !date.year) return null;
  const monthIdx =
    date.month && date.month >= 1 && date.month <= 12 ? date.month - 1 : null;
  if (monthIdx === null) return String(date.year);
  const monthName = MONTH_NAMES[monthIdx];
  if (!date.day) return `${monthName} ${date.year}`;
  return `${monthName} ${date.day}, ${date.year}`;
}

export function formatFuzzyDateIso(
  date: {
    year?: number | null;
    month?: number | null;
    day?: number | null;
  } | null | undefined
): string | null {
  if (!date || !date.year) return null;
  const m =
    date.month && date.month >= 1 && date.month <= 12
      ? String(date.month).padStart(2, "0")
      : null;
  const d =
    date.day && date.day >= 1 && date.day <= 31
      ? String(date.day).padStart(2, "0")
      : null;
  if (!m) return String(date.year);
  if (!d) return `${date.year}-${m}`;
  return `${date.year}-${m}-${d}`;
}

export function formatCharacterRole(
  rawRole: string | null | undefined
): "Main Character" | "Supporting" | "Background" {
  const upper = (rawRole || "").toUpperCase();
  if (upper === "MAIN") return "Main Character";
  if (upper === "BACKGROUND") return "Background";
  return "Supporting";
}

export function parseStreamingEpisodes(
  rawList: Array<{
    title?: string | null;
    thumbnail?: string | null;
    url?: string | null;
    site?: string | null;
  }> | null | undefined
): AnimeStreamingEpisodeMeta[] {
  if (!Array.isArray(rawList) || rawList.length === 0) return [];
  const parsed: AnimeStreamingEpisodeMeta[] = [];
  const seenNumbers = new Set<number>();

  rawList.forEach((entry, idx) => {
    const rawTitle = (entry?.title || "").trim();
    if (!rawTitle) return;

    let epNum = idx + 1;
    let cleanTitle = rawTitle;

    // Match "Episode 1 - To You, 2,000 Years..." or "Ep. 1: ..."
    const epMatch = rawTitle.match(
      /^(?:Episode|Ep\.?)\s*(\d+)\s*(?:[-–—:]\s*(.*))?$/i
    );
    if (epMatch) {
      const n = Number(epMatch[1]);
      if (Number.isFinite(n) && n > 0) epNum = n;
      if (epMatch[2] && epMatch[2].trim()) {
        cleanTitle = epMatch[2].trim();
      } else {
        cleanTitle = `Episode ${epNum}`;
      }
    }

    if (seenNumbers.has(epNum)) return;
    seenNumbers.add(epNum);

    parsed.push({
      number: epNum,
      title: cleanTitle,
      thumbnail: entry.thumbnail || null,
      url: entry.url || null,
      site: entry.site || null,
    });
  });

  return parsed.sort((a, b) => a.number - b.number);
}

const ENRICHMENT_QUERY = `
  query ($id: Int) {
    Media(id: $id, type: ANIME) {
      id
      title { romaji english native }
      synonyms
      duration
      source(version: 3)
      countryOfOrigin
      startDate { year month day }
      endDate { year month day }
      nextAiringEpisode {
        episode
        airingAt
      }
      studios(isMain: true) {
        nodes {
          id
          name
        }
      }
      trailer {
        id
        site
        thumbnail
      }
      externalLinks {
        site
        url
        type
        language
      }
      streamingEpisodes {
        title
        thumbnail
        url
        site
      }
      characters(sort: [ROLE, RELEVANCE, ID], perPage: 18) {
        edges {
          role
          node {
            id
            name { full }
            image { large medium }
          }
          voiceActors(language: JAPANESE, sort: [RELEVANCE, ID]) {
            id
            name { full }
            image { large medium }
          }
        }
      }
      relations {
        edges {
          relationType(version: 2)
          node {
            id
            type
            isAdult
            format
            episodes
            seasonYear
            averageScore
            status
            title { romaji english }
            coverImage { large medium }
          }
        }
      }
    }
  }
`;

const enrichmentMemoryCache = new Map<
  number,
  { expiresAt: number; data: AnimeDetailEnrichment }
>();

export const fetchAnimeDetailEnrichment = cache(
  async (
    externalId: number | string,
    fallbackTrailer?: {
      id?: string | null;
      site?: string | null;
    }
  ): Promise<AnimeDetailEnrichment> => {
    const numericId = Number(externalId);
    const cleanFallbackId =
      fallbackTrailer?.site?.toLowerCase() === "youtube"
        ? sanitizeYouTubeVideoId(fallbackTrailer.id)
        : null;

    const emptyResult: AnimeDetailEnrichment = {
      durationMinutes: null,
      sourceMaterial: null,
      studios: [],
      countryOfOrigin: null,
      startDateIso: null,
      airedRangeFormatted: null,
      nextAiringEpisode: null,
      titleNative: null,
      synonyms: [],
      trailer: cleanFallbackId
        ? {
            id: cleanFallbackId,
            site: "youtube",
            thumbnail: `https://i.ytimg.com/vi/${cleanFallbackId}/hqdefault.jpg`,
          }
        : null,
      characters: [],
      streamingEpisodes: [],
      relations: [],
      recommendations: [],
    };

    if (!Number.isFinite(numericId) || numericId <= 0) {
      return emptyResult;
    }

    const cached = enrichmentMemoryCache.get(numericId);
    if (cached && cached.expiresAt > Date.now()) {
      return {
        ...cached.data,
        trailer: cached.data.trailer || emptyResult.trailer,
      };
    }

    try {
      let res: Response | null = null;
      for (let attempt = 0; attempt < 2; attempt++) {
        res = await fetch("https://graphql.anilist.co", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            query: ENRICHMENT_QUERY,
            variables: { id: numericId },
          }),
          next: { revalidate: 3600 },
          signal: AbortSignal.timeout(7000),
        });
        if (res.ok) break;
        if (res.status === 429 || res.status >= 500) {
          await new Promise((r) => setTimeout(r, 450 * (attempt + 1)));
        } else {
          break;
        }
      }

      if (!res || !res.ok) return emptyResult;
      const json = await res.json();
      const media = json?.data?.Media;
      if (!media) return emptyResult;

      const durationMinutes =
        typeof media.duration === "number" && media.duration > 0
          ? media.duration
          : null;

      const sourceMaterial = formatSourceMaterial(media.source);

      const studios: string[] = Array.isArray(media.studios?.nodes)
        ? Array.from(
            new Set(
              media.studios.nodes
                .map((s: { name?: string }) => (s?.name || "").trim())
                .filter(Boolean)
            )
          )
        : [];

      const startFormatted = formatFuzzyDate(media.startDate);
      const endFormatted = formatFuzzyDate(media.endDate);
      const startDateIso = formatFuzzyDateIso(media.startDate);

      const airedRangeFormatted =
        startFormatted && endFormatted && startFormatted !== endFormatted
          ? `${startFormatted} – ${endFormatted}`
          : startFormatted || endFormatted || null;

      const apiTrailerSite = (media.trailer?.site || "").toLowerCase();
      const apiTrailerId =
        apiTrailerSite === "youtube"
          ? sanitizeYouTubeVideoId(media.trailer?.id)
          : null;
      const effectiveTrailerId = apiTrailerId || cleanFallbackId;

      const trailer = effectiveTrailerId
        ? {
            id: effectiveTrailerId,
            site: "youtube",
            thumbnail: `https://i.ytimg.com/vi/${effectiveTrailerId}/hqdefault.jpg`,
          }
        : null;

      const characters: AnimeCharacterCardData[] = [];
      const seenCharacterIds = new Set<number>();

      if (Array.isArray(media.characters?.edges)) {
        for (const edge of media.characters.edges) {
          const charNode = edge?.node;
          const charId = Number(charNode?.id);
          const charName = (charNode?.name?.full || "").trim();
          if (!Number.isFinite(charId) || !charName || seenCharacterIds.has(charId)) {
            continue;
          }
          seenCharacterIds.add(charId);

          const vaNode = Array.isArray(edge?.voiceActors)
            ? edge.voiceActors[0]
            : null;
          const vaName = (vaNode?.name?.full || "").trim();

          characters.push({
            id: charId,
            name: charName,
            image: charNode?.image?.large || charNode?.image?.medium || null,
            role: formatCharacterRole(edge?.role),
            voiceActor: vaName
              ? {
                  id: Number(vaNode.id) || charId,
                  name: vaName,
                  image: vaNode?.image?.large || vaNode?.image?.medium || null,
                  language: "Japanese",
                }
              : null,
          });
        }
      }

      const streamingEpisodes = parseStreamingEpisodes(media.streamingEpisodes);

      const countryOfOrigin =
        typeof media.countryOfOrigin === "string" &&
        media.countryOfOrigin.trim()
          ? media.countryOfOrigin.trim().toUpperCase()
          : null;

      const nextAiringEpisode: AnimeNextAiringMeta | null =
        media.nextAiringEpisode &&
        typeof media.nextAiringEpisode.episode === "number" &&
        media.nextAiringEpisode.episode > 0 &&
        typeof media.nextAiringEpisode.airingAt === "number" &&
        media.nextAiringEpisode.airingAt > 0
          ? {
              episode: media.nextAiringEpisode.episode,
              airingAt: media.nextAiringEpisode.airingAt,
            }
          : null;

      const relations: AnimeRelationCardData[] = [];
      const seenRelationIds = new Set<number>([numericId]);
      if (Array.isArray(media.relations?.edges)) {
        for (const edge of media.relations.edges) {
          const relType = String(edge?.relationType || "").toUpperCase();
          const relationLabel = formatRelationType(relType);
          const node = edge?.node;
          const nodeId = Number(node?.id);
          if (
            !relationLabel ||
            !node ||
            node.type !== "ANIME" ||
            node.isAdult === true ||
            !Number.isFinite(nodeId) ||
            nodeId <= 0 ||
            seenRelationIds.has(nodeId)
          ) {
            continue;
          }
          const title = (
            node.title?.english ||
            node.title?.romaji ||
            ""
          ).trim();
          if (!title) continue;
          seenRelationIds.add(nodeId);
          relations.push({
            anilistId: nodeId,
            slug: String(nodeId),
            title,
            relationType: relType,
            relationLabel,
            coverImage: node.coverImage?.large || node.coverImage?.medium || null,
            format: typeof node.format === "string" ? node.format : null,
            episodes:
              typeof node.episodes === "number" && node.episodes > 0
                ? node.episodes
                : null,
            seasonYear:
              typeof node.seasonYear === "number" && node.seasonYear > 0
                ? node.seasonYear
                : null,
            averageScore:
              typeof node.averageScore === "number" && node.averageScore > 0
                ? node.averageScore
                : null,
            status: typeof node.status === "string" ? node.status : null,
          });
        }
        relations.sort((a, b) => {
          const orderA = FRANCHISE_RELATION_ORDER[a.relationType] ?? 99;
          const orderB = FRANCHISE_RELATION_ORDER[b.relationType] ?? 99;
          if (orderA !== orderB) return orderA - orderB;
          return (a.seasonYear ?? 9999) - (b.seasonYear ?? 9999);
        });
      }

      const recommendations: AnimeRecommendationCardData[] = [];
      const seenRecIds = new Set<number>([numericId, ...seenRelationIds]);
      if (Array.isArray(media.recommendations?.nodes)) {
        for (const entry of media.recommendations.nodes) {
          const rec = entry?.mediaRecommendation;
          const recId = Number(rec?.id);
          if (
            !rec ||
            rec.type !== "ANIME" ||
            rec.isAdult === true ||
            !Number.isFinite(recId) ||
            recId <= 0 ||
            seenRecIds.has(recId)
          ) {
            continue;
          }
          const title = (rec.title?.english || rec.title?.romaji || "").trim();
          if (!title) continue;
          seenRecIds.add(recId);
          recommendations.push({
            anilistId: recId,
            slug: String(recId),
            title,
            coverImage: rec.coverImage?.large || rec.coverImage?.medium || null,
            format: typeof rec.format === "string" ? rec.format : null,
            episodes:
              typeof rec.episodes === "number" && rec.episodes > 0
                ? rec.episodes
                : null,
            seasonYear:
              typeof rec.seasonYear === "number" && rec.seasonYear > 0
                ? rec.seasonYear
                : null,
            averageScore:
              typeof rec.averageScore === "number" && rec.averageScore > 0
                ? rec.averageScore
                : null,
            status: typeof rec.status === "string" ? rec.status : null,
          });
        }
      }

      const titleNative =
        typeof media.title?.native === "string" && media.title.native.trim()
          ? media.title.native.trim()
          : null;

      const synonyms: string[] = Array.isArray(media.synonyms)
        ? Array.from(
            new Set<string>(
              media.synonyms
                .map((s: unknown) => (typeof s === "string" ? s.trim() : ""))
                .filter((s: string): s is string => s.length > 0)
            )
          ).slice(0, 12)
        : [];

      const externalLinks: ExternalLink[] = Array.isArray(media.externalLinks)
        ? media.externalLinks
            .filter(
              (link: unknown): link is { site: string; url: string; type?: string | null; language?: string | null } =>
                Boolean(
                  link &&
                    typeof link === "object" &&
                    typeof (link as { site?: unknown }).site === "string" &&
                    typeof (link as { url?: unknown }).url === "string"
                )
            )
            .map((link: { site: string; url: string; type?: string | null; language?: string | null }) => ({
              site: link.site,
              url: link.url,
              type: link.type ?? null,
              language: link.language ?? null,
            }))
        : [];

      const result: AnimeDetailEnrichment = {
        durationMinutes,
        sourceMaterial,
        studios,
        countryOfOrigin,
        startDateIso,
        airedRangeFormatted,
        nextAiringEpisode,
        titleNative,
        synonyms,
        trailer,
        characters,
        streamingEpisodes,
        relations: relations.slice(0, 10),
        recommendations: recommendations.slice(0, 8),
        externalLinks,
      };

      enrichmentMemoryCache.set(numericId, {
        expiresAt: Date.now() + 60 * 60 * 1000,
        data: result,
      });

      return result;
    } catch {
      return emptyResult;
    }
  }
);
