/**
 * Nayozu — Unified Anime Streaming Service (Anivexa + Kuhi Race + AnimeSDK)
 *
 * Client adapter for interacting with the unified streaming server (port 4000),
 * optional standalone Anivexa server (port 4001), or Kuhi FastAPI server (port 8000).
 * Supports:
 * - Concurrent "fastest-wins" Kuhi provider race + EMA latency ranking
 * - 14 Anivexa providers + 5 AnimeSDK providers + Miruro pipe fallback
 * - Exact AniList ID or title-based resolution
 * - Sub & Dub audio selection
 * - HMAC-SHA256 signed proxy URL rewriting (with FlixCloud manifest/segment support)
 */

import {
  rewriteStreamToSameOriginProxy,
  validateProxyTargetUrl,
} from "@/lib/services/animeSdkProxy";
import {
  ANIMESDK_PROVIDERS,
  isValidAnimeSdkProviderId,
  type AnimeSdkProviderId,
  type SdkSubtitle,
  type SdkStreamItem,
  type SdkStreamData,
  type SdkEpisodeUnit,
  type SdkSearchResult,
  type ResolveAttempt,
  type ResolveResponse,
} from "@/lib/services/animeSdkTypes";
import {
  buildMoviePlaybackMetadata,
  getAuthorizedMovieProviders,
  getProviderCapability,
  isMovieFormat,
  sanitizePlaybackErrorMessage,
  type MoviePlaybackMetadata,
} from "@/lib/services/moviePlayback";

export {
  ANIMESDK_PROVIDERS,
  isValidAnimeSdkProviderId,
  type AnimeSdkProviderId,
  type SdkSubtitle,
  type SdkStreamItem,
  type SdkStreamData,
  type SdkEpisodeUnit,
  type SdkSearchResult,
  type ResolveAttempt,
  type ResolveResponse,
  type MoviePlaybackMetadata,
};

export interface MovieResolverResult {
  provider: string;
  providerName?: string;
  authorized: boolean;
  stream?: SdkStreamData | null;
  error?: string;
}

export type AuthorizedMovieResolverFn = (
  metadata: MoviePlaybackMetadata,
  options: {
    provider: string;
    language: "sub" | "dub";
    signal: AbortSignal;
  }
) => Promise<MovieResolverResult | null>;

export interface ResolveMovieOptions {
  title: string;
  anilistId?: number | string | null;
  tmdbId?: number | string | null;
  titleRomaji?: string | null;
  titleEnglish?: string | null;
  titleNative?: string | null;
  alternativeTitles?: Array<string | null | undefined> | null;
  mediaFormat?: string | null;
  releaseYear?: number | string | null;
  durationMinutes?: number | null;
  provider?: AnimeSdkProviderId | string;
  language?: string;
  /** Optional timeout override (clamped to [250ms, 10000ms]) */
  timeoutMs?: number;
  /** Optional retry count override on transient errors (clamped to [0, 2]) */
  maxRetries?: number;
  /** Optional authorized movie resolver adapter (used by authorized providers & deterministic tests) */
  movieResolver?: AuthorizedMovieResolverFn;
  /** Skip short-TTL result cache (in-flight dedupe still applies) */
  bypassCache?: boolean;
}

const DEFAULT_MOVIE_TIMEOUT_MS = 6_000;
const MAX_MOVIE_TIMEOUT_MS = 10_000;
const MIN_MOVIE_TIMEOUT_MS = 250;
const DEFAULT_MOVIE_MAX_RETRIES = 1;
const MAX_MOVIE_RETRIES_CAP = 2;
const KUHI_EXTRACT_TIMEOUT_MS = 14_000;
const EPISODIC_LEGACY_FALLBACK_BUDGET_MS = 8_500;

const POSITIVE_CACHE_TTL_MS = 60_000;
const NEGATIVE_CACHE_TTL_MS = 6_000;
const MAX_CACHE_ENTRIES = 250;

const inflightResolutions = new Map<string, Promise<ResolveResponse>>();
const resolutionCache = new Map<
  string,
  { expiresAt: number; value: ResolveResponse }
>();

export function resetResolutionCacheForTests(): void {
  inflightResolutions.clear();
  resolutionCache.clear();
}

function getCachedResolution(key: string): ResolveResponse | null {
  const entry = resolutionCache.get(key);
  if (!entry) return null;
  if (Date.now() >= entry.expiresAt) {
    resolutionCache.delete(key);
    return null;
  }
  return entry.value;
}

function shouldCacheEpisodicResolution(value: ResolveResponse): boolean {
  if (value.success) return true;
  if (value.isServerDown) return false;
  // Never poison the cache with transient timeouts or upstream 502 provider errors
  if (
    value.unavailableReason === "timeout" ||
    value.unavailableReason === "provider_error"
  ) {
    return false;
  }
  return true;
}

function combineTimeoutSignal(
  timeoutMs: number,
  parentSignal?: AbortSignal
): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  return parentSignal
    ? AbortSignal.any([parentSignal, timeoutSignal])
    : timeoutSignal;
}

function setCachedResolution(key: string, value: ResolveResponse): void {
  const now = Date.now();
  if (resolutionCache.size >= MAX_CACHE_ENTRIES) {
    for (const [k, v] of resolutionCache.entries()) {
      if (v.expiresAt <= now) resolutionCache.delete(k);
    }
    if (resolutionCache.size >= MAX_CACHE_ENTRIES) {
      const oldest = resolutionCache.keys().next().value;
      if (oldest !== undefined) resolutionCache.delete(oldest);
    }
  }
  const ttl = value.success ? POSITIVE_CACHE_TTL_MS : NEGATIVE_CACHE_TTL_MS;
  resolutionCache.set(key, { expiresAt: now + ttl, value });
}

function buildMovieDedupeKey(
  metadata: MoviePlaybackMetadata,
  provider: string,
  language: string
): string {
  const idPart = metadata.anilistId
    ? `al:${metadata.anilistId}`
    : `t:${metadata.title.toLowerCase()}`;
  const tmdbPart = metadata.tmdbId ? `:tmdb:${metadata.tmdbId}` : "";
  return `movie:${idPart}${tmdbPart}:${provider.toLowerCase()}:${language.toLowerCase()}`;
}

function isAbortOrTimeoutError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const name = err.name.toLowerCase();
  const msg = err.message.toLowerCase();
  return (
    name === "timeouterror" ||
    name === "aborterror" ||
    msg.includes("timeout") ||
    msg.includes("timed out") ||
    msg.includes("aborted")
  );
}

