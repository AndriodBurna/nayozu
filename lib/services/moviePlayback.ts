/**
 * Nayozu — Movie Playback Identification, Capability Registry & Sanitization
 *
 * Client- and server-safe helpers that keep feature-length movie playback
 * strictly separated from episodic anime playback, track which providers
 * legitimately support movies, prevent episodic coercion, and sanitize
 * provider errors before they reach end users.
 */

import type { ExternalLink } from "@/lib/services/normalizeAnime";
import { sanitizeExternalHttpUrl } from "@/lib/providers/mediaUrlSecurity";

export const MOVIE_MEDIA_FORMAT = "MOVIE" as const;

export interface MoviePlaybackMetadata {
  anilistId: number | null;
  tmdbId: number | null;
  title: string;
  titleRomaji: string | null;
  titleEnglish: string | null;
  titleNative: string | null;
  alternativeTitles: string[];
  mediaFormat: "MOVIE";
  mediaType: "anime";
  releaseYear: number | null;
  durationMinutes: number | null;
}

export interface ProviderCapability {
  id: string;
  name: string;
  authorized: boolean;
  supportsEpisodes: boolean;
  supportsMovies: boolean;
  hasDedicatedMovieApi: boolean;
  movieNotes: string;
}

/**
 * Explicit capability registry for all configured Nayozu video providers.
 *
 * Only `official` (configured authorized embeds via `official_video_id`)
 * has legitimate, documented movie support. The configured `anime-sdk`
 * providers all declare `supportedTypes = ["ANIME"]` (no `MOVIE` catalog
 * type or dedicated movie endpoint) and scrape third-party episodic sites.
 * All Anivexa providers expose episodic `/watch/:provider/:id/:audio/:provider-:ep`
 * endpoints only and are unofficial third-party scrapers.
 */
