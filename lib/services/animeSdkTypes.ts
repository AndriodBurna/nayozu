/**
 * Client-safe types and provider definitions for Nayozu's AnimeSDK / Anivexa integration.
 * Kept separate from server-only signing/fetching code to prevent server secrets or
 * Node.js built-ins from entering client bundles.
 */

export const ANIMESDK_PROVIDERS = [
  { id: "auto", name: "Auto", label: "Auto (Fastest Race)" },
  { id: "anineko", name: "AniNeko", label: "Anivexa — AniNeko" },
  { id: "anizone", name: "AniZone", label: "Anivexa — AniZone" },
  { id: "anikoto", name: "AniKoto", label: "Anivexa — AniKoto" },
  { id: "reanime", name: "ReAnime", label: "Anivexa — ReAnime (FlixCloud)" },
  { id: "aniwaves", name: "AniWaves", label: "Anivexa — AniWaves" },
  { id: "kaa", name: "KickAssAnime", label: "Anivexa — KickAssAnime" },
  { id: "animegg", name: "AnimeGG", label: "Anivexa — AnimeGG" },
  { id: "mkissa", name: "MKissa", label: "Anivexa — MKissa" },
  { id: "anibd", name: "AniBD", label: "Anivexa — AniBD" },
  { id: "senshi", name: "Senshi", label: "Anivexa — Senshi" },
  { id: "animeonsen", name: "AnimeOnsen", label: "Anivexa — AnimeOnsen" },
  { id: "animedunya", name: "AnimeDunya", label: "Anivexa — AnimeDunya" },
  { id: "anidbapp", name: "AniDBApp", label: "Anivexa — AniDBApp" },
  { id: "animenosub", name: "AnimeNoSub", label: "Anivexa — AnimeNoSub" },
  { id: "animeparadise", name: "AnimeParadise", label: "AnimeSDK — AnimeParadise" },
  { id: "megaplay", name: "MegaPlay", label: "AnimeSDK — MegaPlay" },
  { id: "allmanga", name: "AllManga", label: "AnimeSDK — AllManga" },
  { id: "gogoanime", name: "Gogoanime", label: "AnimeSDK — Gogoanime" },
] as const;

export type AnimeSdkProviderId = (typeof ANIMESDK_PROVIDERS)[number]["id"];

export const VALID_PROVIDER_IDS: ReadonlySet<string> = new Set(
  ANIMESDK_PROVIDERS.map((p) => p.id)
);

export function isValidAnimeSdkProviderId(value: string): value is AnimeSdkProviderId {
  return VALID_PROVIDER_IDS.has(value);
}

export interface SdkSubtitle {
  url: string;
  label: string;
  language: string;
  format?: string;
  default?: boolean;
  forced?: boolean;
}

export interface SdkStreamItem {
  sourceUrl: string;
  isHLS?: boolean;
  quality?: string;
  language?: string;
  headers?: Record<string, string>;
  playlistKey?: string | null;
  subtitles?: SdkSubtitle[];
}

export interface SdkStreamData {
  type: "video";
  streams: SdkStreamItem[];
}

export interface SdkEpisodeUnit {
  id: string;
  title: string;
  number: number;
  availableLanguages?: string[];
}

export interface SdkSearchResult {
  id: string;
  title: string;
  thumbnailUrl?: string;
  providerId?: string;
}

export interface ResolveAttempt {
  provider: string;
  status:
    | "success"
    | "search_empty"
    | "no_episodes"
    | "stream_failed"
    | "unsupported_format"
    | "timeout"
    | "error";
  error?: string;
}

export interface ResolveResponse {
  success: boolean;
  isServerDown?: boolean;
  isMovie?: boolean;
  mediaFormat?: string | null;
  language?: "sub" | "dub";
  unavailableReason?:
    | "no_authorized_movie_provider"
    | "dub_unavailable"
    | "no_results"
    | "timeout"
    | "provider_error"
    | "server_down";
  provider?: string;
  providerName?: string;
  mediaTitle?: string;
  mediaId?: string;
  anilistId?: number;
  tmdbId?: number | null;
  episodes?: SdkEpisodeUnit[];
  activeEpisode?: SdkEpisodeUnit;
  stream?: SdkStreamData;
  attempts?: ResolveAttempt[];
  error?: string;
}