function isRetryableMovieError(err: unknown): boolean {
  if (isAbortOrTimeoutError(err)) return false;
  if (!(err instanceof Error)) return false;
  const msg = err.message.toLowerCase();
  return (
    msg.includes("econnreset") ||
    msg.includes("fetch failed") ||
    msg.includes("http 502") ||
    msg.includes("http 503") ||
    msg.includes("http 504") ||
    msg.includes("transient")
  );
}

async function runWithTimeout<T>(
  fn: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number
): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      fn(controller.signal),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          const timeoutErr = new Error(
            `Movie resolution timed out after ${timeoutMs}ms`
          );
          timeoutErr.name = "TimeoutError";
          controller.abort(timeoutErr);
          reject(timeoutErr);
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

const SDK_BASE_URL = process.env.ANIMESDK_SERVER_URL || "http://localhost:4000";
const ANIVEXA_FALLBACK_URL = process.env.ANIVEXA_SERVER_URL || "http://localhost:4001";
const KUHI_FALLBACK_URL = process.env.KUHI_SERVER_URL || "http://127.0.0.1:8000";

function getSidecarHeaders(): Record<string, string> | undefined {
  const token = (process.env.ANIMESDK_INTERNAL_TOKEN || "").trim();
  return token ? { "x-animesdk-token": token } : undefined;
}

export const ANIVEXA_PROVIDER_IDS: readonly string[] = [
  "anineko",
  "anizone",
  "anikoto",
  "reanime",
  "aniwaves",
  "kaa",
  "animegg",
  "mkissa",
  "anibd",
  "senshi",
  "animeonsen",
  "animedunya",
  "anidbapp",
  "animenosub",
];

export const LEGACY_SDK_PROVIDER_IDS: readonly string[] = [
  "animeparadise",
  "anikoto",
  "megaplay",
  "allmanga",
  "gogoanime",
];

export const AUTO_PROVIDER_ORDER: readonly Exclude<AnimeSdkProviderId, "auto">[] = [
  "anizone",
  "reanime",
  "kaa",
  "aniwaves",
  "anikoto",
  "anineko",
  "animeparadise",
  "megaplay",
  "allmanga",
  "gogoanime",
];

/**
 * Checks whether the unified AnimeSDK/Anivexa server (port 4000) or standalone Anivexa (4001) / Kuhi (8000) is running.
 */
export async function checkSdkHealth(
  fetchImpl: typeof fetch = fetch
): Promise<{
  ok: boolean;
  providers: string[];
  proxy: boolean;
  baseUrl: string;
  latencyRanking?: Array<{ name: string; ema_seconds: number }>;
}> {
  const candidates = [SDK_BASE_URL, ANIVEXA_FALLBACK_URL, KUHI_FALLBACK_URL];
  for (const base of candidates) {
    try {
      const res = await fetchImpl(`${base}/health`, {
        cache: "no-store",
        headers: getSidecarHeaders(),
        signal: AbortSignal.timeout(3000),
      });
      if (!res.ok) continue;
      const data = await res.json();
      const isOk = Boolean(data.ok || data.status === "ok");
      if (!isOk) continue;

      const providers = Array.from(
        new Set([
          ...(Array.isArray(data.providers) ? data.providers : []),
          ...(Array.isArray(data.anivexaProviders) ? data.anivexaProviders : []),
          ...(Array.isArray(data.sdkProviders) ? data.sdkProviders : []),
          ...(base === KUHI_FALLBACK_URL ? ANIVEXA_PROVIDER_IDS : []),
        ])
      );

      return {
        ok: true,
        providers,
        proxy: true,
        baseUrl: base,
        latencyRanking: Array.isArray(data.latencyRanking) ? data.latencyRanking : undefined,
      };
    } catch {
      // Try next candidate
    }
  }

  return { ok: false, providers: [], proxy: false, baseUrl: SDK_BASE_URL };
}

/**
 * Converts a normalized Anivexa/Kuhi stream payload into Nayozu's `SdkStreamData`.
 */
