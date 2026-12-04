"use client";

import {
  useEffect,
  useMemo,
  useState,
  useTransition,
} from "react";
import Link from "next/link";
import Image from "next/image";
import { useRouter } from "next/navigation";
import {
  AlertCircle,
  ArrowLeft,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Clapperboard,
  ExternalLink,
  Heart,
  Layers,
  Loader2,
  MessageSquare,
  Play,
  Plus,
  Sparkles,
  Star,
  Tv,
  User as UserIcon,
  Users,
} from "lucide-react";
import AnimeCard from "@/components/anime-card";
import CommentList from "@/components/comment-list";
import { MediaReviewsSection } from "@/components/media-reviews-section";
import { AUTH_ENABLED } from "@/lib/features";
import {
  toggleFavoriteAction,
  toggleWatchlistAction,
  upsertLibraryEntryAction,
  type LibraryStatus,
} from "@/lib/actions/libraryActions";
import {
  buildYouTubeEmbedUrl,
  type VideoEpisode,
} from "@/lib/providers/mediaProviderAdapter";
import type { Anime } from "@/lib/services/normalizeAnime";
import {
  buildAnimeWatchUrl,
  resolvePlaybackAvailability,
  type AnimeDetailEnrichment,
  type AnimeRelationCardData,
} from "@/lib/services/animeDetailEnrichment";
import {
  extractOfficialMovieViewingLinks,
  isMovieFormat,
} from "@/lib/services/moviePlayback";

interface SavedPlaybackResumeState {
  episodeNumber: number;
  seasonNumber?: number;
  currentTimeSeconds: number;
  durationSeconds: number;
  episodeTitle?: string;
  updatedAt: string;
}

export interface AnimeCommunityRatingSummary {
  averageScore: number | null;
  ratingCount: number;
}

export interface AnimeDetailViewProps {
  item: Anime;
  enrichment: AnimeDetailEnrichment;
  videoEpisodes: VideoEpisode[];
  enableAnimeSdk: boolean;
  userId: string | null;
  initialProgress: number;
  initialLibraryStatus: LibraryStatus | null;
  initialFavorite: boolean;
  communityRating?: AnimeCommunityRatingSummary | null;
  franchiseTitles?: AnimeRelationCardData[];
}