export const PROVIDER_CAPABILITIES: readonly ProviderCapability[] = Object.freeze([
  {
    id: "official",
    name: "Official Stream",
    authorized: true,
    supportsEpisodes: true,
    supportsMovies: true,
    hasDedicatedMovieApi: true,
    movieNotes: "Supports authorized single-feature embeds via official_video_id (video kind).",
  },
  {
    id: "anineko",
    name: "AniNeko",
    authorized: false,
    supportsEpisodes: true,
    supportsMovies: false,
    hasDedicatedMovieApi: false,
    movieNotes: "Unofficial episodic scraper; penalizes movie slugs and requires ep-N URLs.",
  },
  {
    id: "anizone",
    name: "AniZone",
    authorized: false,
    supportsEpisodes: true,
    supportsMovies: false,
    hasDedicatedMovieApi: false,
    movieNotes: "Unofficial third-party scraper with episodic watch routes only.",
  },
  {
    id: "anikoto",
    name: "AniKoto",
    authorized: false,
    supportsEpisodes: true,
    supportsMovies: false,
    hasDedicatedMovieApi: false,
    movieNotes: "Unofficial episodic scraper; penalizes movie modifier and scrapes episode lists.",
  },
  {
    id: "reanime",
    name: "ReAnime",
    authorized: false,
    supportsEpisodes: true,
    supportsMovies: false,
    hasDedicatedMovieApi: false,
    movieNotes: "Unofficial third-party scraper (FlixCloud); episodic route shape only.",
  },
  {
    id: "aniwaves",
    name: "AniWaves",
    authorized: false,
    supportsEpisodes: true,
    supportsMovies: false,
    hasDedicatedMovieApi: false,
    movieNotes: "Unofficial third-party scraper with strict episodic matching and no movie API.",
  },
  {
    id: "kaa",
    name: "KickAssAnime",
    authorized: false,
    supportsEpisodes: true,
    supportsMovies: false,
    hasDedicatedMovieApi: false,
    movieNotes: "Unofficial third-party scraper routed through episodic watch path only.",
  },
  {
    id: "animegg",
    name: "AnimeGG",
    authorized: false,
    supportsEpisodes: true,
    supportsMovies: false,
    hasDedicatedMovieApi: false,
    movieNotes: "Unofficial episodic scraper; no authorized movie integration.",
  },
  {
    id: "mkissa",
    name: "MKissa",
    authorized: false,
    supportsEpisodes: true,
    supportsMovies: false,
    hasDedicatedMovieApi: false,
    movieNotes: "Unofficial episodic scraper; no authorized movie integration.",
  },
  {
    id: "anibd",
    name: "AniBD",
    authorized: false,
    supportsEpisodes: true,
    supportsMovies: false,
    hasDedicatedMovieApi: false,
    movieNotes: "Unofficial episodic scraper; no authorized movie integration.",
  },
  {
    id: "senshi",
    name: "Senshi",
    authorized: false,
    supportsEpisodes: true,
    supportsMovies: false,
    hasDedicatedMovieApi: false,
    movieNotes: "Unofficial episodic scraper; no authorized movie integration.",
  },
  {
    id: "animeonsen",
    name: "AnimeOnsen",
    authorized: false,
    supportsEpisodes: true,
    supportsMovies: false,
    hasDedicatedMovieApi: false,
    movieNotes: "Unofficial episodic scraper; no authorized movie integration.",
  },
  {
    id: "animedunya",
    name: "AnimeDunya",
    authorized: false,
    supportsEpisodes: true,
    supportsMovies: false,
    hasDedicatedMovieApi: false,
    movieNotes: "Unofficial episodic scraper; no authorized movie integration.",
  },
  {
    id: "anidbapp",
    name: "AniDBApp",
    authorized: false,
    supportsEpisodes: true,
    supportsMovies: false,
    hasDedicatedMovieApi: false,
    movieNotes: "Unofficial episodic scraper; no authorized movie integration.",
  },
  {
    id: "animenosub",
    name: "AnimeNoSub",
    authorized: false,
    supportsEpisodes: true,
    supportsMovies: false,
    hasDedicatedMovieApi: false,
    movieNotes: "Unofficial episodic scraper; no authorized movie integration.",
  },
  {
    id: "animeparadise",
    name: "AnimeParadise",
    authorized: false,
    supportsEpisodes: true,
    supportsMovies: false,
    hasDedicatedMovieApi: false,
    movieNotes: "anime-sdk provider with supportedTypes=['ANIME'] only; unofficial scraper.",
  },
  {
    id: "megaplay",
    name: "MegaPlay",
    authorized: false,
    supportsEpisodes: true,
    supportsMovies: false,
    hasDedicatedMovieApi: false,
    movieNotes: "anime-sdk provider with supportedTypes=['ANIME'] only; hardcodes episode paths.",
  },
  {
    id: "allmanga",
    name: "AllManga",
    authorized: false,
    supportsEpisodes: true,
    supportsMovies: false,
    hasDedicatedMovieApi: false,
    movieNotes: "anime-sdk provider with supportedTypes=['ANIME'] only; episodeString GraphQL.",
  },
  {
    id: "gogoanime",
    name: "Gogoanime",
    authorized: false,
    supportsEpisodes: true,
    supportsMovies: false,
    hasDedicatedMovieApi: false,
    movieNotes: "anime-sdk provider (anineko.to) with supportedTypes=['ANIME'] only.",
  },
]);

export function isMovieFormat(format: string | null | undefined): boolean {
  return String(format || "").trim().toUpperCase() === MOVIE_MEDIA_FORMAT;
}

export function normalizeMediaFormat(
  rawFormat: string | null | undefined
): string | null {
  if (!rawFormat || typeof rawFormat !== "string") return null;
  const cleaned = rawFormat
    .trim()
    .toUpperCase()
    .replace(/[\s-]+/g, "_");
  if (!cleaned) return null;
  const aliases: Record<string, string> = {
    TV: "TV",
    TV_SERIES: "TV",
    SERIES: "TV",
    TV_SHORT: "TV_SHORT",
    MOVIE: "MOVIE",
    FILM: "MOVIE",
    SPECIAL: "SPECIAL",
    OVA: "OVA",
    ONA: "ONA",
    MUSIC: "MUSIC",
    PV: "SPECIAL",
    CM: "SPECIAL",
    UNKNOWN: "UNKNOWN",
  };
  return aliases[cleaned] ?? null;
}