function toSdkStreamData(
  payload: {
    streams?: Array<{
      url?: string;
      sourceUrl?: string;
      type?: string;
      isHLS?: boolean;
      quality?: string;
      server?: string;
      headers?: Record<string, string>;
      referer?: string;
      playlistKey?: string | null;
      playlist_key?: string | null;
      key?: string | null;
      subtitles?: Array<{
        url?: string;
        file?: string;
        label?: string;
        language?: string;
        srclang?: string;
        lang?: string;
        format?: string;
        default?: boolean;
        forced?: boolean;
      }>;
    }>;
    sources?: Array<{
      name?: string;
      url?: string;
      extractedUrl?: string;
      extractedType?: string;
      type?: string;
      headers?: Record<string, string>;
    }>;
    stream_url?: string;
    subtitles?: Array<{
      url?: string;
      file?: string;
      label?: string;
      language?: string;
      srclang?: string;
      lang?: string;
      format?: string;
      default?: boolean;
      forced?: boolean;
    }>;
  },
  language = "sub"
): SdkStreamData {
  const rawSubs = Array.isArray(payload.subtitles) ? [...payload.subtitles] : [];
  const items: SdkStreamItem[] = [];

  const isUnsupportedStreamFormat = (url: string, rawType?: string): boolean => {
    const cleanPath = url.split("?")[0].toLowerCase();
    const typeLower = String(rawType || "").toLowerCase();
    return (
      typeLower === "embed" ||
      typeLower === "dash" ||
      cleanPath.endsWith(".mpd")
    );
  };

  if (Array.isArray(payload.streams)) {
    for (const s of payload.streams) {
      const sourceUrl = s.sourceUrl || s.url;
      if (!sourceUrl || !validateProxyTargetUrl(sourceUrl).ok) continue;
      if (isUnsupportedStreamFormat(sourceUrl, s.type)) continue;

      if (Array.isArray(s.subtitles)) {
        rawSubs.push(...s.subtitles);
      }

      const headers: Record<string, string> = {
        ...(s.headers || {}),
        ...(s.referer ? { Referer: s.referer } : {}),
      };

      const isHLS =
        typeof s.isHLS === "boolean"
          ? s.isHLS
          : String(s.type || "").toLowerCase() === "hls" || sourceUrl.includes(".m3u8");

      items.push({
        sourceUrl,
        isHLS,
        quality: s.quality || s.server || "auto",
        language,
        headers,
        playlistKey: s.playlistKey || s.playlist_key || s.key || null,
      });
    }
  }

  if (Array.isArray(payload.sources)) {
    for (const src of payload.sources) {
      const sourceUrl = src.extractedUrl || (src.type === "player" ? src.url : undefined);
      if (!sourceUrl || !validateProxyTargetUrl(sourceUrl).ok) continue;
      if (isUnsupportedStreamFormat(sourceUrl, src.extractedType || src.type)) continue;
      const isHLS =
        src.extractedType === "hls" || sourceUrl.includes(".m3u8");
      items.push({
        sourceUrl,
        isHLS,
        quality: src.name || "auto",
        language,
        headers: src.headers || {},
      });
    }
  }

  if (
    items.length === 0 &&
    typeof payload.stream_url === "string" &&
    validateProxyTargetUrl(payload.stream_url).ok &&
    !isUnsupportedStreamFormat(payload.stream_url)
  ) {
    items.push({
      sourceUrl: payload.stream_url,
      isHLS: payload.stream_url.includes(".m3u8"),
      quality: "auto",
      language,
    });
  }

  const UNSUPPORTED_SUB_FORMATS = new Set(["sup", "pgs", "idx", "sub", "vobsub"]);
  const seenSubs = new Set<string>();
  const normalizedSubs: SdkSubtitle[] = [];
  for (const sub of rawSubs) {
    const subUrl = sub?.url || sub?.file;
    if (!subUrl || seenSubs.has(subUrl) || !validateProxyTargetUrl(subUrl).ok) continue;
    const cleanPath = subUrl.split("?")[0].split("#")[0].toLowerCase();
    const explicitFormat = String(sub.format || "").trim().toLowerCase();
    if (
      UNSUPPORTED_SUB_FORMATS.has(explicitFormat) ||
      /\.(sup|pgs|idx|sub)$/i.test(cleanPath)
    ) {
      continue;
    }
    seenSubs.add(subUrl);
    const inferredFormat =
      explicitFormat === "vtt" || explicitFormat === "srt" || explicitFormat === "ass" || explicitFormat === "ssa"
        ? explicitFormat === "ssa"
          ? "ass"
          : explicitFormat
        : cleanPath.endsWith(".srt")
          ? "srt"
          : cleanPath.endsWith(".ass") || cleanPath.endsWith(".ssa")
            ? "ass"
            : "vtt";
    const rawLabel =
      sub.label && sub.label.trim().toLowerCase() !== "subtitle"
        ? sub.label
        : sub.language || sub.lang || sub.srclang || "English";
    normalizedSubs.push({
      url: subUrl,
      label: String(rawLabel).slice(0, 80),
      language: String(sub.language || sub.srclang || sub.lang || "en").slice(0, 48),
      format: inferredFormat,
      default: Boolean(sub.default),
      ...(sub.forced ? { forced: true } : {}),
    });
  }

  if (normalizedSubs.length > 0 && items.length > 0) {
    items[0].subtitles = normalizedSubs;
  }

  return {
    type: "video",
    streams: items,
  };
}

/**
 * Searches a provider for an anime title.
 */
export async function searchSdkProvider(
  provider: string,
  query: string,
  fetchImpl: typeof fetch = fetch,
  signal?: AbortSignal
): Promise<SdkSearchResult[]> {
  if (ANIVEXA_PROVIDER_IDS.includes(provider) && !LEGACY_SDK_PROVIDER_IDS.includes(provider)) {
    // Use Kuhi/Anivexa extract endpoint to resolve AniList ID and title
    const res = await fetchImpl(
      `${SDK_BASE_URL}/extract/${encodeURIComponent(query)}`,
      {
        cache: "no-store",
        headers: getSidecarHeaders(),
        signal: combineTimeoutSignal(9000, signal),
      }
    );
    if (!res.ok) return [];
    const data = await res.json();
    if (!data?.anilist_id) return [];
    return [
      {
        id: String(data.anilist_id),
        title: data.title || query,
        providerId: provider,
      },
    ];
  }

  const url = `${SDK_BASE_URL}/search?provider=${encodeURIComponent(
    provider
  )}&q=${encodeURIComponent(query)}`;
  const res = await fetchImpl(url, {
    cache: "no-store",
    headers: getSidecarHeaders(),
    signal: combineTimeoutSignal(5000, signal),
  });
  if (!res.ok) {
    throw new Error(`Provider search failed (HTTP ${res.status})`);
  }
  return res.json();
}

/**
 * Fetches episode units for a specific media item.
 */
export async function fetchSdkEpisodes(
  provider: string,
  mediaId: string,
  fetchImpl: typeof fetch = fetch,
  signal?: AbortSignal
): Promise<SdkEpisodeUnit[]> {
  if (/^\d+$/.test(mediaId) && ANIVEXA_PROVIDER_IDS.includes(provider)) {
    const res = await fetchImpl(
      `${SDK_BASE_URL}/episodes/${encodeURIComponent(provider)}/${encodeURIComponent(mediaId)}?map=false`,
      {
        cache: "no-store",
        headers: getSidecarHeaders(),
        signal: combineTimeoutSignal(9500, signal),
      }
    );
    if (res.ok) {
      const data = await res.json();
      const block = data?.[provider];
      const subEps = Array.isArray(block?.episodes?.sub) ? block.episodes.sub : [];
      const dubEps = Array.isArray(block?.episodes?.dub) ? block.episodes.dub : [];
      const dubSet = new Set(dubEps.map((e: { number?: number }) => Number(e.number)));

      if (subEps.length > 0 || dubEps.length > 0) {
        const baseList = subEps.length >= dubEps.length ? subEps : dubEps;
        return baseList.map((ep: { id?: string; number?: number; title?: string }) => {
          const num = Number(ep.number) || 1;
          return {
            id: ep.id || `watch/${provider}/${mediaId}/sub/${provider}-${num}`,
            title: ep.title || `Episode ${num}`,
            number: num,
            availableLanguages: dubSet.has(num) ? ["sub", "dub"] : ["sub"],
          };
        });
      }
    }
  }

  const url = `${SDK_BASE_URL}/content?provider=${encodeURIComponent(
    provider
  )}&mediaId=${encodeURIComponent(mediaId)}`;
  const res = await fetchImpl(url, {
    cache: "no-store",
    headers: getSidecarHeaders(),
    signal: combineTimeoutSignal(5500, signal),
  });
  if (!res.ok) {
    throw new Error(`Episode list fetch failed (HTTP ${res.status})`);
  }
  return res.json();
}