function formatClock(totalSeconds: number): string {
  const safe = Math.max(Math.floor(totalSeconds), 0);
  const mins = Math.floor(safe / 60);
  const secs = safe % 60;
  return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

function formatStatusLabel(status: string | null): {
  label: string;
  dotColor: string;
} {
  const upper = (status || "").toUpperCase();
  switch (upper) {
    case "FINISHED":
      return { label: "Completed", dotColor: "bg-emerald-400" };
    case "RELEASING":
      return { label: "Currently Airing", dotColor: "bg-sky-400 animate-pulse" };
    case "NOT_YET_RELEASED":
      return { label: "Upcoming", dotColor: "bg-amber-400" };
    case "CANCELLED":
      return { label: "Cancelled", dotColor: "bg-rose-400" };
    case "HIATUS":
      return { label: "On Hiatus", dotColor: "bg-amber-400" };
    default:
      return {
        label: status ? status.replace(/_/g, " ") : "",
        dotColor: "bg-zinc-400",
      };
  }
}

function formatAnimeFormat(raw: string | null | undefined): string | null {
  if (!raw) return null;
  switch (raw.toUpperCase()) {
    case "TV":
      return "TV Series";
    case "TV_SHORT":
      return "TV Short";
    case "MOVIE":
      return "Movie";
    case "SPECIAL":
      return "Special";
    case "OVA":
      return "OVA";
    case "ONA":
      return "ONA";
    case "MUSIC":
      return "Music";
    default:
      return raw.replace(/_/g, " ");
  }
}

function formatSeasonLabel(
  season: string | null | undefined,
  year: number | null | undefined
): string | null {
  const cleanSeason = season
    ? season.charAt(0).toUpperCase() + season.slice(1).toLowerCase()
    : null;
  if (cleanSeason && year) return `${cleanSeason} ${year}`;
  if (cleanSeason) return cleanSeason;
  if (year) return String(year);
  return null;
}

function formatCountryCode(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const map: Record<string, string> = {
    JP: "Japan",
    KR: "South Korea",
    CN: "China",
    TW: "Taiwan",
    US: "United States",
  };
  return map[raw.toUpperCase()] ?? raw.toUpperCase();
}

function formatCompactCount(count: number | null | undefined): string | null {
  if (!count || count <= 0) return null;
  if (count >= 1_000_000) {
    return `${(count / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
  }
  if (count >= 1_000) {
    return `${Math.round(count / 1_000)}K`;
  }
  return String(count);
}

function formatLibraryStatusBadge(status: LibraryStatus | null): string | null {
  switch (status) {
    case "watching":
      return "Watching";
    case "completed":
      return "Completed";
    case "on_hold":
      return "On Hold";
    case "dropped":
      return "Dropped";
    case "planned":
      return "Planned";
    default:
      return null;
  }
}

export default function AnimeDetailView({
  item,
  enrichment,
  videoEpisodes,
  enableAnimeSdk,
  userId,
  initialProgress,
  initialLibraryStatus,
  initialFavorite,
  communityRating = null,
  franchiseTitles = [],
}: AnimeDetailViewProps) {
  const router = useRouter();

  // Synopsis & characters expansion states
  const [introSynopsisExpanded, setIntroSynopsisExpanded] = useState(false);
  const [showAllCharacters, setShowAllCharacters] = useState(false);

  // Library / Watchlist / Favorite state (synced with server props on router.refresh())
  const [libraryStatus, setLibraryStatus] = useState<LibraryStatus | null>(
    initialLibraryStatus
  );
  const [isFavorite, setIsFavorite] = useState<boolean>(initialFavorite);
  const [progress, setProgress] = useState<number>(initialProgress);
  const [actionFeedback, setActionFeedback] = useState<{
    type: "success" | "error";
    text: string;
  } | null>(null);
  const [isWatchlistPending, startWatchlistTransition] = useTransition();
  const [isWatchedPending, startWatchedTransition] = useTransition();
  const [isFavoritePending, startFavoriteTransition] = useTransition();

  useEffect(() => {
    setLibraryStatus(initialLibraryStatus);
  }, [initialLibraryStatus]);

  useEffect(() => {
    setIsFavorite(initialFavorite);
  }, [initialFavorite]);

  useEffect(() => {
    setProgress(initialProgress);
  }, [initialProgress]);

  // Continue Watching saved resume state
  const [savedResume, setSavedResume] =
    useState<SavedPlaybackResumeState | null>(null);

  // YouTube Trailer in-place playback state
  const [isPlayingTrailer, setIsPlayingTrailer] = useState<boolean>(false);

  // Strictly isolated per authenticated userId; guests only read guest session key
  const resumeStorageKey = useMemo(
    () => `nayozu:watch-resume:${userId ?? "guest"}:${item.external_id}`,
    [userId, item.external_id]
  );

  useEffect(() => {
    try {
      const raw = localStorage.getItem(resumeStorageKey);
      if (!raw) {
        setSavedResume(null);
        return;
      }
      const parsed = JSON.parse(raw) as SavedPlaybackResumeState;
      if (
        parsed &&
        typeof parsed.episodeNumber === "number" &&
        parsed.episodeNumber >= 1
      ) {
        setSavedResume(parsed);
      }
    } catch {
      setSavedResume(null);
    }
  }, [resumeStorageKey]);

  const isMovie = isMovieFormat(item.format);

  // Honest playback availability — metadata availability is NEVER treated as playback availability
  const playbackAvailability = useMemo(
    () =>
      resolvePlaybackAvailability({
        status: item.status,
        enableAnimeSdk,
        videoEpisodesCount: videoEpisodes.length,
        format: item.format,
      }),
    [item.status, enableAnimeSdk, videoEpisodes.length, item.format]
  );

  const isUnreleased = playbackAvailability.mode === "unreleased";
  const isMovieCatalogMode = isMovie && !playbackAvailability.canWatch;

  const officialViewingLinks = useMemo(() => {
    if (!isMovie) return [];
    const combined = [
      ...(item.externalLinks ?? []),
      ...(enrichment.externalLinks ?? []),
    ];
    return extractOfficialMovieViewingLinks(combined, {
      trailerId: enrichment.trailer?.id ?? null,
    });
  }, [isMovie, item.externalLinks, enrichment.externalLinks, enrichment.trailer?.id]);

  // Determine the user's resume episode, season, and progress
  const hasViewingProgress =
    (Boolean(userId) && progress > 0) ||
    (savedResume !== null &&
      (savedResume.currentTimeSeconds > 0 || savedResume.episodeNumber > 1));

  const resumeEpisodeNumber = useMemo(() => {
    if (savedResume?.episodeNumber && savedResume.episodeNumber >= 1) {
      if (!userId || savedResume.episodeNumber >= progress) {
        return savedResume.episodeNumber;
      }
    }
    if (userId && progress > 0) {
      return item.episodeCount
        ? Math.min(progress, item.episodeCount)
        : progress;
    }
    return 1;
  }, [savedResume, userId, progress, item.episodeCount]);

  const resumeSeasonNumber = useMemo(() => {
    if (savedResume?.seasonNumber && savedResume.seasonNumber >= 1) {
      return savedResume.seasonNumber;
    }
    if ((item.episodeCount || 0) > 24 && resumeEpisodeNumber > 24) {
      return Math.floor((resumeEpisodeNumber - 1) / 24) + 1;
    }
    return 1;
  }, [savedResume, item.episodeCount, resumeEpisodeNumber]);

  const resumeSeekSeconds = useMemo(() => {
    if (
      savedResume &&
      savedResume.episodeNumber === resumeEpisodeNumber &&
      savedResume.currentTimeSeconds > 0
    ) {
      return savedResume.currentTimeSeconds;
    }
    return 0;
  }, [savedResume, resumeEpisodeNumber]);

  const matchingEpisodeMeta = useMemo(() => {
    return (
      enrichment.streamingEpisodes.find(
        (ep) => ep.number === resumeEpisodeNumber
      ) ||
      (resumeEpisodeNumber === 1 ? enrichment.streamingEpisodes[0] : null) ||
      null
    );
  }, [enrichment.streamingEpisodes, resumeEpisodeNumber]);

  const continueWatchingEpisodeTitle = useMemo(() => {
    if (!playbackAvailability.canWatch) {
      return playbackAvailability.reason || "Playback unavailable";
    }
    if (
      savedResume?.episodeNumber === resumeEpisodeNumber &&
      savedResume.episodeTitle
    ) {
      return savedResume.episodeTitle;
    }
    if (matchingEpisodeMeta?.title) {
      return matchingEpisodeMeta.title;
    }
    if (isMovie) {
      return hasViewingProgress ? `Resume ${item.titleEnglish || item.title}` : `Feature Film — ${item.titleEnglish || item.title}`;
    }
    return hasViewingProgress
      ? `Episode ${resumeEpisodeNumber}`
      : `Episode 1 — ${item.titleEnglish || item.title}`;
  }, [
    playbackAvailability.canWatch,
    playbackAvailability.reason,
    savedResume,
    resumeEpisodeNumber,
    matchingEpisodeMeta,
    isMovie,
    hasViewingProgress,
    item.titleEnglish,
    item.title,
  ]);

  // Calculate progress percentage and time label for the compact Continue Watching bar
  const { progressPercent, progressTimeLabel } = useMemo(() => {
    const defaultDurationSec = (enrichment.durationMinutes || 24) * 60;

    if (
      savedResume &&
      savedResume.episodeNumber === resumeEpisodeNumber &&
      savedResume.currentTimeSeconds > 0
    ) {
      const totalSec =
        savedResume.durationSeconds > 0
          ? savedResume.durationSeconds
          : defaultDurationSec;
      const clampedCur = Math.min(savedResume.currentTimeSeconds, totalSec);
      const pct = Math.min(
        Math.max(Math.round((clampedCur / totalSec) * 100), 5),
        100
      );
      return {
        progressPercent: pct,
        progressTimeLabel: `${formatClock(clampedCur)} / ${formatClock(totalSec)}`,
      };
    }

    if (userId && progress > 0) {
      const totalEps = item.episodeCount || Math.max(progress, 12);
      const pct = Math.min(
        Math.max(Math.round((progress / totalEps) * 100), 8),
        100
      );
      return {
        progressPercent: pct,
        progressTimeLabel: item.episodeCount
          ? `${progress} / ${item.episodeCount} eps`
          : `Episode ${progress}`,
      };
    }

    return {
      progressPercent: 0,
      progressTimeLabel: enrichment.durationMinutes
        ? `00:00 / ${enrichment.durationMinutes}:00`
        : isMovie
        ? "Feature Film"
        : "Start Episode 1",
    };
  }, [
    savedResume,
    resumeEpisodeNumber,
    userId,
    progress,
    item.episodeCount,
    enrichment.durationMinutes,
    isMovie,
  ]);

  const navigateToWatchPage = (epNum: number, seekSeconds = 0) => {
    if (!playbackAvailability.canWatch) {
      setActionFeedback({
        type: "error",
        text:
          playbackAvailability.reason ||
          (isMovie
            ? "Playback is not currently available for this movie."
            : "Playback is not currently available for this anime."),
      });
      return;
    }
    const targetUrl = buildAnimeWatchUrl({
      animeIdOrSlug: item.slug,
      seasonNumber: isMovie ? undefined : resumeSeasonNumber,
      episodeNumber: isMovie ? undefined : Math.max(epNum, 1),
      seekSeconds: Math.max(seekSeconds, 0),
      format: item.format,
    });
    router.push(targetUrl);
  };

  const handleWatchNowClick = () => {
    setActionFeedback(null);
    navigateToWatchPage(
      hasViewingProgress ? resumeEpisodeNumber : 1,
      hasViewingProgress ? resumeSeekSeconds : 0
    );
  };

  const handleWatchlistClick = () => {
    setActionFeedback(null);
    if (!userId) {
      router.push(`/login?next=${encodeURIComponent(`/anime/${item.slug}`)}`);
      return;
    }

    startWatchlistTransition(async () => {
      const res = await toggleWatchlistAction({
        externalId: item.external_id,
        mediaType: "anime",
        progress,
      });

      if (!res.success) {
        setActionFeedback({
          type: "error",
          text: res.error || "Could not update Watchlist.",
        });
        return;
      }

      const nextStatus = res.inWatchlist ? res.status ?? "planned" : null;
      setLibraryStatus(nextStatus);
      setActionFeedback({
        type: "success",
        text: res.inWatchlist
          ? `Added "${item.title}" to your Watchlist.`
          : `Removed "${item.title}" from your Watchlist.`,
      });
      router.refresh();
    });
  };

  const handleMarkAsWatchedClick = () => {
    setActionFeedback(null);
    if (!userId) {
      router.push(`/login?next=${encodeURIComponent(`/anime/${item.slug}`)}`);
      return;
    }

    const nextStatus: LibraryStatus =
      libraryStatus === "completed" ? "planned" : "completed";
    const nextProgress = nextStatus === "completed" ? 1 : 0;

    startWatchedTransition(async () => {
      const res = await upsertLibraryEntryAction({
        externalId: item.external_id,
        mediaType: "anime",
        status: nextStatus,
        progress: nextProgress,
      });

      if (!res.success) {
        setActionFeedback({
          type: "error",
          text: res.error || "Could not update watched status.",
        });
        return;
      }

      setLibraryStatus(nextStatus);
      setProgress(nextProgress);
      setActionFeedback({
        type: "success",
        text:
          nextStatus === "completed"
            ? `Marked "${item.title}" as Watched in your library.`
            : `Moved "${item.title}" back to your Watchlist.`,
      });
      router.refresh();
    });
  };

  const handleWatchTrailerJump = () => {
    setIsPlayingTrailer(true);
    const el = document.getElementById("official-trailer");
    if (el) {
      el.scrollIntoView({ behavior: "smooth", block: "center" });
    }
  };

  const handleFavoriteClick = () => {
    setActionFeedback(null);
    if (!userId) {
      router.push(`/login?next=${encodeURIComponent(`/anime/${item.slug}`)}`);
      return;
    }

    startFavoriteTransition(async () => {
      const res = await toggleFavoriteAction({
        externalId: item.external_id,
        mediaType: "anime",
      });

      if (!res.success) {
        setActionFeedback({
          type: "error",
          text: res.error || "Could not update Favorites.",
        });
        return;
      }

      const nextFav = Boolean(res.isFavorite);
      setIsFavorite(nextFav);
      setActionFeedback({
        type: "success",
        text: nextFav
          ? `Added "${item.title}" to your Favorites.`
          : `Removed "${item.title}" from your Favorites.`,
      });
      router.refresh();
    });
  };

  const scoreOutOfTen =
    typeof item.averageScore === "number" && item.averageScore > 0
      ? (item.averageScore / 10).toFixed(1)
      : null;
  const popularityCompact = formatCompactCount(item.popularity);
  const statusMeta = formatStatusLabel(item.status);
  const formattedFormat = formatAnimeFormat(item.format);
  const seasonLabel = formatSeasonLabel(item.releaseSeason, item.releaseYear);
  const countryLabel = formatCountryCode(
    item.country || enrichment.countryOfOrigin
  );
  const libraryBadge = formatLibraryStatusBadge(libraryStatus);

  // Concise hero metadata summary (avoids repeating every detail pill; never shows season info for films)
  const heroSummaryItems = [
    formattedFormat,
    isMovie ? (item.releaseYear ? String(item.releaseYear) : null) : seasonLabel,
    !isMovie && item.episodeCount && item.episodeCount > 0
      ? `${item.episodeCount} ${item.episodeCount === 1 ? "Episode" : "Episodes"}`
      : isMovie && enrichment.durationMinutes
      ? `${enrichment.durationMinutes} min`
      : null,
    enrichment.studios[0] || null,
  ].filter(Boolean) as string[];

  const synopsisText = item.synopsis || "";
  const isSynopsisLong = synopsisText.length > 340;
  const displayedIntroSynopsis =
    !introSynopsisExpanded && isSynopsisLong
      ? `${synopsisText.slice(0, 340).trimEnd()}…`
      : synopsisText;

  const visibleCharacters = showAllCharacters
    ? enrichment.characters
    : enrichment.characters.slice(0, 5);

  const hasCommunityRating = Boolean(
    communityRating &&
      communityRating.ratingCount > 0 &&
      communityRating.averageScore !== null
  );

  const inWatchlist = libraryStatus !== null;

  // Build non-empty Detailed Information facts (no empty placeholders or repeated synopsis/genres)
  const broadcastFacts: Array<{ label: string; value: string; accent?: "status" | "primary" }> = [];
  if (statusMeta.label) {
    broadcastFacts.push({ label: "Status", value: statusMeta.label, accent: "status" });
  }
  if (formattedFormat) {
    broadcastFacts.push({ label: "Format", value: formattedFormat });
  }
  if (isMovie) {
    if (item.releaseYear) {
      broadcastFacts.push({ label: "Release Year", value: String(item.releaseYear) });
    }
  } else if (seasonLabel) {
    broadcastFacts.push({ label: "Season & Year", value: seasonLabel });
  }
  if (!isMovie && item.episodeCount !== null && item.episodeCount > 0) {
    broadcastFacts.push({ label: "Episodes", value: String(item.episodeCount) });
  }
  if (!isMovie && enrichment.nextAiringEpisode) {
    broadcastFacts.push({
      label: "Next Episode",
      value: `Episode ${enrichment.nextAiringEpisode.episode}`,
      accent: "primary",
    });
  }
  if (enrichment.durationMinutes) {
    broadcastFacts.push({
      label: "Duration",
      value: isMovie
        ? `${enrichment.durationMinutes} min`
        : `${enrichment.durationMinutes} min per ep`,
    });
  }

  const productionFacts: Array<{ label: string; value: string; accent?: "accent" }> = [];
  if (enrichment.studios.length > 0) {
    productionFacts.push({ label: "Studios", value: enrichment.studios.join(", ") });
  }
  if (enrichment.sourceMaterial) {
    productionFacts.push({ label: "Source", value: enrichment.sourceMaterial });
  }
  if (enrichment.airedRangeFormatted || enrichment.startDateIso) {
    productionFacts.push({
      label: "Aired",
      value: enrichment.airedRangeFormatted || enrichment.startDateIso!,
    });
  }
  if (countryLabel) {
    productionFacts.push({ label: "Origin", value: countryLabel });
  }
  if (scoreOutOfTen) {
    productionFacts.push({ label: "Rating", value: `${scoreOutOfTen}/10` });
  }
  if (hasCommunityRating && communityRating) {
    productionFacts.push({
      label: "Nayozu Score",
      value: `${communityRating.averageScore?.toFixed(1)}/10 (${communityRating.ratingCount})`,
      accent: "accent",
    });
  }
  if (item.popularity && item.popularity > 0) {
    productionFacts.push({
      label: "Popularity",
      value: `${item.popularity.toLocaleString()} members`,
    });
  }

  return (
    <div className="mx-auto w-full max-w-6xl space-y-12 pb-16">
      {/* ================================================================== */}
      {/* SECTION A — SEAMLESS CINEMATIC HERO, ACTIONS & CONTINUE WATCHING   */}
      {/* ================================================================== */}
      <section aria-label="Anime introduction" className="relative pt-2 pb-4">
        {/* Seamless Full-Bleed Cinema Backdrop fading cleanly into page ground */}
        {(item.bannerImage || item.coverImage) && (
          <div
            aria-hidden="true"
            className="pointer-events-none absolute -inset-x-4 -top-6 -bottom-4 overflow-hidden md:-inset-x-8"
          >
            <div className="relative ml-auto h-full w-full lg:w-[86%]">
              <Image
                src={item.bannerImage || item.coverImage!}
                alt=""
                fill
                priority
                sizes="(min-width: 1280px) 1152px, 100vw"
                className="object-cover object-center opacity-35 sm:opacity-40"
              />
              {/* Left-to-right reading gradient */}
              <div className="absolute inset-0 bg-gradient-to-r from-background via-background/85 to-background/20" />
              {/* Bottom and top seamless canvas blend */}
              <div className="absolute inset-0 bg-gradient-to-t from-background via-background/50 to-background/60" />
            </div>
          </div>
        )}

        <div className="relative z-10 space-y-8">
          {/* Clean Breadcrumb Navigation */}
          <nav
            aria-label="Breadcrumb"
            className="flex flex-wrap items-center gap-2 text-xs sm:text-sm text-muted-foreground"
          >
            <Link
              href="/anime"
              className="inline-flex items-center gap-1.5 font-medium text-primary transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring rounded-md"
            >
              <ArrowLeft className="h-4 w-4" aria-hidden="true" />
              <span>Back to Anime</span>
            </Link>
            <span aria-hidden="true" className="text-muted-foreground/40">
              /
            </span>
            {item.format === "MOVIE" ? (
              <Link
                href="/movies"
                className="transition-colors hover:text-foreground"
              >
                Movies
              </Link>
            ) : (
              <Link
                href="/series"
                className="transition-colors hover:text-foreground"
              >
                Series
              </Link>
            )}
            {isUnreleased && (
              <>
                <span aria-hidden="true" className="text-muted-foreground/40">
                  /
                </span>
                <Link
                  href="/coming-soon"
                  className="transition-colors hover:text-foreground"
                >
                  Coming Soon
                </Link>
              </>
            )}
          </nav>

          {/* Editorial Poster + Title & Synopsis Composition */}
          <div className="flex flex-col gap-7 md:flex-row md:items-start lg:gap-10">
            {/* Left: Crisp Aspect-Locked Poster Presentation (Zero CLS) */}
            <div className="mx-auto w-48 shrink-0 sm:w-56 md:mx-0 md:w-60 lg:w-64">
              <div className="relative aspect-[2/3] w-full overflow-hidden rounded-2xl bg-card shadow-[0_24px_60px_-15px_rgba(0,0,0,0.85)] ring-1 ring-white/15">
                {item.coverImage ? (
                  <Image
                    src={item.coverImage}
                    alt={`${item.title} poster`}
                    fill
                    priority
                    sizes="(min-width: 1024px) 256px, (min-width: 768px) 240px, 224px"
                    className="object-cover"
                  />
                ) : (
                  <div className="flex h-full items-center justify-center px-4 text-center text-xs text-muted-foreground">
                    No Poster Available
                  </div>
                )}

                {statusMeta.label && (
                  <div className="absolute left-3 top-3">
                    <span className="inline-flex items-center gap-1.5 rounded-full bg-background/85 px-2.5 py-1 text-[10px] font-semibold uppercase tracking-wider text-foreground shadow-sm backdrop-blur-sm">
                      <span
                        className={`h-1.5 w-1.5 rounded-full ${statusMeta.dotColor}`}
                        aria-hidden="true"
                      />
                      <span>{statusMeta.label}</span>
                    </span>
                  </div>
                )}
              </div>
            </div>

            {/* Right: Commanding Typography, Clean Metadata Line, Genres, Ratings, Synopsis */}
            <div className="min-w-0 flex-1 space-y-5 text-center md:text-left">
              <div className="space-y-2">
                {heroSummaryItems.length > 0 && (
                  <p className="text-xs font-semibold uppercase tracking-[0.14em] text-primary">
                    {heroSummaryItems.join("  •  ")}
                  </p>
                )}

                <h1 className="text-3xl font-extrabold tracking-tight text-foreground leading-[1.08] sm:text-4xl lg:text-[2.75rem]">
                  {item.title}
                </h1>

                {item.titleEnglish && item.titleEnglish !== item.title && (
                  <p className="text-sm sm:text-base font-medium text-muted-foreground">
                    {item.titleEnglish}
                  </p>
                )}
              </div>

              {/* Ratings & Popularity (Clean inline presentation, never labels popularity as ratings) */}
              {(scoreOutOfTen || hasCommunityRating || popularityCompact) && (
                <div className="flex flex-wrap items-center justify-center gap-x-5 gap-y-2 text-xs sm:text-sm md:justify-start">
                  {scoreOutOfTen && (
                    <div className="inline-flex items-center gap-1.5">
                      <Star
                        className="h-4 w-4 fill-amber-400 text-amber-400"
                        aria-hidden="true"
                      />
                      <span className="font-bold text-foreground">
                        {scoreOutOfTen}
                      </span>
                      <span className="text-muted-foreground">/ 10</span>
                    </div>
                  )}

                  {hasCommunityRating && communityRating && (
                    <div className="inline-flex items-center gap-1.5">
                      <Sparkles
                        className="h-3.5 w-3.5 text-accent"
                        aria-hidden="true"
                      />
                      <span className="font-bold text-foreground">
                        {communityRating.averageScore?.toFixed(1)}/10
                      </span>
                      <span className="text-muted-foreground">
                        ({communityRating.ratingCount}{" "}
                        {communityRating.ratingCount === 1
                          ? "Nayozu rating"
                          : "Nayozu ratings"}
                        )
                      </span>
                    </div>
                  )}

                  {popularityCompact && (
                    <span className="text-muted-foreground">
                      {popularityCompact} members
                    </span>
                  )}
                </div>
              )}

              {/* Genre Tags */}
              {item.genres.length > 0 && (
                <div
                  aria-label="Genres"
                  className="flex flex-wrap items-center justify-center gap-2 md:justify-start"
                >
                  {item.genres.map((g) => (
                    <Link
                      key={g.name}
                      href={`/anime?genre=${encodeURIComponent(g.name)}`}
                      className="rounded-full bg-primary/12 px-3.5 py-1 text-xs font-semibold text-primary transition-colors hover:bg-primary hover:text-primary-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      {g.name}
                    </Link>
                  ))}
                </div>
              )}

              {/* Synopsis (Single authoritative synopsis on the page — no repetition below) */}
              {synopsisText && (
                <div className="space-y-2 pt-0.5">
                  <p className="max-w-2xl text-sm leading-7 text-zinc-200/90">
                    {displayedIntroSynopsis}
                  </p>
                  {isSynopsisLong && (
                    <button
                      type="button"
                      aria-expanded={introSynopsisExpanded}
                      onClick={() => setIntroSynopsisExpanded((prev) => !prev)}
                      className="inline-flex items-center gap-1 text-xs font-semibold text-primary transition-colors hover:text-foreground"
                    >
                      <span>
                        {introSynopsisExpanded ? "Show less" : "Read more"}
                      </span>
                      {introSynopsisExpanded ? (
                        <ChevronUp className="h-3.5 w-3.5" aria-hidden="true" />
                      ) : (
                        <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
                      )}
                    </button>
                  )}
                </div>
              )}
            </div>
          </div>

          {/* ============================================================== */}
          {/* UNIFIED ACTION ROW + CONTINUE WATCHING / FILM CATALOG CARD     */}
          {/* ============================================================== */}
          <div className="space-y-3 pt-1">
            <div className="flex flex-col gap-4 lg:flex-row lg:items-center lg:justify-between">
              {/* Left: Primary Actions */}
              <div className="flex flex-wrap items-center justify-center gap-3 md:justify-start">
                {/* 1. Watch Now (TV anime & movies with an authorized playable source only) */}
                {!isMovieCatalogMode && (
                  <button
                    type="button"
                    disabled={!playbackAvailability.canWatch}
                    aria-disabled={!playbackAvailability.canWatch}
                    title={
                      playbackAvailability.canWatch
                        ? isMovie
                          ? `Watch ${item.title}`
                          : hasViewingProgress
                          ? `Resume Season ${resumeSeasonNumber} Episode ${resumeEpisodeNumber}`
                          : `Open dedicated Watch page for ${item.title}`
                        : playbackAvailability.reason || "Playback unavailable"
                    }
                    onClick={handleWatchNowClick}
                    className={`inline-flex h-12 items-center justify-center gap-2.5 rounded-xl px-7 text-xs sm:text-sm font-bold transition-all focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                      playbackAvailability.canWatch
                        ? "bg-primary text-primary-foreground shadow-lg shadow-primary/30 hover:brightness-110 active:scale-[0.98]"
                        : "cursor-not-allowed bg-secondary text-muted-foreground opacity-75"
                    }`}
                  >
                    <Play
                      className="h-4 w-4 fill-current shrink-0"
                      aria-hidden="true"
                    />
                    {playbackAvailability.canWatch ? (
                      <span>Watch Now</span>
                    ) : playbackAvailability.mode === "unreleased" ? (
                      <span>Not Yet Released</span>
                    ) : (
                      <span>No Stream Available</span>
                    )}
                  </button>
                )}

                {/* 2. Add to Watchlist / In Watchlist (Primary CTA for catalog films) */}
                <button
                  type="button"
                  disabled={isWatchlistPending}
                  aria-pressed={inWatchlist}
                  aria-label={
                    inWatchlist
                      ? `Remove ${item.title} from Watchlist`
                      : `Add ${item.title} to Watchlist`
                  }
                  onClick={handleWatchlistClick}
                  className={`inline-flex h-12 items-center justify-center gap-2 rounded-xl px-5 text-xs sm:text-sm transition-all active:scale-[0.98] disabled:cursor-wait disabled:opacity-60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                    isMovieCatalogMode && !inWatchlist
                      ? "bg-primary font-bold text-primary-foreground shadow-lg shadow-primary/30 hover:brightness-110 px-6"
                      : inWatchlist
                      ? "border border-primary bg-primary/15 font-semibold text-foreground hover:border-rose-500/50 hover:bg-rose-500/15"
                      : "border border-border bg-card font-semibold text-foreground hover:border-primary/70 hover:bg-primary/10"
                  }`}
                >
                  {isWatchlistPending ? (
                    <Loader2
                      className={`h-4 w-4 animate-spin shrink-0 ${
                        isMovieCatalogMode && !inWatchlist
                          ? "text-primary-foreground"
                          : "text-primary"
                      }`}
                      aria-hidden="true"
                    />
                  ) : inWatchlist ? (
                    <Check
                      className="h-4 w-4 text-primary shrink-0"
                      aria-hidden="true"
                    />
                  ) : (
                    <Plus
                      className={`h-4 w-4 shrink-0 ${
                        isMovieCatalogMode && !inWatchlist
                          ? "text-primary-foreground"
                          : "text-primary"
                      }`}
                      aria-hidden="true"
                    />
                  )}
                  <span>
                    {inWatchlist ? "In Watchlist" : "Add to Watchlist"}
                  </span>
                  {inWatchlist && libraryBadge && libraryStatus !== "planned" && (
                    <span className="rounded-md bg-primary/20 px-1.5 py-0.5 text-[10px] font-bold text-primary">
                      {libraryBadge}
                    </span>
                  )}
                </button>

                {/* 2b. Mark as Watched (reuses upsertLibraryEntryAction for released anime films) */}
                {isMovie && !isUnreleased && (
                  <button
                    type="button"
                    disabled={isWatchedPending}
                    aria-pressed={libraryStatus === "completed"}
                    aria-label={
                      libraryStatus === "completed"
                        ? `${item.title} marked as watched — move back to Watchlist`
                        : `Mark ${item.title} as Watched`
                    }
                    onClick={handleMarkAsWatchedClick}
                    className={`inline-flex h-12 items-center justify-center gap-2 rounded-xl border px-5 text-xs sm:text-sm font-semibold transition-all active:scale-[0.98] disabled:cursor-wait disabled:opacity-60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                      libraryStatus === "completed"
                        ? "border-emerald-500/60 bg-emerald-500/15 text-emerald-300 hover:bg-emerald-500/20"
                        : "border-border bg-card text-foreground hover:border-emerald-500/50 hover:bg-emerald-500/10"
                    }`}
                  >
                    {isWatchedPending ? (
                      <Loader2
                        className="h-4 w-4 animate-spin text-emerald-400 shrink-0"
                        aria-hidden="true"
                      />
                    ) : (
                      <CheckCircle2
                        className={`h-4 w-4 shrink-0 ${
                          libraryStatus === "completed"
                            ? "text-emerald-400"
                            : "text-muted-foreground"
                        }`}
                        aria-hidden="true"
                      />
                    )}
                    <span>
                      {libraryStatus === "completed" ? "Watched" : "Mark as Watched"}
                    </span>
                  </button>
                )}

                {/* 3. Favorite / Favorited (Tasteful accent highlight) */}
                <button
                  type="button"
                  disabled={isFavoritePending}
                  aria-pressed={isFavorite}
                  aria-label={
                    isFavorite
                      ? `Remove ${item.title} from Favorites`
                      : `Add ${item.title} to Favorites`
                  }
                  onClick={handleFavoriteClick}
                  className={`inline-flex h-12 items-center justify-center gap-2 rounded-xl border px-5 text-xs sm:text-sm font-semibold transition-all active:scale-[0.98] disabled:cursor-wait disabled:opacity-60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                    isFavorite
                      ? "border-accent/65 bg-accent/15 text-foreground hover:bg-accent/20"
                      : "border-border bg-card text-foreground hover:border-accent/60 hover:bg-accent/10"
                  }`}
                >
                  {isFavoritePending ? (
                    <Loader2
                      className="h-4 w-4 animate-spin text-accent shrink-0"
                      aria-hidden="true"
                    />
                  ) : (
                    <Heart
                      aria-hidden="true"
                      className={`h-4 w-4 shrink-0 ${
                        isFavorite
                          ? "fill-accent text-accent"
                          : "text-accent"
                      }`}
                    />
                  )}
                  <span>{isFavorite ? "Favorited" : "Favorite"}</span>
                </button>

                {/* 4. Official Trailer Shortcut for catalog films (strictly separate from full-film playback) */}
                {isMovieCatalogMode && enrichment.trailer && (
                  <button
                    type="button"
                    onClick={handleWatchTrailerJump}
                    className="inline-flex h-12 items-center justify-center gap-2 rounded-xl border border-border bg-card px-5 text-xs sm:text-sm font-semibold text-foreground transition-all hover:border-primary/60 hover:bg-primary/10 active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    <Play
                      className="h-4 w-4 fill-primary text-primary shrink-0"
                      aria-hidden="true"
                    />
                    <span>Watch Trailer</span>
                  </button>
                )}
              </div>

              {/* Right: Film Catalog & Community Summary Card (catalog movies) OR Continue Watching (series / playable titles) */}
              {isMovieCatalogMode ? (
                <div
                  aria-label="Anime Film Catalog"
                  role="region"
                  className="flex w-full flex-col gap-2.5 rounded-2xl border border-border bg-card/90 px-4 py-3 shadow-lg lg:w-[410px] xl:w-[440px]"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="inline-flex items-center gap-1.5 text-xs sm:text-sm font-bold text-foreground leading-none">
                      <Clapperboard
                        className="h-4 w-4 text-primary shrink-0"
                        aria-hidden="true"
                      />
                      <span>
                        {isUnreleased ? "Upcoming Anime Film" : "Anime Film Catalog"}
                      </span>
                    </span>
                    <span className="rounded-md bg-primary/12 px-2 py-0.5 text-[10px] font-bold uppercase tracking-wider text-primary">
                      {isUnreleased ? "Upcoming" : "Feature Film"}
                    </span>
                  </div>

                  <p className="text-[11px] sm:text-xs text-muted-foreground">
                    {isUnreleased
                      ? "Add this upcoming film to your Watchlist, preview the trailer, and join community discussions."
                      : "Track this film in your library, share ratings & reviews, and join community discussions."}
                  </p>

                  <div className="flex flex-wrap items-center gap-2 pt-0.5">
                    {AUTH_ENABLED && (
                      <>
                        <a
                          href="#film-reviews"
                          className="inline-flex items-center gap-1.5 rounded-lg border border-border bg-background/70 px-2.5 py-1 text-[11px] font-semibold text-foreground transition-colors hover:border-primary/60 hover:text-primary"
                        >
                          <Star
                            className="h-3 w-3 text-amber-400"
                            aria-hidden="true"
                          />
                          <span>Rate &amp; Review</span>
                        </a>
                        <a
                          href="#film-discussions"
                          className="inline-flex items-center gap-1.5 rounded-lg border border-border bg-background/70 px-2.5 py-1 text-[11px] font-semibold text-foreground transition-colors hover:border-primary/60 hover:text-primary"
                        >
                          <MessageSquare
                            className="h-3 w-3 text-primary"
                            aria-hidden="true"
                          />
                          <span>Discussions</span>
                        </a>
                      </>
                    )}
                    {officialViewingLinks.length > 0 && (
                      <a
                        href="#where-to-watch"
                        className="inline-flex items-center gap-1.5 rounded-lg border border-border bg-background/70 px-2.5 py-1 text-[11px] font-semibold text-foreground transition-colors hover:border-primary/60 hover:text-primary"
                      >
                        <Tv
                          className="h-3 w-3 text-accent"
                          aria-hidden="true"
                        />
                        <span>Where to Watch</span>
                      </a>
                    )}
                  </div>
                </div>
              ) : (
                <div
                  aria-label="Continue Watching"
                  role="region"
                  title={continueWatchingEpisodeTitle}
                  className="flex w-full items-center justify-between gap-3.5 rounded-2xl border border-border bg-card/90 px-4 py-3 shadow-lg lg:w-[410px] xl:w-[440px]"
                >
                  <button
                    type="button"
                    onClick={() =>
                      navigateToWatchPage(
                        hasViewingProgress ? resumeEpisodeNumber : 1,
                        hasViewingProgress ? resumeSeekSeconds : 0
                      )
                    }
                    disabled={!playbackAvailability.canWatch}
                    aria-label={
                      !playbackAvailability.canWatch
                        ? playbackAvailability.reason || "Playback unavailable"
                        : isMovie
                        ? `Watch ${item.title}`
                        : hasViewingProgress
                        ? `Resume Season ${resumeSeasonNumber} Episode ${resumeEpisodeNumber}`
                        : "Start Season 1 Episode 1"
                    }
                    className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full border-2 border-primary/70 bg-primary/15 text-primary transition-colors hover:bg-primary hover:text-primary-foreground disabled:cursor-not-allowed disabled:opacity-45"
                  >
                    <Play
                      className="h-4 w-4 fill-current ml-0.5"
                      aria-hidden="true"
                    />
                  </button>

                  <div className="min-w-0 flex-1 space-y-1.5">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs sm:text-sm font-bold text-foreground leading-none">
                        Continue Watching
                      </span>
                      {userId && (
                        <Link
                          href="/history"
                          className="text-[11px] font-semibold text-primary hover:underline shrink-0"
                        >
                          History
                        </Link>
                      )}
                    </div>

                    <p className="truncate text-[11px] sm:text-xs text-muted-foreground">
                      {!playbackAvailability.canWatch ? (
                        playbackAvailability.mode === "unreleased"
                          ? "Upcoming release • Not aired yet"
                          : "No playable stream configured"
                      ) : isMovie ? (
                        <>
                          <span className="font-semibold text-zinc-200">
                            Feature Film
                          </span>
                          {progressTimeLabel ? ` • ${progressTimeLabel}` : ""}
                        </>
                      ) : hasViewingProgress ? (
                        <>
                          <span className="font-semibold text-zinc-200">
                            S{resumeSeasonNumber} • E{resumeEpisodeNumber}
                          </span>
                          {progressTimeLabel ? ` • ${progressTimeLabel}` : ""}
                        </>
                      ) : (
                        <>
                          <span className="font-semibold text-zinc-200">
                            S1 • E1
                          </span>
                          {progressTimeLabel ? ` • ${progressTimeLabel}` : ""}
                        </>
                      )}
                    </p>

                    <div
                      role="progressbar"
                      aria-label={isMovie ? "Film playback progress" : "Episode playback progress"}
                      aria-valuemin={0}
                      aria-valuemax={100}
                      aria-valuenow={
                        playbackAvailability.canWatch && hasViewingProgress
                          ? progressPercent
                          : 0
                      }
                      className="h-1.5 w-full overflow-hidden rounded-full bg-secondary"
                    >
                      <div
                        className="h-full rounded-full bg-gradient-to-r from-primary to-accent transition-all"
                        style={{
                          width: `${
                            !playbackAvailability.canWatch
                              ? 0
                              : hasViewingProgress
                              ? progressPercent
                              : 0
                          }%`,
                        }}
                      />
                    </div>
                  </div>

                  <button
                    type="button"
                    onClick={() =>
                      navigateToWatchPage(
                        hasViewingProgress ? resumeEpisodeNumber : 1,
                        hasViewingProgress ? resumeSeekSeconds : 0
                      )
                    }
                    disabled={!playbackAvailability.canWatch}
                    aria-label={
                      !playbackAvailability.canWatch
                        ? "Playback unavailable"
                        : isMovie
                        ? "Play feature film"
                        : hasViewingProgress
                        ? "Resume watching"
                        : "Start Episode 1"
                    }
                    className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-primary/15 text-primary transition-colors hover:bg-primary hover:text-primary-foreground disabled:cursor-not-allowed disabled:opacity-45"
                  >
                    <Play
                      className="h-3.5 w-3.5 fill-current ml-0.5"
                      aria-hidden="true"
                    />
                  </button>
                </div>
              )}
            </div>

            {!isMovieCatalogMode &&
              !playbackAvailability.canWatch &&
              playbackAvailability.reason && (
                <p className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
                  <AlertCircle
                    className="h-3.5 w-3.5 text-amber-400 shrink-0"
                    aria-hidden="true"
                  />
                  <span>{playbackAvailability.reason}</span>
                </p>
              )}

            {actionFeedback && (
              <p
                role="status"
                aria-live="polite"
                className={`text-xs font-medium text-center md:text-left ${
                  actionFeedback.type === "error"
                    ? "text-rose-400"
                    : "text-emerald-400"
                }`}
              >
                {actionFeedback.text}
              </p>
            )}
          </div>
        </div>
      </section>

      {/* ================================================================== */}
      {/* SECTION B — CHARACTERS & VOICE ACTORS (OMITTED IF EMPTY)           */}
      {/* ================================================================== */}
      {enrichment.characters.length > 0 && (
        <section
          aria-label="Characters and Voice Actors"
          className="space-y-4"
        >
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Users className="h-4 w-4 text-primary" aria-hidden="true" />
              <h2 className="text-lg sm:text-xl font-bold tracking-tight text-foreground">
                Characters &amp; Voice Actors
              </h2>
            </div>

            {enrichment.characters.length > 5 && (
              <button
                type="button"
                aria-expanded={showAllCharacters}
                onClick={() => setShowAllCharacters((prev) => !prev)}
                className="inline-flex items-center gap-1 text-xs font-semibold text-primary transition-colors hover:text-foreground"
              >
                <span>{showAllCharacters ? "Show less" : "See all"}</span>
                <ChevronRight
                  aria-hidden="true"
                  className={`h-3.5 w-3.5 transition-transform ${
                    showAllCharacters ? "rotate-90" : ""
                  }`}
                />
              </button>
            )}
          </div>

          <div
            className={
              showAllCharacters
                ? "grid grid-cols-2 gap-4 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5"
                : "flex gap-4 overflow-x-auto pb-2 sm:grid sm:grid-cols-3 lg:grid-cols-5 sm:overflow-visible sm:pb-0"
            }
          >
            {visibleCharacters.map((char) => (
              <article
                key={char.id}
                className="w-44 shrink-0 sm:w-auto flex flex-col overflow-hidden rounded-2xl border border-border/80 bg-card shadow-md transition-all duration-200 hover:-translate-y-0.5 hover:border-primary/50"
              >
                <div className="relative h-28 w-full overflow-hidden bg-secondary/60 flex">
                  <div className="relative h-full flex-1 overflow-hidden">
                    {char.image ? (
                      <Image
                        src={char.image}
                        alt={char.name}
                        fill
                        sizes="(min-width: 768px) 160px, 140px"
                        className="object-cover object-top"
                      />
                    ) : (
                      <div className="flex h-full w-full items-center justify-center text-muted-foreground">
                        <UserIcon className="h-6 w-6" aria-hidden="true" />
                      </div>
                    )}
                  </div>

                  {char.voiceActor?.image && (
                    <div
                      title={`Voice Actor: ${char.voiceActor.name}`}
                      className="relative h-full w-2/5 shrink-0 overflow-hidden border-l border-white/10"
                    >
                      <Image
                        src={char.voiceActor.image}
                        alt={char.voiceActor.name}
                        fill
                        sizes="80px"
                        className="object-cover object-top opacity-90"
                      />
                      <div className="absolute inset-0 bg-gradient-to-t from-card/75 via-transparent to-transparent" />
                    </div>
                  )}
                </div>

                <div className="flex flex-1 flex-col justify-between p-3 space-y-1">
                  <div>
                    <h3 className="truncate text-xs sm:text-sm font-bold text-foreground">
                      {char.name}
                    </h3>
                    <p className="truncate text-[11px] text-muted-foreground">
                      {char.role}
                    </p>
                  </div>
                  {char.voiceActor && (
                    <div className="flex items-center gap-1.5 pt-0.5">
                      <span
                        className="h-1.5 w-1.5 shrink-0 rounded-full bg-primary"
                        aria-hidden="true"
                      />
                      <p className="truncate text-[11px] font-medium text-primary">
                        {char.voiceActor.name}
                      </p>
                    </div>
                  )}
                </div>
              </article>
            ))}
          </div>
        </section>
      )}

      {/* ================================================================== */}
      {/* SECTION B2 — OFFICIAL VIEWING PLATFORMS (MOVIES ONLY, IF PRESENT)  */}
      {/* ================================================================== */}
      {isMovie && officialViewingLinks.length > 0 && (
        <section
          id="where-to-watch"
          aria-label="Where to Watch"
          className="space-y-4"
        >
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Tv className="h-4 w-4 text-primary" aria-hidden="true" />
              <h2 className="text-lg sm:text-xl font-bold tracking-tight text-foreground">
                Where to Watch
              </h2>
            </div>
            <span className="text-xs font-medium text-muted-foreground">
              Official platforms
            </span>
          </div>

          <div className="rounded-2xl border border-border/80 bg-card p-5 sm:p-6 shadow-lg space-y-3">
            <div className="flex flex-wrap gap-2.5">
              {officialViewingLinks.map((link) => (
                <a
                  key={link.site}
                  href={link.url}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-2 rounded-xl border border-border bg-background/80 px-4 py-2.5 text-xs sm:text-sm font-semibold text-foreground transition-all hover:border-primary/60 hover:bg-primary/10 hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <span>{link.site}</span>
                  <ExternalLink
                    className="h-3.5 w-3.5 text-muted-foreground"
                    aria-hidden="true"
                  />
                </a>
              ))}
            </div>
            <p className="text-xs text-muted-foreground">
              External viewing links are sourced from official catalog metadata. Regional availability may vary.
            </p>
          </div>
        </section>
      )}

      {/* ================================================================== */}
      {/* SECTION C — OFFICIAL TRAILER (OMITTED IF UNAVAILABLE)              */}
      {/* ================================================================== */}
      {enrichment.trailer && (
        <section id="official-trailer" aria-label="YouTube Trailer" className="space-y-4">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Play
                className="h-4 w-4 fill-primary text-primary"
                aria-hidden="true"
              />
              <h2 className="text-lg sm:text-xl font-bold tracking-tight text-foreground">
                Trailer
              </h2>
            </div>

            <a
              href={`https://www.youtube.com/watch?v=${encodeURIComponent(
                enrichment.trailer.id
              )}`}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1 text-xs font-semibold text-primary transition-colors hover:text-foreground"
            >
              <span>Watch on YouTube</span>
              <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
            </a>
          </div>

          <div className="rounded-2xl border border-border/80 bg-card p-4 sm:p-6 shadow-lg">
            <div className="grid grid-cols-1 gap-6 md:grid-cols-12 md:items-center">
              <div className="relative aspect-video w-full overflow-hidden rounded-xl bg-black md:col-span-6">
                {isPlayingTrailer ? (
                  <iframe
                    src={`${buildYouTubeEmbedUrl(
                      enrichment.trailer.id,
                      "video"
                    )}&autoplay=1`}
                    title={`${item.titleEnglish || item.title} – Official Trailer`}
                    referrerPolicy="strict-origin-when-cross-origin"
                    sandbox="allow-scripts allow-same-origin allow-presentation allow-popups"
                    allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share"
                    allowFullScreen
                    className="absolute inset-0 h-full w-full border-0"
                  />
                ) : (
                  <button
                    type="button"
                    onClick={() => setIsPlayingTrailer(true)}
                    aria-label={`Play official trailer for ${item.title}`}
                    className="group relative h-full w-full text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    <Image
                      src={
                        enrichment.trailer.thumbnail ||
                        item.bannerImage ||
                        item.coverImage ||
                        ""
                      }
                      alt={`${item.title} trailer thumbnail`}
                      fill
                      sizes="(min-width: 768px) 540px, 100vw"
                      className="object-cover transition-transform duration-300 group-hover:scale-105"
                    />
                    <div className="absolute inset-0 bg-gradient-to-t from-black/55 via-black/20 to-transparent transition-colors group-hover:via-black/10" />

                    <div className="absolute inset-0 flex items-center justify-center">
                      <div className="flex h-12 w-16 items-center justify-center rounded-2xl bg-[#ff0000] text-white shadow-xl transition-transform duration-200 group-hover:scale-105">
                        <Play
                          className="h-6 w-6 fill-white text-white ml-0.5"
                          aria-hidden="true"
                        />
                      </div>
                    </div>

                    <div className="absolute bottom-3 left-3 inline-flex items-center gap-1.5 rounded-lg bg-black/80 px-2.5 py-1 text-[11px] font-semibold text-white">
                      <span>Watch on</span>
                      <span
                        className="font-bold text-red-500"
                        aria-hidden="true"
                      >
                        ▶
                      </span>
                      <span className="font-bold">YouTube</span>
                    </div>
                  </button>
                )}
              </div>

              <div className="space-y-3.5 md:col-span-6">
                <div className="space-y-1">
                  <p className="text-[11px] font-semibold uppercase tracking-[0.14em] text-primary">
                    Official Promotional Video
                  </p>
                  <h3 className="text-lg sm:text-xl font-bold text-foreground">
                    {item.titleEnglish || item.title} – Official Trailer
                  </h3>
                </div>

                <p className="text-xs sm:text-sm leading-relaxed text-muted-foreground">
                  Preview the official promotional trailer for{" "}
                  {item.titleEnglish || item.title}
                  {enrichment.studios.length > 0
                    ? `, animated by ${enrichment.studios.join(", ")}`
                    : ""}
                  .
                </p>

                <div className="pt-1">
                  <button
                    type="button"
                    onClick={() => setIsPlayingTrailer(true)}
                    className="inline-flex h-10 items-center justify-center gap-2 rounded-xl bg-primary px-5 text-xs sm:text-sm font-bold text-primary-foreground shadow-md shadow-primary/25 transition-all hover:brightness-110 active:scale-[0.98]"
                  >
                    <Play
                      className="h-3.5 w-3.5 fill-current"
                      aria-hidden="true"
                    />
                    <span>
                      {isPlayingTrailer ? "Playing Trailer" : "Watch Trailer"}
                    </span>
                  </button>
                </div>
              </div>
            </div>
          </div>
        </section>
      )}

      {/* ================================================================== */}
      {/* SECTION D — DETAILED ANIME INFORMATION (CLEAN, NON-REPETITIVE)     */}
      {/* ================================================================== */}
      {(broadcastFacts.length > 0 || productionFacts.length > 0) && (
        <section aria-label="Detailed Information" className="space-y-4">
          <div className="flex items-center gap-2">
            <Sparkles className="h-4 w-4 text-accent" aria-hidden="true" />
            <h2 className="text-lg sm:text-xl font-bold tracking-tight text-foreground">
              Detailed Information
            </h2>
          </div>

          <div className="rounded-2xl border border-border/80 bg-card p-5 sm:p-7 shadow-lg">
            <div className="grid grid-cols-1 gap-x-10 gap-y-6 md:grid-cols-2">
              {broadcastFacts.length > 0 && (
                <dl className="divide-y divide-border/60 text-xs sm:text-sm">
                  {broadcastFacts.map((row) => (
                    <div
                      key={row.label}
                      className="flex items-center justify-between gap-4 py-3 first:pt-0 last:pb-0"
                    >
                      <dt className="font-medium text-muted-foreground shrink-0">
                        {row.label}
                      </dt>
                      <dd
                        className={`text-right font-semibold ${
                          row.accent === "primary"
                            ? "text-primary"
                            : "text-foreground"
                        }`}
                      >
                        {row.accent === "status" ? (
                          <span className="inline-flex items-center gap-2">
                            <span
                              className={`h-2 w-2 rounded-full ${statusMeta.dotColor}`}
                              aria-hidden="true"
                            />
                            <span>{row.value}</span>
                          </span>
                        ) : (
                          row.value
                        )}
                      </dd>
                    </div>
                  ))}
                </dl>
              )}

              {productionFacts.length > 0 && (
                <dl className="divide-y divide-border/60 text-xs sm:text-sm">
                  {productionFacts.map((row) => (
                    <div
                      key={row.label}
                      className="flex items-start justify-between gap-4 py-3 first:pt-0 last:pb-0"
                    >
                      <dt className="font-medium text-muted-foreground shrink-0">
                        {row.label}
                      </dt>
                      <dd
                        className={`text-right font-semibold ${
                          row.accent === "accent"
                            ? "text-accent"
                            : "text-foreground"
                        }`}
                      >
                        {row.value}
                      </dd>
                    </div>
                  ))}
                </dl>
              )}
            </div>
          </div>
        </section>
      )}

      {/* ================================================================== */}
      {/* SECTION E — MORE FROM THIS FRANCHISE (ONLY NEW CONTENT SECTION)    */}
      {/* ================================================================== */}
      {franchiseTitles.length > 0 && (
        <section
          aria-label="Same Franchise and Related Anime"
          className="space-y-4"
        >
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Layers className="h-4 w-4 text-accent" aria-hidden="true" />
              <h2 className="text-lg sm:text-xl font-bold tracking-tight text-foreground">
                More From This Franchise
              </h2>
            </div>
            <span className="text-xs font-medium text-muted-foreground">
              {franchiseTitles.length}{" "}
              {franchiseTitles.length === 1 ? "title" : "titles"}
            </span>
          </div>

          <div className="-mx-1 flex snap-x snap-mandatory gap-4 overflow-x-auto px-1 pb-3">
            {franchiseTitles.map((rel) => (
              <div
                key={`${rel.relationType}-${rel.anilistId}`}
                className="flex w-[190px] shrink-0 snap-start flex-col gap-2 sm:w-[210px]"
              >
                <span className="inline-flex w-fit items-center rounded-full bg-accent/12 px-2.5 py-0.5 text-[10px] font-bold uppercase tracking-wider text-accent">
                  {rel.relationLabel}
                </span>
                <AnimeCard
                  externalId={rel.anilistId}
                  title={rel.title}
                  image={rel.coverImage}
                  averageScore={rel.averageScore}
                  episodes={rel.episodes}
                  slug={rel.slug}
                  mediaType="anime"
                  format={rel.format}
                  year={rel.seasonYear}
                  status={rel.status}
                />
              </div>
            ))}
          </div>
        </section>
      )}

      {/* ================================================================== */}
      {/* SECTION F — FILM RATINGS, REVIEWS & COMMUNITY DISCUSSIONS          */}
      {/* ================================================================== */}
      {isMovie && AUTH_ENABLED && (
        <>
          <section
            id="film-reviews"
            aria-label="Ratings and Reviews"
            className="space-y-4"
          >
            <MediaReviewsSection
              externalId={String(item.external_id)}
              mediaType="anime"
              mediaTitle={item.title}
            />
          </section>

          <section
            id="film-discussions"
            aria-label="Film Discussions"
            className="space-y-4"
          >
            <div className="flex items-center gap-2">
              <MessageSquare className="h-4 w-4 text-primary" aria-hidden="true" />
              <h2 className="text-lg sm:text-xl font-bold tracking-tight text-foreground">
                Discussions
              </h2>
            </div>
            <div className="rounded-3xl border border-white/10 bg-[#10131c] p-5 md:p-6">
              <CommentList
                animeId={String(item.external_id)}
                mediaType="anime"
                contextLabel="Film Discussion"
              />
            </div>
          </section>
        </>
      )}
    </div>
  );
}