export function getProviderCapability(
  providerId: string
): ProviderCapability | null {
  const normalized = providerId.trim().toLowerCase();
  return PROVIDER_CAPABILITIES.find((p) => p.id === normalized) ?? null;
}

export function getAuthorizedMovieProviders(): readonly ProviderCapability[] {
  return PROVIDER_CAPABILITIES.filter((p) => p.authorized && p.supportsMovies);
}

/**
 * Extracts a numeric TMDB movie ID from AniList external links when available.
 */
export function extractTmdbIdFromExternalLinks(
  externalLinks?: ExternalLink[] | null
): number | null {
  if (!Array.isArray(externalLinks)) return null;
  for (const link of externalLinks) {
    const rawUrl = link?.url;
    if (!rawUrl || typeof rawUrl !== "string") continue;
    const match = rawUrl.match(
      /^https?:\/\/(?:www\.)?themoviedb\.org\/movie\/(\d{1,10})(?:[-/?#]|$)/i
    );
    if (match) {
      const parsed = Number.parseInt(match[1], 10);
      if (Number.isSafeInteger(parsed) && parsed > 0) return parsed;
    }
  }
  return null;
}

function cleanOptionalTitle(value: string | null | undefined): string | null {
  if (!value || typeof value !== "string") return null;
  const cleaned = value.replace(/[\x00-\x1f\x7f]/g, " ").replace(/\s+/g, " ").trim();
  return cleaned ? cleaned.slice(0, 200) : null;
}

function parseOptionalPositiveInt(
  value: number | string | null | undefined
): number | null {
  if (typeof value === "number") {
    return Number.isSafeInteger(value) && value > 0 ? value : null;
  }
  if (typeof value === "string" && /^\d{1,10}$/.test(value.trim())) {
    const parsed = Number.parseInt(value.trim(), 10);
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
  }
  return null;
}

/**
 * Builds a complete, deduplicated movie metadata payload for movie playback
 * resolution so identifiers and multilingual titles are never lost or coerced
 * into episodic episode-1 lookups.
 */
export function buildMoviePlaybackMetadata(input: {
  anilistId?: number | string | null;
  tmdbId?: number | string | null;
  title?: string | null;
  titleRomaji?: string | null;
  titleEnglish?: string | null;
  titleNative?: string | null;
  alternativeTitles?: Array<string | null | undefined> | null;
  releaseYear?: number | string | null;
  durationMinutes?: number | null;
}): MoviePlaybackMetadata {
  const titleRomaji = cleanOptionalTitle(input.titleRomaji);
  const titleEnglish = cleanOptionalTitle(input.titleEnglish);
  const titleNative = cleanOptionalTitle(input.titleNative);
  const primaryTitle =
    cleanOptionalTitle(input.title) ||
    titleEnglish ||
    titleRomaji ||
    titleNative ||
    "Untitled Movie";

  const seenLower = new Set<string>([
    primaryTitle.toLowerCase(),
    ...(titleRomaji ? [titleRomaji.toLowerCase()] : []),
    ...(titleEnglish ? [titleEnglish.toLowerCase()] : []),
    ...(titleNative ? [titleNative.toLowerCase()] : []),
  ]);

  const alternativeTitles: string[] = [];
  for (const rawAlt of input.alternativeTitles ?? []) {
    const cleaned = cleanOptionalTitle(rawAlt);
    if (!cleaned) continue;
    const key = cleaned.toLowerCase();
    if (seenLower.has(key)) continue;
    seenLower.add(key);
    alternativeTitles.push(cleaned);
    if (alternativeTitles.length >= 10) break;
  }

  const parsedYear = parseOptionalPositiveInt(input.releaseYear);
  const releaseYear =
    parsedYear && parsedYear >= 1900 && parsedYear <= 2100 ? parsedYear : null;

  const durationMinutes =
    typeof input.durationMinutes === "number" &&
    Number.isFinite(input.durationMinutes) &&
    input.durationMinutes > 0
      ? Math.round(input.durationMinutes)
      : null;

  return {
    anilistId: parseOptionalPositiveInt(input.anilistId),
    tmdbId: parseOptionalPositiveInt(input.tmdbId),
    title: primaryTitle,
    titleRomaji,
    titleEnglish,
    titleNative,
    alternativeTitles,
    mediaFormat: MOVIE_MEDIA_FORMAT,
    mediaType: "anime",
    releaseYear,
    durationMinutes,
  };
}

/**
 * Builds the movie-specific watch URL without episodic season/episode parameters.
 */
export function buildMovieWatchUrl(params: {
  animeIdOrSlug: string | number;
  seekSeconds?: number | null;
}): string {
  const idPart = encodeURIComponent(String(params.animeIdOrSlug).trim());
  const query = new URLSearchParams();
  query.set("format", "movie");
  const seek =
    params.seekSeconds && params.seekSeconds > 0
      ? Math.floor(params.seekSeconds)
      : 0;
  if (seek > 0) {
    query.set("t", String(seek));
  }
  return `/watch/anime/${idPart}?${query.toString()}`;
}

/**
 * Strips stack traces, file paths, internal URLs, and raw provider errors so
 * user-facing playback messages remain clear, calm, and safe.
 */
export function sanitizePlaybackErrorMessage(
  rawError: unknown,
  options?: { isMovie?: boolean; fallback?: string }
): string {
  const defaultFallback = options?.isMovie
    ? "Playback is currently unavailable for this movie. No authorized playable movie source was found."
    : "Playback is currently unavailable. Please try another source or retry in a moment.";

  const fallback = options?.fallback || defaultFallback;

  if (!rawError) return fallback;
  const text =
    typeof rawError === "string"
      ? rawError
      : rawError instanceof Error
        ? rawError.message
        : "";
  const cleaned = text.replace(/[\r\n]+/g, " ").replace(/\s+/g, " ").trim();
  if (!cleaned) return fallback;

  // Reject anything resembling a stack trace, filesystem path, HTML/JSON dump, or internal host
  if (
    /\bat\s+\S+\s*\(/.test(cleaned) ||
    /Raw-ERROR|"stack"\s*:|<!doctype|<html|[A-Za-z]:\\|\/node_modules\/|127\.0\.0\.1|localhost:\d+/i.test(
      cleaned
    )
  ) {
    return fallback;
  }

  const lower = cleaned.toLowerCase();
  if (lower.includes("timeout") || lower.includes("timed out") || lower.includes("aborted")) {
    return options?.isMovie
      ? "Movie source lookup timed out. No playable source could be confirmed right now."
      : "Stream lookup timed out. Please retry or switch providers.";
  }

  if (
    lower.includes("no authorized") ||
    lower.includes("unsupported_format") ||
    lower.includes("movie playback is currently unavailable")
  ) {
    return cleaned.slice(0, 220);
  }

  if (
    lower.includes("http 5") ||
    lower.includes("econnrefused") ||
    lower.includes("fetch failed") ||
    lower.includes("enotfound")
  ) {
    return options?.isMovie
      ? "The playback service could not reach a movie source right now."
      : "The streaming service could not reach an upstream provider right now.";
  }

  return cleaned.length > 220 ? `${cleaned.slice(0, 217)}...` : cleaned;
}

const OFFICIAL_VIDEO_STREAMING_KEYWORDS = [
  "crunchyroll",
  "netflix",
  "hulu",
  "hidive",
  "funimation",
  "amazon prime",
  "prime video",
  "primevideo",
  "disney+",
  "disneyplus",
  "max",
  "hbomax",
  "apple tv",
  "tv.apple.com",
  "bilibili",
  "iqiyi",
  "tubi",
  "peacock",
  "paramount",
  "rakuten",
  "viki",
  "adn",
  "animation digital network",
  "wakanim",
  "mubi",
  "fandango",
  "vudu",
  "plex",
  "pluto",
  "retrocrush",
  "muse asia",
  "ani-one",
] as const;

const OFFICIAL_STREAMING_EXCLUDED_HOSTS = [
  "youtube.com",
  "www.youtube.com",
  "m.youtube.com",
  "youtu.be",
  "twitter.com",
  "x.com",
  "instagram.com",
  "facebook.com",
  "tiktok.com",
  "reddit.com",
  "discord.gg",
  "discord.com",
  "anilist.co",
  "myanimelist.net",
  "themoviedb.org",
  "imdb.com",
  "wikipedia.org",
] as const;

export interface OfficialViewingLink {
  site: string;
  url: string;
  language: string | null;
}

/**
 * Extracts validated, deduplicated official viewing-platform links for a film.
 * - Uses only real metadata links (never invents URLs).
 * - Requires strict HTTPS URLs via `sanitizeExternalHttpUrl`.
 * - Keeps official trailers (YouTube) and social/info links strictly separate
 *   from full-film viewing platforms.
 * - Returns an empty array if no verified official viewing platforms exist.
 */
export function extractOfficialMovieViewingLinks(
  externalLinks?: ReadonlyArray<ExternalLink | null | undefined> | null,
  options?: { trailerId?: string | null }
): OfficialViewingLink[] {
  if (!Array.isArray(externalLinks) || externalLinks.length === 0) {
    return [];
  }

  const trailerIdLower = (options?.trailerId || "").trim().toLowerCase();
  const bySite = new Map<string, OfficialViewingLink>();

  const getLangPriority = (lang: string | null): number => {
    const l = (lang || "").trim().toLowerCase();
    if (l.includes("en") || l === "english") return 2;
    if (!l) return 1;
    return 0;
  };

  for (const raw of externalLinks) {
    if (!raw || typeof raw !== "object") continue;
    const site = typeof raw.site === "string" ? raw.site.trim() : "";
    if (!site || site.length > 80) continue;

    const safeUrl = sanitizeExternalHttpUrl(raw.url);
    if (!safeUrl) continue;

    let parsed: URL;
    try {
      parsed = new URL(safeUrl);
    } catch {
      continue;
    }

    // Require strict HTTPS for official viewing links
    if (parsed.protocol !== "https:") continue;

    const hostname = parsed.hostname.toLowerCase().replace(/\.+$/, "");

    // Keep official trailers (YouTube) and social/reference directories separate
    if (
      OFFICIAL_STREAMING_EXCLUDED_HOSTS.some(
        (blocked) => hostname === blocked || hostname.endsWith(`.${blocked}`)
      )
    ) {
      continue;
    }

    if (trailerIdLower && safeUrl.toLowerCase().includes(trailerIdLower)) {
      continue;
    }

    const typeUpper = (raw.type || "").trim().toUpperCase();
    if (typeUpper === "SOCIAL" || typeUpper === "INFO") {
      continue;
    }

    const siteLower = site.toLowerCase();
    const isExplicitStreaming = typeUpper === "STREAMING";
    const matchesKnownPlatform = OFFICIAL_VIDEO_STREAMING_KEYWORDS.some(
      (kw) => siteLower.includes(kw) || hostname.includes(kw.replace(/\s+/g, ""))
    );

    if (!isExplicitStreaming && !matchesKnownPlatform) {
      continue;
    }

    const language =
      typeof raw.language === "string" && raw.language.trim()
        ? raw.language.trim()
        : null;

    const siteKey = siteLower;
    const existing = bySite.get(siteKey);
    if (!existing || getLangPriority(language) > getLangPriority(existing.language)) {
      bySite.set(siteKey, {
        site,
        url: safeUrl,
        language,
      });
    }
  }

  return Array.from(bySite.values());
}