/**
 * Resolves video stream for a specific episode unit.
 * Supports both Anivexa watch paths (`watch/:provider/:anilistId/:audio/:provider-:ep`)
 * and legacy AnimeSDK unitIds.
 */
export async function resolveSdkStream(
  provider: string,
  unitId: string,
  language = "sub",
  fetchImpl: typeof fetch = fetch,
  signal?: AbortSignal
): Promise<SdkStreamData> {
  // Check if unitId is already an Anivexa watch path (prevents doubled /watch/.../watch/... bug)
  const cleanUnit = unitId.replace(/^\/+/, "");
  const watchMatch = cleanUnit.match(
    /^watch\/([a-z0-9_-]+)\/(\d+)\/(sub|dub)\/\1-(\d+)$/i
  );

  if (watchMatch && ANIVEXA_PROVIDER_IDS.includes(watchMatch[1].toLowerCase())) {
    const [, rawWatchProvider, anilistId, , epNum] = watchMatch;
    const watchProvider = rawWatchProvider.toLowerCase();
    const targetAudio = language === "dub" ? "dub" : "sub";
    const watchPath = `/watch/${watchProvider}/${anilistId}/${targetAudio}/${watchProvider}-${epNum}`;
    const res = await fetchImpl(`${SDK_BASE_URL}${watchPath}`, {
      cache: "no-store",
      headers: getSidecarHeaders(),
      signal: combineTimeoutSignal(9000, signal),
    });

    if (res.ok) {
      const data = await res.json();
      const sdkStream = toSdkStreamData(data, targetAudio);
      if (sdkStream.streams.length > 0) {
        return sdkStream;
      }
    }

    // If the specific provider failed on episode switch, race all providers for this AniList ID + episode!
    const raceRes = await fetchImpl(
      `${SDK_BASE_URL}/race/${anilistId}/${targetAudio}/${epNum}?provider=${encodeURIComponent(
        watchProvider
      )}`,
      {
        cache: "no-store",
        headers: getSidecarHeaders(),
        signal: combineTimeoutSignal(10000, signal),
      }
    );
    if (raceRes.ok) {
      const raceData = await raceRes.json();
      const sdkStream = toSdkStreamData(raceData, targetAudio);
      if (sdkStream.streams.length > 0) {
        return sdkStream;
      }
    }

    throw new Error(`No playable stream returned for ${watchPath}`);
  }

  const url = `${SDK_BASE_URL}/stream?provider=${encodeURIComponent(
    provider
  )}&unitId=${encodeURIComponent(unitId)}&language=${encodeURIComponent(language)}`;
  const res = await fetchImpl(url, {
    cache: "no-store",
    headers: getSidecarHeaders(),
    signal: combineTimeoutSignal(6000, signal),
  });
  if (!res.ok) {
    throw new Error(`Stream resolution failed (HTTP ${res.status})`);
  }
  return res.json();
}

type KuhiResolutionOutcome =
  | { status: "ok"; response: ResolveResponse }
  | { status: "timeout"; error: string }
  | { status: "no_results"; error: string }
  | { status: "error"; error: string };

/**
 * Resolves via the unified Kuhi Race + Anivexa engine using an AniList ID or title query.
 */
async function tryKuhiAnivexaResolution(options: {
  baseUrl: string;
  query: string;
  provider: string;
  episodeNumber: number;
  language: string;
  fetchImpl?: typeof fetch;
}): Promise<KuhiResolutionOutcome> {
  const {
    baseUrl,
    query,
    provider,
    episodeNumber,
    language,
    fetchImpl = fetch,
  } = options;
  const audio = language === "dub" ? "dub" : "sub";

  try {
    const extractUrl = new URL(`${baseUrl}/extract/${encodeURIComponent(query)}`);
    extractUrl.searchParams.set("ep", String(episodeNumber));
    extractUrl.searchParams.set("audio", audio);
    if (audio === "dub") extractUrl.searchParams.set("dub", "true");
    if (provider && provider !== "auto") {
      extractUrl.searchParams.set("provider", provider);
    }

    const res = await fetchImpl(extractUrl.toString(), {
      cache: "no-store",
      headers: getSidecarHeaders(),
      signal: AbortSignal.timeout(KUHI_EXTRACT_TIMEOUT_MS),
    });

    if (!res.ok) {
      if (res.status === 404) {
        return { status: "no_results", error: "No matching stream found" };
      }
      if (res.status === 504 || res.status === 408) {
        return { status: "timeout", error: `Provider race timed out (HTTP ${res.status})` };
      }
      return { status: "error", error: `Streaming sidecar returned HTTP ${res.status}` };
    }
    const data = await res.json();

    const anilistId = Number(data.anilist_id);
    let winningProvider = String(data.provider || (provider !== "auto" ? provider : "anizone"));
    let sdkStream = toSdkStreamData(data, audio);

    // If the sidecar's race winner returned only unsupported formats (e.g., embed-only or DASH .mpd),
    // automatically recover in auto mode by probing verified direct-HLS Anivexa providers.
    if (
      (!sdkStream.streams || sdkStream.streams.length === 0) &&
      provider === "auto" &&
      Number.isFinite(anilistId) &&
      anilistId > 0
    ) {
      const fallbackProviders =
        audio === "dub" ? ["reanime", "kaa"] : ["anizone", "reanime", "kaa"];
      for (const fallbackProv of fallbackProviders) {
        if (fallbackProv === winningProvider) continue;
        try {
          const watchRes = await fetchImpl(
            `${baseUrl}/watch/${fallbackProv}/${anilistId}/${audio}/${fallbackProv}-${episodeNumber}`,
            {
              cache: "no-store",
              headers: getSidecarHeaders(),
              signal: AbortSignal.timeout(6500),
            }
          );
          if (!watchRes.ok) continue;
          const watchData = await watchRes.json();
          const candidateStream = toSdkStreamData(watchData, audio);
          if (candidateStream.streams.length > 0) {
            sdkStream = candidateStream;
            winningProvider = fallbackProv;
            break;
          }
        } catch {
          // Try next direct-HLS provider
        }
      }
    }

    if (!sdkStream.streams || sdkStream.streams.length === 0) {
      return { status: "no_results", error: "Race returned no playable HLS/MP4 streams" };
    }

    const proxiedStream = rewriteStreamToSameOriginProxy(sdkStream, "/api/anime-sdk/proxy");
    if (!proxiedStream.streams.length) {
      return { status: "error", error: "Stream failed proxy URL validation" };
    }

    // Build episode list from merged episodes
    const rawSubEps = Array.isArray(data?.episodes?.sub) ? data.episodes.sub : [];
    const rawDubEps = Array.isArray(data?.episodes?.dub) ? data.episodes.dub : [];
    const dubNums = new Set(rawDubEps.map((e: { number?: number }) => Number(e.number)));
    const sourceList = audio === "dub" && rawDubEps.length > 0 ? rawDubEps : rawSubEps;

    const cleanProvider = winningProvider.replace(/^miruro:/, "");
    const episodes: SdkEpisodeUnit[] =
      sourceList.length > 0
        ? sourceList.map((ep: { id?: string; number?: number; title?: string }) => {
            const num = Number(ep.number) || 1;
            return {
              id: `watch/${cleanProvider}/${anilistId}/${audio}/${cleanProvider}-${num}`,
              title: ep.title || `Episode ${num}`,
              number: num,
              availableLanguages: dubNums.has(num) ? ["sub", "dub"] : ["sub"],
            };
          })
        : [
            {
              id: `watch/${cleanProvider}/${anilistId}/${audio}/${cleanProvider}-${episodeNumber}`,
              title: `Episode ${episodeNumber}`,
              number: episodeNumber,
              availableLanguages: ["sub", "dub"],
            },
          ];

    const activeEpisode =
      episodes.find((ep) => ep.number === episodeNumber) || episodes[0];

    const meta = ANIMESDK_PROVIDERS.find((p) => p.id === cleanProvider);

    return {
      status: "ok",
      response: {
        success: true,
        language: audio,
        provider: winningProvider,
        providerName: meta ? meta.label : `Anivexa — ${winningProvider}`,
        mediaTitle: data.title || query,
        mediaId: String(anilistId),
        anilistId,
        episodes,
        activeEpisode,
        stream: proxiedStream,
        attempts: [{ provider: winningProvider, status: "success" }],
      },
    };
  } catch (err) {
    if (isAbortOrTimeoutError(err)) {
      return { status: "timeout", error: "Streaming provider race timed out" };
    }
    return { status: "error", error: "Streaming sidecar request failed" };
  }
}

