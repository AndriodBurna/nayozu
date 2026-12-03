"use client";

import {
  useState,
  useEffect,
  useRef,
  useCallback,
  useMemo,
} from "react";
import Link from "next/link";
import Image from "next/image";
import { useRouter } from "next/navigation";
import {
  Play,
  Pause,
  Check,
  AlertCircle,
  Loader2,
  RefreshCw,
  Server,
  Subtitles,
  ArrowLeft,
  ChevronLeft,
  ChevronRight,
  ListVideo,
  Settings,
  RotateCcw,
  RotateCw,
  Volume2,
  VolumeX,
  SkipForward,
  Maximize,
  Minimize,
  Maximize2,
  Minimize2,
  X,
  Film,
  Sparkles,
  SlidersHorizontal,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { createClient } from "@/lib/supabase/client";
import { upsertLibraryEntryAction } from "@/lib/actions/libraryActions";
import { updateUserPreferencesAction } from "@/app/settings/actions";
import { AUTH_ENABLED, ENABLE_ANIMESDK } from "@/lib/features";
import { CommentList } from "@/components/comment-list";
import { useShell } from "@/components/shell-context";
import {
  type VideoEpisode,
  isAllowedEmbedUrl,
  isSafeClientMediaUrl,
} from "@/lib/providers/mediaProviderAdapter";
import {
  ANIMESDK_PROVIDERS,
  type SdkStreamData,
  type SdkEpisodeUnit,
} from "@/lib/services/animeSdkTypes";
import {
  groupEpisodesBySeason,
  type AnimeStreamingEpisodeMeta,
} from "@/lib/services/animeDetailEnrichment";
import {
  isMovieFormat,
  normalizeMediaFormat,
  sanitizePlaybackErrorMessage,
} from "@/lib/services/moviePlayback";
import {
  applyYouTubeCaptionHints,
  DEFAULT_SUBTITLE_PREFERENCES,
  getActiveCuesAtTime,
  getBaseLanguageCode,
  getSubtitleOverlayStyleClasses,
  isSafeSubtitleUrl,
  loadLocalSubtitlePreferences,
  MAX_SUBTITLE_TEXT_BYTES,
  mergeSubtitlePreferences,
  mergeSubtitleTracks,
  normalizeExternalSubtitleTracks,
  normalizeHlsSubtitleTracks,
  normalizeNativeTextTracks,
  parseSubtitleContent,
  resolveInitialSubtitleTrackId,
  sanitizeSubtitleCueText,
  sanitizeSubtitlePreferences,
  saveLocalSubtitlePreferences,
  selectHlsAudioTrackIndex,
  type NormalizedSubtitleTrack,
  type SubtitleBackgroundOpacity,
  type SubtitleCue,
  type SubtitleFontSize,
  type SubtitlePreferences,
} from "@/lib/subtitles/subtitles";
import {
  applyHlsQualitySelection,
  extractDirectMp4QualityOptions,
  extractHlsQualityOptions,
  findQualityOptionByHlsLevelIndex,
  formatQualityHeightLabel,
  getQualityLimitationMessage,
  resolvePreferredQualityOption,
  type QualityPlaybackMode,
  type VideoQualityOption,
} from "@/lib/player/videoQuality";
import {
  AUDIO_BOOST_DEFAULT_PERCENT,
  AUDIO_BOOST_MAX_PERCENT,
  AUDIO_BOOST_MIN_PERCENT,
  AUDIO_BOOST_PRESETS,
  clampAudioBoostPercent,
  PlayerAudioEnhancer,
  type AudioEnhancerState,
} from "@/lib/player/audioEnhancer";
import {
  DEFAULT_PLAYBACK_PREFERENCES,
  loadLocalPlaybackPreferences,
  mergePlaybackPreferences,
  sanitizePlaybackPreferences,
  saveLocalPlaybackPreferences,
  type PlaybackPreferences,
} from "@/lib/player/playerPreferences";

export interface UnifiedEpisodeItem {
  id: string;
  number: number;
  seasonNumber: number;
  title: string;
  thumbnail: string | null;
  sourceKind: "official" | "sdk" | "metadata";
  officialIndex?: number;
  sdkUnit?: SdkEpisodeUnit;
}

export interface SavedEpisodeResumeEntry {
  episodeNumber: number;
  seasonNumber: number;
  currentTimeSeconds: number;
  durationSeconds: number;
  episodeTitle?: string;
  completed?: boolean;
  updatedAt: string;
}

export interface MediaPlayerProps {
  animeId: string; // external_id as string (AniList ID on detail/watch pages)
  title: string;
  mediaFormat?: string | null;
  titleRomaji?: string | null;
  titleEnglish?: string | null;
  titleNative?: string | null;
  alternativeTitles?: string[];
  releaseYear?: number | null;
  tmdbId?: number | null;
  episodes: VideoEpisode[];
  initialProgress?: number;
  initialEpisode?: number;
  initialSeason?: number;
  initialSeekSeconds?: number;
  userId?: string | null;
  initialProvider?: string;
  initialLanguage?: "sub" | "dub";
  initialSubtitlePreferences?: SubtitlePreferences;
  initialPlaybackPreferences?: PlaybackPreferences;
  animeSlug?: string;
  backHref?: string;
  coverImage?: string | null;
  bannerImage?: string | null;
  totalEpisodesHint?: number | null;
  durationMinutesHint?: number | null;
  streamingEpisodesMeta?: AnimeStreamingEpisodeMeta[];
  isUnreleased?: boolean;
  dedicatedWatchPage?: boolean;
  onPlaybackUpdate?: (info: {
    episodeNumber: number;
    seasonNumber?: number;
    currentTimeSeconds: number;
    durationSeconds: number;
    episodeTitle?: string;
  }) => void;
  onProgressSaved?: (newProgress: number) => void;
}

const PLAYBACK_SPEEDS = [0.5, 0.75, 1, 1.25, 1.5, 2] as const;

export function formatPlayerClock(totalSeconds: number): string {
  if (!Number.isFinite(totalSeconds) || totalSeconds <= 0) return "0:00";
  const safe = Math.max(Math.floor(totalSeconds), 0);
  const hours = Math.floor(safe / 3600);
  const mins = Math.floor((safe % 3600) / 60);
  const secs = safe % 60;
  if (hours > 0) {
    return `${hours}:${String(mins).padStart(2, "0")}:${String(secs).padStart(
      2,
      "0"
    )}`;
  }
  return `${mins}:${String(secs).padStart(2, "0")}`;
}

export function shouldIgnorePlayerHotkey(target: EventTarget | null): boolean {
  if (!target || !(target instanceof HTMLElement)) return false;
  const tag = target.tagName.toLowerCase();
  if (
    tag === "input" ||
    tag === "textarea" ||
    tag === "select" ||
    target.isContentEditable
  ) {
    return true;
  }
  return Boolean(target.closest("input, textarea, select, [contenteditable='true']"));
}

export default function MediaPlayer({
  animeId,
  title,
  mediaFormat = null,
  titleRomaji = null,
  titleEnglish = null,
  titleNative = null,
  alternativeTitles = [],
  releaseYear = null,
  tmdbId = null,
  episodes,
  initialProgress = 0,
  initialEpisode,
  initialSeason = 1,
  initialSeekSeconds = 0,
  userId,
  initialProvider,
  initialLanguage = "sub",
  initialSubtitlePreferences,
  initialPlaybackPreferences,
  animeSlug,
  backHref,
  coverImage,
  bannerImage,
  totalEpisodesHint,
  durationMinutesHint,
  streamingEpisodesMeta = [],
  isUnreleased = false,
  dedicatedWatchPage = false,
  onPlaybackUpdate,
  onProgressSaved,
}: MediaPlayerProps) {
  const router = useRouter();
  const [supabase] = useState(() => createClient());
  const { immersiveMode, setImmersiveMode, toggleImmersiveMode } = useShell();

  // Has official video provided from database?
  const hasOfficialStream = episodes.length > 0;
  const isMovie = isMovieFormat(mediaFormat);

  // Selected provider: "official", "auto", or a specific Anivexa / AnimeSDK provider ID
  const [selectedProvider, setSelectedProvider] = useState<string>(() => {
    if (initialProvider) return initialProvider;
    if (hasOfficialStream) return "official";
    return ENABLE_ANIMESDK ? "auto" : "official";
  });

  // Audio language: "sub" | "dub"
  const [selectedLanguage, setSelectedLanguage] = useState<"sub" | "dub">(
    initialLanguage
  );

  // Providers list & health status from /api/anime-sdk/providers
  const [sdkServerOnline, setSdkServerOnline] = useState<boolean | null>(null);
  const [providerList, setProviderList] = useState<
    Array<{
      id: string;
      name: string;
      label: string;
      available: boolean;
      status: string;
      emaSeconds?: number;
    }>
  >([]);

  // State for AnimeSDK/Anivexa stream resolution
  const [sdkLoading, setSdkLoading] = useState(false);
  const [sdkError, setSdkError] = useState<string | null>(null);
  const [resolvedProvider, setResolvedProvider] = useState<string | null>(null);
  const [sdkEpisodes, setSdkEpisodes] = useState<SdkEpisodeUnit[]>([]);
  const [sdkActiveUnit, setSdkActiveUnit] = useState<SdkEpisodeUnit | null>(
    null
  );
  const [sdkStream, setSdkStream] = useState<SdkStreamData | null>(null);

  // Desired starting episode & seek seconds
  const desiredStartEpisode =
    initialEpisode && initialEpisode >= 1
      ? initialEpisode
      : initialProgress > 0
      ? initialProgress
      : 1;

  const [currentEpisodeNumber, setCurrentEpisodeNumber] =
    useState<number>(desiredStartEpisode);
  const [pendingSeekSeconds, setPendingSeekSeconds] =
    useState<number>(initialSeekSeconds);

  const [officialEpIndex, setOfficialEpIndex] = useState(() => {
    if (desiredStartEpisode > 0 && desiredStartEpisode <= episodes.length) {
      return desiredStartEpisode - 1;
    }
    return 0;
  });

  // Common playback & progress state
  const [progress, setProgress] = useState(initialProgress);
  const [savingProgress, setSavingProgress] = useState(false);
  const [iframeLoading, setIframeLoading] = useState(true);
  const [iframeError, setIframeError] = useState(false);
  const [hlsLoading, setHlsLoading] = useState(false);
  const [hlsError, setHlsError] = useState<string | null>(null);

  // Left Slide-out Episode Drawer state (closed by default)
  const [isEpisodePanelOpen, setIsEpisodePanelOpen] = useState(false);
  const [selectedSeason, setSelectedSeason] = useState<number>(() =>
    initialSeason && initialSeason >= 1 ? initialSeason : 1
  );

  // Custom HTML5 Video Controls state
  const [isPlaying, setIsPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [bufferedEnd, setBufferedEnd] = useState(0);
  const [volume, setVolume] = useState(1);
  const [isMuted, setIsMuted] = useState(false);
  const [playbackRate, setPlaybackRate] = useState<number>(1);
  const [subtitlePreferences, setSubtitlePreferences] =
    useState<SubtitlePreferences>(() =>
      initialSubtitlePreferences
        ? sanitizeSubtitlePreferences(initialSubtitlePreferences)
        : DEFAULT_SUBTITLE_PREFERENCES
    );
  const [playbackPreferences, setPlaybackPreferences] =
    useState<PlaybackPreferences>(() =>
      initialPlaybackPreferences
        ? sanitizePlaybackPreferences(initialPlaybackPreferences)
        : DEFAULT_PLAYBACK_PREFERENCES
    );
  const [qualityPlaybackMode, setQualityPlaybackMode] =
    useState<QualityPlaybackMode>("unknown");
  const [hlsQualityOptions, setHlsQualityOptions] = useState<
    VideoQualityOption[]
  >([]);
  const [selectedMp4StreamIndex, setSelectedMp4StreamIndex] = useState(0);
  const [selectedQualityOptionId, setSelectedQualityOptionId] = useState<
    string | null
  >(null);
  const [activeHlsLevelIndex, setActiveHlsLevelIndex] = useState<number>(-1);
  const [detectedVideoHeight, setDetectedVideoHeight] = useState<number | null>(
    null
  );
  const [preferredQualityUnavailable, setPreferredQualityUnavailable] =
    useState(false);
  const [audioEnhancerState, setAudioEnhancerState] =
    useState<AudioEnhancerState>({
      status: "bypass",
      boostPercent: AUDIO_BOOST_DEFAULT_PERCENT,
      effectiveGain: 1,
      autoLoudness: false,
      limiterActive: false,
      limitationReason: null,
    });
  const [hlsSubtitleTracks, setHlsSubtitleTracks] = useState<
    NormalizedSubtitleTrack[]
  >([]);
  const [nativeSubtitleTracks, setNativeSubtitleTracks] = useState<
    NormalizedSubtitleTrack[]
  >([]);
  const [activeSubtitleTrackId, setActiveSubtitleTrackId] = useState<
    string | null
  >(null);
  const [parsedExternalCues, setParsedExternalCues] = useState<SubtitleCue[]>(
    []
  );
  const [activeNativeCues, setActiveNativeCues] = useState<SubtitleCue[]>([]);
  const [subtitleLoading, setSubtitleLoading] = useState(false);
  const [subtitleError, setSubtitleError] = useState<string | null>(null);
  const [isSubtitleMenuOpen, setIsSubtitleMenuOpen] = useState(false);
  const [isSettingsOpen, setIsSettingsOpen] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [controlsVisible, setControlsVisible] = useState(true);

  // Per-episode saved resume dictionary (scoped to userId or guest)
  const resumeLatestKey = useMemo(
    () => `nayozu:watch-resume:${userId ?? "guest"}:${animeId}`,
    [userId, animeId]
  );
  const resumeMapKey = useMemo(
    () => `nayozu:watch-resume-episodes:${userId ?? "guest"}:${animeId}`,
    [userId, animeId]
  );
  const [episodeResumeMap, setEpisodeResumeMap] = useState<
    Record<number, SavedEpisodeResumeEntry>
  >({});

  // Refs
  const playerContainerRef = useRef<HTMLDivElement | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const hlsRef = useRef<any>(null);
  const controlsHideTimerRef = useRef<ReturnType<typeof setTimeout> | null>(
    null
  );
  const autoCompletedEpRef = useRef<Set<number>>(new Set());
  const manualSubtitleOverrideSourceRef = useRef<string | null>(null);
  const subtitlePrefsSyncTimerRef = useRef<ReturnType<typeof setTimeout> | null>(
    null
  );
  const playbackPrefsSyncTimerRef = useRef<ReturnType<typeof setTimeout> | null>(
    null
  );
  const preferredQualityRef = useRef(playbackPreferences.preferredQuality);
  const playbackPreferencesRef = useRef(playbackPreferences);
  const qualitySwitchResumeRef = useRef<{
    timeSeconds: number;
    wasPlaying: boolean;
  } | null>(null);
  const audioEnhancerRef = useRef<PlayerAudioEnhancer | null>(null);
  const resolveAbortRef = useRef<AbortController | null>(null);
  const episodeFetchAbortRef = useRef<AbortController | null>(null);
  const activeResolveKeyRef = useRef<string | null>(null);

  useEffect(() => {
    preferredQualityRef.current = playbackPreferences.preferredQuality;
    playbackPreferencesRef.current = playbackPreferences;
  }, [playbackPreferences]);

  // Hydrate subtitle preferences using user-scoped storage (never letting guest storage
  // overwrite a signed-in user's account preferences, while keeping newer local tweaks).
  const subtitleStorageScope = userId ?? "guest";
  useEffect(() => {
    const localPrefs = loadLocalSubtitlePreferences(subtitleStorageScope);
    const merged = mergeSubtitlePreferences(initialSubtitlePreferences, localPrefs);
    setSubtitlePreferences(merged);
    if (initialSubtitlePreferences || localPrefs) {
      saveLocalSubtitlePreferences(merged, subtitleStorageScope);
    }
  }, [initialSubtitlePreferences, subtitleStorageScope]);

  // Hydrate video quality & audio enhancement preferences using the same user-scoped architecture
  useEffect(() => {
    const localPrefs = loadLocalPlaybackPreferences(subtitleStorageScope);
    const merged = mergePlaybackPreferences(
      initialPlaybackPreferences,
      localPrefs
    );
    setPlaybackPreferences(merged);
    if (initialPlaybackPreferences || localPrefs) {
      saveLocalPlaybackPreferences(merged, subtitleStorageScope);
    }
  }, [initialPlaybackPreferences, subtitleStorageScope]);

  useEffect(() => {
    return () => {
      if (subtitlePrefsSyncTimerRef.current) {
        clearTimeout(subtitlePrefsSyncTimerRef.current);
      }
      if (playbackPrefsSyncTimerRef.current) {
        clearTimeout(playbackPrefsSyncTimerRef.current);
      }
      if (audioEnhancerRef.current) {
        void audioEnhancerRef.current.dispose();
        audioEnhancerRef.current = null;
      }
    };
  }, []);

  const updateSubtitlePreferences = useCallback(
    (updater: (prev: SubtitlePreferences) => SubtitlePreferences) => {
      setSubtitlePreferences((prev) => {
        const next = sanitizeSubtitlePreferences({
          ...updater(prev),
          updatedAt: new Date().toISOString(),
        });
        saveLocalSubtitlePreferences(next, subtitleStorageScope);
        if (AUTH_ENABLED && userId) {
          if (subtitlePrefsSyncTimerRef.current) {
            clearTimeout(subtitlePrefsSyncTimerRef.current);
          }
          subtitlePrefsSyncTimerRef.current = setTimeout(() => {
            void updateUserPreferencesAction({ subtitles: next }).catch(
              () => {}
            );
          }, 450);
        }
        return next;
      });
    },
    [userId, subtitleStorageScope]
  );

  const updatePlaybackPreferences = useCallback(
    (updater: (prev: PlaybackPreferences) => PlaybackPreferences) => {
      setPlaybackPreferences((prev) => {
        const next = sanitizePlaybackPreferences({
          ...updater(prev),
          updatedAt: new Date().toISOString(),
        });
        preferredQualityRef.current = next.preferredQuality;
        playbackPreferencesRef.current = next;
        saveLocalPlaybackPreferences(next, subtitleStorageScope);
        if (AUTH_ENABLED && userId) {
          if (playbackPrefsSyncTimerRef.current) {
            clearTimeout(playbackPrefsSyncTimerRef.current);
          }
          playbackPrefsSyncTimerRef.current = setTimeout(() => {
            void updateUserPreferencesAction({ playback: next }).catch(
              () => {}
            );
          }, 450);
        }
        return next;
      });
    },
    [userId, subtitleStorageScope]
  );

  // Load saved resume map on mount
  useEffect(() => {
    try {
      const rawMap = localStorage.getItem(resumeMapKey);
      const parsedMap = rawMap
        ? (JSON.parse(rawMap) as Record<number, SavedEpisodeResumeEntry>)
        : {};
      const rawLatest = localStorage.getItem(resumeLatestKey);
      if (rawLatest) {
        const latest = JSON.parse(rawLatest) as SavedEpisodeResumeEntry;
        if (latest && typeof latest.episodeNumber === "number") {
          parsedMap[latest.episodeNumber] = {
            ...latest,
            seasonNumber: latest.seasonNumber || 1,
          };
          // If no explicit seek was provided in URL and we are opening the saved episode, restore its timestamp
          if (
            initialSeekSeconds <= 0 &&
            latest.episodeNumber === desiredStartEpisode &&
            latest.currentTimeSeconds > 0
          ) {
            setPendingSeekSeconds(latest.currentTimeSeconds);
          }
        }
      }
      setEpisodeResumeMap(parsedMap);
    } catch {
      setEpisodeResumeMap({});
    }
  }, [resumeMapKey, resumeLatestKey, initialSeekSeconds, desiredStartEpisode]);

  // One card per episode number from SDK
  const uniqueSdkEpisodes = useMemo(
    () =>
      sdkEpisodes.filter(
        (ep, i, arr) => arr.findIndex((e) => e.number === ep.number) === i
      ),
    [sdkEpisodes]
  );

  // Build unified episode list from actual available sources (Official, SDK, or AniList streamingEpisodes metadata)
  const unifiedEpisodes = useMemo<UnifiedEpisodeItem[]>(() => {
    const metaByNumber = new Map<number, AnimeStreamingEpisodeMeta>();
    for (const m of streamingEpisodesMeta) {
      metaByNumber.set(m.number, m);
    }

    const isOfficial = selectedProvider === "official";
    if (isOfficial && episodes.length > 0) {
      return episodes.map((ep, idx) => {
        const meta = metaByNumber.get(ep.number);
        const seasonNum =
          (totalEpisodesHint || episodes.length) > 24
            ? Math.floor((Math.max(ep.number, 1) - 1) / 24) + 1
            : 1;
        return {
          id: ep.id,
          number: ep.number,
          seasonNumber: seasonNum,
          title: meta?.title || ep.title || `Episode ${ep.number}`,
          thumbnail: ep.thumbnail || meta?.thumbnail || bannerImage || coverImage || null,
          sourceKind: "official",
          officialIndex: idx,
        };
      });
    }

    if (uniqueSdkEpisodes.length > 0) {
      return uniqueSdkEpisodes.map((unit) => {
        const meta = metaByNumber.get(unit.number);
        const seasonNum =
          uniqueSdkEpisodes.length > 24
            ? Math.floor((Math.max(unit.number, 1) - 1) / 24) + 1
            : 1;
        return {
          id: unit.id,
          number: unit.number,
          seasonNumber: seasonNum,
          title:
            meta?.title ||
            (unit.title && !/^Episode\s+\d+$/i.test(unit.title.trim())
              ? unit.title
              : meta?.title || unit.title || `Episode ${unit.number}`),
          thumbnail: meta?.thumbnail || bannerImage || coverImage || null,
          sourceKind: "sdk",
          sdkUnit: unit,
        };
      });
    }

    if (streamingEpisodesMeta.length > 0) {
      return streamingEpisodesMeta.map((meta) => {
        const seasonNum =
          streamingEpisodesMeta.length > 24
            ? Math.floor((Math.max(meta.number, 1) - 1) / 24) + 1
            : 1;
        return {
          id: `meta-ep-${meta.number}`,
          number: meta.number,
          seasonNumber: seasonNum,
          title: meta.title || `Episode ${meta.number}`,
          thumbnail: meta.thumbnail || bannerImage || coverImage || null,
          sourceKind: "metadata",
        };
      });
    }

    // If catalog has known real episodeCount > 0 (and not unreleased), list those real numbered episodes
    if (
      !isUnreleased &&
      typeof totalEpisodesHint === "number" &&
      totalEpisodesHint > 0 &&
      totalEpisodesHint <= 200
    ) {
      return Array.from({ length: totalEpisodesHint }, (_, i) => {
        const num = i + 1;
        const seasonNum =
          totalEpisodesHint > 24 ? Math.floor((num - 1) / 24) + 1 : 1;
        return {
          id: `catalog-ep-${num}`,
          number: num,
          seasonNumber: seasonNum,
          title: `Episode ${num}`,
          thumbnail: bannerImage || coverImage || null,
          sourceKind: "metadata" as const,
        };
      });
    }

    return [];
  }, [
    selectedProvider,
    episodes,
    uniqueSdkEpisodes,
    streamingEpisodesMeta,
    totalEpisodesHint,
    bannerImage,
    coverImage,
    isUnreleased,
  ]);

  // Group unified episodes by season
  const seasonGroups = useMemo(
    () => groupEpisodesBySeason(unifiedEpisodes, 24),
    [unifiedEpisodes]
  );

  // Keep selectedSeason aligned if currentEpisodeNumber belongs to a season group
  useEffect(() => {
    if (seasonGroups.length <= 1) {
      setSelectedSeason(1);
      return;
    }
    const matchingGroup = seasonGroups.find((g) =>
      g.episodes.some((ep) => ep.number === currentEpisodeNumber)
    );
    if (matchingGroup) {
      setSelectedSeason(matchingGroup.seasonNumber);
    }
  }, [currentEpisodeNumber, seasonGroups]);

  const currentSeasonGroup = useMemo(
    () =>
      seasonGroups.find((g) => g.seasonNumber === selectedSeason) ||
      seasonGroups[0] ||
      null,
    [seasonGroups, selectedSeason]
  );

  const visibleDrawerEpisodes = useMemo(
    () => (currentSeasonGroup ? currentSeasonGroup.episodes : unifiedEpisodes),
    [currentSeasonGroup, unifiedEpisodes]
  );

  // Active official episode
  const activeOfficialEp = episodes[officialEpIndex] || episodes[0];
  const isOfficial = selectedProvider === "official";

  const activeEpisodeMeta = useMemo(
    () =>
      unifiedEpisodes.find((ep) => ep.number === currentEpisodeNumber) || null,
    [unifiedEpisodes, currentEpisodeNumber]
  );

  const currentEpTitle = useMemo(() => {
    if (isMovie) return titleEnglish || title;
    if (activeEpisodeMeta?.title) return activeEpisodeMeta.title;
    if (isOfficial && activeOfficialEp?.title) return activeOfficialEp.title;
    if (!isOfficial && sdkActiveUnit?.title) return sdkActiveUnit.title;
    return `Episode ${currentEpisodeNumber}`;
  }, [
    isMovie,
    titleEnglish,
    title,
    activeEpisodeMeta,
    isOfficial,
    activeOfficialEp,
    sdkActiveUnit,
    currentEpisodeNumber,
  ]);

  const totalEpCount = isMovie
    ? 1
    : unifiedEpisodes.length ||
      (isOfficial ? episodes.length : uniqueSdkEpisodes.length) ||
      totalEpisodesHint ||
      0;

  const hasPrevEpisode = useMemo(
    () => !isMovie && unifiedEpisodes.some((ep) => ep.number < currentEpisodeNumber),
    [isMovie, unifiedEpisodes, currentEpisodeNumber]
  );

  const hasNextEpisode = useMemo(
    () => !isMovie && unifiedEpisodes.some((ep) => ep.number > currentEpisodeNumber),
    [isMovie, unifiedEpisodes, currentEpisodeNumber]
  );

  // Sync URL query params on dedicated watching page when episode or season changes
  const syncWatchUrlParams = useCallback(
    (epNum: number, seasonNum: number, seekSec = 0) => {
      if (!dedicatedWatchPage || typeof window === "undefined") return;
      try {
        const url = new URL(window.location.href);
        if (isMovie) {
          url.searchParams.set("format", "movie");
          url.searchParams.delete("season");
          url.searchParams.delete("ep");
        } else {
          url.searchParams.set("season", String(Math.max(seasonNum, 1)));
          url.searchParams.set("ep", String(Math.max(epNum, 1)));
        }
        if (seekSec > 5) {
          url.searchParams.set("t", String(Math.floor(seekSec)));
        } else {
          url.searchParams.delete("t");
        }
        window.history.replaceState(null, "", `${url.pathname}${url.search}`);
      } catch {
        // Ignore URL update errors in test environments
      }
    },
    [dedicatedWatchPage, isMovie]
  );

  // Save playback timestamp to localStorage (and notify parent)
  const persistTimestampProgress = useCallback(
    (
      epNum: number,
      curSec: number,
      durSec: number,
      epTitle?: string,
      completed = false
    ) => {
      const safeCur = Math.max(Math.floor(curSec), 0);
      const safeDur = Math.max(Math.floor(durSec), 0);
      const seasonNum =
        seasonGroups.find((g) => g.episodes.some((e) => e.number === epNum))
          ?.seasonNumber || selectedSeason || 1;

      const entry: SavedEpisodeResumeEntry = {
        episodeNumber: epNum,
        seasonNumber: seasonNum,
        currentTimeSeconds: safeCur,
        durationSeconds: safeDur,
        episodeTitle: epTitle || currentEpTitle,
        completed,
        updatedAt: new Date().toISOString(),
      };

      setEpisodeResumeMap((prev) => {
        const next = { ...prev, [epNum]: entry };
        try {
          localStorage.setItem(resumeMapKey, JSON.stringify(next));
          localStorage.setItem(resumeLatestKey, JSON.stringify(entry));
        } catch {
          // Ignore storage quota errors
        }
        return next;
      });

      onPlaybackUpdate?.({
        episodeNumber: epNum,
        seasonNumber: seasonNum,
        currentTimeSeconds: safeCur,
        durationSeconds: safeDur,
        episodeTitle: epTitle || currentEpTitle,
      });
    },
    [
      seasonGroups,
      selectedSeason,
      currentEpTitle,
      resumeMapKey,
      resumeLatestKey,
      onPlaybackUpdate,
    ]
  );

  // Update library progress in Supabase (throttled / deduplicated)
  const updateProgress = useCallback(
    async (newProgress: number, totalEpisodes: number) => {
      if (!AUTH_ENABLED) return;

      if (!userId) {
        setProgress(newProgress);
        onProgressSaved?.(newProgress);
        return;
      }

      setSavingProgress(true);
      try {
        const isCompleted = totalEpisodes > 0 && newProgress >= totalEpisodes;
        const extId = Number(animeId);
        if (Number.isFinite(extId) && extId > 0) {
          await upsertLibraryEntryAction({
            externalId: extId,
            mediaType: "anime",
            status: isCompleted ? "completed" : "watching",
            progress: newProgress,
          });
        } else {
          await supabase.from("user_anime_library").upsert(
            {
              user_id: userId,
              anime_id: animeId,
              progress: newProgress,
              status: isCompleted ? "completed" : "watching",
              updated_at: new Date().toISOString(),
            },
            { onConflict: "user_id,anime_id" }
          );
        }
        setProgress(newProgress);
        onProgressSaved?.(newProgress);
      } catch (err) {
        console.error("Failed to update watching progress:", err);
      } finally {
        setSavingProgress(false);
      }
    },
    [animeId, onProgressSaved, supabase, userId]
  );

  // 1. Fetch providers and server status when enabled (episodic anime only)
  useEffect(() => {
    if (!ENABLE_ANIMESDK || isMovie) return;

    let cancelled = false;
    async function checkHealth() {
      try {
        const res = await fetch("/api/anime-sdk/providers", {
          cache: "no-store",
        });
        if (res.ok) {
          const data = await res.json();
          if (!cancelled) {
            setSdkServerOnline(Boolean(data.serverOnline));
            if (Array.isArray(data.providers)) {
              setProviderList(data.providers);
            }
          }
        } else {
          if (!cancelled) setSdkServerOnline(false);
        }
      } catch {
        if (!cancelled) setSdkServerOnline(false);
      }
    }

    checkHealth();
    return () => {
      cancelled = true;
    };
  }, [isMovie]);

  // 2. Resolve stream when provider is "auto" or an Anivexa/AnimeSDK provider ID
  const resolveSdk = useCallback(
    async (
      provId: string,
      epNum = 1,
      lang: "sub" | "dub" = selectedLanguage,
      force = false
    ) => {
      if (!ENABLE_ANIMESDK) return;

      const baseKey = isMovie
        ? `movie:${animeId || title}:${provId}:${lang}`
        : `ep:${animeId || title}:${provId}:${epNum}:${lang}`;
      const requestKey = force ? `${baseKey}:force` : baseKey;

      // Deduplicate identical in-flight resolution calls (including rapid double-clicks on Retry)
      if (
        activeResolveKeyRef.current === requestKey ||
        (!force && activeResolveKeyRef.current === `${baseKey}:force`)
      ) {
        return;
      }

      if (resolveAbortRef.current) {
        resolveAbortRef.current.abort();
      }
      if (episodeFetchAbortRef.current) {
        episodeFetchAbortRef.current.abort();
        episodeFetchAbortRef.current = null;
      }
      const controller = new AbortController();
      let timedOut = false;
      const clientTimeoutId = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, 30_000);
      resolveAbortRef.current = controller;
      activeResolveKeyRef.current = requestKey;

      setSdkLoading(true);
      setSdkError(null);
      setHlsError(null);
      setHlsLoading(false);
      setSdkStream(null);
      setResolvedProvider(null);
      setSdkEpisodes([]);
      setSdkActiveUnit(null);

      try {
        const params = new URLSearchParams({
          title,
          provider: provId,
          language: lang,
        });
        if (force) {
          params.set("bypassCache", "1");
        }
        if (animeId && /^\d+$/.test(animeId)) {
          params.set("anilistId", animeId);
        }

        if (isMovie) {
          // Movie-specific resolution request — never coerce movies into episode=1
          params.set("format", "MOVIE");
          if (tmdbId && Number.isFinite(tmdbId) && tmdbId > 0) {
            params.set("tmdbId", String(tmdbId));
          }
          if (titleEnglish) params.set("titleEnglish", titleEnglish);
          if (titleRomaji) params.set("titleRomaji", titleRomaji);
          if (titleNative) params.set("titleNative", titleNative);
          if (releaseYear && Number.isFinite(releaseYear)) {
            params.set("year", String(releaseYear));
          }
          for (const alt of alternativeTitles.slice(0, 6)) {
            if (alt && alt.trim()) params.append("altTitle", alt.trim());
          }
        } else {
          params.set("episode", String(epNum));
          const normalizedFmt = normalizeMediaFormat(mediaFormat);
          if (normalizedFmt && !isMovieFormat(normalizedFmt)) {
            params.set("format", normalizedFmt);
          }
        }

        const url = `/api/anime-sdk/resolve?${params.toString()}`;
        const res = await fetch(url, {
          cache: "no-store",
          signal: controller.signal,
        });
        const data = await res.json();

        if (controller.signal.aborted) return;

        if (data.success && data.stream && Array.isArray(data.stream.streams) && data.stream.streams.length > 0) {
          setResolvedProvider(data.provider || provId);
          setSdkEpisodes(isMovie ? [] : Array.isArray(data.episodes) ? data.episodes : []);
          setSdkActiveUnit(isMovie ? null : data.activeEpisode || null);
          if (!isMovie && data.activeEpisode?.number) {
            setCurrentEpisodeNumber(data.activeEpisode.number);
          }
          setSdkStream(data.stream);
        } else {
          setSdkError(
            sanitizePlaybackErrorMessage(data.error, {
              isMovie,
              fallback: isMovie
                ? "Playback is currently unavailable for this movie. No authorized playable movie source was found."
                : lang === "dub"
                ? `English Dub is currently unavailable for episode ${epNum}${
                    provId === "auto" ? "" : ` on ${provId}`
                  }.`
                : `Could not resolve ${lang.toUpperCase()} stream with ${
                    provId === "auto" ? "any available provider" : provId
                  }.`,
            })
          );
          setSdkStream(null);
        }
      } catch (err) {
        if (controller.signal.aborted && !timedOut) return;
        setSdkError(
          timedOut
            ? isMovie
              ? "Movie stream resolution timed out. Please retry in a moment."
              : "Stream resolution timed out. Please click Retry Playback or switch providers."
            : sanitizePlaybackErrorMessage(err, {
                isMovie,
                fallback: isMovie
                  ? "Playback is currently unavailable for this movie right now."
                  : "Failed to communicate with streaming resolution service.",
              })
        );
        setSdkStream(null);
      } finally {
        clearTimeout(clientTimeoutId);
        if (resolveAbortRef.current === controller) {
          activeResolveKeyRef.current = null;
          setSdkLoading(false);
        }
      }
    },
    [
      title,
      animeId,
      selectedLanguage,
      isMovie,
      mediaFormat,
      tmdbId,
      titleEnglish,
      titleRomaji,
      titleNative,
      releaseYear,
      alternativeTitles,
    ]
  );

  // Trigger resolution when provider or language changes (with abort cleanup on unmount)
  useEffect(() => {
    if (selectedProvider !== "official" && ENABLE_ANIMESDK && !isUnreleased) {
      void resolveSdk(selectedProvider, currentEpisodeNumber, selectedLanguage);
    }
    return () => {
      if (resolveAbortRef.current) {
        resolveAbortRef.current.abort();
        resolveAbortRef.current = null;
        activeResolveKeyRef.current = null;
      }
      if (episodeFetchAbortRef.current) {
        episodeFetchAbortRef.current.abort();
        episodeFetchAbortRef.current = null;
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedProvider, selectedLanguage, title, animeId, isUnreleased, isMovie]);

  // 3. Switch episode within AnimeSDK/Anivexa
  const handleSdkEpisodeSelect = useCallback(
    async (unit: SdkEpisodeUnit, seekToSec = 0) => {
      setCurrentEpisodeNumber(unit.number);
      setPendingSeekSeconds(seekToSec);

      if (!resolvedProvider) {
        await resolveSdk(selectedProvider, unit.number, selectedLanguage);
        return;
      }

      setSdkActiveUnit(unit);
      setHlsLoading(true);
      setHlsError(null);

      if (episodeFetchAbortRef.current) {
        episodeFetchAbortRef.current.abort();
      }
      const controller = new AbortController();
      episodeFetchAbortRef.current = controller;

      const candidates = [
        unit,
        ...sdkEpisodes.filter(
          (u) => u.number === unit.number && u.id !== unit.id
        ),
      ];
      let lastError = "Failed to load stream for this episode.";
      let loaded = false;

      for (const candidate of candidates) {
        if (controller.signal.aborted) return;
        try {
          const url = `/api/anime-sdk/stream?provider=${encodeURIComponent(
            resolvedProvider
          )}&unitId=${encodeURIComponent(
            candidate.id
          )}&language=${encodeURIComponent(selectedLanguage)}`;
          const res = await fetch(url, {
            cache: "no-store",
            signal: controller.signal,
          });
          const data = await res.json();
          if (controller.signal.aborted) return;
          if (data.success && data.stream) {
            setSdkStream(data.stream);
            setSdkActiveUnit(candidate);
            loaded = true;
            break;
          }
          lastError = data.error || lastError;
        } catch (err) {
          if (controller.signal.aborted) return;
          lastError = err instanceof Error ? err.message : lastError;
        }
      }

      if (controller.signal.aborted) return;
      if (episodeFetchAbortRef.current === controller) {
        episodeFetchAbortRef.current = null;
      }

      if (!loaded) {
        setHlsError(lastError);
        setHlsLoading(false);
      }

      if (AUTH_ENABLED && unit.number > progress && userId) {
        await updateProgress(unit.number, totalEpCount);
      }
    },
    [
      resolvedProvider,
      resolveSdk,
      selectedProvider,
      selectedLanguage,
      sdkEpisodes,
      progress,
      userId,
      updateProgress,
      totalEpCount,
    ]
  );

  // Official stream episode change handler
  const handleOfficialEpChange = useCallback(
    async (index: number, seekToSec = 0) => {
      const targetEp = episodes[index];
      if (!targetEp) return;
      setOfficialEpIndex(index);
      setCurrentEpisodeNumber(targetEp.number);
      setPendingSeekSeconds(seekToSec);
      setIframeLoading(true);
      setIframeError(false);

      if (AUTH_ENABLED && targetEp.number > progress && userId) {
        await updateProgress(targetEp.number, episodes.length);
      }
    },
    [episodes, progress, userId, updateProgress]
  );

  // Unified episode selection handler (from Left Slide-Out Drawer or Prev/Next buttons)
  const handleSelectEpisodeNumber = useCallback(
    async (targetEpNumber: number) => {
      const targetItem = unifiedEpisodes.find(
        (e) => e.number === targetEpNumber
      );
      const savedEntry = episodeResumeMap[targetEpNumber];
      const restoreSeek =
        savedEntry &&
        !savedEntry.completed &&
        savedEntry.currentTimeSeconds > 5
          ? savedEntry.currentTimeSeconds
          : 0;

      const targetSeason =
        targetItem?.seasonNumber ||
        seasonGroups.find((g) =>
          g.episodes.some((e) => e.number === targetEpNumber)
        )?.seasonNumber ||
        selectedSeason ||
        1;

      setSelectedSeason(targetSeason);
      setIsEpisodePanelOpen(false);
      syncWatchUrlParams(targetEpNumber, targetSeason, restoreSeek);

      // Persist immediately as active episode for Continue Watching
      persistTimestampProgress(
        targetEpNumber,
        restoreSeek,
        savedEntry?.durationSeconds || (durationMinutesHint || 24) * 60,
        targetItem?.title || `Episode ${targetEpNumber}`,
        false
      );

      if (isOfficial) {
        const idx =
          targetItem?.officialIndex !== undefined
            ? targetItem.officialIndex
            : episodes.findIndex((e) => e.number === targetEpNumber);
        if (idx >= 0) {
          await handleOfficialEpChange(idx, restoreSeek);
        } else {
          setCurrentEpisodeNumber(targetEpNumber);
        }
        return;
      }

      const unit =
        targetItem?.sdkUnit ||
        uniqueSdkEpisodes.find((u) => u.number === targetEpNumber);
      if (unit) {
        await handleSdkEpisodeSelect(unit, restoreSeek);
      } else {
        setCurrentEpisodeNumber(targetEpNumber);
        setPendingSeekSeconds(restoreSeek);
        if (ENABLE_ANIMESDK) {
          await resolveSdk(selectedProvider, targetEpNumber, selectedLanguage);
        }
      }
    },
    [
      unifiedEpisodes,
      episodeResumeMap,
      seasonGroups,
      selectedSeason,
      syncWatchUrlParams,
      persistTimestampProgress,
      durationMinutesHint,
      isOfficial,
      episodes,
      handleOfficialEpChange,
      uniqueSdkEpisodes,
      handleSdkEpisodeSelect,
      resolveSdk,
      selectedProvider,
      selectedLanguage,
    ]
  );

  const handlePrevEpisode = useCallback(() => {
    const prevCandidates = unifiedEpisodes
      .filter((e) => e.number < currentEpisodeNumber)
      .sort((a, b) => b.number - a.number);
    if (prevCandidates[0]) {
      void handleSelectEpisodeNumber(prevCandidates[0].number);
    }
  }, [unifiedEpisodes, currentEpisodeNumber, handleSelectEpisodeNumber]);

  const handleNextEpisode = useCallback(() => {
    const nextCandidates = unifiedEpisodes
      .filter((e) => e.number > currentEpisodeNumber)
      .sort((a, b) => a.number - b.number);
    if (nextCandidates[0]) {
      void handleSelectEpisodeNumber(nextCandidates[0].number);
    }
  }, [unifiedEpisodes, currentEpisodeNumber, handleSelectEpisodeNumber]);

  // 4. Attach HLS.js (or native MP4/HLS) to <video> when stream URL updates
  const directMp4QualityOptions: VideoQualityOption[] = useMemo(
    () => extractDirectMp4QualityOptions(sdkStream?.streams),
    [sdkStream?.streams]
  );

  // Reset selected MP4 stream index cleanly when a new stream payload arrives
  useEffect(() => {
    if (directMp4QualityOptions.length >= 2) {
      const { matchedOption, preferredUnavailable } =
        resolvePreferredQualityOption(
          directMp4QualityOptions,
          preferredQualityRef.current
        );
      if (matchedOption && typeof matchedOption.mp4StreamIndex === "number") {
        setSelectedMp4StreamIndex(matchedOption.mp4StreamIndex);
        setSelectedQualityOptionId(matchedOption.id);
        setPreferredQualityUnavailable(false);
        return;
      }
      const firstOpt = directMp4QualityOptions[0];
      setSelectedMp4StreamIndex(firstOpt.mp4StreamIndex ?? 0);
      setSelectedQualityOptionId(firstOpt.id);
      setPreferredQualityUnavailable(preferredUnavailable);
      return;
    }
    setSelectedMp4StreamIndex(0);
  }, [sdkStream, directMp4QualityOptions]);

  const primaryStreamItem =
    sdkStream?.streams?.[selectedMp4StreamIndex] ?? sdkStream?.streams?.[0];
  const rawStreamSourceUrl = primaryStreamItem?.sourceUrl;
  const streamSourceUrl = isSafeClientMediaUrl(rawStreamSourceUrl)
    ? rawStreamSourceUrl
    : undefined;
  const isDirectMp4 = primaryStreamItem?.isHLS === false;
  const externalSubtitleTracks: NormalizedSubtitleTrack[] = useMemo(
    () =>
      normalizeExternalSubtitleTracks(
        primaryStreamItem?.subtitles ?? sdkStream?.streams?.[0]?.subtitles
      ),
    [primaryStreamItem?.subtitles, sdkStream?.streams]
  );

  const subtitleTracks: NormalizedSubtitleTrack[] = useMemo(
    () =>
      mergeSubtitleTracks(
        externalSubtitleTracks,
        hlsSubtitleTracks,
        nativeSubtitleTracks
      ),
    [externalSubtitleTracks, hlsSubtitleTracks, nativeSubtitleTracks]
  );

  const activeSubtitleTrack: NormalizedSubtitleTrack | null = useMemo(() => {
    if (!activeSubtitleTrackId) return null;
    return subtitleTracks.find((t) => t.id === activeSubtitleTrackId) ?? null;
  }, [activeSubtitleTrackId, subtitleTracks]);

  const subtitleSourceKey = `${selectedProvider}:${currentEpisodeNumber}:${selectedLanguage}:${streamSourceUrl ?? ""}`;

  // Clear all per-source subtitle state immediately when episode/provider/stream changes
  // so subtitles from one source can never bleed into another.
  useEffect(() => {
    manualSubtitleOverrideSourceRef.current = null;
    setHlsSubtitleTracks([]);
    setNativeSubtitleTracks([]);
    setActiveSubtitleTrackId(null);
    setParsedExternalCues([]);
    setActiveNativeCues([]);
    setSubtitleError(null);
    setSubtitleLoading(false);
  }, [subtitleSourceKey]);

  // Apply preference-based subtitle track selection when tracks are discovered for a source
  useEffect(() => {
    if (selectedProvider === "official") {
      setActiveSubtitleTrackId(null);
      return;
    }
    if (manualSubtitleOverrideSourceRef.current === subtitleSourceKey) {
      // Preserve explicit manual choice if the selected track still exists
      setActiveSubtitleTrackId((prev) =>
        prev && subtitleTracks.some((t) => t.id === prev) ? prev : null
      );
      return;
    }
    const resolvedId = resolveInitialSubtitleTrackId(
      subtitleTracks,
      subtitlePreferences
    );
    setActiveSubtitleTrackId(resolvedId);
  }, [
    selectedProvider,
    subtitleSourceKey,
    subtitleTracks,
    subtitlePreferences,
  ]);

  useEffect(() => {
    if (
      selectedProvider === "official" ||
      !streamSourceUrl ||
      !videoRef.current
    ) {
      if (hlsRef.current) {
        hlsRef.current.destroy();
        hlsRef.current = null;
      }
      if (videoRef.current) {
        try {
          videoRef.current.pause();
          videoRef.current.removeAttribute("src");
          videoRef.current.load();
        } catch {
          // Ignore media reset errors
        }
      }
      setQualityPlaybackMode(
        selectedProvider === "official" ? "official" : "unknown"
      );
      setHlsQualityOptions([]);
      setSelectedQualityOptionId(null);
      setActiveHlsLevelIndex(-1);
      setDetectedVideoHeight(null);
      setPreferredQualityUnavailable(false);
      setIsPlaying(false);
      setHlsLoading(false);
      return;
    }

    const currentSourceUrl = streamSourceUrl;
    const videoEl = videoRef.current;
    setHlsLoading(true);
    setHlsError(null);
    setHlsQualityOptions([]);
    setActiveHlsLevelIndex(-1);
    setDetectedVideoHeight(null);
    if (!isDirectMp4) {
      setSelectedQualityOptionId(null);
      setPreferredQualityUnavailable(false);
    }

    let isSubscribed = true;

    const applyInitialSeek = () => {
      const qualityResume = qualitySwitchResumeRef.current;
      if (qualityResume) {
        qualitySwitchResumeRef.current = null;
        if (
          qualityResume.timeSeconds > 0 &&
          Number.isFinite(videoEl.duration) &&
          qualityResume.timeSeconds < Math.max(videoEl.duration - 1, 1)
        ) {
          try {
            videoEl.currentTime = qualityResume.timeSeconds;
          } catch {
            // Ignore seek errors
          }
        }
        if (playbackRate !== 1) {
          videoEl.playbackRate = playbackRate;
        }
        if (qualityResume.wasPlaying) {
          void videoEl.play().catch(() => {});
        }
        return;
      }

      if (
        pendingSeekSeconds > 0 &&
        Number.isFinite(videoEl.duration) &&
        pendingSeekSeconds < Math.max(videoEl.duration - 5, 1)
      ) {
        try {
          videoEl.currentTime = pendingSeekSeconds;
        } catch {
          // Ignore seek errors before buffer ready
        }
      }
      if (playbackRate !== 1) {
        videoEl.playbackRate = playbackRate;
      }
    };

    let lastEmitMs = 0;
    const onTimeUpdate = () => {
      const cur = videoEl.currentTime || 0;
      const dur = Number.isFinite(videoEl.duration) ? videoEl.duration : 0;
      setCurrentTime(cur);
      if (dur > 0) setDuration(dur);

      try {
        if (videoEl.buffered && videoEl.buffered.length > 0) {
          setBufferedEnd(
            videoEl.buffered.end(videoEl.buffered.length - 1) || 0
          );
        }
      } catch {
        // Ignore buffered range errors
      }

      const now = Date.now();
      if (now - lastEmitMs < 4000) return;
      lastEmitMs = now;

      if (cur > 0) {
        const epNum =
          sdkActiveUnit?.number || currentEpisodeNumber || desiredStartEpisode;
        const isNearEnd = dur > 60 && cur / dur >= 0.88;

        persistTimestampProgress(
          epNum,
          cur,
          dur,
          currentEpTitle,
          isNearEnd
        );

        // Automatically mark episode watched when >= 88% completed (once per episode)
        if (
          isNearEnd &&
          !autoCompletedEpRef.current.has(epNum) &&
          epNum > progress
        ) {
          autoCompletedEpRef.current.add(epNum);
          void updateProgress(epNum, totalEpCount);
        }
      }
    };

    const onPlay = () => {
      setIsPlaying(true);
      const enhancer = audioEnhancerRef.current;
      const prefs = playbackPreferencesRef.current;
      if (enhancer) {
        if (
          prefs.audioBoostPercent > AUDIO_BOOST_MIN_PERCENT ||
          prefs.autoLoudness
        ) {
          void enhancer.sync({
            videoEl,
            sourceUrl: currentSourceUrl,
            isOfficial: false,
            boostPercent: prefs.audioBoostPercent,
            autoLoudness: prefs.autoLoudness,
            fromUserGesture: true,
          });
        } else {
          void enhancer.resumeIfSuspended();
        }
      }
    };
    const onPause = () => {
      setIsPlaying(false);
      const cur = videoEl.currentTime || 0;
      const dur = Number.isFinite(videoEl.duration) ? videoEl.duration : 0;
      if (cur > 0) {
        const epNum =
          sdkActiveUnit?.number || currentEpisodeNumber || desiredStartEpisode;
        persistTimestampProgress(epNum, cur, dur, currentEpTitle, false);
      }
    };
    const onEnded = () => {
      setIsPlaying(false);
      const dur = Number.isFinite(videoEl.duration) ? videoEl.duration : 0;
      const epNum =
        sdkActiveUnit?.number || currentEpisodeNumber || desiredStartEpisode;
      persistTimestampProgress(epNum, dur, dur, currentEpTitle, true);
      if (epNum > progress) {
        void updateProgress(epNum, totalEpCount);
      }
    };
    const onVolumeChange = () => {
      setVolume(videoEl.volume);
      setIsMuted(videoEl.muted || videoEl.volume === 0);
    };
    const updateDetectedVideoResolution = () => {
      if (
        Number.isFinite(videoEl.videoHeight) &&
        videoEl.videoHeight > 0
      ) {
        setDetectedVideoHeight(Math.round(videoEl.videoHeight));
      }
    };
    const onLoadedMetadata = () => {
      if (Number.isFinite(videoEl.duration)) {
        setDuration(videoEl.duration);
      }
      updateDetectedVideoResolution();
      if (!hlsRef.current && videoEl.textTracks && videoEl.textTracks.length > 0) {
        const discovered = normalizeNativeTextTracks(
          Array.from(videoEl.textTracks).map((tt) => ({
            kind: tt.kind,
            label: tt.label,
            language: tt.language,
            id: tt.id,
          }))
        );
        setNativeSubtitleTracks(discovered);
      }
    };

    const onNativeTrackListChange = () => {
      if (hlsRef.current || !videoEl.textTracks) return;
      const discovered = normalizeNativeTextTracks(
        Array.from(videoEl.textTracks).map((tt) => ({
          kind: tt.kind,
          label: tt.label,
          language: tt.language,
          id: tt.id,
        }))
      );
      setNativeSubtitleTracks(discovered);
    };

    videoEl.addEventListener("timeupdate", onTimeUpdate);
    videoEl.addEventListener("play", onPlay);
    videoEl.addEventListener("pause", onPause);
    videoEl.addEventListener("ended", onEnded);
    videoEl.addEventListener("volumechange", onVolumeChange);
    videoEl.addEventListener("loadedmetadata", onLoadedMetadata);
    videoEl.addEventListener("resize", updateDetectedVideoResolution);
    videoEl.textTracks?.addEventListener?.("addtrack", onNativeTrackListChange);
    videoEl.textTracks?.addEventListener?.("removetrack", onNativeTrackListChange);

    async function initPlayback() {
      if (hlsRef.current) {
        hlsRef.current.destroy();
        hlsRef.current = null;
      }

      if (isDirectMp4) {
        setQualityPlaybackMode(
          directMp4QualityOptions.length >= 2
            ? "direct-mp4-multi"
            : "direct-mp4"
        );
        videoEl.src = currentSourceUrl;
        const onLoaded = () => {
          if (isSubscribed) {
            setHlsLoading(false);
            updateDetectedVideoResolution();
            applyInitialSeek();
          }
        };
        const onError = () => {
          if (isSubscribed) {
            setHlsLoading(false);
            setHlsError(
              selectedLanguage === "dub"
                ? "Dub video stream failed to load. The source may be unavailable or blocked by proxy security rules."
                : "Playback failed on direct video stream. The source may be unavailable or blocked."
            );
          }
        };
        videoEl.addEventListener("loadedmetadata", onLoaded, { once: true });
        videoEl.addEventListener("error", onError, { once: true });
        return;
      }

      const HlsModule = (await import("hls.js")).default;
      if (!currentSourceUrl || !videoEl || !isSubscribed) return;

      if (HlsModule.isSupported()) {
        setQualityPlaybackMode("hlsjs");
        const hls = new HlsModule({
          enableWorker: true,
          lowLatencyMode: false,
          backBufferLength: 90,
        });
        // Prevent HLS.js from auto-showing native captions before user preferences resolve
        hls.subtitleDisplay = false;
        hls.subtitleTrack = -1;
        hlsRef.current = hls;

        hls.loadSource(currentSourceUrl);
        hls.attachMedia(videoEl);

        const syncPreferredHlsAudioTrack = () => {
          if (!isSubscribed || !Array.isArray(hls.audioTracks) || hls.audioTracks.length === 0) {
            return;
          }
          const targetIdx = selectHlsAudioTrackIndex(hls.audioTracks, selectedLanguage);
          if (targetIdx >= 0 && hls.audioTrack !== targetIdx) {
            try {
              hls.audioTrack = targetIdx;
            } catch {
              // Ignore HLS audio track switch errors
            }
          }
        };

        const syncHlsQualityLevels = (applyPreference: boolean) => {
          if (!isSubscribed) return;
          const options = extractHlsQualityOptions(hls.levels);
          setHlsQualityOptions(options);

          if (applyPreference) {
            const { matchedOption, preferredUnavailable } =
              resolvePreferredQualityOption(
                options,
                preferredQualityRef.current
              );
            if (matchedOption) {
              const res = applyHlsQualitySelection(hls, matchedOption, options);
              setSelectedQualityOptionId(res.selectedOptionId);
              setPreferredQualityUnavailable(false);
            } else {
              applyHlsQualitySelection(hls, "auto", options);
              setSelectedQualityOptionId(null);
              setPreferredQualityUnavailable(preferredUnavailable);
            }
          }

          const currentIdx =
            typeof hls.currentLevel === "number" && hls.currentLevel >= 0
              ? hls.currentLevel
              : typeof hls.loadLevel === "number" && hls.loadLevel >= 0
                ? hls.loadLevel
                : -1;
          if (currentIdx >= 0) {
            setActiveHlsLevelIndex(currentIdx);
          }
        };

        hls.on(HlsModule.Events.MANIFEST_PARSED, () => {
          if (isSubscribed) {
            setHlsLoading(false);
            syncPreferredHlsAudioTrack();
            syncHlsQualityLevels(true);
            if (Array.isArray(hls.subtitleTracks) && hls.subtitleTracks.length > 0) {
              setHlsSubtitleTracks(normalizeHlsSubtitleTracks(hls.subtitleTracks));
            }
            videoEl.addEventListener("loadedmetadata", applyInitialSeek, {
              once: true,
            });
            applyInitialSeek();
          }
        });

        hls.on(HlsModule.Events.LEVELS_UPDATED, () => {
          syncHlsQualityLevels(false);
        });

        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        hls.on(HlsModule.Events.LEVEL_SWITCHED, (_event: string, data: any) => {
          if (!isSubscribed) return;
          const lvl =
            typeof data?.level === "number"
              ? data.level
              : typeof hls.currentLevel === "number"
                ? hls.currentLevel
                : -1;
          setActiveHlsLevelIndex(lvl);
        });

        hls.on(HlsModule.Events.AUDIO_TRACKS_UPDATED, () => {
          syncPreferredHlsAudioTrack();
        });

        hls.on(HlsModule.Events.SUBTITLE_TRACKS_UPDATED, () => {
          if (isSubscribed && Array.isArray(hls.subtitleTracks)) {
            setHlsSubtitleTracks(normalizeHlsSubtitleTracks(hls.subtitleTracks));
          }
        });

        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        hls.on(HlsModule.Events.ERROR, (_event: string, data: any) => {
          if (data.fatal) {
            if (isSubscribed) {
              setHlsLoading(false);
              const httpStatus = Number(data?.response?.code ?? 0);
              if (httpStatus === 403) {
                setHlsError(
                  "This stream source was rejected by proxy security rules (HTTP 403). Try switching providers."
                );
              } else if (httpStatus === 401) {
                setHlsError("Stream session expired. Click Retry Playback to refresh.");
              } else {
                setHlsError(
                  `Playback failed: ${
                    data.details ?? data.type ?? "Unknown HLS error"
                  }`
                );
              }
            }
          }
        });
      } else if (videoEl.canPlayType("application/vnd.apple.mpegurl")) {
        setQualityPlaybackMode("native-hls");
        videoEl.src = currentSourceUrl;
        videoEl.addEventListener(
          "loadedmetadata",
          () => {
            if (isSubscribed) {
              setHlsLoading(false);
              updateDetectedVideoResolution();
              applyInitialSeek();
            }
          },
          { once: true }
        );
        videoEl.addEventListener(
          "error",
          () => {
            if (isSubscribed) {
              setHlsLoading(false);
              setHlsError("Playback error on native video player.");
            }
          },
          { once: true }
        );
      } else {
        if (isSubscribed) {
          setQualityPlaybackMode("unknown");
          setHlsLoading(false);
          setHlsError("Your browser does not support HLS video streaming.");
        }
      }
    }

    initPlayback();

    return () => {
      isSubscribed = false;
      videoEl.removeEventListener("timeupdate", onTimeUpdate);
      videoEl.removeEventListener("play", onPlay);
      videoEl.removeEventListener("pause", onPause);
      videoEl.removeEventListener("ended", onEnded);
      videoEl.removeEventListener("volumechange", onVolumeChange);
      videoEl.removeEventListener("loadedmetadata", onLoadedMetadata);
      videoEl.removeEventListener("resize", updateDetectedVideoResolution);
      videoEl.textTracks?.removeEventListener?.("addtrack", onNativeTrackListChange);
      videoEl.textTracks?.removeEventListener?.("removetrack", onNativeTrackListChange);
      if (hlsRef.current) {
        hlsRef.current.destroy();
        hlsRef.current = null;
      }
      try {
        videoEl.pause();
        videoEl.removeAttribute("src");
        videoEl.load();
      } catch {
        // Ignore teardown reset errors
      }
    };
  }, [
    selectedProvider,
    selectedLanguage,
    streamSourceUrl,
    isDirectMp4,
    directMp4QualityOptions.length,
    pendingSeekSeconds,
    playbackRate,
    sdkActiveUnit?.number,
    currentEpisodeNumber,
    desiredStartEpisode,
    currentEpTitle,
    persistTimestampProgress,
    progress,
    updateProgress,
    totalEpCount,
  ]);

  // Ensure a single PlayerAudioEnhancer instance exists and stays in sync across source changes
  const getAudioEnhancer = useCallback(() => {
    if (!audioEnhancerRef.current) {
      audioEnhancerRef.current = new PlayerAudioEnhancer({
        onStateChange: (nextState) => setAudioEnhancerState(nextState),
      });
    }
    return audioEnhancerRef.current;
  }, []);

  useEffect(() => {
    const enhancer = getAudioEnhancer();
    void enhancer.sync({
      videoEl: sdkError || hlsError ? null : videoRef.current,
      sourceUrl: streamSourceUrl,
      isOfficial,
      boostPercent: playbackPreferences.audioBoostPercent,
      autoLoudness: playbackPreferences.autoLoudness,
      fromUserGesture: false,
    });
  }, [
    getAudioEnhancer,
    streamSourceUrl,
    isOfficial,
    sdkError,
    hlsError,
    playbackPreferences.audioBoostPercent,
    playbackPreferences.autoLoudness,
  ]);

  // Load & safely parse external VTT/SRT subtitle track when selected
  useEffect(() => {
    if (
      !activeSubtitleTrack ||
      activeSubtitleTrack.sourceKind !== "external" ||
      !activeSubtitleTrack.src
    ) {
      setParsedExternalCues([]);
      setSubtitleLoading(false);
      setSubtitleError(null);
      return;
    }

    const trackSrc = activeSubtitleTrack.src;
    if (!isSafeSubtitleUrl(trackSrc)) {
      setParsedExternalCues([]);
      setSubtitleLoading(false);
      setSubtitleError("Blocked unsafe subtitle source URL.");
      return;
    }

    const controller = new AbortController();
    let cancelled = false;
    setSubtitleLoading(true);
    setSubtitleError(null);
    setParsedExternalCues([]);

    (async () => {
      try {
        const res = await fetch(trackSrc, {
          signal: controller.signal,
          credentials: "same-origin",
        });
        if (!res.ok) {
          throw new Error(`HTTP ${res.status}`);
        }
        const declaredLength = Number.parseInt(
          res.headers.get("content-length") || "",
          10
        );
        if (
          Number.isFinite(declaredLength) &&
          declaredLength > MAX_SUBTITLE_TEXT_BYTES
        ) {
          throw new Error("Subtitle file exceeds size limit.");
        }
        const rawText = await res.text();
        if (cancelled) return;
        if (rawText.length > MAX_SUBTITLE_TEXT_BYTES) {
          throw new Error("Subtitle file exceeds size limit.");
        }
        const cues = parseSubtitleContent(rawText);
        setParsedExternalCues(cues);
        if (cues.length === 0) {
          setSubtitleError("No readable cues found in this subtitle track.");
        }
      } catch (err) {
        if (cancelled || controller.signal.aborted) return;
        setParsedExternalCues([]);
        setSubtitleError(
          err instanceof Error && err.message.includes("size limit")
            ? "Subtitle file is too large to load."
            : "Could not load this subtitle track."
        );
      } finally {
        if (!cancelled) {
          setSubtitleLoading(false);
        }
      }
    })();

    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [activeSubtitleTrack]);

  // Synchronize HLS & native HTML5 <video> textTracks into our sanitized plain-text overlay
  useEffect(() => {
    const videoEl = videoRef.current;
    const hls = hlsRef.current;

    // Disable all native tracks from browser-native rendering so we never double-render
    if (videoEl?.textTracks) {
      for (let i = 0; i < videoEl.textTracks.length; i++) {
        videoEl.textTracks[i].mode = "disabled";
      }
    }

    if (!activeSubtitleTrack) {
      if (hls) {
        try {
          hls.subtitleTrack = -1;
          hls.subtitleDisplay = false;
        } catch {
          // Ignore HLS state errors during teardown
        }
      }
      setActiveNativeCues([]);
      return;
    }

    if (activeSubtitleTrack.sourceKind === "external") {
      if (hls) {
        try {
          hls.subtitleTrack = -1;
          hls.subtitleDisplay = false;
        } catch {
          // Ignore
        }
      }
      setActiveNativeCues([]);
      return;
    }

    let boundTrack: TextTrack | null = null;
    const readActiveNativeCues = (tt: TextTrack) => {
      if (!tt.activeCues || tt.activeCues.length === 0) {
        setActiveNativeCues([]);
        return;
      }
      const next: SubtitleCue[] = [];
      for (let i = 0; i < tt.activeCues.length; i++) {
        const cue = tt.activeCues[i] as VTTCue | undefined;
        const text = sanitizeSubtitleCueText(String(cue?.text ?? ""));
        if (text) {
          next.push({
            id: `native-cue-${i}`,
            startSeconds: Number(cue?.startTime ?? 0),
            endSeconds: Number(cue?.endTime ?? 0),
            text,
          });
        }
      }
      setActiveNativeCues(next);
    };

    const onCueChange = () => {
      if (boundTrack) readActiveNativeCues(boundTrack);
    };

    const bindTargetTextTrack = () => {
      if (!videoEl?.textTracks || videoEl.textTracks.length === 0) return;

      // Ensure no track renders natively (prevents double subtitles)
      for (let i = 0; i < videoEl.textTracks.length; i++) {
        videoEl.textTracks[i].mode = "disabled";
      }

      let matched: TextTrack | null = null;
      if (
        activeSubtitleTrack.sourceKind === "hls" &&
        typeof activeSubtitleTrack.hlsTrackIndex === "number"
      ) {
        const hlsTrackMeta = Array.isArray(hls?.subtitleTracks)
          ? hls.subtitleTracks[activeSubtitleTrack.hlsTrackIndex]
          : undefined;
        const tracksArr = Array.from(videoEl.textTracks);
        if (hlsTrackMeta) {
          matched =
            tracksArr.find(
              (tt) =>
                (hlsTrackMeta.name && tt.label === hlsTrackMeta.name) ||
                (hlsTrackMeta.id !== undefined &&
                  tt.id === String(hlsTrackMeta.id))
            ) ??
            tracksArr.find(
              (tt) =>
                hlsTrackMeta.lang &&
                tt.language.toLowerCase() ===
                  String(hlsTrackMeta.lang).toLowerCase()
            ) ??
            null;
        }
        if (!matched) {
          const fallbackIdx = Math.min(
            activeSubtitleTrack.hlsTrackIndex,
            tracksArr.length - 1
          );
          matched = tracksArr[fallbackIdx] ?? null;
        }
      } else if (
        activeSubtitleTrack.sourceKind === "native" &&
        typeof activeSubtitleTrack.nativeTrackIndex === "number"
      ) {
        matched =
          videoEl.textTracks[activeSubtitleTrack.nativeTrackIndex] ?? null;
      }

      if (boundTrack && boundTrack !== matched) {
        boundTrack.removeEventListener("cuechange", onCueChange);
        boundTrack.mode = "disabled";
        boundTrack = null;
      }

      if (matched) {
        matched.mode = "hidden";
        if (boundTrack !== matched) {
          boundTrack = matched;
          matched.addEventListener("cuechange", onCueChange);
        }
        readActiveNativeCues(matched);
      }
    };

    if (
      activeSubtitleTrack.sourceKind === "hls" &&
      hls &&
      typeof activeSubtitleTrack.hlsTrackIndex === "number"
    ) {
      try {
        hls.subtitleDisplay = false;
        hls.subtitleTrack = activeSubtitleTrack.hlsTrackIndex;
      } catch {
        // Ignore
      }
      bindTargetTextTrack();
    } else if (activeSubtitleTrack.sourceKind === "native") {
      bindTargetTextTrack();
    }

    const onTracksChanged = () => bindTargetTextTrack();
    const onSeeked = () => {
      if (boundTrack) readActiveNativeCues(boundTrack);
    };
    const onHlsSubtitleEvent = () => bindTargetTextTrack();

    videoEl?.textTracks?.addEventListener?.("addtrack", onTracksChanged);
    videoEl?.addEventListener?.("seeked", onSeeked);
    hls?.on?.("hlsSubtitleTrackSwitch", onHlsSubtitleEvent);
    hls?.on?.("hlsCuesParsed", onHlsSubtitleEvent);

    return () => {
      videoEl?.textTracks?.removeEventListener?.("addtrack", onTracksChanged);
      videoEl?.removeEventListener?.("seeked", onSeeked);
      hls?.off?.("hlsSubtitleTrackSwitch", onHlsSubtitleEvent);
      hls?.off?.("hlsCuesParsed", onHlsSubtitleEvent);
      if (boundTrack) {
        boundTrack.removeEventListener("cuechange", onCueChange);
        boundTrack.mode = "disabled";
      }
    };
  }, [activeSubtitleTrack, hlsSubtitleTracks, nativeSubtitleTracks]);

  // Compute active plain-text cues to display in the cinematic overlay
  const activeDisplayCues: SubtitleCue[] = useMemo(() => {
    if (!activeSubtitleTrack) return [];
    if (activeSubtitleTrack.sourceKind === "external") {
      return getActiveCuesAtTime(parsedExternalCues, currentTime);
    }
    return activeNativeCues;
  }, [activeSubtitleTrack, parsedExternalCues, currentTime, activeNativeCues]);

  const subtitleOverlayStyle = useMemo(
    () => getSubtitleOverlayStyleClasses(subtitlePreferences),
    [subtitlePreferences]
  );

  // User subtitle control handlers (explicit override + persistent preference)
  const handleSelectSubtitleTrack = useCallback(
    (track: NormalizedSubtitleTrack) => {
      manualSubtitleOverrideSourceRef.current = subtitleSourceKey;
      setActiveSubtitleTrackId(track.id);
      updateSubtitlePreferences((prev) => ({
        ...prev,
        enabled: true,
        preferredLanguage:
          track.languageCode !== "und"
            ? track.languageCode
            : prev.preferredLanguage,
      }));
    },
    [subtitleSourceKey, updateSubtitlePreferences]
  );

  const handleDisableSubtitles = useCallback(() => {
    manualSubtitleOverrideSourceRef.current = subtitleSourceKey;
    setActiveSubtitleTrackId(null);
    setParsedExternalCues([]);
    setActiveNativeCues([]);
    setSubtitleError(null);
    updateSubtitlePreferences((prev) => ({
      ...prev,
      enabled: false,
    }));
  }, [subtitleSourceKey, updateSubtitlePreferences]);

  const handleToggleSubtitlesQuick = useCallback(() => {
    if (subtitleTracks.length === 0) {
      setIsSubtitleMenuOpen((prev) => !prev);
      setIsSettingsOpen(false);
      return;
    }
    if (activeSubtitleTrackId) {
      handleDisableSubtitles();
      return;
    }
    const candidateId =
      resolveInitialSubtitleTrackId(subtitleTracks, {
        ...subtitlePreferences,
        enabled: true,
      }) ?? subtitleTracks[0].id;
    const chosen = subtitleTracks.find((t) => t.id === candidateId);
    if (chosen) {
      handleSelectSubtitleTrack(chosen);
    }
  }, [
    subtitleTracks,
    activeSubtitleTrackId,
    handleDisableSubtitles,
    subtitlePreferences,
    handleSelectSubtitleTrack,
  ]);

  // Controls auto-hide on inactivity during playback
  const revealControls = useCallback(() => {
    setControlsVisible(true);
    if (controlsHideTimerRef.current) {
      clearTimeout(controlsHideTimerRef.current);
    }
    if (
      isPlaying &&
      !isEpisodePanelOpen &&
      !isSettingsOpen &&
      !isSubtitleMenuOpen
    ) {
      controlsHideTimerRef.current = setTimeout(() => {
        setControlsVisible(false);
      }, 3200);
    }
  }, [isPlaying, isEpisodePanelOpen, isSettingsOpen, isSubtitleMenuOpen]);

  useEffect(() => {
    if (
      !isPlaying ||
      isEpisodePanelOpen ||
      isSettingsOpen ||
      isSubtitleMenuOpen
    ) {
      setControlsVisible(true);
      if (controlsHideTimerRef.current) {
        clearTimeout(controlsHideTimerRef.current);
      }
    } else {
      revealControls();
    }
    return () => {
      if (controlsHideTimerRef.current) {
        clearTimeout(controlsHideTimerRef.current);
      }
    };
  }, [
    isPlaying,
    isEpisodePanelOpen,
    isSettingsOpen,
    isSubtitleMenuOpen,
    revealControls,
  ]);

  // Playback control actions
  const wakeAudioEnhancerFromGesture = useCallback(() => {
    const videoEl = videoRef.current;
    if (!videoEl || isOfficial) return;
    const enhancer = getAudioEnhancer();
    const prefs = playbackPreferencesRef.current;
    if (
      prefs.audioBoostPercent > AUDIO_BOOST_MIN_PERCENT ||
      prefs.autoLoudness
    ) {
      void enhancer.sync({
        videoEl,
        sourceUrl: streamSourceUrl,
        isOfficial: false,
        boostPercent: prefs.audioBoostPercent,
        autoLoudness: prefs.autoLoudness,
        fromUserGesture: true,
      });
    } else {
      void enhancer.resumeIfSuspended();
    }
  }, [getAudioEnhancer, isOfficial, streamSourceUrl]);

  const togglePlayPause = useCallback(() => {
    const videoEl = videoRef.current;
    if (!videoEl || isOfficial) return;
    if (videoEl.paused) {
      wakeAudioEnhancerFromGesture();
      void videoEl.play().catch(() => {});
    } else {
      videoEl.pause();
    }
  }, [isOfficial, wakeAudioEnhancerFromGesture]);

  const seekBySeconds = useCallback(
    (deltaSeconds: number) => {
      const videoEl = videoRef.current;
      if (!videoEl || isOfficial) return;
      const maxDur = Number.isFinite(videoEl.duration)
        ? videoEl.duration
        : duration;
      const nextTime = Math.min(
        Math.max((videoEl.currentTime || 0) + deltaSeconds, 0),
        maxDur > 0 ? maxDur : Infinity
      );
      videoEl.currentTime = nextTime;
      setCurrentTime(nextTime);
    },
    [isOfficial, duration]
  );

  const handleSeekInput = useCallback(
    (newTime: number) => {
      const videoEl = videoRef.current;
      if (!videoEl || isOfficial) return;
      videoEl.currentTime = newTime;
      setCurrentTime(newTime);
    },
    [isOfficial]
  );

  const toggleMute = useCallback(() => {
    const videoEl = videoRef.current;
    if (!videoEl || isOfficial) return;
    videoEl.muted = !videoEl.muted;
    setIsMuted(videoEl.muted);
    if (!videoEl.muted) {
      wakeAudioEnhancerFromGesture();
    }
  }, [isOfficial, wakeAudioEnhancerFromGesture]);

  const handleVolumeInput = useCallback(
    (newVol: number) => {
      const videoEl = videoRef.current;
      if (!videoEl || isOfficial) return;
      const clamped = Math.min(Math.max(newVol, 0), 1);
      videoEl.volume = clamped;
      videoEl.muted = clamped === 0;
      setVolume(clamped);
      setIsMuted(clamped === 0);
      if (clamped > 0) {
        wakeAudioEnhancerFromGesture();
      }
    },
    [isOfficial, wakeAudioEnhancerFromGesture]
  );

  const handleSpeedChange = useCallback((rate: number) => {
    setPlaybackRate(rate);
    if (videoRef.current) {
      videoRef.current.playbackRate = rate;
    }
  }, []);

  // Video quality options & live resolution summaries
  const availableQualityOptions: VideoQualityOption[] = useMemo(() => {
    if (qualityPlaybackMode === "hlsjs") return hlsQualityOptions;
    if (qualityPlaybackMode === "direct-mp4-multi")
      return directMp4QualityOptions;
    return [];
  }, [qualityPlaybackMode, hlsQualityOptions, directMp4QualityOptions]);

  const activeQualityOption: VideoQualityOption | null = useMemo(() => {
    if (qualityPlaybackMode === "hlsjs") {
      if (selectedQualityOptionId) {
        return (
          hlsQualityOptions.find((opt) => opt.id === selectedQualityOptionId) ??
          null
        );
      }
      return findQualityOptionByHlsLevelIndex(
        hlsQualityOptions,
        activeHlsLevelIndex
      );
    }
    if (qualityPlaybackMode === "direct-mp4-multi") {
      return (
        directMp4QualityOptions.find(
          (opt) => opt.mp4StreamIndex === selectedMp4StreamIndex
        ) ??
        directMp4QualityOptions[0] ??
        null
      );
    }
    return null;
  }, [
    qualityPlaybackMode,
    selectedQualityOptionId,
    hlsQualityOptions,
    activeHlsLevelIndex,
    directMp4QualityOptions,
    selectedMp4StreamIndex,
  ]);

  const currentDetectedQualityShortLabel = useMemo(() => {
    if (activeQualityOption) return activeQualityOption.shortLabel;
    if (detectedVideoHeight && detectedVideoHeight > 0) {
      return formatQualityHeightLabel(detectedVideoHeight).shortLabel;
    }
    return null;
  }, [activeQualityOption, detectedVideoHeight]);

  const qualityLimitationMessage = useMemo(
    () =>
      getQualityLimitationMessage(
        qualityPlaybackMode,
        availableQualityOptions.length,
        detectedVideoHeight
      ),
    [qualityPlaybackMode, availableQualityOptions.length, detectedVideoHeight]
  );

  const isQualityAutoSelected =
    qualityPlaybackMode === "hlsjs" && selectedQualityOptionId === null;

  const qualitySummaryBadge = useMemo(() => {
    if (qualityPlaybackMode === "hlsjs") {
      if (isQualityAutoSelected) {
        return currentDetectedQualityShortLabel
          ? `Auto (${currentDetectedQualityShortLabel})`
          : "Auto";
      }
      return activeQualityOption?.shortLabel || "Auto";
    }
    if (qualityPlaybackMode === "direct-mp4-multi") {
      return activeQualityOption?.shortLabel || "MP4";
    }
    if (currentDetectedQualityShortLabel) {
      return currentDetectedQualityShortLabel;
    }
    return "Auto";
  }, [
    qualityPlaybackMode,
    isQualityAutoSelected,
    currentDetectedQualityShortLabel,
    activeQualityOption,
  ]);

  const handleSelectQuality = useCallback(
    (selection: "auto" | VideoQualityOption) => {
      if (qualityPlaybackMode === "hlsjs") {
        const result = applyHlsQualitySelection(
          hlsRef.current,
          selection,
          hlsQualityOptions
        );
        if (!result.applied) return;

        setSelectedQualityOptionId(result.selectedOptionId);
        setPreferredQualityUnavailable(false);
        if (
          selection !== "auto" &&
          typeof selection.hlsLevelIndex === "number"
        ) {
          setActiveHlsLevelIndex(selection.hlsLevelIndex);
        }
        updatePlaybackPreferences((prev) => ({
          ...prev,
          preferredQuality:
            selection === "auto"
              ? "auto"
              : (selection.height ?? prev.preferredQuality),
        }));
        return;
      }

      if (
        qualityPlaybackMode === "direct-mp4-multi" &&
        selection !== "auto" &&
        selection.sourceKind === "mp4" &&
        typeof selection.mp4StreamIndex === "number"
      ) {
        const verified = directMp4QualityOptions.find(
          (opt) =>
            opt.id === selection.id &&
            opt.mp4StreamIndex === selection.mp4StreamIndex
        );
        if (!verified) return;
        if (selection.mp4StreamIndex === selectedMp4StreamIndex) return;

        const videoEl = videoRef.current;
        if (videoEl) {
          qualitySwitchResumeRef.current = {
            timeSeconds: videoEl.currentTime || 0,
            wasPlaying: !videoEl.paused,
          };
        }
        setSelectedMp4StreamIndex(selection.mp4StreamIndex);
        setSelectedQualityOptionId(verified.id);
        setPreferredQualityUnavailable(false);
        updatePlaybackPreferences((prev) => ({
          ...prev,
          preferredQuality: verified.height ?? "auto",
        }));
      }
    },
    [
      qualityPlaybackMode,
      hlsQualityOptions,
      directMp4QualityOptions,
      selectedMp4StreamIndex,
      updatePlaybackPreferences,
    ]
  );

  const handleAudioBoostChange = useCallback(
    (rawPercent: number) => {
      const clamped = clampAudioBoostPercent(rawPercent);
      updatePlaybackPreferences((prev) => ({
        ...prev,
        audioBoostPercent: clamped,
      }));
      const enhancer = getAudioEnhancer();
      void enhancer.sync({
        videoEl: sdkError || hlsError ? null : videoRef.current,
        sourceUrl: streamSourceUrl,
        isOfficial,
        boostPercent: clamped,
        autoLoudness: playbackPreferencesRef.current.autoLoudness,
        fromUserGesture: true,
      });
    },
    [
      updatePlaybackPreferences,
      getAudioEnhancer,
      sdkError,
      hlsError,
      streamSourceUrl,
      isOfficial,
    ]
  );

  const handleToggleAutoLoudness = useCallback(() => {
    const nextLoudness = !playbackPreferencesRef.current.autoLoudness;
    updatePlaybackPreferences((prev) => ({
      ...prev,
      autoLoudness: nextLoudness,
    }));
    const enhancer = getAudioEnhancer();
    void enhancer.sync({
      videoEl: sdkError || hlsError ? null : videoRef.current,
      sourceUrl: streamSourceUrl,
      isOfficial,
      boostPercent: playbackPreferencesRef.current.audioBoostPercent,
      autoLoudness: nextLoudness,
      fromUserGesture: true,
    });
  }, [
    updatePlaybackPreferences,
    getAudioEnhancer,
    sdkError,
    hlsError,
    streamSourceUrl,
    isOfficial,
  ]);

  // Native Browser Fullscreen + Immersive Mode synchronization
  const handleToggleFullscreen = useCallback(async () => {
    const container = playerContainerRef.current;
    if (!container || typeof document === "undefined") return;

    try {
      if (!document.fullscreenElement) {
        if (typeof container.requestFullscreen === "function") {
          await container.requestFullscreen();
        }
        setIsFullscreen(true);
        setImmersiveMode(true);
      } else {
        if (typeof document.exitFullscreen === "function") {
          await document.exitFullscreen();
        }
        setIsFullscreen(false);
        setImmersiveMode(false);
      }
    } catch {
      // Fallback if browser blocks Fullscreen API: toggle application immersive mode
      toggleImmersiveMode();
    }
  }, [setImmersiveMode, toggleImmersiveMode]);

  // Listen to native fullscreenchange (e.g. when user presses Escape in browser fullscreen)
  useEffect(() => {
    if (typeof document === "undefined") return;
    const onFullscreenChange = () => {
      const active = Boolean(document.fullscreenElement);
      setIsFullscreen(active);
      // When exiting native fullscreen via Escape or browser control, restore the normal application shell
      if (!active) {
        setImmersiveMode(false);
      }
    };
    document.addEventListener("fullscreenchange", onFullscreenChange);
    return () => {
      document.removeEventListener("fullscreenchange", onFullscreenChange);
    };
  }, [setImmersiveMode]);

  // Keyboard shortcuts handler
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (shouldIgnorePlayerHotkey(e.target)) return;
      if (e.ctrlKey || e.altKey || e.metaKey) return;

      switch (e.key) {
        case " ":
        case "k":
        case "K": {
          if (!isOfficial) {
            e.preventDefault();
            togglePlayPause();
            revealControls();
          }
          break;
        }
        case "ArrowLeft": {
          if (!isOfficial) {
            e.preventDefault();
            seekBySeconds(-10);
            revealControls();
          }
          break;
        }
        case "ArrowRight": {
          if (!isOfficial) {
            e.preventDefault();
            seekBySeconds(10);
            revealControls();
          }
          break;
        }
        case "m":
        case "M": {
          if (!isOfficial) {
            e.preventDefault();
            toggleMute();
            revealControls();
          }
          break;
        }
        case "f":
        case "F": {
          e.preventDefault();
          void handleToggleFullscreen();
          break;
        }
        case "i":
        case "I": {
          e.preventDefault();
          toggleImmersiveMode();
          break;
        }
        case "e":
        case "E": {
          e.preventDefault();
          setIsEpisodePanelOpen((prev) => !prev);
          break;
        }
        case "n":
        case "N": {
          if (hasNextEpisode) {
            e.preventDefault();
            handleNextEpisode();
          }
          break;
        }
        case "p":
        case "P": {
          if (hasPrevEpisode) {
            e.preventDefault();
            handlePrevEpisode();
          }
          break;
        }
        case "c":
        case "C": {
          if (!isOfficial) {
            e.preventDefault();
            handleToggleSubtitlesQuick();
            revealControls();
          }
          break;
        }
        case "<":
        case ",": {
          if (!isOfficial) {
            e.preventDefault();
            const idx = PLAYBACK_SPEEDS.indexOf(
              playbackRate as (typeof PLAYBACK_SPEEDS)[number]
            );
            if (idx > 0) handleSpeedChange(PLAYBACK_SPEEDS[idx - 1]);
            revealControls();
          }
          break;
        }
        case ">":
        case ".": {
          if (!isOfficial) {
            e.preventDefault();
            const idx = PLAYBACK_SPEEDS.indexOf(
              playbackRate as (typeof PLAYBACK_SPEEDS)[number]
            );
            if (idx >= 0 && idx < PLAYBACK_SPEEDS.length - 1) {
              handleSpeedChange(PLAYBACK_SPEEDS[idx + 1]);
            }
            revealControls();
          }
          break;
        }
        case "Escape": {
          if (isEpisodePanelOpen) {
            e.preventDefault();
            setIsEpisodePanelOpen(false);
          } else if (isSubtitleMenuOpen) {
            e.preventDefault();
            setIsSubtitleMenuOpen(false);
          } else if (isSettingsOpen) {
            e.preventDefault();
            setIsSettingsOpen(false);
          } else if (immersiveMode && !document.fullscreenElement) {
            e.preventDefault();
            setImmersiveMode(false);
          }
          break;
        }
      }
    };

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    isOfficial,
    togglePlayPause,
    revealControls,
    seekBySeconds,
    toggleMute,
    handleToggleFullscreen,
    toggleImmersiveMode,
    hasNextEpisode,
    handleNextEpisode,
    hasPrevEpisode,
    handlePrevEpisode,
    handleToggleSubtitlesQuick,
    playbackRate,
    handleSpeedChange,
    isEpisodePanelOpen,
    isSubtitleMenuOpen,
    isSettingsOpen,
    immersiveMode,
    setImmersiveMode,
  ]);

  const isValidOfficialUrl =
    isOfficial && activeOfficialEp
      ? isAllowedEmbedUrl(activeOfficialEp.embedUrl)
      : false;

  const resolvedOfficialEmbedUrl = useMemo(() => {
    if (!isOfficial || !activeOfficialEp || !isValidOfficialUrl) return "";
    return applyYouTubeCaptionHints(
      activeOfficialEp.embedUrl,
      subtitlePreferences
    );
  }, [isOfficial, activeOfficialEp, isValidOfficialUrl, subtitlePreferences]);

  const timelineProgressPct =
    duration > 0 ? Math.min(Math.max((currentTime / duration) * 100, 0), 100) : 0;
  const bufferedProgressPct =
    duration > 0 ? Math.min(Math.max((bufferedEnd / duration) * 100, 0), 100) : 0;

  const resolvedBackHref =
    backHref || (animeSlug ? `/anime/${animeSlug}` : undefined);

  return (
    <div
      className={
        immersiveMode
          ? "fixed inset-0 z-50 flex h-screen w-screen flex-col bg-black"
          : "flex flex-col gap-5"
      }
    >
      {/* Offline server advisory notice (shown above player in normal mode when SDK server is offline for episodic anime) */}
      {!immersiveMode &&
        ENABLE_ANIMESDK &&
        !isOfficial &&
        !isMovie &&
        sdkServerOnline === false && (
          <div className="flex items-start gap-2.5 rounded-xl border border-amber-500/20 bg-amber-500/5 p-3 text-xs text-amber-500">
            <Server className="h-4 w-4 shrink-0 mt-0.5" />
            <div>
              <span className="font-semibold">Streaming Server Offline: </span>
              The unified streaming server is not currently running on port 4000.
              To enable in-site playback, run:{" "}
              <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-[11px] text-foreground">
                npm run sdk:server
              </code>
            </div>
          </div>
        )}

      {/* ==================================================================== */}
      {/* CINEMATIC VIDEO PLAYER CONTAINER (STAYS MOUNTED ACROSS ALL MODES)    */}
      {/* ==================================================================== */}
      <div
        ref={playerContainerRef}
        onMouseMove={revealControls}
        onTouchStart={revealControls}
        data-immersive-mode={immersiveMode ? "true" : "false"}
        className={`group/player relative w-full overflow-hidden bg-black select-none ${
          immersiveMode
            ? "h-full w-full flex-1 rounded-none border-0"
            : "aspect-video rounded-2xl border border-border shadow-2xl"
        }`}
      >
        {/* ---------------------------------------------------------------- */}
        {/* VIDEO SURFACE (ALWAYS MOUNTED — NEVER PUSHED OR RESIZED BY DRAWER)*/}
        {/* ---------------------------------------------------------------- */}
        {isUnreleased ? (
          <div className="flex h-full w-full flex-col items-center justify-center p-6 text-center text-muted-foreground">
            <AlertCircle className="mb-3 h-10 w-10 text-amber-400" />
            <p className="text-base font-bold text-foreground">
              This Anime Has Not Released Yet
            </p>
            <p className="mt-1 max-w-md text-xs sm:text-sm text-muted-foreground">
              {title} is scheduled as an upcoming release. Episodes will become
              playable once the broadcast begins.
            </p>
            {resolvedBackHref && (
              <Link
                href={resolvedBackHref}
                className="mt-4 inline-flex items-center gap-1.5 rounded-xl bg-primary px-4 py-2 text-xs font-bold text-primary-foreground shadow-md shadow-primary/25 hover:brightness-110"
              >
                <ArrowLeft className="h-3.5 w-3.5" />
                <span>Back to Anime Details</span>
              </Link>
            )}
          </div>
        ) : (
          <>
            {/* Loading overlay for official iframe */}
            {isOfficial && iframeLoading && (
              <div className="absolute inset-0 z-10 flex flex-col items-center justify-center bg-black/80 text-muted-foreground backdrop-blur-sm">
                <Loader2 className="h-9 w-9 animate-spin text-primary mb-2.5" />
                <p className="text-xs font-medium text-zinc-300">
                  Loading official player stream...
                </p>
              </div>
            )}

            {/* Loading overlay for AnimeSDK/Anivexa resolution / HLS */}
            {!isOfficial && (sdkLoading || hlsLoading) && (
              <div className="absolute inset-0 z-10 flex flex-col items-center justify-center bg-black/80 text-muted-foreground backdrop-blur-sm">
                <Loader2 className="h-9 w-9 animate-spin text-primary mb-2.5" />
                <p className="text-xs font-medium text-zinc-300">
                  {sdkLoading
                    ? isMovie
                      ? `Checking available movie sources for ${titleEnglish || title}...`
                      : `Resolving ${
                          selectedProvider === "auto"
                            ? "fastest stream"
                            : selectedProvider
                        } (${selectedLanguage.toUpperCase()}) — Episode ${currentEpisodeNumber}...`
                    : "Buffering video stream..."}
                </p>
              </div>
            )}

            {/* CASE A: Official Stream (YouTube IFrame) */}
            {isOfficial && (
              <>
                {!isValidOfficialUrl || iframeError ? (
                  <div className="flex h-full w-full flex-col items-center justify-center p-6 text-center text-muted-foreground">
                    <AlertCircle className="mb-2.5 h-9 w-9 text-destructive" />
                    <p className="text-sm sm:text-base font-bold text-foreground">
                      Official Video Stream Unavailable
                    </p>
                    <p className="mt-1 text-xs max-w-md text-muted-foreground">
                      No authorized official embed is available for this episode
                      or third-party embedding is disabled.
                    </p>
                    {ENABLE_ANIMESDK && (
                      <Button
                        variant="default"
                        size="sm"
                        onClick={() => setSelectedProvider("auto")}
                        className="mt-4 text-xs"
                      >
                        Switch to Auto Provider Race
                      </Button>
                    )}
                  </div>
                ) : (
                  <iframe
                    key={resolvedOfficialEmbedUrl}
                    src={resolvedOfficialEmbedUrl}
                    title={`${title} - Official Video`}
                    loading="lazy"
                    referrerPolicy="strict-origin-when-cross-origin"
                    sandbox="allow-scripts allow-same-origin allow-presentation allow-popups"
                    allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share"
                    allowFullScreen
                    onLoad={() => setIframeLoading(false)}
                    onError={() => {
                      setIframeLoading(false);
                      setIframeError(true);
                    }}
                    className="absolute inset-0 h-full w-full border-0"
                  />
                )}
              </>
            )}

            {/* CASE B: Anivexa / AnimeSDK Stream (HTML5 Video + HLS.js / MP4) */}
            {!isOfficial && (
              <>
                {sdkError || hlsError ? (
                  <div
                    data-testid={isMovie ? "movie-unavailable-state" : "playback-error-state"}
                    data-dub-unavailable={!isMovie && selectedLanguage === "dub" ? "true" : undefined}
                    className="flex h-full w-full flex-col items-center justify-center p-6 text-center text-muted-foreground"
                  >
                    {isMovie ? (
                      <Film className="mb-2.5 h-9 w-9 text-amber-400" />
                    ) : (
                      <AlertCircle className="mb-2.5 h-9 w-9 text-destructive" />
                    )}
                    <p className="text-sm sm:text-base font-bold text-foreground">
                      {isMovie
                        ? "Movie Playback Unavailable"
                        : selectedLanguage === "dub"
                        ? "Dub Audio Unavailable"
                        : "Playback Resolution Failed"}
                    </p>
                    <p className="mt-1 text-xs max-w-md text-muted-foreground">
                      {sanitizePlaybackErrorMessage(sdkError || hlsError, {
                        isMovie,
                      })}
                    </p>
                    <div className="mt-4 flex flex-wrap items-center justify-center gap-2">
                      {resolvedBackHref && isMovie && (
                        <Link
                          href={resolvedBackHref}
                          className="inline-flex h-8 items-center gap-1.5 rounded-md bg-primary px-3 text-xs font-semibold text-primary-foreground shadow-sm hover:brightness-110"
                        >
                          <ArrowLeft className="h-3.5 w-3.5" />
                          <span>Back to Movie Details</span>
                        </Link>
                      )}
                      <Button
                        variant="outline"
                        size="sm"
                        disabled={sdkLoading}
                        onClick={() =>
                          resolveSdk(
                            selectedProvider,
                            currentEpisodeNumber,
                            selectedLanguage,
                            true
                          )
                        }
                        className="text-xs"
                      >
                        <RefreshCw className="mr-1.5 h-3.5 w-3.5" />
                        Retry Playback
                      </Button>
                      {!isMovie && selectedLanguage === "dub" && (
                        <Button
                          variant="secondary"
                          size="sm"
                          onClick={() => setSelectedLanguage("sub")}
                          className="text-xs"
                        >
                          Try SUB Audio
                        </Button>
                      )}
                      {!isMovie && selectedProvider !== "auto" && (
                        <Button
                          variant="default"
                          size="sm"
                          onClick={() => setSelectedProvider("auto")}
                          className="text-xs"
                        >
                          Switch to Auto Race
                        </Button>
                      )}
                      {hasOfficialStream && (
                        <Button
                          variant="secondary"
                          size="sm"
                          onClick={() => setSelectedProvider("official")}
                          className="text-xs"
                        >
                          Use Official Stream
                        </Button>
                      )}
                    </div>
                  </div>
                ) : (
                  <>
                    <video
                      ref={videoRef}
                      onClick={() => {
                        if (isSubtitleMenuOpen || isSettingsOpen) {
                          setIsSubtitleMenuOpen(false);
                          setIsSettingsOpen(false);
                          return;
                        }
                        togglePlayPause();
                      }}
                      onDoubleClick={() => void handleToggleFullscreen()}
                      playsInline
                      crossOrigin="anonymous"
                      className="absolute inset-0 h-full w-full bg-black object-contain cursor-pointer"
                    />
                    {/* Sanitized plain-text multilingual subtitle overlay (zero HTML injection) */}
                    {activeSubtitleTrack && activeDisplayCues.length > 0 && (
                      <div
                        data-testid="subtitle-overlay"
                        aria-live="polite"
                        aria-atomic="true"
                        className={`pointer-events-none absolute inset-x-4 z-[15] flex flex-col items-center gap-1 text-center transition-all duration-200 sm:inset-x-10 ${
                          controlsVisible ||
                          isEpisodePanelOpen ||
                          isSettingsOpen ||
                          isSubtitleMenuOpen
                            ? "bottom-16 sm:bottom-20"
                            : "bottom-5 sm:bottom-9"
                        }`}
                      >
                        {activeDisplayCues.map((cue) => (
                          <div
                            key={cue.id}
                            className={`max-w-3xl whitespace-pre-line rounded-lg px-3 py-1 font-semibold text-white tracking-wide ${subtitleOverlayStyle.boxClass} ${subtitleOverlayStyle.textClass}`}
                          >
                            {cue.text}
                          </div>
                        ))}
                      </div>
                    )}
                  </>
                )}
              </>
            )}
          </>
        )}

        {/* ---------------------------------------------------------------- */}
        {/* TOP PLAYER OVERLAY CONTROLS (TITLE, PREV/NEXT, SUB/DUB, EPISODES)*/}
        {/* ---------------------------------------------------------------- */}
        <div
          className={`pointer-events-none absolute inset-x-0 top-0 z-20 bg-gradient-to-b from-black/85 via-black/45 to-transparent px-3.5 pt-3 pb-8 sm:px-5 sm:pt-4 transition-opacity duration-300 ${
            controlsVisible ||
            isEpisodePanelOpen ||
            isSettingsOpen ||
            isSubtitleMenuOpen
              ? "opacity-100"
              : "opacity-0"
          }`}
        >
          <div className="pointer-events-auto flex flex-wrap items-start justify-between gap-3">
            {/* Top-Left: Back Arrow + Stacked Anime Title & Episode Info */}
            <div className="flex items-center gap-2.5 sm:gap-3 min-w-0">
              {resolvedBackHref && (
                <Link
                  href={resolvedBackHref}
                  onClick={() => setImmersiveMode(false)}
                  aria-label="Back to anime detail page"
                  className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-black/55 text-white ring-1 ring-white/15 backdrop-blur-md transition-colors hover:bg-primary hover:text-primary-foreground"
                >
                  <ArrowLeft className="h-4 w-4" />
                </Link>
              )}

              <div className="min-w-0">
                <p className="truncate text-[11px] sm:text-xs font-medium text-zinc-300 drop-shadow">
                  {title}
                </p>
                <h1 className="truncate text-xs sm:text-base font-extrabold tracking-tight text-white drop-shadow">
                  {isMovie
                    ? `Feature Film • ${currentEpTitle}`
                    : `E${currentEpisodeNumber} • ${currentEpTitle}`}
                </h1>
              </div>
            </div>

            {/* Top-Right: Prev/Next Episode, SUB/DUB Pill, Episodes Drawer Button, Settings & Provider Switcher */}
            <div className="flex flex-col items-end gap-2">
              <div className="flex flex-wrap items-center gap-1.5 sm:gap-2">
                {/* Previous & Next Episode (strictly hidden for feature-length movies) */}
                {!isMovie && (
                  <>
                    <button
                      type="button"
                      onClick={handlePrevEpisode}
                      disabled={!hasPrevEpisode}
                      aria-label="Previous episode"
                      title="Previous episode (P)"
                      className="flex h-8 w-8 items-center justify-center rounded-full bg-black/55 text-zinc-200 ring-1 ring-white/15 backdrop-blur-md transition-colors hover:bg-primary hover:text-primary-foreground disabled:opacity-35 disabled:pointer-events-none"
                    >
                      <ChevronLeft className="h-4 w-4" />
                    </button>

                    <button
                      type="button"
                      onClick={handleNextEpisode}
                      disabled={!hasNextEpisode}
                      aria-label="Next episode"
                      title="Next episode (N)"
                      className="flex h-8 w-8 items-center justify-center rounded-full bg-black/55 text-zinc-200 ring-1 ring-white/15 backdrop-blur-md transition-colors hover:bg-primary hover:text-primary-foreground disabled:opacity-35 disabled:pointer-events-none"
                    >
                      <ChevronRight className="h-4 w-4" />
                    </button>
                  </>
                )}

                {/* SUB / DUB Selection Pill (when AnimeSDK/Anivexa audio tracks are active) */}
                {ENABLE_ANIMESDK && !isOfficial && !isMovie && (
                  <div
                    role="group"
                    aria-label="Audio track language"
                    className="inline-flex items-center rounded-full bg-black/65 p-0.5 ring-1 ring-white/15 backdrop-blur-md"
                  >
                    <button
                      type="button"
                      onClick={() => setSelectedLanguage("sub")}
                      className={`rounded-full px-2.5 py-1 text-[11px] font-bold uppercase transition-colors ${
                        selectedLanguage === "sub"
                          ? "bg-primary text-primary-foreground shadow-sm"
                          : "text-zinc-300 hover:text-white"
                      }`}
                    >
                      SUB
                    </button>
                    <button
                      type="button"
                      onClick={() => setSelectedLanguage("dub")}
                      className={`rounded-full px-2.5 py-1 text-[11px] font-bold uppercase transition-colors ${
                        selectedLanguage === "dub"
                          ? "bg-primary text-primary-foreground shadow-sm"
                          : "text-zinc-300 hover:text-white"
                      }`}
                    >
                      DUB
                    </button>
                  </div>
                )}

                {/* EPISODES BUTTON (Opens Slide-Out Panel from the LEFT — episodic anime only) */}
                {!isMovie && (
                  <button
                    type="button"
                    data-testid="episodes-drawer-trigger"
                    aria-label="Toggle episode panel"
                    aria-expanded={isEpisodePanelOpen}
                    aria-controls="nayozu-left-episode-panel"
                    title="Episodes (E)"
                    onClick={() => {
                      setIsSettingsOpen(false);
                      setIsEpisodePanelOpen((prev) => !prev);
                    }}
                    className={`inline-flex h-8 items-center gap-1.5 rounded-full px-3 text-xs font-bold ring-1 backdrop-blur-md transition-all ${
                      isEpisodePanelOpen
                        ? "bg-primary text-primary-foreground ring-primary shadow-lg shadow-primary/30"
                        : "bg-black/65 text-white ring-white/15 hover:bg-primary hover:text-primary-foreground"
                    }`}
                  >
                    <ListVideo className="h-4 w-4" />
                    <span className="hidden sm:inline">Episodes</span>
                  </button>
                )}

                {/* Player Settings Gear Button */}
                <button
                  type="button"
                  data-testid="player-settings-gear"
                  aria-label="Player settings"
                  aria-expanded={isSettingsOpen}
                  title="Player settings"
                  onClick={() => {
                    setIsEpisodePanelOpen(false);
                    setIsSubtitleMenuOpen(false);
                    setIsSettingsOpen((prev) => !prev);
                  }}
                  className={`flex h-8 w-8 items-center justify-center rounded-full ring-1 backdrop-blur-md transition-colors ${
                    isSettingsOpen
                      ? "bg-primary text-primary-foreground ring-primary"
                      : "bg-black/65 text-zinc-200 ring-white/15 hover:bg-primary hover:text-primary-foreground"
                  }`}
                >
                  <Settings className="h-4 w-4" />
                </button>
              </div>

              {/* Compact Provider Pill (Episodic anime providers only; movies use dedicated movie resolution/official embeds) */}
              {ENABLE_ANIMESDK && !isMovie && (
                <div className="inline-flex items-center gap-2 rounded-full bg-black/75 px-3 py-1 text-[11px] text-zinc-200 ring-1 ring-white/15 backdrop-blur-md">
                  <span className="inline-flex items-center gap-1.5 font-semibold text-white">
                    <span
                      className={`h-2 w-2 rounded-full ${
                        sdkServerOnline === false
                          ? "bg-rose-400"
                          : "bg-emerald-400"
                      }`}
                    />
                    <span>
                      {isOfficial
                        ? "Official"
                        : resolvedProvider ||
                          (selectedProvider === "auto"
                            ? "Auto Race"
                            : selectedProvider)}
                    </span>
                  </span>

                  <select
                    aria-label="Select streaming provider"
                    value={selectedProvider}
                    onChange={(e) => setSelectedProvider(e.target.value)}
                    className="h-6 rounded-full border border-white/15 bg-zinc-900/90 px-2.5 text-[11px] font-medium text-white focus:outline-none focus:ring-1 focus:ring-primary"
                  >
                    <option value="auto">Auto</option>
                    {hasOfficialStream && (
                      <option value="official">Official Stream</option>
                    )}
                    {ANIMESDK_PROVIDERS.filter((p) => p.id !== "auto").map(
                      (p) => {
                        const meta = providerList.find(
                          (item) => item.id === p.id
                        );
                        const isAvailable = meta ? meta.available : true;
                        return (
                          <option
                            key={p.id}
                            value={p.id}
                            disabled={meta ? !isAvailable : false}
                          >
                            {p.name}
                            {meta?.emaSeconds
                              ? ` (${meta.emaSeconds.toFixed(1)}s)`
                              : ""}
                            {meta && !isAvailable ? " (Offline)" : ""}
                          </option>
                        );
                      }
                    )}
                  </select>

                  {!isOfficial && (
                    <button
                      type="button"
                      disabled={sdkLoading}
                      onClick={() =>
                        resolveSdk(
                          selectedProvider,
                          currentEpisodeNumber,
                          selectedLanguage
                        )
                      }
                      className="font-semibold text-zinc-300 hover:text-primary transition-colors disabled:opacity-40"
                    >
                      Switch
                    </button>
                  )}
                </div>
              )}
            </div>
          </div>
        </div>

        {/* ---------------------------------------------------------------- */}
        {/* PLAYER SETTINGS POPOVER (QUALITY, AUDIO BOOST, SPEED, SUBTITLES) */}
        {/* ---------------------------------------------------------------- */}
        {isSettingsOpen && (
          <div
            role="dialog"
            aria-label="Player settings menu"
            data-testid="player-settings-menu"
            className="absolute right-2 bottom-12 sm:right-5 sm:bottom-20 z-30 w-72 sm:w-80 max-w-[calc(100%-1rem)] max-h-[calc(100%-3.5rem)] sm:max-h-[calc(100%-5.5rem)] overflow-y-auto overscroll-contain rounded-2xl border border-white/15 bg-[#0e111d]/95 p-3 sm:p-4 text-xs text-zinc-200 shadow-2xl backdrop-blur-xl space-y-3.5"
          >
            <div className="flex items-center justify-between border-b border-white/10 pb-2">
              <span className="font-bold text-white">Player Settings</span>
              <button
                type="button"
                onClick={() => setIsSettingsOpen(false)}
                aria-label="Close settings"
                className="rounded-lg p-1 text-zinc-400 hover:bg-white/10 hover:text-white"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>

            {/* Video Quality Selector */}
            <div
              data-testid="quality-settings-section"
              className="space-y-1.5"
            >
              <div className="flex items-center justify-between gap-2">
                <span className="text-[11px] font-semibold uppercase tracking-wider text-zinc-400">
                  Video Quality
                </span>
                <span
                  data-testid="quality-current-badge"
                  className="rounded-md bg-white/10 px-1.5 py-0.5 text-[10px] font-semibold text-zinc-200"
                >
                  {isOfficial ? "Official" : qualitySummaryBadge}
                </span>
              </div>

              {qualityPlaybackMode === "hlsjs" &&
              availableQualityOptions.length > 1 ? (
                <div
                  role="listbox"
                  aria-label="Available video resolutions"
                  className="flex flex-col gap-1"
                >
                  <button
                    type="button"
                    role="option"
                    data-testid="quality-option-auto"
                    aria-selected={isQualityAutoSelected}
                    onClick={() => handleSelectQuality("auto")}
                    className={`flex min-h-[32px] items-center justify-between rounded-lg px-2.5 py-1.5 text-left font-semibold transition-colors ${
                      isQualityAutoSelected
                        ? "bg-primary text-primary-foreground"
                        : "bg-white/5 text-zinc-200 hover:bg-white/10"
                    }`}
                  >
                    <span className="truncate">
                      Auto
                      {isQualityAutoSelected && currentDetectedQualityShortLabel
                        ? ` (${currentDetectedQualityShortLabel})`
                        : ""}
                    </span>
                    <div className="flex items-center gap-1.5 shrink-0">
                      <span
                        className={`text-[10px] ${
                          isQualityAutoSelected
                            ? "text-primary-foreground/80"
                            : "text-zinc-400"
                        }`}
                      >
                        ABR
                      </span>
                      {isQualityAutoSelected && (
                        <Check className="h-3.5 w-3.5 shrink-0" />
                      )}
                    </div>
                  </button>

                  {availableQualityOptions.map((opt) => {
                    const isSelected = selectedQualityOptionId === opt.id;
                    const isCurrentlyPlaying =
                      !isSelected &&
                      isQualityAutoSelected &&
                      opt.hlsLevelIndex === activeHlsLevelIndex;
                    return (
                      <button
                        key={opt.id}
                        type="button"
                        role="option"
                        data-testid={`quality-option-${opt.id}`}
                        aria-selected={isSelected}
                        onClick={() => handleSelectQuality(opt)}
                        className={`flex min-h-[32px] items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left font-semibold transition-colors ${
                          isSelected
                            ? "bg-primary text-primary-foreground"
                            : "bg-white/5 text-zinc-200 hover:bg-white/10"
                        }`}
                      >
                        <span className="truncate">{opt.label}</span>
                        <div className="flex items-center gap-1.5 shrink-0">
                          {opt.bitrateLabel &&
                            !opt.label.includes(opt.bitrateLabel) && (
                              <span
                                className={`text-[10px] font-normal ${
                                  isSelected
                                    ? "text-primary-foreground/80"
                                    : "text-zinc-400"
                                }`}
                              >
                                {opt.bitrateLabel}
                              </span>
                            )}
                          {isCurrentlyPlaying && (
                            <span className="rounded bg-white/10 px-1 py-0.5 text-[9px] font-bold uppercase text-primary">
                              Active
                            </span>
                          )}
                          {isSelected && (
                            <Check className="h-3.5 w-3.5 shrink-0" />
                          )}
                        </div>
                      </button>
                    );
                  })}

                  {preferredQualityUnavailable &&
                    playbackPreferences.preferredQuality !== "auto" && (
                      <p className="pt-0.5 text-[10px] leading-snug text-zinc-400">
                        Preferred {playbackPreferences.preferredQuality}p is not
                        offered by this source — using Auto.
                      </p>
                    )}
                </div>
              ) : qualityPlaybackMode === "direct-mp4-multi" &&
                availableQualityOptions.length >= 2 ? (
                <div
                  role="listbox"
                  aria-label="Available MP4 video qualities"
                  className="flex flex-col gap-1"
                >
                  {availableQualityOptions.map((opt) => {
                    const isSelected =
                      opt.mp4StreamIndex === selectedMp4StreamIndex;
                    return (
                      <button
                        key={opt.id}
                        type="button"
                        role="option"
                        data-testid={`quality-option-${opt.id}`}
                        aria-selected={isSelected}
                        onClick={() => handleSelectQuality(opt)}
                        className={`flex min-h-[32px] items-center justify-between rounded-lg px-2.5 py-1.5 text-left font-semibold transition-colors ${
                          isSelected
                            ? "bg-primary text-primary-foreground"
                            : "bg-white/5 text-zinc-200 hover:bg-white/10"
                        }`}
                      >
                        <span className="truncate">{opt.label}</span>
                        {isSelected && (
                          <Check className="h-3.5 w-3.5 shrink-0" />
                        )}
                      </button>
                    );
                  })}
                </div>
              ) : (
                <div
                  data-testid="quality-limitation-notice"
                  className="rounded-xl border border-white/10 bg-white/[0.03] px-2.5 py-2 text-[11px] leading-relaxed text-zinc-400"
                >
                  {qualityLimitationMessage}
                </div>
              )}
            </div>

            {/* Audio Boost & Auto Loudness */}
            {!isOfficial && (
              <div
                data-testid="audio-boost-section"
                className="space-y-2 border-t border-white/10 pt-3"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="inline-flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-zinc-400">
                    <SlidersHorizontal className="h-3 w-3 text-primary" />
                    <span>Audio Boost</span>
                  </span>
                  <div className="flex items-center gap-1.5">
                    <span
                      data-testid="audio-boost-value"
                      className={`rounded-md px-1.5 py-0.5 text-[10px] font-bold tabular-nums ${
                        playbackPreferences.audioBoostPercent >
                        AUDIO_BOOST_MIN_PERCENT
                          ? "bg-primary/20 text-primary"
                          : "bg-white/10 text-zinc-300"
                      }`}
                    >
                      {playbackPreferences.audioBoostPercent}%
                      {playbackPreferences.audioBoostPercent ===
                      AUDIO_BOOST_DEFAULT_PERCENT
                        ? " Normal"
                        : ""}
                    </span>
                    {playbackPreferences.audioBoostPercent >
                      AUDIO_BOOST_MIN_PERCENT && (
                      <button
                        type="button"
                        onClick={() =>
                          handleAudioBoostChange(AUDIO_BOOST_DEFAULT_PERCENT)
                        }
                        className="rounded px-1.5 py-0.5 text-[10px] font-semibold text-zinc-400 hover:bg-white/10 hover:text-white"
                      >
                        Reset
                      </button>
                    )}
                  </div>
                </div>

                {audioEnhancerState.status === "unsupported" ? (
                  <div
                    data-testid="audio-boost-unsupported"
                    className="rounded-xl border border-white/10 bg-white/[0.03] px-2.5 py-2 text-[11px] leading-relaxed text-zinc-400"
                  >
                    {audioEnhancerState.limitationReason ||
                      "Audio Boost is unavailable for this playback source. Normal volume controls still work."}
                  </div>
                ) : (
                  <>
                    {/* Slider (100% - 300%) */}
                    <div className="flex items-center gap-2">
                      <span className="text-[10px] tabular-nums text-zinc-400">
                        100%
                      </span>
                      <input
                        type="range"
                        data-testid="audio-boost-slider"
                        aria-label="Audio boost"
                        min={AUDIO_BOOST_MIN_PERCENT}
                        max={AUDIO_BOOST_MAX_PERCENT}
                        step={25}
                        value={playbackPreferences.audioBoostPercent}
                        onChange={(e) =>
                          handleAudioBoostChange(Number(e.target.value))
                        }
                        className="h-2 flex-1 cursor-pointer accent-[hsl(var(--primary))]"
                      />
                      <span className="text-[10px] tabular-nums text-zinc-400">
                        300%
                      </span>
                    </div>

                    {/* Quick Preset Buttons */}
                    <div className="grid grid-cols-4 gap-1">
                      {AUDIO_BOOST_PRESETS.map((preset) => {
                        const isActive =
                          playbackPreferences.audioBoostPercent === preset;
                        return (
                          <button
                            key={preset}
                            type="button"
                            data-testid={`audio-boost-preset-${preset}`}
                            aria-pressed={isActive}
                            onClick={() => handleAudioBoostChange(preset)}
                            className={`min-h-[28px] rounded-lg py-1 text-[11px] font-semibold tabular-nums transition-colors ${
                              isActive
                                ? "bg-primary text-primary-foreground"
                                : "bg-white/5 text-zinc-300 hover:bg-white/10"
                            }`}
                          >
                            {preset}%
                          </button>
                        );
                      })}
                    </div>

                    {/* Optional Auto Loudness Toggle (separate from manual Audio Boost) */}
                    <div className="flex items-center justify-between gap-2 rounded-xl border border-white/10 bg-white/[0.03] px-2.5 py-2">
                      <div className="min-w-0">
                        <div className="flex items-center gap-1 text-[11px] font-semibold text-zinc-200">
                          <Sparkles className="h-3 w-3 text-primary shrink-0" />
                          <span>Auto Loudness</span>
                        </div>
                        <p className="text-[10px] leading-snug text-zinc-400">
                          Gently lifts quiet dialogue relative to loud scenes
                        </p>
                      </div>
                      <button
                        type="button"
                        role="switch"
                        data-testid="auto-loudness-toggle"
                        aria-checked={playbackPreferences.autoLoudness}
                        aria-label="Toggle Auto Loudness"
                        onClick={handleToggleAutoLoudness}
                        className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors ${
                          playbackPreferences.autoLoudness
                            ? "bg-primary"
                            : "bg-white/15"
                        }`}
                      >
                        <span
                          className={`inline-block h-3.5 w-3.5 transform rounded-full bg-white shadow transition-transform ${
                            playbackPreferences.autoLoudness
                              ? "translate-x-4"
                              : "translate-x-1"
                          }`}
                        />
                      </button>
                    </div>

                    {/* Status & Honest Hearing / Clipping Caution */}
                    {audioEnhancerState.status === "awaiting-interaction" && (
                      <p className="text-[10px] text-amber-300/90">
                        Press Play or adjust boost to activate audio
                        amplification.
                      </p>
                    )}

                    {(playbackPreferences.audioBoostPercent >
                      AUDIO_BOOST_MIN_PERCENT ||
                      playbackPreferences.autoLoudness) && (
                      <p className="text-[10px] leading-relaxed text-zinc-400">
                        Peak limiter active to help reduce clipping. High boost
                        levels may distort audio, can be unsafe at high
                        listening volumes, and cannot exceed your device&apos;s
                        OS/hardware volume limit.
                      </p>
                    )}
                  </>
                )}
              </div>
            )}

            {/* Playback Speed */}
            {!isOfficial && (
              <div className="space-y-1.5 border-t border-white/10 pt-3">
                <span className="text-[11px] font-semibold uppercase tracking-wider text-zinc-400">
                  Playback Speed
                </span>
                <div className="grid grid-cols-3 gap-1.5">
                  {PLAYBACK_SPEEDS.map((rate) => (
                    <button
                      key={rate}
                      type="button"
                      onClick={() => handleSpeedChange(rate)}
                      className={`min-h-[30px] rounded-lg py-1.5 font-semibold transition-colors ${
                        playbackRate === rate
                          ? "bg-primary text-primary-foreground"
                          : "bg-white/5 text-zinc-300 hover:bg-white/10"
                      }`}
                    >
                      {rate === 1 ? "Normal (1x)" : `${rate}x`}
                    </button>
                  ))}
                </div>
              </div>
            )}

            {/* Subtitle Summary Link (opens dedicated CC menu) */}
            {!isOfficial && (
              <div className="space-y-1.5 border-t border-white/10 pt-3">
                <span className="text-[11px] font-semibold uppercase tracking-wider text-zinc-400">
                  Subtitles
                </span>
                <button
                  type="button"
                  onClick={() => {
                    setIsSettingsOpen(false);
                    setIsSubtitleMenuOpen(true);
                  }}
                  className="flex w-full items-center justify-between rounded-lg bg-white/5 px-2.5 py-2 text-left font-medium text-zinc-200 transition-colors hover:bg-white/10"
                >
                  <span className="inline-flex items-center gap-1.5 truncate">
                    <Subtitles className="h-3.5 w-3.5 text-primary shrink-0" />
                    <span className="truncate">
                      {activeSubtitleTrack
                        ? activeSubtitleTrack.displayLanguage
                        : subtitleTracks.length > 0
                          ? "Off"
                          : "Unavailable"}
                    </span>
                  </span>
                  <ChevronRight className="h-3.5 w-3.5 text-zinc-400 shrink-0" />
                </button>
              </div>
            )}

            {/* Mark Episode Watched */}
            {AUTH_ENABLED && (
              <div className="border-t border-white/10 pt-2.5">
                <button
                  type="button"
                  disabled={savingProgress}
                  onClick={async () => {
                    if (!userId) {
                      router.push("/login");
                      return;
                    }
                    const isWatched = progress >= currentEpisodeNumber;
                    const target = isWatched
                      ? Math.max(0, currentEpisodeNumber - 1)
                      : currentEpisodeNumber;
                    await updateProgress(target, totalEpCount);
                  }}
                  className="flex w-full items-center justify-center gap-1.5 rounded-xl bg-primary/20 py-2 font-bold text-primary hover:bg-primary hover:text-primary-foreground transition-colors"
                >
                  {savingProgress ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <Check className="h-3.5 w-3.5" />
                  )}
                  <span>
                    {progress >= currentEpisodeNumber
                      ? `Episode ${currentEpisodeNumber} Watched`
                      : `Mark Episode ${currentEpisodeNumber} Watched`}
                  </span>
                </button>
              </div>
            )}
          </div>
        )}

        {/* ---------------------------------------------------------------- */}
        {/* DEDICATED MULTILINGUAL SUBTITLES / CC POPOVER MENU               */}
        {/* ---------------------------------------------------------------- */}
        {isSubtitleMenuOpen && (
          <div
            role="dialog"
            aria-label="Subtitles and captions menu"
            data-testid="subtitle-menu"
            className="absolute right-2 bottom-12 sm:right-5 sm:bottom-20 z-30 w-72 max-w-[calc(100%-1rem)] max-h-[calc(100%-3.75rem)] sm:max-h-[calc(100%-6rem)] overflow-y-auto rounded-2xl border border-white/15 bg-[#0e111d]/95 p-3 sm:p-4 text-xs text-zinc-200 shadow-2xl backdrop-blur-xl space-y-2.5 sm:space-y-3.5"
          >
            <div className="flex items-center justify-between border-b border-white/10 pb-2">
              <div className="flex items-center gap-1.5">
                <Subtitles className="h-3.5 w-3.5 text-primary" />
                <span className="font-bold text-white">Subtitles / CC</span>
              </div>
              <button
                type="button"
                onClick={() => setIsSubtitleMenuOpen(false)}
                aria-label="Close subtitles menu"
                className="rounded-lg p-1 text-zinc-400 hover:bg-white/10 hover:text-white"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>

            {isOfficial ? (
              <p className="text-[11px] leading-relaxed text-zinc-300">
                Official embeds manage captions inside the YouTube player. Use
                the CC button inside the YouTube controls to switch caption
                languages.
              </p>
            ) : (
              <>
                {/* Language Track Selection */}
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between">
                    <span className="text-[11px] font-semibold uppercase tracking-wider text-zinc-400">
                      Language
                    </span>
                    {subtitleLoading && (
                      <span className="inline-flex items-center gap-1 text-[10px] text-primary">
                        <Loader2 className="h-3 w-3 animate-spin" />
                        Loading
                      </span>
                    )}
                  </div>

                  {subtitleTracks.length === 0 ? (
                    <div
                      data-testid="no-subtitles-state"
                      className="rounded-xl border border-white/10 bg-white/[0.03] px-3 py-2.5 text-[11px] text-zinc-400"
                    >
                      <p className="font-medium text-zinc-300">
                        No selectable subtitle tracks
                      </p>
                      <p className="mt-0.5 leading-relaxed">
                        {selectedLanguage === "sub"
                          ? "This playback source does not expose external or HLS subtitle tracks (subtitles may be burned directly into the video)."
                          : "This playback source has no subtitle tracks available."}
                      </p>
                    </div>
                  ) : (
                    <div
                      role="listbox"
                      aria-label="Available subtitle tracks"
                      className="flex max-h-40 flex-col gap-1 overflow-y-auto pr-0.5"
                    >
                      <button
                        type="button"
                        role="option"
                        aria-selected={activeSubtitleTrackId === null}
                        onClick={handleDisableSubtitles}
                        className={`flex items-center justify-between rounded-lg px-2.5 py-1.5 text-left font-medium transition-colors ${
                          activeSubtitleTrackId === null
                            ? "bg-primary text-primary-foreground"
                            : "bg-white/5 text-zinc-300 hover:bg-white/10"
                        }`}
                      >
                        <span>Off</span>
                        {activeSubtitleTrackId === null && (
                          <Check className="h-3.5 w-3.5 shrink-0" />
                        )}
                      </button>

                      {subtitleTracks.map((track) => {
                        const isSelected = activeSubtitleTrackId === track.id;
                        const showSubLabel =
                          track.label.toLowerCase() !==
                          track.displayLanguage.toLowerCase();
                        return (
                          <button
                            key={track.id}
                            type="button"
                            role="option"
                            aria-selected={isSelected}
                            onClick={() => handleSelectSubtitleTrack(track)}
                            className={`flex items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left font-medium transition-colors ${
                              isSelected
                                ? "bg-primary text-primary-foreground"
                                : "bg-white/5 text-zinc-200 hover:bg-white/10"
                            }`}
                          >
                            <div className="min-w-0 flex-1">
                              <div className="flex items-center gap-1.5">
                                <span className="truncate">
                                  {track.displayLanguage}
                                </span>
                                {track.isForced && (
                                  <span
                                    className={`rounded px-1 py-0.5 text-[9px] font-bold uppercase ${
                                      isSelected
                                        ? "bg-black/25 text-primary-foreground"
                                        : "bg-white/10 text-zinc-300"
                                    }`}
                                  >
                                    Forced
                                  </span>
                                )}
                              </div>
                              {showSubLabel && (
                                <p
                                  className={`truncate text-[10px] ${
                                    isSelected
                                      ? "text-primary-foreground/80"
                                      : "text-zinc-400"
                                  }`}
                                >
                                  {track.label}
                                </p>
                              )}
                            </div>
                            <div className="flex items-center gap-1.5 shrink-0">
                              <span
                                className={`rounded px-1 py-0.5 text-[9px] font-bold uppercase ${
                                  isSelected
                                    ? "bg-black/25 text-primary-foreground"
                                    : "bg-white/10 text-zinc-400"
                                }`}
                              >
                                {track.format}
                              </span>
                              {isSelected && (
                                <Check className="h-3.5 w-3.5 shrink-0" />
                              )}
                            </div>
                          </button>
                        );
                      })}
                    </div>
                  )}

                  {subtitleError && (
                    <p className="text-[11px] text-amber-400">{subtitleError}</p>
                  )}
                </div>

                {/* Subtitle Appearance Customization */}
                <div className="space-y-2.5 border-t border-white/10 pt-2.5">
                  <div className="space-y-1">
                    <span className="text-[10px] font-semibold uppercase tracking-wider text-zinc-400">
                      Text Size
                    </span>
                    <div className="grid grid-cols-4 gap-1">
                      {(
                        [
                          { id: "small", label: "S" },
                          { id: "medium", label: "M" },
                          { id: "large", label: "L" },
                          { id: "xlarge", label: "XL" },
                        ] as Array<{ id: SubtitleFontSize; label: string }>
                      ).map((opt) => (
                        <button
                          key={opt.id}
                          type="button"
                          onClick={() =>
                            updateSubtitlePreferences((prev) => ({
                              ...prev,
                              fontSize: opt.id,
                            }))
                          }
                          aria-pressed={subtitlePreferences.fontSize === opt.id}
                          className={`rounded-lg py-1 font-semibold transition-colors ${
                            subtitlePreferences.fontSize === opt.id
                              ? "bg-primary text-primary-foreground"
                              : "bg-white/5 text-zinc-300 hover:bg-white/10"
                          }`}
                        >
                          {opt.label}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="space-y-1">
                    <span className="text-[10px] font-semibold uppercase tracking-wider text-zinc-400">
                      Background
                    </span>
                    <div className="grid grid-cols-4 gap-1">
                      {(
                        [
                          { id: "none", label: "Off" },
                          { id: "medium", label: "Soft" },
                          { id: "high", label: "Dark" },
                          { id: "solid", label: "Solid" },
                        ] as Array<{
                          id: SubtitleBackgroundOpacity;
                          label: string;
                        }>
                      ).map((opt) => (
                        <button
                          key={opt.id}
                          type="button"
                          onClick={() =>
                            updateSubtitlePreferences((prev) => ({
                              ...prev,
                              backgroundOpacity: opt.id,
                            }))
                          }
                          aria-pressed={
                            subtitlePreferences.backgroundOpacity === opt.id
                          }
                          className={`rounded-lg py-1 font-semibold transition-colors ${
                            subtitlePreferences.backgroundOpacity === opt.id
                              ? "bg-primary text-primary-foreground"
                              : "bg-white/5 text-zinc-300 hover:bg-white/10"
                          }`}
                        >
                          {opt.label}
                        </button>
                      ))}
                    </div>
                  </div>
                </div>
              </>
            )}
          </div>
        )}

        {/* ---------------------------------------------------------------- */}
        {/* LEFT SLIDE-OUT EPISODE SELECTOR PANEL (OVERLAYS VIDEO PLAYER)    */}
        {/* ---------------------------------------------------------------- */}
        {isEpisodePanelOpen && (
          <div
            onClick={() => setIsEpisodePanelOpen(false)}
            aria-hidden="true"
            className="absolute inset-0 z-30 bg-black/55 backdrop-blur-[2px] transition-opacity"
          />
        )}

        <aside
          id="nayozu-left-episode-panel"
          data-testid="left-episode-drawer"
          aria-label="Episodes panel"
          aria-hidden={!isEpisodePanelOpen}
          className={`absolute inset-y-0 left-0 z-40 flex w-[88%] max-w-sm sm:w-96 flex-col border-r border-white/10 bg-[#0c0f1a]/95 shadow-2xl backdrop-blur-xl transition-transform duration-300 ease-out ${
            isEpisodePanelOpen
              ? "translate-x-0"
              : "-translate-x-full pointer-events-none"
          }`}
        >
          {/* Drawer Header: Anime Title, Episode Count & Close Button */}
          <div className="flex items-center justify-between gap-2 border-b border-white/10 px-4 py-3.5">
            <div className="min-w-0">
              <p className="truncate text-xs font-bold text-white">{title}</p>
              <p className="text-[11px] text-zinc-400">
                {unifiedEpisodes.length > 0
                  ? `${unifiedEpisodes.length} ${
                      unifiedEpisodes.length === 1 ? "Episode" : "Episodes"
                    }`
                  : "Episodes"}
                {AUTH_ENABLED && progress > 0
                  ? ` • ${progress} watched`
                  : ""}
              </p>
            </div>

            <button
              type="button"
              onClick={() => setIsEpisodePanelOpen(false)}
              aria-label="Close episode panel"
              className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-white/5 text-zinc-300 hover:bg-primary hover:text-primary-foreground transition-colors"
            >
              <X className="h-4 w-4" />
            </button>
          </div>

          {/* Season Selector (shown when multiple seasons exist) */}
          {seasonGroups.length > 1 && (
            <div className="border-b border-white/10 px-4 py-2.5">
              <div className="flex items-center justify-between gap-2">
                <label
                  htmlFor="episode-drawer-season-select"
                  className="text-[11px] font-semibold uppercase tracking-wider text-zinc-400"
                >
                  Season
                </label>
                <select
                  id="episode-drawer-season-select"
                  data-testid="season-selector"
                  value={selectedSeason}
                  onChange={(e) => setSelectedSeason(Number(e.target.value))}
                  className="h-8 flex-1 rounded-xl border border-white/15 bg-zinc-900/90 px-3 text-xs font-semibold text-white focus:outline-none focus:ring-1 focus:ring-primary"
                >
                  {seasonGroups.map((group) => (
                    <option key={group.seasonNumber} value={group.seasonNumber}>
                      {group.label} ({group.episodes.length} eps)
                    </option>
                  ))}
                </select>
              </div>
            </div>
          )}

          {/* Vertical Episode List with Independent Scrolling */}
          <div className="flex-1 overflow-y-auto overscroll-contain p-3 space-y-2">
            {sdkLoading && unifiedEpisodes.length === 0 ? (
              <div className="flex flex-col items-center justify-center py-12 text-center text-zinc-400">
                <Loader2 className="h-6 w-6 animate-spin text-primary mb-2" />
                <p className="text-xs">Loading episode list...</p>
              </div>
            ) : visibleDrawerEpisodes.length === 0 ? (
              <div className="rounded-xl border border-white/10 bg-white/5 p-6 text-center space-y-1.5">
                <Film className="mx-auto h-6 w-6 text-zinc-500" />
                <p className="text-xs font-semibold text-white">
                  No Episodes Available
                </p>
                <p className="text-[11px] text-zinc-400">
                  {isUnreleased
                    ? "This anime has not aired any episodes yet."
                    : "No playable episodes were returned by the active provider."}
                </p>
              </div>
            ) : (
              visibleDrawerEpisodes.map((ep) => {
                const isActive = ep.number === currentEpisodeNumber;
                const savedEp = episodeResumeMap[ep.number];
                const isWatched =
                  progress >= ep.number || Boolean(savedEp?.completed);
                const savedPct =
                  savedEp &&
                  savedEp.durationSeconds > 0 &&
                  savedEp.currentTimeSeconds > 0
                    ? Math.min(
                        Math.max(
                          Math.round(
                            (savedEp.currentTimeSeconds /
                              savedEp.durationSeconds) *
                              100
                          ),
                          6
                        ),
                        100
                      )
                    : 0;

                return (
                  <button
                    key={ep.id}
                    type="button"
                    data-testid={`drawer-episode-${ep.number}`}
                    onClick={() => void handleSelectEpisodeNumber(ep.number)}
                    className={`group flex w-full items-center gap-3 rounded-xl border p-2 text-left transition-all ${
                      isActive
                        ? "border-primary bg-primary/15 text-white shadow-md shadow-primary/10"
                        : "border-white/5 bg-white/[0.03] text-zinc-300 hover:border-primary/40 hover:bg-white/[0.07]"
                    }`}
                  >
                    {/* Episode Thumbnail */}
                    <div className="relative aspect-video w-24 shrink-0 overflow-hidden rounded-lg border border-white/10 bg-zinc-900">
                      {ep.thumbnail ? (
                        <Image
                          src={ep.thumbnail}
                          alt={ep.title}
                          fill
                          sizes="96px"
                          className="object-cover transition-transform duration-300 group-hover:scale-105"
                        />
                      ) : (
                        <div className="flex h-full w-full items-center justify-center text-zinc-600">
                          <Film className="h-4 w-4" />
                        </div>
                      )}
                      <div className="absolute inset-0 bg-gradient-to-t from-black/75 via-transparent to-transparent" />
                      <span className="absolute bottom-1 left-1.5 text-[10px] font-bold text-white">
                        E{ep.number}
                      </span>

                      {isActive && (
                        <div className="absolute inset-0 flex items-center justify-center bg-black/45">
                          <div className="flex h-6 w-6 items-center justify-center rounded-full bg-primary text-primary-foreground shadow">
                            <Play className="h-3 w-3 fill-current ml-0.5" />
                          </div>
                        </div>
                      )}

                      {/* Saved progress bar on thumbnail */}
                      {savedPct > 0 && (
                        <div className="absolute inset-x-0 bottom-0 h-1 bg-black/70">
                          <div
                            className="h-full bg-primary"
                            style={{ width: `${savedPct}%` }}
                          />
                        </div>
                      )}
                    </div>

                    {/* Episode Number, Title & Watched Indicator */}
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex items-center justify-between gap-1.5">
                        <span
                          className={`text-[11px] font-bold ${
                            isActive ? "text-primary" : "text-zinc-400"
                          }`}
                        >
                          Episode {ep.number}
                        </span>

                        {isActive ? (
                          <span className="rounded-full bg-primary px-2 py-0.2 text-[9px] font-bold uppercase text-primary-foreground">
                            Playing
                          </span>
                        ) : isWatched ? (
                          <span
                            title="Watched"
                            className="inline-flex items-center gap-0.5 text-[10px] font-semibold text-emerald-400"
                          >
                            <Check className="h-3 w-3" />
                            <span>Watched</span>
                          </span>
                        ) : null}
                      </div>

                      <p className="line-clamp-2 text-xs font-semibold text-white leading-snug">
                        {ep.title}
                      </p>

                      {savedEp && savedEp.currentTimeSeconds > 0 && !isWatched && (
                        <p className="text-[10px] text-zinc-400">
                          Resume at{" "}
                          {formatPlayerClock(savedEp.currentTimeSeconds)}
                        </p>
                      )}
                    </div>
                  </button>
                );
              })
            )}
          </div>
        </aside>

        {/* ---------------------------------------------------------------- */}
        {/* BOTTOM PLAYBACK CONTROLS OVERLAY                                 */}
        {/* ---------------------------------------------------------------- */}
        <div
          className={`pointer-events-none absolute inset-x-0 bottom-0 z-20 bg-gradient-to-t from-black/90 via-black/60 to-transparent px-3.5 pt-8 pb-3 sm:px-5 sm:pb-3.5 transition-opacity duration-300 ${
            controlsVisible ||
            isEpisodePanelOpen ||
            isSettingsOpen ||
            isSubtitleMenuOpen
              ? "opacity-100"
              : "opacity-0"
          }`}
        >
          <div className="pointer-events-auto space-y-2">
            {/* Interactive Playback Timeline (for HTML5 Video streams) */}
            {!isOfficial && (
              <div className="group/timeline relative flex items-center py-1">
                {/* Track background */}
                <div className="relative h-1.5 w-full overflow-hidden rounded-full bg-white/20 transition-all group-hover/timeline:h-2">
                  {/* Buffered bar */}
                  <div
                    className="absolute inset-y-0 left-0 bg-white/30 transition-all"
                    style={{ width: `${bufferedProgressPct}%` }}
                  />
                  {/* Played bar in dynamic theme primary color */}
                  <div
                    className="absolute inset-y-0 left-0 bg-primary transition-all"
                    style={{ width: `${timelineProgressPct}%` }}
                  />
                </div>

                {/* Native range input overlaid for accessible keyboard & pointer scrubbing */}
                <input
                  type="range"
                  aria-label="Seek timeline"
                  min={0}
                  max={duration > 0 ? duration : 100}
                  step={1}
                  value={duration > 0 ? currentTime : 0}
                  onChange={(e) => handleSeekInput(Number(e.target.value))}
                  className="absolute inset-0 h-full w-full cursor-pointer opacity-0"
                />
              </div>
            )}

            {/* Main Bottom Controls Row */}
            <div className="flex flex-wrap items-center justify-between gap-2">
              {/* Left Playback Controls */}
              <div className="flex items-center gap-2 sm:gap-3">
                {!isOfficial ? (
                  <>
                    {/* Play / Pause */}
                    <button
                      type="button"
                      onClick={togglePlayPause}
                      aria-label={isPlaying ? "Pause" : "Play"}
                      title={isPlaying ? "Pause (Space)" : "Play (Space)"}
                      className="flex h-9 w-9 items-center justify-center rounded-full bg-white/10 text-white transition-colors hover:bg-primary hover:text-primary-foreground"
                    >
                      {isPlaying ? (
                        <Pause className="h-4 w-4 fill-current" />
                      ) : (
                        <Play className="h-4 w-4 fill-current ml-0.5" />
                      )}
                    </button>

                    {/* Seek Backward 10s */}
                    <button
                      type="button"
                      onClick={() => seekBySeconds(-10)}
                      aria-label="Seek backward 10 seconds"
                      title="Seek backward 10s (←)"
                      className="flex h-8 w-8 items-center justify-center rounded-full text-zinc-200 transition-colors hover:bg-white/10 hover:text-white"
                    >
                      <RotateCcw className="h-4 w-4" />
                    </button>

                    {/* Seek Forward 10s */}
                    <button
                      type="button"
                      onClick={() => seekBySeconds(10)}
                      aria-label="Seek forward 10 seconds"
                      title="Seek forward 10s (→)"
                      className="flex h-8 w-8 items-center justify-center rounded-full text-zinc-200 transition-colors hover:bg-white/10 hover:text-white"
                    >
                      <RotateCw className="h-4 w-4" />
                    </button>

                    {/* Volume & Mute */}
                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        onClick={toggleMute}
                        aria-label={isMuted ? "Unmute" : "Mute"}
                        title="Mute / Unmute (M)"
                        className="flex h-8 w-8 items-center justify-center rounded-full text-zinc-200 transition-colors hover:bg-white/10 hover:text-white"
                      >
                        {isMuted || volume === 0 ? (
                          <VolumeX className="h-4 w-4 text-rose-400" />
                        ) : (
                          <Volume2 className="h-4 w-4" />
                        )}
                      </button>

                      <input
                        type="range"
                        aria-label="Volume"
                        min={0}
                        max={1}
                        step={0.05}
                        value={isMuted ? 0 : volume}
                        onChange={(e) =>
                          handleVolumeInput(Number(e.target.value))
                        }
                        className="hidden w-20 cursor-pointer accent-[hsl(var(--primary))] sm:block"
                      />
                    </div>

                    {/* Current Time / Total Duration */}
                    <span className="text-xs font-semibold tabular-nums text-zinc-200">
                      {formatPlayerClock(currentTime)} /{" "}
                      {formatPlayerClock(duration)}
                    </span>
                  </>
                ) : (
                  <span className="text-xs font-medium text-zinc-300">
                    Official Embed • Episode {currentEpisodeNumber}
                  </span>
                )}
              </div>

              {/* Right Playback Controls */}
              <div className="flex items-center gap-1.5 sm:gap-2.5">
                {/* Subtitles / CC Menu Button (desktop & mobile) */}
                <button
                  type="button"
                  data-testid="subtitle-menu-button"
                  onClick={() => {
                    setIsSubtitleMenuOpen((prev) => !prev);
                    setIsSettingsOpen(false);
                  }}
                  aria-label="Subtitles and captions"
                  aria-expanded={isSubtitleMenuOpen}
                  aria-haspopup="dialog"
                  title={
                    activeSubtitleTrack
                      ? `Subtitles: ${activeSubtitleTrack.displayLanguage} (C to toggle)`
                      : "Subtitles / CC (C)"
                  }
                  className={`inline-flex h-8 items-center gap-1 rounded-lg px-2 text-xs font-semibold transition-colors ${
                    activeSubtitleTrack || isSubtitleMenuOpen
                      ? "bg-primary/25 text-primary ring-1 ring-primary/50"
                      : "text-zinc-300 hover:bg-white/10 hover:text-white"
                  }`}
                >
                  <Subtitles className="h-4 w-4 shrink-0" />
                  <span className="text-[11px] font-bold uppercase">
                    {activeSubtitleTrack
                      ? getBaseLanguageCode(activeSubtitleTrack.languageCode) ||
                        "CC"
                      : "CC"}
                  </span>
                </button>

                {/* Speed / Quality / Audio Settings Indicator */}
                {!isOfficial && (
                  <button
                    type="button"
                    data-testid="bottom-settings-button"
                    onClick={() => {
                      setIsSettingsOpen((prev) => !prev);
                      setIsSubtitleMenuOpen(false);
                    }}
                    aria-label="Video quality, audio boost, and playback settings"
                    aria-expanded={isSettingsOpen}
                    className={`inline-flex h-8 items-center gap-1 rounded-lg px-2 text-xs font-semibold transition-colors ${
                      isSettingsOpen ||
                      playbackPreferences.audioBoostPercent >
                        AUDIO_BOOST_MIN_PERCENT ||
                      playbackPreferences.autoLoudness
                        ? "bg-primary/20 text-primary ring-1 ring-primary/40"
                        : "text-zinc-200 hover:bg-white/10 hover:text-white"
                    }`}
                  >
                    <Settings className="h-3.5 w-3.5 shrink-0" />
                    <span className="truncate max-w-[96px]">
                      {qualitySummaryBadge}
                    </span>
                    {playbackPreferences.audioBoostPercent >
                      AUDIO_BOOST_MIN_PERCENT && (
                      <span className="hidden rounded bg-primary/25 px-1 py-0.5 text-[10px] font-bold tabular-nums text-primary sm:inline">
                        {playbackPreferences.audioBoostPercent}%
                      </span>
                    )}
                    {playbackRate !== 1 && (
                      <span className="hidden text-[10px] text-zinc-300 md:inline">
                        {playbackRate}x
                      </span>
                    )}
                  </button>
                )}

                {/* Next Episode Button */}
                {hasNextEpisode && (
                  <button
                    type="button"
                    onClick={handleNextEpisode}
                    aria-label="Next episode"
                    className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-white/10 px-2.5 text-xs font-bold text-white transition-colors hover:bg-primary hover:text-primary-foreground"
                  >
                    <SkipForward className="h-3.5 w-3.5 fill-current" />
                    <span className="hidden sm:inline">Next episode</span>
                  </button>
                )}

                {/* Expand / Immersive Mode Toggle (Mode A <-> Mode B) */}
                <button
                  type="button"
                  data-testid="immersive-mode-toggle"
                  onClick={toggleImmersiveMode}
                  aria-label={
                    immersiveMode
                      ? "Exit immersive mode"
                      : "Expand immersive mode"
                  }
                  title={
                    immersiveMode
                      ? "Restore sidebar & navigation (I)"
                      : "Expand immersive mode (I)"
                  }
                  className={`inline-flex h-8 items-center gap-1 rounded-lg px-2.5 text-xs font-semibold transition-colors ${
                    immersiveMode
                      ? "bg-primary text-primary-foreground shadow-sm"
                      : "text-zinc-200 hover:bg-white/10 hover:text-white"
                  }`}
                >
                  {immersiveMode ? (
                    <>
                      <Minimize2 className="h-3.5 w-3.5" />
                      <span className="hidden md:inline">Exit Expand</span>
                    </>
                  ) : (
                    <>
                      <Maximize2 className="h-3.5 w-3.5" />
                      <span className="hidden md:inline">Expand</span>
                    </>
                  )}
                </button>

                {/* Native Fullscreen Toggle */}
                <button
                  type="button"
                  data-testid="fullscreen-toggle"
                  onClick={() => void handleToggleFullscreen()}
                  aria-label={
                    isFullscreen ? "Exit fullscreen" : "Enter fullscreen"
                  }
                  title="Fullscreen (F)"
                  className="flex h-8 w-8 items-center justify-center rounded-lg text-zinc-200 transition-colors hover:bg-primary hover:text-primary-foreground"
                >
                  {isFullscreen ? (
                    <Minimize className="h-4 w-4" />
                  ) : (
                    <Maximize className="h-4 w-4" />
                  )}
                </button>
              </div>
            </div>

            {/* Subtle Keyboard Shortcuts Legend (Matching Reference Screenshot) */}
            <p className="hidden text-[10px] text-zinc-400/90 sm:block">
              Shortcuts: Space play/pause · ←/→ 10s · N next · E episodes · C
              subtitles · &lt;/&gt; speed · I expand · F fullscreen
            </p>
          </div>
        </div>
      </div>

      {/* Episode Discussion Section (Visible in Normal Watching Mode, Hidden in Immersive Mode) */}
      {!immersiveMode && AUTH_ENABLED && currentEpisodeNumber >= 1 && (
        <div className="rounded-2xl border border-white/10 bg-[#10131c] p-4 md:p-5">
          <CommentList
            animeId={animeId}
            mediaType="anime"
            episodeNumber={currentEpisodeNumber}
            contextLabel={`Episode ${currentEpisodeNumber} Discussion (${title})`}
          />
        </div>
      )}
    </div>
  );
}
