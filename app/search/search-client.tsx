"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  AlertCircle,
  Clapperboard,
  Film,
  Image as ImageIcon,
  Loader2,
  RotateCcw,
  Search,
  Sparkles,
  Upload,
  User as UserIcon,
  Video,
  X,
} from "lucide-react";
import AnimeGrid from "@/components/anime-grid";
import { GridSkeleton } from "@/components/loading";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import type { Anime } from "@/lib/services/normalizeAnime";
import {
  ASK_AI_EXAMPLE_PROMPTS,
  MAX_IMAGE_UPLOAD_BYTES,
  MAX_VIDEO_EXTRACTED_FRAMES,
  MAX_VIDEO_UPLOAD_BYTES,
  QUICK_SEARCH_SUGGESTIONS,
  validateUploadedImage,
  validateUploadedVideo,
  type ConfiguredAiProvider,
  type GroundedAiResult,
  type SearchMediaFilter,
  type SearchMode,
  type SearchSortOption,
} from "@/lib/search/discovery";

export interface SearchUserResult {
  id: string;
  username: string;
  displayName: string | null;
  avatarUrl: string | null;
  bio: string | null;
}

interface SearchDiscoveryClientProps {
  initialMode: SearchMode;
  initialQuery: string;
  initialType: SearchMediaFilter;
  initialGenre: string;
  initialYear: string;
  initialSort: SearchSortOption;
  initialPage: number;
  pageSize: number;
  initialItems: Anime[];
  initialTotal: number;
  initialUsers: SearchUserResult[];
  initialError: string | null;
  genres: Array<{ id: string; name: string }>;
  availableYears: number[];
  aiConfigured: boolean;
  aiProviderName: ConfiguredAiProvider;
}

/**
 * Extracts up to 3 representative JPEG keyframes from a local video clip in the browser
 * so large raw video files never need to be buffered in server memory.
 */
async function extractVideoKeyframes(
  videoUrl: string,
  frameCount = MAX_VIDEO_EXTRACTED_FRAMES
): Promise<Array<{ blob: Blob; previewUrl: string; timestampSec: number }>> {
  return new Promise((resolve, reject) => {
    const video = document.createElement("video");
    video.muted = true;
    video.playsInline = true;
    video.preload = "auto";
    video.src = videoUrl;

    const cleanup = () => {
      video.pause();
      video.removeAttribute("src");
      video.load();
    };

    const fail = (msg: string) => {
      cleanup();
      reject(new Error(msg));
    };

    video.onerror = () => fail("Browser could not decode frames from this video clip.");

    video.onloadedmetadata = async () => {
      try {
        const duration = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : 1;
        const width = Math.min(video.videoWidth || 640, 640);
        const height =
          video.videoWidth && video.videoHeight
            ? Math.max(1, Math.round((width / video.videoWidth) * video.videoHeight))
            : 360;

        const canvas = document.createElement("canvas");
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext("2d");
        if (!ctx) {
          fail("Canvas 2D context is unavailable for keyframe extraction.");
          return;
        }

        const fractions =
          duration < 1.5
            ? [0.1]
            : frameCount === 1
            ? [0.5]
            : [0.2, 0.5, 0.8].slice(0, frameCount);

        const extracted: Array<{ blob: Blob; previewUrl: string; timestampSec: number }> = [];

        for (const frac of fractions) {
          const targetTime = Math.min(Math.max(duration * frac, 0.05), Math.max(duration - 0.05, 0.05));
          await new Promise<void>((res, rej) => {
            const onSeeked = () => {
              video.removeEventListener("seeked", onSeeked);
              res();
            };
            const timeout = window.setTimeout(() => {
              video.removeEventListener("seeked", onSeeked);
              rej(new Error("Timed out seeking video clip frame."));
            }, 6000);
            video.addEventListener("seeked", () => {
              window.clearTimeout(timeout);
              onSeeked();
            }, { once: true });
            video.currentTime = targetTime;
          });

          ctx.drawImage(video, 0, 0, width, height);
          const blob = await new Promise<Blob | null>((res) =>
            canvas.toBlob((b) => res(b), "image/jpeg", 0.82)
          );
          if (blob) {
            extracted.push({
              blob,
              previewUrl: URL.createObjectURL(blob),
              timestampSec: Math.round(targetTime * 10) / 10,
            });
          }
        }

        cleanup();
        resolve(extracted);
      } catch (err) {
        fail(err instanceof Error ? err.message : "Could not extract video frames.");
      }
    };
  });
}