type ProviderResult =
  | { ok: true; response: ResolveResponse }
  | { ok: false; attempt: ResolveAttempt };

/**
 * Tries one legacy AnimeSDK provider end to end: search -> episodes -> stream.
 */
async function tryLegacySdkProvider(
  provId: string,
  cleanTitle: string,
  episodeNumber: number,
  language: string,
  fetchImpl: typeof fetch = fetch,
  signal?: AbortSignal
): Promise<ProviderResult> {
  try {
    const results = await searchSdkProvider(provId, cleanTitle, fetchImpl, signal);
    if (!results || results.length === 0) {
      return { ok: false, attempt: { provider: provId, status: "search_empty" } };
    }

    const match = results[0];
    const episodes = await fetchSdkEpisodes(provId, match.id, fetchImpl, signal);
    if (!episodes || episodes.length === 0) {
      return { ok: false, attempt: { provider: provId, status: "no_episodes" } };
    }

    const candidates = episodes.filter((ep) => ep.number === episodeNumber);
    if (candidates.length === 0) candidates.push(episodes[0]);

    let lastError = "Empty stream array";
    let sawTimeout = false;
    for (const unit of candidates) {
      if (signal?.aborted) {
        return {
          ok: false,
          attempt: { provider: provId, status: "timeout", error: "Fallback budget exceeded" },
        };
      }
      try {
        const rawStream = await resolveSdkStream(
          provId,
          unit.id,
          language,
          fetchImpl,
          signal
        );
        if (
          !rawStream.streams ||
          rawStream.streams.length === 0 ||
          !rawStream.streams[0].sourceUrl
        ) {
          lastError = "Empty stream array";
          continue;
        }

        const stream = rewriteStreamToSameOriginProxy(rawStream, "/api/anime-sdk/proxy");
        if (!stream.streams.length) {
          lastError = "No valid playable streams";
          continue;
        }
        const meta = ANIMESDK_PROVIDERS.find((p) => p.id === provId);
        return {
          ok: true,
          response: {
            success: true,
            provider: provId,
            providerName: meta ? meta.label : provId,
            mediaTitle: match.title,
            mediaId: match.id,
            episodes,
            activeEpisode: unit,
            stream,
          },
        };
      } catch (err) {
        if (isAbortOrTimeoutError(err)) {
          sawTimeout = true;
          lastError = "Stream resolution timed out";
        } else {
          lastError = "Stream resolution failed";
        }
      }
    }

    return {
      ok: false,
      attempt: {
        provider: provId,
        status: sawTimeout ? "timeout" : "stream_failed",
        error: lastError,
      },
    };
  } catch (err) {
    const timedOut = isAbortOrTimeoutError(err) || Boolean(signal?.aborted);
    return {
      ok: false,
      attempt: {
        provider: provId,
        status: timedOut ? "timeout" : "error",
        error: timedOut ? "Provider lookup timed out" : "Provider lookup failed",
      },
    };
  }
}

/**
 * Races multiple legacy AnimeSDK providers concurrently under a strict shared deadline
 * so one slow/dead legacy provider never stalls the remaining providers.
 */
async function raceLegacySdkProviders(options: {
  providers: string[];
  cleanTitle: string;
  episodeNumber: number;
  language: string;
  budgetMs: number;
  fetchImpl: typeof fetch;
}): Promise<{ winner: ResolveResponse | null; attempts: ResolveAttempt[] }> {
  const { providers, cleanTitle, episodeNumber, language, budgetMs, fetchImpl } = options;
  if (providers.length === 0) {
    return { winner: null, attempts: [] };
  }

  const controller = new AbortController();
  const attempts: ResolveAttempt[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;

  return new Promise((resolve) => {
    let settled = false;
    let remaining = providers.length;

    const finish = (winner: ResolveResponse | null) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      controller.abort();
      resolve({ winner, attempts });
    };

    timer = setTimeout(() => {
      attempts.push({
        provider: "legacy-fallback",
        status: "timeout",
        error: "Fallback budget exceeded",
      });
      finish(null);
    }, budgetMs);

    for (const provId of providers) {
      void tryLegacySdkProvider(
        provId,
        cleanTitle,
        episodeNumber,
        language,
        fetchImpl,
        controller.signal
      )
        .then((result) => {
          remaining -= 1;
          if (settled) return;
          if (result.ok) {
            attempts.push({ provider: provId, status: "success" });
            finish(result.response);
            return;
          }
          attempts.push(result.attempt);
          if (remaining <= 0) {
            finish(null);
          }
        })
        .catch(() => {
          remaining -= 1;
          if (!settled) {
            attempts.push({
              provider: provId,
              status: "error",
              error: "Provider lookup failed",
            });
            if (remaining <= 0) {
              finish(null);
            }
          }
        });
    }
  });
}

