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
  ArrowLeft,
  Calendar,
  Check,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  ExternalLink,
  Heart,
  Loader2,
  Play,
  Plus,
  Sparkles,
  Star,
  Tv,
  User as UserIcon,
  Users,
} from "lucide-react";
import {
  toggleFavoriteAction,
  toggleWatchlistAction,
  type LibraryStatus,
} from "@/lib/actions/libraryActions";
import {
  buildYouTubeEmbedUrl,
  type VideoEpisode,
} from "@/lib/providers/mediaProviderAdapter";
import type { Anime } from "@/lib/services/normalizeAnime";
import {
  buildAnimeWatchUrl,
  type AnimeDetailEnrichment,
} from "@/lib/services/animeDetailEnrichment";

interface SavedPlaybackResumeState {
  episodeNumber: number;
  seasonNumber?: number;
  currentTimeSeconds: number;
  durationSeconds: number;
  episodeTitle?: string;
  updatedAt: string;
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
      return { label: status || "Unknown", dotColor: "bg-zinc-400" };
  }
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

export default function AnimeDetailView({
  item,
  enrichment,
  userId,
  initialProgress,
  initialLibraryStatus,
  initialFavorite,
}: AnimeDetailViewProps) {
  const router = useRouter();

  // Synopsis expansion states
  const [introSynopsisExpanded, setIntroSynopsisExpanded] = useState(false);
  const [detailSynopsisExpanded, setDetailSynopsisExpanded] = useState(false);

  // Characters See All expansion state
  const [showAllCharacters, setShowAllCharacters] = useState(false);

  // Library / Watchlist / Favorite state
  const [libraryStatus, setLibraryStatus] = useState<LibraryStatus | null>(
    initialLibraryStatus
  );
  const [isFavorite, setIsFavorite] = useState<boolean>(initialFavorite);
  const [progress] = useState<number>(initialProgress);
  const [actionFeedback, setActionFeedback] = useState<{
    type: "success" | "error";
    text: string;
  } | null>(null);
  const [isWatchlistPending, startWatchlistTransition] = useTransition();
  const [isFavoritePending, startFavoriteTransition] = useTransition();

  // Continue Watching saved resume state
  const [savedResume, setSavedResume] =
    useState<SavedPlaybackResumeState | null>(null);

  // YouTube Trailer in-place playback state
  const [isPlayingTrailer, setIsPlayingTrailer] = useState<boolean>(false);

  // Scoped storage key for timestamp resume (strictly isolated per authenticated userId; guests only read guest session key)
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

  const isUnreleased = item.status === "NOT_YET_RELEASED";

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
    if (
      savedResume?.episodeNumber === resumeEpisodeNumber &&
      savedResume.episodeTitle
    ) {
      return savedResume.episodeTitle;
    }
    if (matchingEpisodeMeta?.title) {
      return matchingEpisodeMeta.title;
    }
    return hasViewingProgress
      ? `Episode ${resumeEpisodeNumber}`
      : `Episode 1 — ${item.titleEnglish || item.title}`;
  }, [
    savedResume,
    resumeEpisodeNumber,
    matchingEpisodeMeta,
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
        : "Start Episode 1",
    };
  }, [
    savedResume,
    resumeEpisodeNumber,
    userId,
    progress,
    item.episodeCount,
    enrichment.durationMinutes,
  ]);

  const navigateToWatchPage = (epNum: number, seekSeconds = 0) => {
    const targetUrl = buildAnimeWatchUrl({
      animeIdOrSlug: item.slug,
      seasonNumber: resumeSeasonNumber,
      episodeNumber: Math.max(epNum, 1),
      seekSeconds: Math.max(seekSeconds, 0),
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

  const synopsisText = item.synopsis || "";
  const isSynopsisLong = synopsisText.length > 250;
  const displayedIntroSynopsis =
    !introSynopsisExpanded && isSynopsisLong
      ? `${synopsisText.slice(0, 250).trimEnd()}…`
      : synopsisText;

  const isDetailSynopsisLong = synopsisText.length > 290;
  const displayedDetailSynopsis =
    !detailSynopsisExpanded && isDetailSynopsisLong
      ? `${synopsisText.slice(0, 290).trimEnd()}…`
      : synopsisText;

  const visibleCharacters = showAllCharacters
    ? enrichment.characters
    : enrichment.characters.slice(0, 5);

  const inWatchlist = libraryStatus !== null;

  return (
    <div className="mx-auto w-full max-w-6xl space-y-7 pb-12">
      {/* ================================================================== */}
      {/* SECTION A & B — ANIME INTRODUCTION, ACTIONS & CONTINUE WATCHING    */}
      {/* ================================================================== */}
      <section aria-label="Anime introduction" className="relative pt-1">
        {/* Subtle Right-Side Artwork Backdrop (Open Seamless Composition Matching Image 1) */}
        {(item.bannerImage || item.coverImage) && (
          <div className="pointer-events-none absolute -inset-x-4 -top-4 bottom-0 overflow-hidden md:-inset-x-8">
            <div className="relative ml-auto h-full w-full lg:w-4/5">
              <Image
                src={item.bannerImage || item.coverImage!}
                alt=""
                fill
                priority
                sizes="(min-width: 1280px) 1024px, 100vw"
                className="object-cover object-center opacity-25 sm:opacity-30"
              />
              <div className="absolute inset-0 bg-gradient-to-r from-[#0b0d14] via-[#0b0d14]/85 to-[#0b0d14]/25" />
              <div className="absolute inset-0 bg-gradient-to-t from-[#0b0d14] via-[#0b0d14]/45 to-[#0b0d14]/70" />
            </div>
          </div>
        )}

        <div className="relative z-10 space-y-6">
          {/* Back to Anime Navigation */}
          <div>
            <Link
              href="/anime"
              className="inline-flex items-center gap-1.5 text-xs sm:text-sm font-medium text-primary hover:text-foreground transition-colors"
            >
              <ArrowLeft className="h-4 w-4" />
              <span>Back to Anime</span>
            </Link>
          </div>

          {/* Poster on Left + Anime Information Beside It */}
          <div className="flex flex-col gap-6 md:flex-row md:items-start lg:gap-8">
            {/* Left: Anime Poster */}
            <div className="mx-auto w-44 shrink-0 sm:w-52 md:mx-0 md:w-56">
              <div className="relative aspect-[2/3] w-full overflow-hidden rounded-2xl border border-white/15 bg-card shadow-2xl shadow-black/70">
                {item.coverImage ? (
                  <Image
                    src={item.coverImage}
                    alt={item.title}
                    fill
                    priority
                    sizes="(min-width: 768px) 224px, 208px"
                    className="object-cover"
                  />
                ) : (
                  <div className="flex h-full items-center justify-center text-xs text-muted-foreground">
                    No Poster Available
                  </div>
                )}
              </div>
            </div>

            {/* Right: Title, Year/Format/Episodes, Genres, Rating, Synopsis */}
            <div className="min-w-0 flex-1 space-y-3.5 text-center md:text-left">
              <div className="space-y-1">
                <h1 className="text-2xl font-extrabold tracking-tight text-foreground sm:text-3xl lg:text-4xl">
                  {item.title}
                </h1>
                {item.titleEnglish && item.titleEnglish !== item.title && (
                  <p className="text-xs sm:text-sm font-medium text-muted-foreground">
                    {item.titleEnglish}
                  </p>
                )}
              </div>

              {/* Release Year, Format, Episode Count */}
              <div className="flex flex-wrap items-center justify-center gap-x-4 gap-y-1.5 text-xs sm:text-sm text-zinc-300 md:justify-start">
                {item.releaseYear && (
                  <div className="inline-flex items-center gap-1.5">
                    <Calendar className="h-3.5 w-3.5 text-primary" />
                    <span>{item.releaseYear}</span>
                  </div>
                )}

                {item.format && (
                  <div className="inline-flex items-center gap-1.5">
                    <Tv className="h-3.5 w-3.5 text-primary" />
                    <span>{item.format}</span>
                  </div>
                )}

                {item.episodeCount && (
                  <div className="inline-flex items-center gap-1.5">
                    <span>
                      {item.episodeCount}{" "}
                      {item.episodeCount === 1 ? "episode" : "episodes"}
                    </span>
                  </div>
                )}
              </div>

              {/* Genre Tags */}
              {item.genres.length > 0 && (
                <div className="flex flex-wrap items-center justify-center gap-2 md:justify-start">
                  {item.genres.map((g) => (
                    <Link
                      key={g.name}
                      href={`/anime?genre=${encodeURIComponent(g.name)}`}
                      className="rounded-full border border-primary/35 bg-primary/15 px-3.5 py-1 text-xs font-semibold text-primary transition-colors hover:border-primary hover:bg-primary hover:text-primary-foreground"
                    >
                      {g.name}
                    </Link>
                  ))}
                </div>
              )}

              {/* Rating & Rating Count */}
              {scoreOutOfTen && (
                <div className="flex items-center justify-center gap-1.5 text-xs sm:text-sm md:justify-start">
                  <Star className="h-4 w-4 fill-amber-400 text-amber-400" />
                  <span className="font-bold text-foreground">
                    {scoreOutOfTen}/10
                  </span>
                  {popularityCompact && (
                    <span className="text-muted-foreground">
                      ({popularityCompact} ratings)
                    </span>
                  )}
                </div>
              )}

              {/* Short Synopsis with Read More */}
              {synopsisText ? (
                <div className="space-y-1.5">
                  <p className="max-w-2xl text-xs sm:text-sm leading-relaxed text-zinc-300">
                    {displayedIntroSynopsis}
                  </p>
                  {isSynopsisLong && (
                    <button
                      type="button"
                      onClick={() => setIntroSynopsisExpanded((prev) => !prev)}
                      className="inline-flex items-center gap-1 text-xs font-semibold text-primary hover:text-foreground transition-colors"
                    >
                      <span>
                        {introSynopsisExpanded ? "Show less" : "Read more"}
                      </span>
                      {introSynopsisExpanded ? (
                        <ChevronUp className="h-3.5 w-3.5" />
                      ) : (
                        <ChevronDown className="h-3.5 w-3.5" />
                      )}
                    </button>
                  )}
                </div>
              ) : (
                <p className="text-xs italic text-muted-foreground">
                  No synopsis available for this anime.
                </p>
              )}
            </div>
          </div>

          {/* ============================================================== */}
          {/* UNIFIED ACTION ROW + COMPACT CONTINUE WATCHING (IMAGE 1)       */}
          {/* ============================================================== */}
          <div className="space-y-2 pt-1">
            <div className="flex flex-col gap-4 lg:flex-row lg:items-center lg:justify-between">
              {/* Left: Watch Now, Add to Watchlist, Favorite */}
              <div className="flex flex-wrap items-center justify-center gap-3 md:justify-start">
                {/* 1. Watch Now */}
                <button
                  type="button"
                  onClick={handleWatchNowClick}
                  className="inline-flex h-11 items-center justify-center gap-2 rounded-xl bg-primary px-6 text-xs sm:text-sm font-bold text-primary-foreground shadow-lg shadow-primary/30 transition-all hover:brightness-110 active:scale-[0.99]"
                >
                  <Play className="h-4 w-4 fill-current" />
                  <span>Watch Now</span>
                </button>

                {/* 2. Add to Watchlist */}
                <button
                  type="button"
                  disabled={isWatchlistPending}
                  onClick={handleWatchlistClick}
                  className={`inline-flex h-11 items-center justify-center gap-2 rounded-xl border px-5 text-xs sm:text-sm font-semibold transition-all disabled:opacity-60 ${
                    inWatchlist
                      ? "border-primary bg-primary/20 text-foreground shadow-sm shadow-primary/10 hover:border-rose-500/50 hover:bg-rose-500/20"
                      : "border-primary/35 bg-card/85 text-foreground hover:border-primary hover:bg-primary/15"
                  }`}
                >
                  {isWatchlistPending ? (
                    <Loader2 className="h-4 w-4 animate-spin text-primary" />
                  ) : inWatchlist ? (
                    <Check className="h-4 w-4 text-primary" />
                  ) : (
                    <Plus className="h-4 w-4 text-primary" />
                  )}
                  <span>
                    {inWatchlist ? "In Watchlist" : "Add to Watchlist"}
                  </span>
                </button>

                {/* 3. Favorite */}
                <button
                  type="button"
                  disabled={isFavoritePending}
                  onClick={handleFavoriteClick}
                  className={`inline-flex h-11 items-center justify-center gap-2 rounded-xl border px-5 text-xs sm:text-sm font-semibold transition-all disabled:opacity-60 ${
                    isFavorite
                      ? "border-primary bg-primary/20 text-foreground shadow-sm shadow-primary/10 hover:bg-primary/30"
                      : "border-primary/35 bg-card/85 text-foreground hover:border-primary hover:bg-primary/15"
                  }`}
                >
                  {isFavoritePending ? (
                    <Loader2 className="h-4 w-4 animate-spin text-primary" />
                  ) : (
                    <Heart
                      className={`h-4 w-4 ${
                        isFavorite
                          ? "fill-primary text-primary"
                          : "text-primary"
                      }`}
                    />
                  )}
                  <span>{isFavorite ? "Favorited" : "Favorite"}</span>
                </button>
              </div>

              {/* Right: Compact Horizontal Continue Watching alongside Action Area (Matching Image 1) */}
              <div
                aria-label="Continue Watching"
                role="region"
                title={continueWatchingEpisodeTitle}
                className="flex w-full items-center justify-between gap-3.5 rounded-2xl border border-border bg-card/90 px-4 py-3 shadow-lg backdrop-blur-md lg:w-[410px] xl:w-[440px]"
              >
                {/* Left Circular Play/Progress Ring */}
                <button
                  type="button"
                  onClick={() =>
                    navigateToWatchPage(
                      hasViewingProgress ? resumeEpisodeNumber : 1,
                      hasViewingProgress ? resumeSeekSeconds : 0
                    )
                  }
                  disabled={isUnreleased}
                  aria-label={
                    hasViewingProgress
                      ? `Resume Season ${resumeSeasonNumber} Episode ${resumeEpisodeNumber}`
                      : "Start Season 1 Episode 1"
                  }
                  className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full border-2 border-primary/70 bg-primary/15 text-primary transition-colors hover:bg-primary hover:text-primary-foreground disabled:opacity-50"
                >
                  <Play className="h-4 w-4 fill-current ml-0.5" />
                </button>

                {/* Middle Info + Progress Bar */}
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
                    {isUnreleased ? (
                      "Upcoming release • Not aired yet"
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

                  {/* Thin Progress Bar */}
                  <div className="h-1.5 w-full overflow-hidden rounded-full bg-secondary">
                    <div
                      className="h-full rounded-full bg-primary transition-all"
                      style={{
                        width: `${
                          isUnreleased
                            ? 0
                            : hasViewingProgress
                            ? progressPercent
                            : 0
                        }%`,
                      }}
                    />
                  </div>
                </div>

                {/* Right Circular Play Action */}
                <button
                  type="button"
                  onClick={() =>
                    navigateToWatchPage(
                      hasViewingProgress ? resumeEpisodeNumber : 1,
                      hasViewingProgress ? resumeSeekSeconds : 0
                    )
                  }
                  disabled={isUnreleased}
                  aria-label={
                    hasViewingProgress ? "Resume watching" : "Start Episode 1"
                  }
                  className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-primary/20 text-primary transition-colors hover:bg-primary hover:text-primary-foreground disabled:opacity-50"
                >
                  <Play className="h-3.5 w-3.5 fill-current ml-0.5" />
                </button>
              </div>
            </div>

            {actionFeedback && (
              <p
                role="status"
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
      {/* SECTION C — CHARACTERS & VOICE ACTORS (IMMEDIATELY AFTER INTRO)    */}
      {/* ================================================================== */}
      <section
        aria-label="Characters and Voice Actors"
        className="space-y-3.5"
      >
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Users className="h-4 w-4 text-primary" />
            <h2 className="text-base sm:text-lg font-bold text-foreground">
              Characters &amp; Voice Actors
            </h2>
          </div>

          {enrichment.characters.length > 5 && (
            <button
              type="button"
              onClick={() => setShowAllCharacters((prev) => !prev)}
              className="inline-flex items-center gap-1 text-xs font-semibold text-primary hover:text-foreground transition-colors"
            >
              <span>{showAllCharacters ? "Show less" : "See all"}</span>
              <ChevronRight
                className={`h-3.5 w-3.5 transition-transform ${
                  showAllCharacters ? "rotate-90" : ""
                }`}
              />
            </button>
          )}
        </div>

        {enrichment.characters.length === 0 ? (
          <div className="rounded-2xl border border-border bg-card/80 py-8 px-4 text-center text-xs text-muted-foreground">
            Character and voice actor listings are not yet available from the
            metadata provider for this title.
          </div>
        ) : (
          <div
            className={
              showAllCharacters
                ? "grid grid-cols-2 gap-3.5 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5"
                : "flex gap-3.5 overflow-x-auto pb-2 sm:grid sm:grid-cols-3 lg:grid-cols-5 sm:overflow-visible sm:pb-0"
            }
          >
            {visibleCharacters.map((char) => (
              <article
                key={char.id}
                className="w-44 shrink-0 sm:w-auto flex flex-col overflow-hidden rounded-2xl border border-border bg-card/90 shadow-md transition-colors hover:border-primary/50"
              >
                {/* Character Portrait + Voice Actor Split / Inset Portrait */}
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
                        <UserIcon className="h-6 w-6" />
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
                      <div className="absolute inset-0 bg-gradient-to-t from-card/80 via-transparent to-transparent" />
                    </div>
                  )}
                </div>

                {/* Character & Voice Actor Text */}
                <div className="flex flex-1 flex-col justify-between p-3 space-y-1">
                  <div>
                    <h3 className="truncate text-xs sm:text-sm font-bold text-foreground">
                      {char.name}
                    </h3>
                    <p className="truncate text-[11px] text-muted-foreground">
                      {char.role}
                    </p>
                  </div>
                  {char.voiceActor ? (
                    <div className="flex items-center gap-1.5 pt-0.5">
                      <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-primary" />
                      <p className="truncate text-[11px] font-medium text-primary">
                        {char.voiceActor.name}
                      </p>
                    </div>
                  ) : (
                    <p className="truncate text-[11px] text-muted-foreground">
                      Voice cast N/A
                    </p>
                  )}
                </div>
              </article>
            ))}
          </div>
        )}
      </section>

      {/* ================================================================== */}
      {/* SECTION D — YOUTUBE TRAILER (ABOVE DETAILED INFORMATION)           */}
      {/* ================================================================== */}
      <section aria-label="YouTube Trailer" className="space-y-3.5">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Play className="h-4 w-4 fill-primary text-primary" />
            <h2 className="text-base sm:text-lg font-bold text-foreground">
              Trailer
            </h2>
          </div>

          {enrichment.trailer && (
            <a
              href={`https://www.youtube.com/watch?v=${encodeURIComponent(
                enrichment.trailer.id
              )}`}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1 text-xs font-semibold text-primary hover:text-foreground transition-colors"
            >
              <span>Watch on YouTube</span>
              <ExternalLink className="h-3.5 w-3.5" />
            </a>
          )}
        </div>

        <div className="rounded-2xl border border-border bg-card/90 p-4 sm:p-5 shadow-lg">
          {!enrichment.trailer ? (
            <div className="rounded-xl border border-white/5 bg-secondary/40 py-8 px-4 text-center space-y-1.5">
              <Sparkles className="mx-auto h-6 w-6 text-muted-foreground" />
              <p className="text-xs font-semibold text-foreground">
                No Official Trailer Available
              </p>
              <p className="text-xs text-muted-foreground">
                An official YouTube trailer has not been linked for {item.title}
                .
              </p>
            </div>
          ) : (
            <div className="grid grid-cols-1 gap-5 md:grid-cols-12 md:items-center">
              {/* Left: 16:9 Trailer Video / Thumbnail Container */}
              <div className="relative aspect-video w-full overflow-hidden rounded-xl border border-white/10 bg-black md:col-span-6">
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
                    className="group relative h-full w-full text-left"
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
                    <div className="absolute inset-0 bg-black/30 transition-colors group-hover:bg-black/15" />

                    {/* Center YouTube Play Button */}
                    <div className="absolute inset-0 flex items-center justify-center">
                      <div className="flex h-12 w-16 items-center justify-center rounded-2xl bg-[#ff0000] text-white shadow-xl transition-transform group-hover:scale-110">
                        <Play className="h-6 w-6 fill-white text-white ml-0.5" />
                      </div>
                    </div>

                    {/* Bottom-left Watch on YouTube badge */}
                    <div className="absolute bottom-3 left-3 inline-flex items-center gap-1.5 rounded-lg bg-black/80 px-2.5 py-1 text-[11px] font-semibold text-white backdrop-blur-sm">
                      <span>Watch on</span>
                      <span className="font-bold text-red-500">▶</span>
                      <span className="font-bold">YouTube</span>
                    </div>
                  </button>
                )}
              </div>

              {/* Right: Trailer Title, Description & Watch Trailer Button */}
              <div className="space-y-3 md:col-span-6">
                <div className="space-y-1">
                  <h3 className="text-base sm:text-lg font-bold text-foreground">
                    {item.titleEnglish || item.title} – Official Trailer
                  </h3>
                  <p className="text-xs text-muted-foreground">
                    {item.title} – Official Promotional Video
                  </p>
                </div>

                <p className="text-xs sm:text-sm leading-relaxed text-zinc-300">
                  Experience the official promotional trailer for{" "}
                  {item.titleEnglish || item.title}
                  {enrichment.studios.length > 0
                    ? ` animated by ${enrichment.studios.join(", ")}`
                    : ""}
                  .
                </p>

                <div className="flex flex-wrap items-center gap-2.5 pt-1">
                  <button
                    type="button"
                    onClick={() => setIsPlayingTrailer(true)}
                    className="inline-flex h-10 items-center justify-center gap-2 rounded-xl bg-primary px-5 text-xs sm:text-sm font-bold text-primary-foreground shadow-md shadow-primary/25 hover:brightness-110 transition-all"
                  >
                    <Play className="h-3.5 w-3.5 fill-current" />
                    <span>
                      {isPlayingTrailer ? "Playing Trailer" : "Watch Trailer"}
                    </span>
                  </button>
                </div>
              </div>
            </div>
          )}
        </div>
      </section>

      {/* ================================================================== */}
      {/* SECTION E — DETAILED INFORMATION (FINAL MAIN SECTION ON PAGE)      */}
      {/* ================================================================== */}
      <section aria-label="Detailed Information" className="space-y-3.5">
        <h2 className="text-base sm:text-lg font-bold text-foreground">
          Detailed Information
        </h2>

        <div className="rounded-2xl border border-border bg-card/90 p-5 sm:p-6 shadow-lg">
          <div className="grid grid-cols-1 gap-6 md:grid-cols-2 lg:grid-cols-12">
            {/* Column 1: Status, Episodes, Duration, Rating */}
            <dl className="space-y-3 text-xs sm:text-sm lg:col-span-4">
              <div className="flex items-center justify-between gap-3 border-b border-white/5 pb-2.5">
                <dt className="text-muted-foreground font-medium">Status</dt>
                <dd className="inline-flex items-center gap-2 font-semibold text-foreground">
                  <span
                    className={`h-2 w-2 rounded-full ${statusMeta.dotColor}`}
                  />
                  <span>{statusMeta.label}</span>
                </dd>
              </div>

              {item.episodeCount !== null && (
                <div className="flex items-center justify-between gap-3 border-b border-white/5 pb-2.5">
                  <dt className="text-muted-foreground font-medium">
                    Episodes
                  </dt>
                  <dd className="font-semibold text-foreground">
                    {item.episodeCount}
                  </dd>
                </div>
              )}

              {enrichment.durationMinutes && (
                <div className="flex items-center justify-between gap-3 border-b border-white/5 pb-2.5">
                  <dt className="text-muted-foreground font-medium">
                    Duration
                  </dt>
                  <dd className="font-semibold text-foreground">
                    {enrichment.durationMinutes} min per ep
                  </dd>
                </div>
              )}

              {scoreOutOfTen && (
                <div className="flex items-center justify-between gap-3 pb-1">
                  <dt className="text-muted-foreground font-medium">Rating</dt>
                  <dd className="font-semibold text-foreground">
                    {scoreOutOfTen}/10
                  </dd>
                </div>
              )}
            </dl>

            {/* Column 2: Genres, Studios, Source, Aired */}
            <dl className="space-y-3 text-xs sm:text-sm lg:col-span-4">
              {item.genres.length > 0 && (
                <div className="flex items-start justify-between gap-3 border-b border-white/5 pb-2.5">
                  <dt className="text-muted-foreground font-medium shrink-0">
                    Genres
                  </dt>
                  <dd className="text-right font-semibold text-foreground">
                    {item.genres.map((g) => g.name).join(", ")}
                  </dd>
                </div>
              )}

              {enrichment.studios.length > 0 && (
                <div className="flex items-start justify-between gap-3 border-b border-white/5 pb-2.5">
                  <dt className="text-muted-foreground font-medium shrink-0">
                    Studios
                  </dt>
                  <dd className="text-right font-semibold text-foreground">
                    {enrichment.studios.join(", ")}
                  </dd>
                </div>
              )}

              {enrichment.sourceMaterial && (
                <div className="flex items-center justify-between gap-3 border-b border-white/5 pb-2.5">
                  <dt className="text-muted-foreground font-medium">Source</dt>
                  <dd className="font-semibold text-foreground">
                    {enrichment.sourceMaterial}
                  </dd>
                </div>
              )}

              {(enrichment.airedRangeFormatted ||
                enrichment.startDateIso ||
                item.releaseYear) && (
                <div className="flex items-start justify-between gap-3 pb-1">
                  <dt className="text-muted-foreground font-medium shrink-0">
                    Aired
                  </dt>
                  <dd className="text-right font-semibold text-foreground">
                    {enrichment.airedRangeFormatted ||
                      enrichment.startDateIso ||
                      [item.releaseSeason, item.releaseYear]
                        .filter(Boolean)
                        .join(" ")}
                  </dd>
                </div>
              )}
            </dl>

            {/* Column 3: Synopsis */}
            <div className="space-y-2 lg:col-span-4 lg:border-l lg:border-white/5 lg:pl-6">
              <h3 className="text-xs sm:text-sm font-bold text-foreground">
                Synopsis
              </h3>
              {synopsisText ? (
                <>
                  <p className="text-xs leading-relaxed text-zinc-300">
                    {displayedDetailSynopsis}
                  </p>
                  {isDetailSynopsisLong && (
                    <button
                      type="button"
                      onClick={() =>
                        setDetailSynopsisExpanded((prev) => !prev)
                      }
                      className="inline-flex items-center gap-1 text-xs font-semibold text-primary hover:text-foreground transition-colors"
                    >
                      <span>
                        {detailSynopsisExpanded ? "Show less" : "Read more"}
                      </span>
                      {detailSynopsisExpanded ? (
                        <ChevronUp className="h-3.5 w-3.5" />
                      ) : (
                        <ChevronDown className="h-3.5 w-3.5" />
                      )}
                    </button>
                  )}
                </>
              ) : (
                <p className="text-xs italic text-muted-foreground">
                  No synopsis available.
                </p>
              )}
            </div>
          </div>
        </div>
      </section>
    </div>
  );
}