export default function SearchDiscoveryClient({
  initialMode,
  initialQuery,
  initialType,
  initialGenre,
  initialYear,
  initialSort,
  initialPage,
  pageSize,
  initialItems,
  initialTotal,
  initialUsers,
  initialError,
  genres,
  availableYears,
  aiConfigured,
  aiProviderName,
}: SearchDiscoveryClientProps) {
  const router = useRouter();

  const [mode, setMode] = useState<SearchMode>(initialMode);
  const [queryText, setQueryText] = useState(initialQuery);
  const [navigating, setNavigating] = useState(false);

  // Mode B — Ask AI state
  const [aiPrompt, setAiPrompt] = useState("");
  const [aiLoading, setAiLoading] = useState(false);
  const [aiError, setAiError] = useState<string | null>(null);
  const [aiSummary, setAiSummary] = useState<string | null>(null);
  const [aiResults, setAiResults] = useState<GroundedAiResult[]>([]);
  const [aiUnavailable, setAiUnavailable] = useState(false);

  // Mode C — Image Search state
  const [imageFile, setImageFile] = useState<File | null>(null);
  const [imagePreviewUrl, setImagePreviewUrl] = useState<string | null>(null);
  const [imageError, setImageError] = useState<string | null>(null);
  const [imageLoading, setImageLoading] = useState(false);
  const [imageSummary, setImageSummary] = useState<string | null>(null);
  const [imageConfidence, setImageConfidence] = useState<string | null>(null);
  const [imageResults, setImageResults] = useState<GroundedAiResult[]>([]);
  const [imageDragOver, setImageDragOver] = useState(false);
  const imageInputRef = useRef<HTMLInputElement | null>(null);

  // Mode D — Video Clip Search state
  const [videoFile, setVideoFile] = useState<File | null>(null);
  const [videoPreviewUrl, setVideoPreviewUrl] = useState<string | null>(null);
  const [videoFrames, setVideoFrames] = useState<
    Array<{ blob: Blob; previewUrl: string; timestampSec: number }>
  >([]);
  const [videoExtracting, setVideoExtracting] = useState(false);
  const [videoError, setVideoError] = useState<string | null>(null);
  const [videoLoading, setVideoLoading] = useState(false);
  const [videoSummary, setVideoSummary] = useState<string | null>(null);
  const [videoConfidence, setVideoConfidence] = useState<string | null>(null);
  const [videoResults, setVideoResults] = useState<GroundedAiResult[]>([]);
  const [videoDragOver, setVideoDragOver] = useState(false);
  const videoInputRef = useRef<HTMLInputElement | null>(null);

  // Sync controlled text input with URL navigation
  useEffect(() => {
    setQueryText(initialQuery);
    setNavigating(false);
  }, [initialQuery, initialType, initialGenre, initialYear, initialSort, initialPage]);

  useEffect(() => {
    setMode(initialMode);
  }, [initialMode]);

  // Clean up object URLs on unmount
  useEffect(() => {
    return () => {
      if (imagePreviewUrl) URL.revokeObjectURL(imagePreviewUrl);
    };
  }, [imagePreviewUrl]);

  useEffect(() => {
    return () => {
      if (videoPreviewUrl) URL.revokeObjectURL(videoPreviewUrl);
      for (const f of videoFrames) URL.revokeObjectURL(f.previewUrl);
    };
  }, [videoPreviewUrl, videoFrames]);

  const buildSearchUrl = (overrides: {
    q?: string;
    mode?: SearchMode;
    type?: SearchMediaFilter;
    genre?: string;
    year?: string;
    sort?: SearchSortOption;
    page?: number;
  }) => {
    const nextQ = overrides.q !== undefined ? overrides.q : initialQuery;
    const nextMode = overrides.mode ?? mode;
    const nextType = overrides.type ?? initialType;
    const nextGenre = overrides.genre !== undefined ? overrides.genre : initialGenre;
    const nextYear = overrides.year !== undefined ? overrides.year : initialYear;
    const nextSort = overrides.sort ?? initialSort;
    const nextPage = overrides.page ?? 1;

    const sp = new URLSearchParams();
    if (nextQ.trim()) sp.set("q", nextQ.trim());
    if (nextMode !== "text") sp.set("mode", nextMode);
    if (nextType !== "all") sp.set("type", nextType);
    if (nextGenre) sp.set("genre", nextGenre);
    if (nextYear) sp.set("year", nextYear);
    if (nextSort !== "relevance") sp.set("sort", nextSort);
    if (nextPage > 1) sp.set("page", String(nextPage));

    const qs = sp.toString();
    return qs ? `/search?${qs}` : "/search";
  };

  const navigateSearch = (
    overrides: Parameters<typeof buildSearchUrl>[0]
  ) => {
    setNavigating(true);
    router.push(buildSearchUrl(overrides), { scroll: false });
  };

  // Debounce typing in Text Search when user actively edits non-empty query
  useEffect(() => {
    if (mode !== "text") return;
    if (queryText.trim() === initialQuery.trim()) return;
    const timer = window.setTimeout(() => {
      navigateSearch({ q: queryText, mode: "text", page: 1 });
    }, 420);
    return () => window.clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [queryText, mode]);

  const handleTextSearchSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    navigateSearch({ q: queryText, mode: "text", page: 1 });
  };

  // Mode B — Ask AI handler
  const handleAskAi = async (customPrompt?: string) => {
    const promptToSend = (customPrompt ?? aiPrompt).trim();
    if (promptToSend.length < 3) {
      setAiError("Please describe what you are looking for (at least 3 characters).");
      return;
    }
    if (customPrompt) setAiPrompt(customPrompt);
    setAiLoading(true);
    setAiError(null);
    setAiSummary(null);
    setAiResults([]);
    setAiUnavailable(false);

    try {
      const res = await fetch("/api/search/ai", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ prompt: promptToSend }),
      });
      const data = await res.json();
      if (!res.ok || !data.success) {
        if (data.configured === false) {
          setAiUnavailable(true);
        }
        setAiError(data.error || "Could not complete AI discovery right now.");
        return;
      }
      setAiSummary(data.summary || null);
      setAiResults(Array.isArray(data.results) ? data.results : []);
    } catch {
      setAiError("Network error contacting AI discovery service.");
    } finally {
      setAiLoading(false);
    }
  };

  // Mode C — Image Selection & Magic-Byte Validation
  const handleSelectImageFile = async (file: File | null | undefined) => {
    if (!file) return;
    setImageError(null);
    setImageSummary(null);
    setImageConfidence(null);
    setImageResults([]);

    if (file.size > MAX_IMAGE_UPLOAD_BYTES) {
      setImageError("Image exceeds the 5 MB limit. Please choose a smaller screenshot.");
      return;
    }

    const headBuf = await file.slice(0, 16).arrayBuffer();
    const check = validateUploadedImage({
      bytes: new Uint8Array(headBuf),
      size: file.size,
      declaredMime: file.type,
    });
    if (!check.valid) {
      setImageError(check.error);
      return;
    }

    if (imagePreviewUrl) URL.revokeObjectURL(imagePreviewUrl);
    setImageFile(file);
    setImagePreviewUrl(URL.createObjectURL(file));
  };

  const clearImageUpload = () => {
    if (imagePreviewUrl) URL.revokeObjectURL(imagePreviewUrl);
    setImageFile(null);
    setImagePreviewUrl(null);
    setImageError(null);
    setImageSummary(null);
    setImageConfidence(null);
    setImageResults([]);
    if (imageInputRef.current) imageInputRef.current.value = "";
  };

  const handleSubmitImageSearch = async () => {
    if (!imageFile) {
      setImageError("Please upload a JPEG, PNG, or WebP screenshot first.");
      return;
    }
    setImageLoading(true);
    setImageError(null);
    setImageSummary(null);
    setImageConfidence(null);
    setImageResults([]);

    try {
      const fd = new FormData();
      fd.set("mode", "image");
      fd.set("file", imageFile);
      const res = await fetch("/api/search/visual", { method: "POST", body: fd });
      const data = await res.json();
      if (!res.ok || !data.success) {
        setImageError(data.error || "Image identification is currently unavailable.");
        return;
      }
      setImageSummary(data.summary || null);
      setImageConfidence(data.confidence || null);
      setImageResults(Array.isArray(data.results) ? data.results : []);
    } catch {
      setImageError("Network error while analyzing screenshot.");
    } finally {
      setImageLoading(false);
    }
  };

  // Mode D — Video Selection, Magic-Byte Validation & Browser Keyframe Extraction
  const handleSelectVideoFile = async (file: File | null | undefined) => {
    if (!file) return;
    setVideoError(null);
    setVideoSummary(null);
    setVideoConfidence(null);
    setVideoResults([]);

    if (file.size > MAX_VIDEO_UPLOAD_BYTES) {
      setVideoError("Video clip exceeds the 25 MB upload limit. Please use a shorter clip.");
      return;
    }

    const headBuf = await file.slice(0, 16).arrayBuffer();
    const check = validateUploadedVideo({
      bytes: new Uint8Array(headBuf),
      size: file.size,
      declaredMime: file.type,
    });
    if (!check.valid) {
      setVideoError(check.error);
      return;
    }

    if (videoPreviewUrl) URL.revokeObjectURL(videoPreviewUrl);
    for (const f of videoFrames) URL.revokeObjectURL(f.previewUrl);
    setVideoFrames([]);

    const objectUrl = URL.createObjectURL(file);
    setVideoFile(file);
    setVideoPreviewUrl(objectUrl);

    setVideoExtracting(true);
    try {
      const frames = await extractVideoKeyframes(objectUrl, MAX_VIDEO_EXTRACTED_FRAMES);
      setVideoFrames(frames);
    } catch (err) {
      setVideoError(
        err instanceof Error
          ? err.message
          : "Could not extract preview frames from this video clip."
      );
    } finally {
      setVideoExtracting(false);
    }
  };

  const clearVideoUpload = () => {
    if (videoPreviewUrl) URL.revokeObjectURL(videoPreviewUrl);
    for (const f of videoFrames) URL.revokeObjectURL(f.previewUrl);
    setVideoFile(null);
    setVideoPreviewUrl(null);
    setVideoFrames([]);
    setVideoError(null);
    setVideoSummary(null);
    setVideoConfidence(null);
    setVideoResults([]);
    if (videoInputRef.current) videoInputRef.current.value = "";
  };

  const handleSubmitVideoSearch = async () => {
    if (!videoFile || videoFrames.length === 0) {
      setVideoError(
        "Please upload a valid MP4 or WebM clip and wait for keyframe extraction."
      );
      return;
    }
    setVideoLoading(true);
    setVideoError(null);
    setVideoSummary(null);
    setVideoConfidence(null);
    setVideoResults([]);

    try {
      const fd = new FormData();
      fd.set("mode", "video_clip");
      videoFrames.forEach((f, idx) => {
        fd.set(`frame${idx}`, new File([f.blob], `frame-${idx}.jpg`, { type: "image/jpeg" }));
      });
      const res = await fetch("/api/search/visual", { method: "POST", body: fd });
      const data = await res.json();
      if (!res.ok || !data.success) {
        setVideoError(data.error || "Video clip recognition is currently unavailable.");
        return;
      }
      setVideoSummary(data.summary || null);
      setVideoConfidence(data.confidence || null);
      setVideoResults(Array.isArray(data.results) ? data.results : []);
    } catch {
      setVideoError("Network error while analyzing extracted video frames.");
    } finally {
      setVideoLoading(false);
    }
  };

  const aiReasonMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const entry of aiResults) {
      map.set(String(entry.item.external_id), entry.aiReason);
    }
    return map;
  }, [aiResults]);

  const imageReasonMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const entry of imageResults) {
      map.set(String(entry.item.external_id), entry.aiReason);
    }
    return map;
  }, [imageResults]);

  const videoReasonMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const entry of videoResults) {
      map.set(String(entry.item.external_id), entry.aiReason);
    }
    return map;
  }, [videoResults]);

  const totalPages = Math.max(Math.ceil(initialTotal / pageSize), 1);
  const hasActiveTextCriteria = Boolean(
    initialQuery.trim() || initialGenre || initialYear
  );

  const modeTabs: Array<{
    id: SearchMode;
    label: string;
    icon: typeof Search;
  }> = [
    { id: "text", label: "Text Search", icon: Search },
    { id: "ai", label: "Ask AI", icon: Sparkles },
    { id: "image", label: "Screenshot / Image", icon: ImageIcon },
    { id: "video", label: "Video Clip", icon: Video },
  ];

  const mediaFilters: Array<{ id: SearchMediaFilter; label: string }> = [
    { id: "all", label: "All" },
    { id: "anime", label: "Anime" },
    { id: "movies", label: "Movies" },
    { id: "manga", label: "Manga / Manhwa" },
    { id: "users", label: "Users" },
  ];

  return (
    <div className="mx-auto w-full max-w-6xl space-y-8 pb-16">
      {/* Cinematic Hero Header */}
      <section className="relative overflow-hidden rounded-3xl border border-[#1e253d] bg-gradient-to-br from-[#13182b] via-[#101423] to-[#0b0e18] p-6 md:p-8 shadow-2xl">
        <div
          aria-hidden="true"
          className="pointer-events-none absolute -top-24 -right-24 h-64 w-64 rounded-full bg-primary/15 blur-3xl"
        />

        <div className="relative z-10 space-y-5">
          <div className="space-y-2">
            <span className="inline-flex items-center gap-1.5 rounded-full border border-primary/30 bg-primary/12 px-3 py-1 text-[11px] font-bold uppercase tracking-wider text-primary">
              <Sparkles className="h-3 w-3" aria-hidden="true" />
              Search &amp; Discovery
            </span>
            <h1 className="text-2xl sm:text-3xl md:text-4xl font-extrabold tracking-tight text-white">
              Find Your Next Anime
            </h1>
            <p className="max-w-2xl text-xs sm:text-sm text-zinc-400 leading-relaxed">
              Search by title, describe what you&apos;re looking for, or discover a
              series from an image or clip.
            </p>
          </div>

          {/* Mode Switcher */}
          <div
            role="tablist"
            aria-label="Search discovery modes"
            className="flex flex-wrap items-center gap-2"
          >
            {modeTabs.map((tab) => {
              const Icon = tab.icon;
              const active = mode === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  data-testid={`search-mode-${tab.id}`}
                  onClick={() => setMode(tab.id)}
                  className={cn(
                    "inline-flex items-center gap-2 rounded-xl px-4 py-2 text-xs sm:text-sm font-semibold transition-all",
                    active
                      ? "bg-primary text-primary-foreground shadow-lg shadow-primary/25"
                      : "border border-[#1f2740] bg-[#121625] text-zinc-300 hover:border-primary/40 hover:text-white"
                  )}
                >
                  <Icon className="h-4 w-4 shrink-0" aria-hidden="true" />
                  <span>{tab.label}</span>
                </button>
              );
            })}
          </div>
        </div>
      </section>

      {/* ================================================================== */}
      {/* MODE A — TEXT SEARCH                                               */}
      {/* ================================================================== */}
      {mode === "text" && (
        <section aria-label="Text search" className="space-y-6">
          <div className="rounded-2xl border border-[#1d243b] bg-[#101422] p-4 sm:p-5 space-y-4">
            <form
              onSubmit={handleTextSearchSubmit}
              className="flex flex-col gap-3 sm:flex-row sm:items-center"
            >
              <div className="relative flex-1">
                <Search className="pointer-events-none absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-zinc-400" />
                <input
                  type="search"
                  data-testid="search-text-input"
                  value={queryText}
                  onChange={(e) => setQueryText(e.target.value)}
                  placeholder="Search anime, manga, manhwa, movies, or users..."
                  className="h-11 w-full rounded-xl border border-[#232b45] bg-[#14192b] pl-10 pr-4 text-sm text-white placeholder:text-zinc-500"
                />
              </div>
              <Button
                type="submit"
                className="h-11 rounded-xl bg-primary px-6 font-bold text-primary-foreground hover:brightness-110"
              >
                Search
              </Button>
            </form>

            {/* Media Type Pills + Genre, Release Year, Sort */}
            <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
              <div className="flex flex-wrap items-center gap-1.5">
                {mediaFilters.map((mf) => {
                  const active = initialType === mf.id;
                  return (
                    <button
                      key={mf.id}
                      type="button"
                      onClick={() =>
                        navigateSearch({ type: mf.id, mode: "text", page: 1 })
                      }
                      className={cn(
                        "rounded-lg px-3 py-1.5 text-xs font-semibold transition-colors",
                        active
                          ? "bg-primary/20 text-primary border border-primary/40"
                          : "border border-white/10 bg-[#151a2c] text-zinc-400 hover:text-white"
                      )}
                    >
                      {mf.label}
                    </button>
                  );
                })}
              </div>

              {initialType !== "users" && (
                <div className="flex flex-wrap items-center gap-2">
                  <select
                    aria-label="Filter by genre"
                    value={initialGenre}
                    onChange={(e) =>
                      navigateSearch({ genre: e.target.value, page: 1 })
                    }
                    className="h-9 rounded-lg border border-white/10 bg-[#151a2c] px-3 text-xs text-white"
                  >
                    <option value="">All Genres</option>
                    {genres.map((g) => (
                      <option key={g.id} value={g.name}>
                        {g.name}
                      </option>
                    ))}
                  </select>

                  {availableYears.length > 0 && (
                    <select
                      aria-label="Filter by release year"
                      value={initialYear}
                      onChange={(e) =>
                        navigateSearch({ year: e.target.value, page: 1 })
                      }
                      className="h-9 rounded-lg border border-white/10 bg-[#151a2c] px-3 text-xs text-white"
                    >
                      <option value="">All Years</option>
                      {availableYears.map((y) => (
                        <option key={y} value={String(y)}>
                          {y}
                        </option>
                      ))}
                    </select>
                  )}

                  <select
                    aria-label="Sort results"
                    value={initialSort}
                    onChange={(e) =>
                      navigateSearch({
                        sort: e.target.value as SearchSortOption,
                        page: 1,
                      })
                    }
                    className="h-9 rounded-lg border border-white/10 bg-[#151a2c] px-3 text-xs text-white"
                  >
                    <option value="relevance">Relevance / Popular</option>
                    <option value="popularity">Most Popular</option>
                    <option value="score">Top Rated</option>
                    <option value="newest">Newest Releases</option>
                  </select>

                  {(hasActiveTextCriteria || initialType !== "all") && (
                    <button
                      type="button"
                      onClick={() => {
                        setQueryText("");
                        navigateSearch({
                          q: "",
                          type: "all",
                          genre: "",
                          year: "",
                          sort: "relevance",
                          page: 1,
                        });
                      }}
                      className="inline-flex items-center gap-1 rounded-lg px-2.5 py-1.5 text-xs text-zinc-400 hover:text-white"
                    >
                      <RotateCcw className="h-3.5 w-3.5" />
                      Reset
                    </button>
                  )}
                </div>
              )}
            </div>
          </div>

          {/* Search Suggestions when empty */}
          {!hasActiveTextCriteria && (
            <div className="rounded-2xl border border-[#1d243b] bg-[#101422]/70 p-6 space-y-4">
              <div className="space-y-1">
                <h2 className="text-sm font-bold text-white">
                  Popular Searches
                </h2>
                <p className="text-xs text-zinc-400">
                  Try a quick title below, apply a genre or release year filter,
                  or switch to Ask AI, Screenshot, or Video Clip discovery.
                </p>
              </div>
              <div className="flex flex-wrap gap-2">
                {QUICK_SEARCH_SUGGESTIONS.map((term) => (
                  <button
                    key={term}
                    type="button"
                    onClick={() => {
                      setQueryText(term);
                      navigateSearch({ q: term, mode: "text", page: 1 });
                    }}
                    className="rounded-full border border-white/10 bg-[#151a2c] px-3.5 py-1.5 text-xs font-medium text-zinc-200 hover:border-primary/50 hover:text-primary transition-colors"
                  >
                    {term}
                  </button>
                ))}
              </div>
            </div>
          )}

          {initialError && (
            <div className="flex items-center gap-2 rounded-2xl border border-rose-500/30 bg-rose-500/10 px-4 py-3 text-xs text-rose-200">
              <AlertCircle className="h-4 w-4 shrink-0 text-rose-400" />
              <span>{initialError}</span>
            </div>
          )}

          {navigating ? (
            <GridSkeleton />
          ) : hasActiveTextCriteria ? (
            <div className="space-y-8">
              {/* Discoverable Users Section */}
              {(initialType === "all" || initialType === "users") &&
                initialUsers.length > 0 && (
                  <div className="space-y-3">
                    <h2 className="text-sm font-bold text-white flex items-center gap-2">
                      <UserIcon className="h-4 w-4 text-primary" />
                      Community Members ({initialUsers.length})
                    </h2>
                    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
                      {initialUsers.map((u) => (
                        <Link
                          key={u.id}
                          href={`/u/${encodeURIComponent(u.username)}`}
                          className="flex items-center gap-3 rounded-2xl border border-[#1d243b] bg-[#121624] p-3.5 hover:border-primary/50 transition-colors min-w-0"
                        >
                          <div className="flex h-11 w-11 shrink-0 items-center justify-center overflow-hidden rounded-full border border-white/10 bg-[#1a2036] text-xs font-bold text-white">
                            {u.avatarUrl ? (
                              // eslint-disable-next-line @next/next/no-img-element
                              <img
                                src={u.avatarUrl}
                                alt={u.displayName || u.username}
                                className="h-full w-full object-cover"
                              />
                            ) : (
                              (u.displayName || u.username || "U")
                                .charAt(0)
                                .toUpperCase()
                            )}
                          </div>
                          <div className="min-w-0 flex-1">
                            <p className="truncate text-sm font-bold text-white">
                              {u.displayName || `@${u.username}`}
                            </p>
                            <p className="truncate text-xs text-zinc-400">
                              @{u.username}
                            </p>
                          </div>
                        </Link>
                      ))}
                    </div>
                  </div>
                )}

              {/* Catalog Results */}
              {initialType !== "users" && (
                <div className="space-y-4">
                  <div className="flex items-center justify-between gap-2">
                    <p className="text-xs sm:text-sm text-zinc-400">
                      Found{" "}
                      <strong className="text-white">
                        {initialTotal.toLocaleString()}
                      </strong>{" "}
                      {initialTotal === 1 ? "catalog match" : "catalog matches"}
                      {initialQuery.trim() ? ` for "${initialQuery.trim()}"` : ""}
                    </p>
                  </div>

                  {initialItems.length === 0 ? (
                    <div className="rounded-2xl border border-[#1d243b] bg-[#101422]/70 py-14 px-4 text-center space-y-2">
                      <p className="text-sm font-semibold text-white">
                        No matching catalog entries found.
                      </p>
                      <p className="text-xs text-zinc-400">
                        Try a broader title, remove a genre/year filter, or switch
                        media type tabs.
                      </p>
                    </div>
                  ) : (
                    <>
                      <AnimeGrid anime={initialItems} showExtendedMeta />

                      {totalPages > 1 && (
                        <div className="flex items-center justify-center gap-3 pt-4">
                          <Button
                            variant="outline"
                            size="sm"
                            disabled={initialPage <= 1}
                            onClick={() =>
                              navigateSearch({ page: initialPage - 1 })
                            }
                          >
                            Previous
                          </Button>
                          <span className="text-xs text-zinc-400">
                            Page {initialPage} of {totalPages}
                          </span>
                          <Button
                            variant="outline"
                            size="sm"
                            disabled={initialPage >= totalPages}
                            onClick={() =>
                              navigateSearch({ page: initialPage + 1 })
                            }
                          >
                            Next
                          </Button>
                        </div>
                      )}
                    </>
                  )}
                </div>
              )}

              {initialType === "users" && initialUsers.length === 0 && (
                <div className="rounded-2xl border border-[#1d243b] bg-[#101422]/70 py-14 px-4 text-center text-xs text-zinc-400">
                  No public community profiles matched &ldquo;{initialQuery}&rdquo;.
                </div>
              )}
            </div>
          ) : null}
        </section>
      )}

      {/* ================================================================== */}
      {/* MODE B — ASK AI CONVERSATIONAL DISCOVERY                           */}
      {/* ================================================================== */}
      {mode === "ai" && (
        <section aria-label="Ask AI discovery" className="space-y-6">
          <div className="rounded-3xl border border-[#1e253d] bg-[#101422] p-5 sm:p-6 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h2 className="text-base font-bold text-white flex items-center gap-2">
                  <Sparkles className="h-4 w-4 text-primary" />
                  Describe What You Want to Watch or Read
                </h2>
                <p className="text-xs text-zinc-400 mt-0.5">
                  AI translates your natural-language request into criteria and
                  searches only real Nayozu catalog titles.
                </p>
              </div>
              <span
                className={cn(
                  "rounded-full border px-2.5 py-0.5 text-[10px] font-bold uppercase tracking-wider",
                  aiConfigured
                    ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-300"
                    : "border-amber-500/30 bg-amber-500/10 text-amber-300"
                )}
              >
                {aiConfigured
                  ? `AI Provider Ready (${aiProviderName})`
                  : "AI Provider Not Configured"}
              </span>
            </div>

            <form
              onSubmit={(e) => {
                e.preventDefault();
                void handleAskAi();
              }}
              className="space-y-3"
            >
              <textarea
                rows={3}
                maxLength={400}
                data-testid="ask-ai-input"
                value={aiPrompt}
                onChange={(e) => setAiPrompt(e.target.value)}
                placeholder="e.g., Find a short dark psychological anime with a mystery I can finish this weekend..."
                className="w-full rounded-2xl border border-[#232b45] bg-[#14192b] p-3.5 text-sm text-white placeholder:text-zinc-500"
              />
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-[11px] text-zinc-500">
                  {aiPrompt.length} / 400 characters
                </span>
                <Button
                  type="submit"
                  disabled={aiLoading}
                  data-testid="ask-ai-submit"
                  className="rounded-xl bg-primary px-5 font-bold text-primary-foreground hover:brightness-110"
                >
                  {aiLoading ? (
                    <>
                      <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                      Searching Catalog...
                    </>
                  ) : (
                    <>
                      <Sparkles className="mr-2 h-4 w-4" />
                      Ask AI
                    </>
                  )}
                </Button>
              </div>
            </form>

            {/* Example Prompts */}
            <div className="space-y-2 pt-1">
              <p className="text-[11px] font-semibold uppercase tracking-wider text-zinc-500">
                Try an Example Prompt
              </p>
              <div className="flex flex-wrap gap-2">
                {ASK_AI_EXAMPLE_PROMPTS.map((example) => (
                  <button
                    key={example}
                    type="button"
                    onClick={() => void handleAskAi(example)}
                    className="rounded-xl border border-white/10 bg-[#151a2c] px-3 py-1.5 text-left text-xs text-zinc-300 hover:border-primary/50 hover:text-white transition-colors"
                  >
                    &ldquo;{example}&rdquo;
                  </button>
                ))}
              </div>
            </div>
          </div>

          {aiError && (
            <div
              role="alert"
              data-testid="ask-ai-error"
              className="rounded-2xl border border-amber-500/30 bg-amber-500/10 p-4 space-y-3"
            >
              <div className="flex items-start gap-2.5 text-xs text-amber-200">
                <AlertCircle className="h-4 w-4 shrink-0 text-amber-400 mt-0.5" />
                <span>{aiError}</span>
              </div>
              {aiUnavailable && aiPrompt.trim() && (
                <button
                  type="button"
                  onClick={() => {
                    setMode("text");
                    setQueryText(aiPrompt.trim());
                    navigateSearch({
                      q: aiPrompt.trim(),
                      mode: "text",
                      page: 1,
                    });
                  }}
                  className="inline-flex items-center gap-1.5 rounded-xl bg-primary px-4 py-2 text-xs font-bold text-primary-foreground hover:brightness-110"
                >
                  <Search className="h-3.5 w-3.5" />
                  Search Catalog Directly Instead
                </button>
              )}
            </div>
          )}

          {aiLoading && <GridSkeleton />}

          {!aiLoading && aiResults.length > 0 && (
            <div className="space-y-4">
              {aiSummary && (
                <div className="rounded-2xl border border-primary/30 bg-primary/10 px-4 py-3 text-xs text-zinc-200">
                  <span className="font-bold text-primary">AI Match Summary:</span>{" "}
                  {aiSummary}
                </div>
              )}
              <AnimeGrid
                anime={aiResults.map((r) => r.item)}
                aiReasonsById={aiReasonMap}
              />
            </div>
          )}
        </section>
      )}

      {/* ================================================================== */}
      {/* MODE C — SEARCH BY SCREENSHOT OR IMAGE                             */}
      {/* ================================================================== */}
      {mode === "image" && (
        <section aria-label="Search by screenshot or image" className="space-y-6">
          <div className="rounded-3xl border border-[#1e253d] bg-[#101422] p-5 sm:p-6 space-y-5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h2 className="text-base font-bold text-white flex items-center gap-2">
                  <ImageIcon className="h-4 w-4 text-primary" />
                  Search by Screenshot or Image
                </h2>
                <p className="text-xs text-zinc-400 mt-0.5">
                  Upload a JPEG, PNG, or WebP screenshot (max 5 MB) to search for
                  the matching title or visually similar anime in Nayozu&apos;s
                  catalog.
                </p>
              </div>
              <span
                className={cn(
                  "rounded-full border px-2.5 py-0.5 text-[10px] font-bold uppercase tracking-wider",
                  aiConfigured
                    ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-300"
                    : "border-amber-500/30 bg-amber-500/10 text-amber-300"
                )}
              >
                {aiConfigured ? "Vision AI Ready" : "Vision AI Not Configured"}
              </span>
            </div>

            {!imagePreviewUrl ? (
              <div
                onDragOver={(e) => {
                  e.preventDefault();
                  setImageDragOver(true);
                }}
                onDragLeave={() => setImageDragOver(false)}
                onDrop={(e) => {
                  e.preventDefault();
                  setImageDragOver(false);
                  void handleSelectImageFile(e.dataTransfer.files?.[0]);
                }}
                className={cn(
                  "flex flex-col items-center justify-center rounded-2xl border-2 border-dashed p-10 text-center transition-colors",
                  imageDragOver
                    ? "border-primary bg-primary/10"
                    : "border-[#263050] bg-[#14192b]/70 hover:border-primary/50"
                )}
              >
                <Upload className="h-8 w-8 text-primary mb-3" />
                <p className="text-sm font-semibold text-white">
                  Drag and drop an anime screenshot here
                </p>
                <p className="mt-1 text-xs text-zinc-400">
                  JPEG, PNG, or WebP up to 5 MB · Validated by binary file header
                </p>
                <label className="mt-4 inline-flex cursor-pointer items-center gap-2 rounded-xl bg-primary px-4 py-2 text-xs font-bold text-primary-foreground hover:brightness-110">
                  <span>Choose Image</span>
                  <input
                    ref={imageInputRef}
                    type="file"
                    accept="image/jpeg,image/png,image/webp"
                    data-testid="image-upload-input"
                    onChange={(e) =>
                      void handleSelectImageFile(e.target.files?.[0])
                    }
                    className="sr-only"
                  />
                </label>
              </div>
            ) : (
              <div className="space-y-4">
                <div className="relative mx-auto max-w-md overflow-hidden rounded-2xl border border-white/10 bg-black">
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img
                    src={imagePreviewUrl}
                    alt="Uploaded screenshot preview"
                    className="max-h-72 w-full object-contain"
                  />
                  <button
                    type="button"
                    onClick={clearImageUpload}
                    aria-label="Remove uploaded image"
                    className="absolute right-2.5 top-2.5 flex h-8 w-8 items-center justify-center rounded-full bg-black/75 text-white hover:bg-rose-600 transition-colors"
                  >
                    <X className="h-4 w-4" />
                  </button>
                </div>

                <div className="flex flex-wrap items-center justify-center gap-3">
                  <Button
                    type="button"
                    disabled={imageLoading}
                    onClick={() => void handleSubmitImageSearch()}
                    className="rounded-xl bg-primary px-5 font-bold text-primary-foreground hover:brightness-110"
                  >
                    {imageLoading ? (
                      <>
                        <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                        Analyzing Screenshot...
                      </>
                    ) : (
                      <>
                        <Sparkles className="mr-2 h-4 w-4" />
                        Identify Screenshot
                      </>
                    )}
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    onClick={clearImageUpload}
                  >
                    Replace / Remove
                  </Button>
                </div>
              </div>
            )}

            {imageError && (
              <div
                role="alert"
                data-testid="image-search-error"
                className="flex items-start gap-2.5 rounded-2xl border border-amber-500/30 bg-amber-500/10 p-4 text-xs text-amber-200"
              >
                <AlertCircle className="h-4 w-4 shrink-0 text-amber-400 mt-0.5" />
                <span>{imageError}</span>
              </div>
            )}
          </div>

          {imageResults.length > 0 && (
            <div className="space-y-4">
              {imageSummary && (
                <div className="rounded-2xl border border-primary/30 bg-primary/10 px-4 py-3 text-xs text-zinc-200">
                  <span className="font-bold text-primary">
                    Visual Analysis ({imageConfidence || "medium"} confidence):
                  </span>{" "}
                  {imageSummary}
                </div>
              )}
              <AnimeGrid
                anime={imageResults.map((r) => r.item)}
                aiReasonsById={imageReasonMap}
              />
            </div>
          )}
        </section>
      )}

      {/* ================================================================== */}
      {/* MODE D — SEARCH BY VIDEO CLIP                                      */}
      {/* ================================================================== */}
      {mode === "video" && (
        <section aria-label="Search by video clip" className="space-y-6">
          <div className="rounded-3xl border border-[#1e253d] bg-[#101422] p-5 sm:p-6 space-y-5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h2 className="text-base font-bold text-white flex items-center gap-2">
                  <Clapperboard className="h-4 w-4 text-primary" />
                  Search by Video Clip
                </h2>
                <p className="text-xs text-zinc-400 mt-0.5">
                  Upload a short MP4 or WebM clip (max 25 MB). Nayozu extracts up
                  to 3 representative keyframes in your browser before sending
                  only those frames to a configured vision provider.
                </p>
              </div>
              <span
                className={cn(
                  "rounded-full border px-2.5 py-0.5 text-[10px] font-bold uppercase tracking-wider",
                  aiConfigured
                    ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-300"
                    : "border-amber-500/30 bg-amber-500/10 text-amber-300"
                )}
              >
                {aiConfigured ? "Vision AI Ready" : "Vision AI Not Configured"}
              </span>
            </div>

            {!videoPreviewUrl ? (
              <div
                onDragOver={(e) => {
                  e.preventDefault();
                  setVideoDragOver(true);
                }}
                onDragLeave={() => setVideoDragOver(false)}
                onDrop={(e) => {
                  e.preventDefault();
                  setVideoDragOver(false);
                  void handleSelectVideoFile(e.dataTransfer.files?.[0]);
                }}
                className={cn(
                  "flex flex-col items-center justify-center rounded-2xl border-2 border-dashed p-10 text-center transition-colors",
                  videoDragOver
                    ? "border-primary bg-primary/10"
                    : "border-[#263050] bg-[#14192b]/70 hover:border-primary/50"
                )}
              >
                <Film className="h-8 w-8 text-primary mb-3" />
                <p className="text-sm font-semibold text-white">
                  Drag and drop a short anime clip here
                </p>
                <p className="mt-1 text-xs text-zinc-400">
                  MP4 or WebM up to 25 MB · Keyframes extracted locally in browser
                </p>
                <label className="mt-4 inline-flex cursor-pointer items-center gap-2 rounded-xl bg-primary px-4 py-2 text-xs font-bold text-primary-foreground hover:brightness-110">
                  <span>Choose Video Clip</span>
                  <input
                    ref={videoInputRef}
                    type="file"
                    accept="video/mp4,video/webm"
                    data-testid="video-upload-input"
                    onChange={(e) =>
                      void handleSelectVideoFile(e.target.files?.[0])
                    }
                    className="sr-only"
                  />
                </label>
              </div>
            ) : (
              <div className="space-y-4">
                <div className="relative mx-auto max-w-lg overflow-hidden rounded-2xl border border-white/10 bg-black">
                  <video
                    src={videoPreviewUrl}
                    controls
                    muted
                    playsInline
                    className="max-h-72 w-full"
                  />
                  <button
                    type="button"
                    onClick={clearVideoUpload}
                    aria-label="Remove uploaded video clip"
                    className="absolute right-2.5 top-2.5 flex h-8 w-8 items-center justify-center rounded-full bg-black/75 text-white hover:bg-rose-600 transition-colors"
                  >
                    <X className="h-4 w-4" />
                  </button>
                </div>

                {videoExtracting && (
                  <div className="flex items-center justify-center gap-2 text-xs text-zinc-300">
                    <Loader2 className="h-4 w-4 animate-spin text-primary" />
                    Extracting representative keyframes in browser...
                  </div>
                )}

                {videoFrames.length > 0 && (
                  <div className="space-y-2">
                    <p className="text-center text-[11px] font-semibold uppercase tracking-wider text-zinc-400">
                      Extracted Keyframes ({videoFrames.length})
                    </p>
                    <div className="flex flex-wrap items-center justify-center gap-3">
                      {videoFrames.map((f, idx) => (
                        <div
                          key={idx}
                          className="overflow-hidden rounded-xl border border-white/10 bg-[#14192b]"
                        >
                          {/* eslint-disable-next-line @next/next/no-img-element */}
                          <img
                            src={f.previewUrl}
                            alt={`Extracted keyframe ${idx + 1}`}
                            className="h-20 w-36 object-cover"
                          />
                          <p className="px-2 py-1 text-center text-[10px] text-zinc-400">
                            {f.timestampSec}s
                          </p>
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                <div className="flex flex-wrap items-center justify-center gap-3">
                  <Button
                    type="button"
                    disabled={videoLoading || videoExtracting || videoFrames.length === 0}
                    onClick={() => void handleSubmitVideoSearch()}
                    className="rounded-xl bg-primary px-5 font-bold text-primary-foreground hover:brightness-110"
                  >
                    {videoLoading ? (
                      <>
                        <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                        Analyzing Clip Frames...
                      </>
                    ) : (
                      <>
                        <Sparkles className="mr-2 h-4 w-4" />
                        Identify Video Clip
                      </>
                    )}
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    onClick={clearVideoUpload}
                  >
                    Replace / Remove
                  </Button>
                </div>
              </div>
            )}

            {videoError && (
              <div
                role="alert"
                data-testid="video-search-error"
                className="flex items-start gap-2.5 rounded-2xl border border-amber-500/30 bg-amber-500/10 p-4 text-xs text-amber-200"
              >
                <AlertCircle className="h-4 w-4 shrink-0 text-amber-400 mt-0.5" />
                <span>{videoError}</span>
              </div>
            )}
          </div>

          {videoResults.length > 0 && (
            <div className="space-y-4">
              {videoSummary && (
                <div className="rounded-2xl border border-primary/30 bg-primary/10 px-4 py-3 text-xs text-zinc-200">
                  <span className="font-bold text-primary">
                    Clip Analysis ({videoConfidence || "medium"} confidence):
                  </span>{" "}
                  {videoSummary}
                </div>
              )}
              <AnimeGrid
                anime={videoResults.map((r) => r.item)}
                aiReasonsById={videoReasonMap}
              />
            </div>
          )}
        </section>
      )}
    </div>
  );
}