/**
 * Dedicated movie playback resolution path — strictly separated from episodic
 * anime resolution.
 *
 * - Never converts movies into episode 1 of a series.
 * - Passes complete movie metadata (AniList ID, TMDB ID, Romaji/English/Japanese/alt titles, format="MOVIE").
 * - Deduplicates concurrent and recent repeated requests for the same movie.
 * - Enforces sensible timeouts and bounded retries.
 * - Never claims a movie is playable unless an authorized, valid playable stream is confirmed.
 * - Never leaks internal provider stack traces.
 */
export async function resolveMovieStream(
  options: ResolveMovieOptions
): Promise<ResolveResponse> {
  const provider = String(options.provider || "auto").trim().toLowerCase();
  const language: "sub" | "dub" =
    String(options.language || "sub").trim().toLowerCase() === "dub"
      ? "dub"
      : "sub";

  const metadata = buildMoviePlaybackMetadata({
    anilistId: options.anilistId,
    tmdbId: options.tmdbId,
    title: options.title,
    titleRomaji: options.titleRomaji,
    titleEnglish: options.titleEnglish,
    titleNative: options.titleNative,
    alternativeTitles: options.alternativeTitles,
    releaseYear: options.releaseYear,
    durationMinutes: options.durationMinutes,
  });

  const dedupeKey = buildMovieDedupeKey(metadata, provider, language);

  if (!options.bypassCache) {
    const cached = getCachedResolution(dedupeKey);
    if (cached) return cached;
  }

  const inflight = inflightResolutions.get(dedupeKey);
  if (inflight) {
    return inflight;
  }

  const timeoutMs = Math.min(
    Math.max(
      typeof options.timeoutMs === "number" && Number.isFinite(options.timeoutMs)
        ? Math.floor(options.timeoutMs)
        : DEFAULT_MOVIE_TIMEOUT_MS,
      MIN_MOVIE_TIMEOUT_MS
    ),
    MAX_MOVIE_TIMEOUT_MS
  );

  const maxRetries = Math.min(
    Math.max(
      typeof options.maxRetries === "number" && Number.isFinite(options.maxRetries)
        ? Math.floor(options.maxRetries)
        : DEFAULT_MOVIE_MAX_RETRIES,
      0
    ),
    MAX_MOVIE_RETRIES_CAP
  );

  const task = (async (): Promise<ResolveResponse> => {
    // Reject specific providers that do not legitimately support movies
    if (provider !== "auto") {
      const capability = getProviderCapability(provider);
      if (capability && (!capability.supportsMovies || !capability.authorized) && !options.movieResolver) {
        return {
          success: false,
          isMovie: true,
          mediaFormat: "MOVIE",
          provider,
          mediaTitle: metadata.title,
          anilistId: metadata.anilistId ?? undefined,
          tmdbId: metadata.tmdbId,
          unavailableReason: "no_authorized_movie_provider",
          error: `Movie playback is currently unavailable via '${capability.name}'. This provider does not support authorized movie playback.`,
          attempts: [
            {
              provider,
              status: "unsupported_format",
              error: "Provider does not support authorized movie playback",
            },
          ],
        };
      }
    }

    // Without an authorized movie resolver adapter, none of the episodic
    // AnimeSDK/Anivexa scrapers have legitimate movie APIs. Fail fast & honestly
    // instead of converting the movie into episode 1 and burning timeouts.
    if (!options.movieResolver) {
      const authorizedProviders = getAuthorizedMovieProviders();
      return {
        success: false,
        isMovie: true,
        mediaFormat: "MOVIE",
        provider: provider === "auto" ? undefined : provider,
        mediaTitle: metadata.title,
        anilistId: metadata.anilistId ?? undefined,
        tmdbId: metadata.tmdbId,
        unavailableReason: "no_authorized_movie_provider",
        error:
          authorizedProviders.length > 0
            ? "Movie playback is currently unavailable for this title. No authorized movie stream is configured."
            : "Movie playback is currently unavailable. No authorized movie provider is configured.",
        attempts: [
          {
            provider: provider === "auto" ? "movie-resolver" : provider,
            status: "unsupported_format",
            error:
              "Configured third-party streaming providers only support episodic anime and lack authorized movie support.",
          },
        ],
      };
    }

    const attempts: ResolveAttempt[] = [];
    for (let attemptIdx = 0; attemptIdx <= maxRetries; attemptIdx++) {
      try {
        const resolved = await runWithTimeout(
          (signal) =>
            options.movieResolver!(metadata, {
              provider,
              language,
              signal,
            }),
          timeoutMs
        );

        if (!resolved || !resolved.authorized) {
          attempts.push({
            provider: resolved?.provider || (provider === "auto" ? "movie-resolver" : provider),
            status: resolved && !resolved.authorized ? "unsupported_format" : "search_empty",
            error:
              resolved && !resolved.authorized
                ? "Provider is not an authorized movie source"
                : "No playable movie source returned",
          });
          return {
            success: false,
            isMovie: true,
            mediaFormat: "MOVIE",
            mediaTitle: metadata.title,
            anilistId: metadata.anilistId ?? undefined,
            tmdbId: metadata.tmdbId,
            unavailableReason:
              resolved && !resolved.authorized
                ? "no_authorized_movie_provider"
                : "no_results",
            error: sanitizePlaybackErrorMessage(resolved?.error, {
              isMovie: true,
              fallback:
                resolved && !resolved.authorized
                  ? "Movie playback is currently unavailable. No authorized movie source was confirmed."
                  : "Playback is currently unavailable for this movie. No playable source was found.",
            }),
            attempts,
          };
        }

        const rawStreams = resolved.stream?.streams ?? [];
        const validRawStreams = rawStreams.filter(
          (item) =>
            Boolean(item?.sourceUrl) &&
            validateProxyTargetUrl(item.sourceUrl).ok
        );

        if (validRawStreams.length === 0) {
          attempts.push({
            provider: resolved.provider,
            status: "stream_failed",
            error: "No valid playable movie stream URLs returned",
          });
          return {
            success: false,
            isMovie: true,
            mediaFormat: "MOVIE",
            provider: resolved.provider,
            mediaTitle: metadata.title,
            anilistId: metadata.anilistId ?? undefined,
            tmdbId: metadata.tmdbId,
            unavailableReason: "no_results",
            error:
              "Playback is currently unavailable for this movie. No valid playable source could be confirmed.",
            attempts,
          };
        }

        const proxiedStream = rewriteStreamToSameOriginProxy(
          { type: "video", streams: validRawStreams },
          "/api/anime-sdk/proxy"
        );

        if (!proxiedStream.streams.length) {
          attempts.push({
            provider: resolved.provider,
            status: "stream_failed",
            error: "Returned movie stream failed URL validation",
          });
          return {
            success: false,
            isMovie: true,
            mediaFormat: "MOVIE",
            provider: resolved.provider,
            mediaTitle: metadata.title,
            anilistId: metadata.anilistId ?? undefined,
            tmdbId: metadata.tmdbId,
            unavailableReason: "provider_error",
            error:
              "Playback is currently unavailable for this movie. The returned source could not be verified.",
            attempts,
          };
        }

        attempts.push({ provider: resolved.provider, status: "success" });
        return {
          success: true,
          isMovie: true,
          mediaFormat: "MOVIE",
          provider: resolved.provider,
          providerName: resolved.providerName || resolved.provider,
          mediaTitle: metadata.title,
          mediaId: metadata.anilistId ? String(metadata.anilistId) : metadata.title,
          anilistId: metadata.anilistId ?? undefined,
          tmdbId: metadata.tmdbId,
          stream: proxiedStream,
          attempts,
        };
      } catch (err) {
        const timedOut = isAbortOrTimeoutError(err);
        const safeErr = sanitizePlaybackErrorMessage(err, { isMovie: true });
        attempts.push({
          provider: provider === "auto" ? "movie-resolver" : provider,
          status: timedOut ? "timeout" : "error",
          error: safeErr,
        });

        if (timedOut || !isRetryableMovieError(err) || attemptIdx >= maxRetries) {
          return {
            success: false,
            isMovie: true,
            mediaFormat: "MOVIE",
            mediaTitle: metadata.title,
            anilistId: metadata.anilistId ?? undefined,
            tmdbId: metadata.tmdbId,
            unavailableReason: timedOut ? "timeout" : "provider_error",
            error: safeErr,
            attempts,
          };
        }
      }
    }

    return {
      success: false,
      isMovie: true,
      mediaFormat: "MOVIE",
      mediaTitle: metadata.title,
      anilistId: metadata.anilistId ?? undefined,
      tmdbId: metadata.tmdbId,
      unavailableReason: "no_results",
      error:
        "Playback is currently unavailable for this movie. No authorized playable source was found.",
      attempts,
    };
  })().then((result) => {
    setCachedResolution(dedupeKey, result);
    return result;
  });

  inflightResolutions.set(dedupeKey, task);
  try {
    return await task;
  } finally {
    inflightResolutions.delete(dedupeKey);
  }
}

/**
 * Resolves an episodic anime by AniList ID or title and episode number using:
 * 1. Kuhi concurrent provider race across Anivexa's 14 providers (+ Miruro fallback)
 * 2. Legacy AnimeSDK provider fallback chain (bounded total budget)
 *
 * If `mediaFormat === "MOVIE"` is supplied, strictly routes to `resolveMovieStream`
 * so feature-length movies are never coerced into episodic Episode 1 lookups.
 */
export async function resolveAnimeStream(options: {
  title: string;
  anilistId?: number | string | null;
  tmdbId?: number | string | null;
  titleRomaji?: string | null;
  titleEnglish?: string | null;
  titleNative?: string | null;
  alternativeTitles?: Array<string | null | undefined> | null;
  mediaFormat?: string | null;
  releaseYear?: number | string | null;
  provider?: AnimeSdkProviderId | string;
  episodeNumber?: number;
  language?: string;
  bypassCache?: boolean;
  movieResolver?: AuthorizedMovieResolverFn;
  fetchImpl?: typeof fetch;
}): Promise<ResolveResponse> {
  if (isMovieFormat(options.mediaFormat)) {
    return resolveMovieStream({
      title: options.title,
      anilistId: options.anilistId,
      tmdbId: options.tmdbId,
      titleRomaji: options.titleRomaji,
      titleEnglish: options.titleEnglish,
      titleNative: options.titleNative,
      alternativeTitles: options.alternativeTitles,
      mediaFormat: options.mediaFormat,
      releaseYear: options.releaseYear,
      provider: options.provider,
      language: options.language,
      bypassCache: options.bypassCache,
      movieResolver: options.movieResolver,
    });
  }

  const {
    title,
    anilistId,
    provider = "auto",
    episodeNumber = 1,
    language = "sub",
    bypassCache = false,
    fetchImpl = fetch,
  } = options;

  const normalizedLanguage: "sub" | "dub" =
    String(language || "sub").trim().toLowerCase() === "dub" ? "dub" : "sub";
  const cleanTitle = title.replace(/\s*\(TV\)/i, "").trim();
  const numericAnilistId =
    anilistId && /^\d+$/.test(String(anilistId).trim())
      ? String(anilistId).trim()
      : /^\d+$/.test(cleanTitle)
      ? cleanTitle
      : null;

  const queryKey = numericAnilistId || cleanTitle;
  const dedupeKey = `episode:${queryKey.toLowerCase()}:${provider.toLowerCase()}:${episodeNumber}:${normalizedLanguage}`;
  const inflightKey = bypassCache ? `${dedupeKey}:bypass` : dedupeKey;

  if (!bypassCache) {
    const cached = getCachedResolution(dedupeKey);
    if (cached) return cached;
  }

  const existingInflight = inflightResolutions.get(inflightKey);
  if (existingInflight) {
    return existingInflight;
  }

  const task = (async (): Promise<ResolveResponse> => {
    const health = await checkSdkHealth(fetchImpl);
    if (!health.ok) {
      return {
        success: false,
        isServerDown: true,
        language: normalizedLanguage,
        unavailableReason: "server_down",
        error:
          process.env.NODE_ENV === "production"
            ? "Streaming service is currently unavailable."
            : "Streaming server is not running locally. Start it with 'npm run sdk:server'.",
      };
    }

    let kuhiOutcome: KuhiResolutionOutcome | null = null;

    // 1. Try Kuhi/Anivexa concurrent engine first when provider is "auto" or an Anivexa provider
    if (provider === "auto" || ANIVEXA_PROVIDER_IDS.includes(provider)) {
      kuhiOutcome = await tryKuhiAnivexaResolution({
        baseUrl: health.baseUrl,
        query: queryKey,
        provider,
        episodeNumber,
        language: normalizedLanguage,
        fetchImpl,
      });

      if (kuhiOutcome.status === "ok") {
        return {
          ...kuhiOutcome.response,
          language: normalizedLanguage,
          isMovie: false,
          mediaFormat: options.mediaFormat ?? null,
        };
      }

      // If user requested an Anivexa-only provider (not in legacy SDK), report honest reason directly
      if (provider !== "auto" && !LEGACY_SDK_PROVIDER_IDS.includes(provider)) {
        const isTimeout = kuhiOutcome.status === "timeout";
        const isError = kuhiOutcome.status === "error";
        return {
          success: false,
          isMovie: false,
          mediaFormat: options.mediaFormat ?? null,
          language: normalizedLanguage,
          provider,
          unavailableReason: isTimeout
            ? "timeout"
            : isError
            ? "provider_error"
            : normalizedLanguage === "dub"
            ? "dub_unavailable"
            : "no_results",
          error: isTimeout
            ? `Provider '${provider}' timed out while resolving episode ${episodeNumber}. Please retry or switch providers.`
            : normalizedLanguage === "dub"
            ? `English Dub is not available from provider '${provider}' for episode ${episodeNumber}.`
            : `Provider '${provider}' did not return a playable SUB stream for episode ${episodeNumber}.`,
          attempts: [
            {
              provider,
              status: isTimeout ? "timeout" : isError ? "error" : "stream_failed",
              error: kuhiOutcome.error,
            },
          ],
        };
      }
    }

    // 2. Specific legacy AnimeSDK provider requested
    if (provider !== "auto") {
      const result = await tryLegacySdkProvider(
        provider,
        cleanTitle,
        episodeNumber,
        normalizedLanguage,
        fetchImpl
      );
      if (result.ok) {
        return {
          ...result.response,
          language: normalizedLanguage,
          isMovie: false,
          mediaFormat: options.mediaFormat ?? null,
          attempts: [{ provider, status: "success" }],
        };
      }
      const { status, error } = result.attempt;
      const isTimeout = status === "timeout";
      return {
        success: false,
        isMovie: false,
        mediaFormat: options.mediaFormat ?? null,
        language: normalizedLanguage,
        provider,
        unavailableReason: isTimeout
          ? "timeout"
          : normalizedLanguage === "dub"
          ? "dub_unavailable"
          : "provider_error",
        error: isTimeout
          ? `Provider '${provider}' timed out while resolving episode ${episodeNumber}. Please retry or switch providers.`
          : normalizedLanguage === "dub"
          ? `English Dub is not available from provider '${provider}' for episode ${episodeNumber}.`
          : sanitizePlaybackErrorMessage(
              `Provider '${provider}' failed (${status})${error ? `: ${error}` : ""}`,
              { isMovie: false }
            ),
        attempts: [result.attempt],
      };
    }

    // 3. Auto fallback across legacy AnimeSDK providers (concurrent bounded race — no single slow provider blocks others)
    const kuhiAttempt: ResolveAttempt =
      kuhiOutcome?.status === "timeout"
        ? { provider: "anivexa-race", status: "timeout", error: kuhiOutcome.error }
        : kuhiOutcome?.status === "error"
        ? { provider: "anivexa-race", status: "error", error: kuhiOutcome.error }
        : {
            provider: "anivexa-race",
            status: "stream_failed",
            error: kuhiOutcome?.error || "Race returned no streams",
          };

    const eligibleLegacyProviders = LEGACY_SDK_PROVIDER_IDS.filter(
      (provId) => health.providers.length === 0 || health.providers.includes(provId)
    );

    const legacyRace = await raceLegacySdkProviders({
      providers: eligibleLegacyProviders,
      cleanTitle,
      episodeNumber,
      language: normalizedLanguage,
      budgetMs: EPISODIC_LEGACY_FALLBACK_BUDGET_MS,
      fetchImpl,
    });

    const attempts: ResolveAttempt[] = [kuhiAttempt, ...legacyRace.attempts];

    if (legacyRace.winner) {
      return {
        ...legacyRace.winner,
        language: normalizedLanguage,
        isMovie: false,
        mediaFormat: options.mediaFormat ?? null,
        attempts,
      };
    }

    const kuhiTimedOut = kuhiOutcome?.status === "timeout";
    const anyLegacyTimedOut = legacyRace.attempts.some((a) => a.status === "timeout");
    const allTimedOut =
      kuhiTimedOut &&
      (legacyRace.attempts.length === 0 || anyLegacyTimedOut);

    if (allTimedOut) {
      return {
        success: false,
        isMovie: false,
        mediaFormat: options.mediaFormat ?? null,
        language: normalizedLanguage,
        unavailableReason: "timeout",
        error:
          "Streaming providers timed out while resolving this episode. Please click Retry Playback.",
        attempts,
      };
    }

    return {
      success: false,
      isMovie: false,
      mediaFormat: options.mediaFormat ?? null,
      language: normalizedLanguage,
      unavailableReason:
        normalizedLanguage === "dub"
          ? "dub_unavailable"
          : kuhiOutcome?.status === "error"
          ? "provider_error"
          : "no_results",
      error:
        normalizedLanguage === "dub"
          ? "English Dub is currently unavailable for this episode across available providers."
          : "No playable stream was found across available providers for this episode.",
      attempts,
    };
  })().then((result) => {
    if (shouldCacheEpisodicResolution(result)) {
      setCachedResolution(dedupeKey, result);
    }
    return result;
  });

  inflightResolutions.set(inflightKey, task);
  try {
    return await task;
  } finally {
    inflightResolutions.delete(inflightKey);
  }
}
