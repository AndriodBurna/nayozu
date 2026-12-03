"use client";

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import Link from "next/link";
import Image from "next/image";
import { useRouter } from "next/navigation";
import {
  AlertCircle,
  ArrowLeft,
  BookOpen,
  Check,
  ChevronLeft,
  ChevronRight,
  Columns2,
  ExternalLink,
  Eye,
  EyeOff,
  Info,
  Layers,
  Loader2,
  Maximize2,
  Minimize2,
  RefreshCw,
  ScrollText,
  Settings2,
  X,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { useShell } from "@/components/shell-context";
import { upsertLibraryEntryAction } from "@/lib/actions/libraryActions";
import { updateUserPreferencesAction } from "@/app/settings/actions";
import { AUTH_ENABLED } from "@/lib/features";
import { CommentList } from "@/components/comment-list";
import type { MangaChapter } from "@/lib/providers/mediaProviderAdapter";
import {
  buildMangaReadUrl,
  buildMangaResumeStorageKey,
  buildPageSpreads,
  buildReaderPrefsStorageKey,
  clampPageNumber,
  computeRenderablePageWindow,
  DEFAULT_MANGA_READER_PREFERENCES,
  getSpreadIndexForPage,
  normalizeChapters,
  orderSpreadPagesForDisplay,
  parseSavedMangaResume,
  resolveDefaultReaderSettings,
  resolveDirectionalStep,
  sanitizeMangaReaderPreferences,
  shouldMarkChapterCompleted,
  type MangaBackgroundTheme,
  type MangaImageScale,
  type MangaPageSpacing,
  type MangaReaderPreferences,
  type MangaReadingDirection,
  type MangaReadingMode,
  type MangaResumeState,
} from "@/lib/manga/readerUtils";

export interface MangaReaderProps {
  animeId: string; // external_id as string
  slug?: string;
  title: string;
  coverImage?: string | null;
  country?: string | null;
  format?: string | null;
  chapterCount?: number | null;
  volumeCount?: number | null;
  chapters: MangaChapter[];
  externalReadingLinks?: Array<{ site: string; url: string }>;
  initialProgress?: number;
  initialChapterNumber?: number | null;
  initialPageNumber?: number;
  initialReaderPreferences?: MangaReaderPreferences;
  userId?: string | null;
  isDedicatedRoute?: boolean;
}

const BACKGROUND_CLASSES: Record<MangaBackgroundTheme, string> = {
  dark: "bg-[#090d16] text-foreground",
  amoled: "bg-black text-zinc-100",
  sepia: "bg-[#1a1611] text-amber-50",
  slate: "bg-[#111827] text-slate-100",
};

const SPACING_CLASSES: Record<MangaPageSpacing, string> = {
  none: "gap-0",
  compact: "gap-2.5",
  comfortable: "gap-6",
};

function appendRetryParam(url: string, attempt: number): string {
  if (attempt <= 0) return url;
  if (url.startsWith("data:")) return url;
  try {
    const parsed = new URL(url, "https://nayozu.local");
    parsed.searchParams.set("_retry", String(attempt));
    if (url.startsWith("/")) {
      return `${parsed.pathname}${parsed.search}`;
    }
    return parsed.toString();
  } catch {
    return url;
  }
}

function ReaderPageImage({
  src,
  pageNumber,
  totalPages,
  imageScale,
  dimension,
  eager = false,
  onRegisterElement,
}: {
  src: string;
  pageNumber: number;
  totalPages: number;
  imageScale: MangaImageScale;
  dimension?: { width: number; height: number } | null;
  eager?: boolean;
  onRegisterElement?: (pageNum: number, el: HTMLDivElement | null) => void;
}) {
  const [status, setStatus] = useState<"loading" | "loaded" | "error">("loading");
  const [retryCount, setRetryCount] = useState(0);

  useEffect(() => {
    setStatus("loading");
    setRetryCount(0);
  }, [src]);

  const effectiveSrc = useMemo(
    () => appendRetryParam(src, retryCount),
    [src, retryCount]
  );

  const aspectRatioStyle =
    dimension && dimension.width > 0 && dimension.height > 0
      ? { aspectRatio: `${dimension.width} / ${dimension.height}` }
      : undefined;

  const imgClass =
    imageScale === "fit-height"
      ? "max-h-[82vh] w-auto max-w-full mx-auto object-contain"
      : imageScale === "original"
        ? "max-w-none w-auto h-auto mx-auto"
        : "w-full h-auto max-w-full object-contain";

  return (
    <div
      ref={(el) => onRegisterElement?.(pageNumber, el)}
      data-page-number={pageNumber}
      className={`relative w-full flex flex-col items-center ${
        imageScale === "original" ? "overflow-x-auto" : "overflow-hidden"
      }`}
    >
      {status === "error" ? (
        <div
          role="alert"
          className="flex min-h-[260px] w-full max-w-2xl flex-col items-center justify-center gap-3 rounded-xl border border-border bg-card/80 p-6 text-center"
        >
          <AlertCircle
            className="h-7 w-7 text-amber-400"
            aria-hidden="true"
          />
          <div className="space-y-1">
            <p className="text-sm font-semibold text-foreground">
              Failed to load Page {pageNumber}
            </p>
            <p className="text-xs text-muted-foreground">
              The image could not be loaded or is temporarily unavailable.
            </p>
          </div>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => {
              setStatus("loading");
              setRetryCount((c) => c + 1);
            }}
            className="gap-1.5 text-xs"
          >
            <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Retry Page {pageNumber}</span>
          </Button>
        </div>
      ) : (
        <div
          style={status === "loading" ? aspectRatioStyle : undefined}
          className={`relative w-full flex items-center justify-center ${
            status === "loading" && !aspectRatioStyle ? "min-h-[320px]" : ""
          }`}
        >
          {status === "loading" && (
            <div
              aria-hidden="true"
              className="absolute inset-0 flex flex-col items-center justify-center gap-2 rounded-lg bg-secondary/40 animate-pulse"
            >
              <Loader2 className="h-5 w-5 animate-spin text-primary" />
              <span className="text-[11px] font-medium text-muted-foreground">
                Loading page {pageNumber} of {totalPages}…
              </span>
            </div>
          )}
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            key={`${effectiveSrc}-${retryCount}`}
            src={effectiveSrc}
            alt={`Page ${pageNumber} of ${totalPages}`}
            loading={eager ? "eager" : "lazy"}
            decoding="async"
            onLoad={() => setStatus("loaded")}
            onError={() => setStatus("error")}
            className={`block transition-opacity duration-200 ${imgClass} ${
              status === "loaded" ? "opacity-100" : "opacity-0"
            }`}
          />
        </div>
      )}
    </div>
  );
}

export default function MangaReader({
  animeId,
  slug,
  title,
  coverImage = null,
  country = null,
  format = null,
  chapterCount = null,
  volumeCount = null,
  chapters: rawChapters,
  externalReadingLinks = [],
  initialProgress = 0,
  initialChapterNumber = null,
  initialPageNumber = 1,
  initialReaderPreferences,
  userId = null,
  isDedicatedRoute = false,
}: MangaReaderProps) {
  const router = useRouter();
  const { immersiveMode, setImmersiveMode, toggleImmersiveMode } = useShell();

  const chapters = useMemo(() => normalizeChapters(rawChapters), [rawChapters]);
  const detailHref = slug ? `/manga/${slug}` : "/manga";

  // Content-aware fallback defaults (KR/CN -> vertical/ltr, JP -> single/rtl)
  const defaultPreferences = useMemo<MangaReaderPreferences>(() => {
    const contentDefaults = resolveDefaultReaderSettings({ country, format });
    return {
      ...DEFAULT_MANGA_READER_PREFERENCES,
      ...contentDefaults,
    };
  }, [country, format]);

  const [prefs, setPrefs] = useState<MangaReaderPreferences>(() =>
    initialReaderPreferences
      ? sanitizeMangaReaderPreferences(initialReaderPreferences, defaultPreferences)
      : defaultPreferences
  );

  // Scoped storage keys (strictly isolated per authenticated userId vs guest)
  const resumeStorageKey = useMemo(
    () => buildMangaResumeStorageKey(userId, animeId),
    [userId, animeId]
  );
  const prefsStorageKey = useMemo(
    () => buildReaderPrefsStorageKey(userId),
    [userId]
  );

  const [activeChapterIndex, setActiveChapterIndex] = useState<number>(() => {
    if (chapters.length === 0) return 0;
    if (initialChapterNumber !== null && initialChapterNumber > 0) {
      const exact = chapters.findIndex((c) => c.number === initialChapterNumber);
      if (exact >= 0) return exact;
    }
    if (initialProgress > 0) {
      const match = chapters.findIndex((c) => c.number >= initialProgress);
      if (match >= 0) return match;
      return chapters.length - 1;
    }
    return 0;
  });

  const [activePage, setActivePage] = useState<number>(() =>
    clampPageNumber(initialPageNumber, chapters[0]?.pages.length || 1)
  );
  const [highestMountedPage, setHighestMountedPage] = useState<number>(8);
  const [verticalScrollRatio, setVerticalScrollRatio] = useState<number>(0);
  const [hasUserInteracted, setHasUserInteracted] = useState<boolean>(false);

  const [progress, setProgress] = useState<number>(initialProgress);
  const [savingProgress, setSavingProgress] = useState<boolean>(false);
  const [statusMessage, setStatusMessage] = useState<{
    type: "success" | "error";
    text: string;
  } | null>(null);

  const [controlsVisible, setControlsVisible] = useState<boolean>(
    prefs.showControlsOnOpen
  );
  const [settingsOpen, setSettingsOpen] = useState<boolean>(false);
  const [isBrowserFullscreen, setIsBrowserFullscreen] = useState<boolean>(false);
  const [isDesktopViewport, setIsDesktopViewport] = useState<boolean>(false);

  const readerContainerRef = useRef<HTMLDivElement | null>(null);
  const verticalContainerRef = useRef<HTMLDivElement | null>(null);
  const pageElementsRef = useRef<Map<number, HTMLDivElement>>(new Map());
  const autoCompletedChaptersRef = useRef<Set<number>>(new Set());
  const prefsSaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const resumeHydratedRef = useRef<boolean>(false);

  const currentChapter = chapters[activeChapterIndex] ?? null;
  const totalPages = currentChapter?.pages.length ?? 0;

  // Double-page spreads automatically collapse to single-page on narrow mobile viewports (no horizontal overflow)
  const effectivePagedMode: "single" | "double" =
    prefs.readingMode === "double" && isDesktopViewport ? "double" : "single";

  const spreads = useMemo(
    () => buildPageSpreads(totalPages, effectivePagedMode),
    [totalPages, effectivePagedMode]
  );

  const currentSpreadIndex = useMemo(
    () => getSpreadIndexForPage(spreads, activePage),
    [spreads, activePage]
  );
  const currentSpread = spreads[currentSpreadIndex] ?? { index: 0, pages: [1] };

  // Detect desktop viewport for double-page spread support
  useEffect(() => {
    const checkViewport = () => {
      setIsDesktopViewport(window.innerWidth >= 1024);
    };
    checkViewport();
    window.addEventListener("resize", checkViewport);
    return () => window.removeEventListener("resize", checkViewport);
  }, []);

  // Hydrate scoped localStorage preferences if user didn't pass server prefs
  useEffect(() => {
    if (initialReaderPreferences) return;
    try {
      const raw = localStorage.getItem(prefsStorageKey);
      if (!raw) return;
      const parsed = JSON.parse(raw);
      const clean = sanitizeMangaReaderPreferences(parsed, defaultPreferences);
      setPrefs(clean);
      setControlsVisible(clean.showControlsOnOpen);
    } catch {
      // ignore malformed storage
    }
  }, [initialReaderPreferences, prefsStorageKey, defaultPreferences]);

  // Hydrate scoped localStorage resume state (only if URL did not specify an explicit chapter/page)
  useEffect(() => {
    if (resumeHydratedRef.current || chapters.length === 0) return;
    resumeHydratedRef.current = true;
    if (initialChapterNumber !== null) return;

    try {
      const saved = parseSavedMangaResume(
        localStorage.getItem(resumeStorageKey),
        animeId
      );
      if (!saved) return;
      const chIdx = chapters.findIndex(
        (c) => c.id === saved.chapterId || c.number === saved.chapterNumber
      );
      if (chIdx >= 0) {
        const ch = chapters[chIdx];
        const safePage = clampPageNumber(saved.pageIndex, ch.pages.length);
        setActiveChapterIndex(chIdx);
        setActivePage(safePage);
        setHighestMountedPage((prev) => Math.max(prev, safePage + 6));
        setVerticalScrollRatio(saved.scrollRatio);
      }
    } catch {
      // ignore storage errors
    }
  }, [animeId, chapters, initialChapterNumber, resumeStorageKey]);

  // Keep local progress synced if server prop updates
  useEffect(() => {
    setProgress(initialProgress);
  }, [initialProgress]);

  // Clean up immersive mode on unmount
  useEffect(() => {
    return () => {
      if (prefsSaveTimerRef.current) {
        clearTimeout(prefsSaveTimerRef.current);
      }
      setImmersiveMode(false);
    };
  }, [setImmersiveMode]);

  // Sync native browser Fullscreen state
  useEffect(() => {
    const onFsChange = () => {
      const active = Boolean(document.fullscreenElement);
      setIsBrowserFullscreen(active);
      if (!active && !isDedicatedRoute) {
        setImmersiveMode(false);
      }
    };
    document.addEventListener("fullscreenchange", onFsChange);
    return () => document.removeEventListener("fullscreenchange", onFsChange);
  }, [isDedicatedRoute, setImmersiveMode]);

  // Persist preference updates to scoped localStorage + debounced server action for authenticated users
  const updatePreferences = useCallback(
    (patch: Partial<MangaReaderPreferences>) => {
      setPrefs((prev) => {
        const next = sanitizeMangaReaderPreferences(
          { ...prev, ...patch },
          defaultPreferences
        );
        try {
          localStorage.setItem(prefsStorageKey, JSON.stringify(next));
        } catch {
          // ignore quota errors
        }

        if (userId && AUTH_ENABLED) {
          if (prefsSaveTimerRef.current) {
            clearTimeout(prefsSaveTimerRef.current);
          }
          prefsSaveTimerRef.current = setTimeout(() => {
            void updateUserPreferencesAction({ reader: next });
          }, 700);
        }
        return next;
      });
    },
    [defaultPreferences, prefsStorageKey, userId]
  );

  // Persist fine-grained resume state locally (debounced/throttled by meaningful page changes)
  const saveLocalResume = useCallback(
    (chapter: MangaChapter, pageIdx: number, scrollRatio: number) => {
      const payload: MangaResumeState = {
        mangaId: animeId,
        chapterId: chapter.id,
        chapterNumber: chapter.number,
        pageIndex: clampPageNumber(pageIdx, chapter.pages.length),
        scrollRatio: Math.min(Math.max(scrollRatio, 0), 1),
        updatedAt: new Date().toISOString(),
      };
      try {
        localStorage.setItem(resumeStorageKey, JSON.stringify(payload));
      } catch {
        // ignore storage quota errors
      }
    },
    [animeId, resumeStorageKey]
  );

  // Server-authoritative progress save (STRICTLY via rate-limited Server Action, zero raw client DB writes)
  const persistServerProgress = useCallback(
    async (
      targetChapterNumber: number,
      options?: { silent?: boolean }
    ) => {
      if (!AUTH_ENABLED) return;

      if (!userId) {
        setProgress(targetChapterNumber);
        return;
      }

      const extId = Number(animeId);
      if (!Number.isFinite(extId) || extId <= 0) return;

      setSavingProgress(true);
      try {
        const totalKnownChapters =
          chapterCount && chapterCount > 0 ? chapterCount : chapters.length;
        const isCompleted =
          totalKnownChapters > 0 && targetChapterNumber >= totalKnownChapters;
        const nextStatus = isCompleted ? "completed" : "watching";

        const res = await upsertLibraryEntryAction({
          externalId: extId,
          mediaType: "manga",
          status: nextStatus,
          progress: targetChapterNumber,
        });

        if (!res.success) {
          if (!options?.silent) {
            setStatusMessage({
              type: "error",
              text: res.error || "Could not save reading progress.",
            });
          }
          return;
        }

        setProgress(targetChapterNumber);
        if (!options?.silent) {
          setStatusMessage({
            type: "success",
            text:
              targetChapterNumber > 0
                ? `Saved reading progress: Chapter ${targetChapterNumber}.`
                : "Updated reading progress.",
          });
        }
      } catch {
        if (!options?.silent) {
          setStatusMessage({
            type: "error",
            text: "Failed to save reading progress. Please try again.",
          });
        }
      } finally {
        setSavingProgress(false);
      }
    },
    [animeId, chapterCount, chapters.length, userId]
  );

  // Save local resume whenever chapter/page changes & check completion threshold (never auto-completes on open!)
  useEffect(() => {
    if (!currentChapter || !hasUserInteracted) return;
    const ratio =
      prefs.readingMode === "vertical"
        ? verticalScrollRatio
        : activePage / Math.max(totalPages, 1);

    saveLocalResume(currentChapter, activePage, ratio);

    if (
      userId &&
      currentChapter.number > progress &&
      !autoCompletedChaptersRef.current.has(currentChapter.number) &&
      shouldMarkChapterCompleted({
        readingMode: prefs.readingMode,
        currentPage: activePage,
        totalPages,
        scrollRatio: ratio,
        hasInteracted: hasUserInteracted,
      })
    ) {
      autoCompletedChaptersRef.current.add(currentChapter.number);
      void persistServerProgress(currentChapter.number, { silent: true });
    }
  }, [
    activePage,
    currentChapter,
    hasUserInteracted,
    persistServerProgress,
    prefs.readingMode,
    progress,
    saveLocalResume,
    totalPages,
    userId,
    verticalScrollRatio,
  ]);

  // Progressive page window for vertical mode so we never mount hundreds of pages at once
  const renderWindow = useMemo(
    () =>
      computeRenderablePageWindow({
        totalPages,
        anchorPage: activePage,
        highestMountedPage,
        behindCount: 2,
        aheadCount: 6,
      }),
    [totalPages, activePage, highestMountedPage]
  );

  // Track visible page & scroll ratio in vertical reading mode via IntersectionObserver
  useEffect(() => {
    if (prefs.readingMode !== "vertical" || !currentChapter) return;

    const observer = new IntersectionObserver(
      (entries) => {
        let bestPage = -1;
        let bestRatio = 0;
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          const pNum = Number(
            (entry.target as HTMLElement).dataset.pageNumber || "0"
          );
          if (pNum > 0 && entry.intersectionRatio >= bestRatio) {
            bestRatio = entry.intersectionRatio;
            bestPage = pNum;
          }
        }
        if (bestPage > 0) {
          setHasUserInteracted(true);
          setActivePage(bestPage);
          setHighestMountedPage((prev) =>
            Math.max(prev, Math.min(totalPages, bestPage + 6))
          );
          setVerticalScrollRatio(bestPage / Math.max(totalPages, 1));
        }
      },
      { threshold: [0.25, 0.5, 0.75] }
    );

    for (const el of pageElementsRef.current.values()) {
      observer.observe(el);
    }

    return () => observer.disconnect();
  }, [prefs.readingMode, currentChapter, renderWindow.endPage, totalPages]);

  const registerPageElement = useCallback(
    (pageNum: number, el: HTMLDivElement | null) => {
      if (el) {
        pageElementsRef.current.set(pageNum, el);
      } else {
        pageElementsRef.current.delete(pageNum);
      }
    },
    []
  );

  // Switch chapters smoothly without reloading the whole site
  const goToChapterIndex = useCallback(
    (nextIdx: number) => {
      if (nextIdx < 0 || nextIdx >= chapters.length) return;
      const target = chapters[nextIdx];
      setActiveChapterIndex(nextIdx);
      setActivePage(1);
      setHighestMountedPage(Math.min(target.pages.length, 8));
      setVerticalScrollRatio(0);
      setHasUserInteracted(false);
      setStatusMessage(null);
      pageElementsRef.current.clear();

      if (isDedicatedRoute && slug && typeof window !== "undefined") {
        const nextUrl = buildMangaReadUrl({
          mangaIdOrSlug: slug,
          chapterNumber: target.number,
        });
        window.history.replaceState(null, "", nextUrl);
      }

      if (verticalContainerRef.current) {
        verticalContainerRef.current.scrollTo({ top: 0, behavior: "smooth" });
      } else if (typeof window !== "undefined") {
        window.scrollTo({ top: 0, behavior: "smooth" });
      }
    },
    [chapters, isDedicatedRoute, slug]
  );

  const handleNextChapter = useCallback(() => {
    if (activeChapterIndex < chapters.length - 1) {
      goToChapterIndex(activeChapterIndex + 1);
    }
  }, [activeChapterIndex, chapters.length, goToChapterIndex]);

  const handlePrevChapter = useCallback(() => {
    if (activeChapterIndex > 0) {
      goToChapterIndex(activeChapterIndex - 1);
    }
  }, [activeChapterIndex, goToChapterIndex]);

  const handleNextSpread = useCallback(() => {
    setHasUserInteracted(true);
    if (currentSpreadIndex < spreads.length - 1) {
      const nextPages = spreads[currentSpreadIndex + 1].pages;
      setActivePage(nextPages[0]);
    } else if (activeChapterIndex < chapters.length - 1) {
      handleNextChapter();
    }
  }, [
    activeChapterIndex,
    chapters.length,
    currentSpreadIndex,
    handleNextChapter,
    spreads,
  ]);

  const handlePrevSpread = useCallback(() => {
    setHasUserInteracted(true);
    if (currentSpreadIndex > 0) {
      const prevPages = spreads[currentSpreadIndex - 1].pages;
      setActivePage(prevPages[0]);
    } else if (activeChapterIndex > 0) {
      handlePrevChapter();
    }
  }, [activeChapterIndex, currentSpreadIndex, handlePrevChapter, spreads]);

  const handleToggleFullscreen = useCallback(async () => {
    const container = readerContainerRef.current;
    if (!container) {
      toggleImmersiveMode();
      return;
    }
    try {
      if (!document.fullscreenElement) {
        if (typeof container.requestFullscreen === "function") {
          await container.requestFullscreen();
        }
        setIsBrowserFullscreen(true);
        setImmersiveMode(true);
      } else {
        if (typeof document.exitFullscreen === "function") {
          await document.exitFullscreen();
        }
        setIsBrowserFullscreen(false);
        setImmersiveMode(false);
      }
    } catch {
      toggleImmersiveMode();
    }
  }, [setImmersiveMode, toggleImmersiveMode]);

  // Keyboard navigation (honors RTL/LTR direction & ignores form inputs)
  useEffect(() => {
    if (!currentChapter) return;

    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT" ||
          target.isContentEditable)
      ) {
        return;
      }

      if (e.key === "h" || e.key === "H") {
        e.preventDefault();
        setControlsVisible((v) => !v);
        return;
      }
      if (e.key === "f" || e.key === "F") {
        e.preventDefault();
        void handleToggleFullscreen();
        return;
      }
      if (e.key === "Escape") {
        if (settingsOpen) {
          setSettingsOpen(false);
        } else if (immersiveMode && !document.fullscreenElement) {
          setImmersiveMode(false);
        }
        return;
      }

      if (prefs.readingMode !== "vertical") {
        if (e.key === "ArrowRight" || e.key === "d" || e.key === "D") {
          e.preventDefault();
          const step = resolveDirectionalStep("right", prefs.readingDirection);
          if (step === "next") handleNextSpread();
          else handlePrevSpread();
        } else if (e.key === "ArrowLeft" || e.key === "a" || e.key === "A") {
          e.preventDefault();
          const step = resolveDirectionalStep("left", prefs.readingDirection);
          if (step === "next") handleNextSpread();
          else handlePrevSpread();
        }
      }
    };

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    currentChapter,
    handleNextSpread,
    handlePrevSpread,
    handleToggleFullscreen,
    immersiveMode,
    prefs.readingDirection,
    prefs.readingMode,
    setImmersiveMode,
    settingsOpen,
  ]);

  const handleToggleMarkRead = async () => {
    if (!AUTH_ENABLED || !currentChapter) return;
    if (!userId) {
      const returnTo = isDedicatedRoute && slug ? `/read/manga/${slug}` : detailHref;
      router.push(`/login?next=${encodeURIComponent(returnTo)}`);
      return;
    }
    const alreadyRead = progress >= currentChapter.number;
    const nextTarget = alreadyRead
      ? Math.max(0, currentChapter.number - 1)
      : currentChapter.number;
    await persistServerProgress(nextTarget);
  };

  // =========================================================================
  // HONEST UNAVAILABLE CHAPTER STATE (ZERO FABRICATED CHAPTERS OR PAGES)
  // =========================================================================
  if (!currentChapter) {
    return (
      <section
        aria-label="Manga chapter reader unavailable"
        className="rounded-3xl border border-border bg-card p-6 sm:p-8 shadow-xl space-y-6"
      >
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border pb-4">
          <Link
            href={detailHref}
            className="inline-flex items-center gap-1.5 text-xs sm:text-sm font-medium text-primary hover:text-foreground transition-colors"
          >
            <ArrowLeft className="h-4 w-4" aria-hidden="true" />
            <span>Back to {title}</span>
          </Link>
          <Badge variant="outline" className="text-xs">
            Manga Reader
          </Badge>
        </div>

        <div className="flex flex-col gap-6 sm:flex-row sm:items-center">
          {coverImage && (
            <div className="relative mx-auto h-44 w-32 shrink-0 overflow-hidden rounded-2xl border border-border bg-secondary sm:mx-0">
              <Image
                src={coverImage}
                alt={title}
                fill
                sizes="128px"
                className="object-cover"
              />
            </div>
          )}

          <div className="flex-1 space-y-3 text-center sm:text-left">
            <div className="inline-flex items-center gap-1.5 rounded-full bg-amber-500/15 px-3 py-1 text-xs font-semibold text-amber-300">
              <BookOpen className="h-3.5 w-3.5" aria-hidden="true" />
              <span>No In-Site Chapter Source Linked</span>
            </div>

            <h1 className="text-xl sm:text-2xl font-extrabold text-foreground">
              {title}
            </h1>

            <p className="text-xs sm:text-sm leading-relaxed text-muted-foreground max-w-2xl">
              Authorized in-site chapter pages are not currently connected for{" "}
              <strong className="text-foreground">{title}</strong>. Nayozu never
              fabricates chapters or scrapes unauthorized sources.
              {chapterCount && chapterCount > 0
                ? ` Catalog metadata lists ${chapterCount} chapters${
                    volumeCount && volumeCount > 0 ? ` across ${volumeCount} volumes` : ""
                  }.`
                : ""}
            </p>

            {externalReadingLinks.length > 0 && (
              <div className="space-y-2 pt-1">
                <p className="text-xs font-semibold text-foreground">
                  Official reading platforms
                </p>
                <div className="flex flex-wrap items-center justify-center gap-2 sm:justify-start">
                  {externalReadingLinks.map((link) => (
                    <a
                      key={link.site}
                      href={link.url}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center gap-1.5 rounded-xl border border-border bg-background px-3.5 py-2 text-xs font-semibold text-foreground transition-colors hover:border-primary hover:text-primary"
                    >
                      <span>{link.site}</span>
                      <ExternalLink className="h-3 w-3" aria-hidden="true" />
                    </a>
                  ))}
                </div>
              </div>
            )}

            <div className="pt-2">
              <Button asChild size="sm" variant="outline">
                <Link href={detailHref}>Return to Manga Details</Link>
              </Button>
            </div>
          </div>
        </div>
      </section>
    );
  }

  // =========================================================================
  // ACTIVE READER VIEW (VERTICAL / SINGLE PAGE / DOUBLE PAGE)
  // =========================================================================
  const displayedSpreadPages = orderSpreadPagesForDisplay(
    currentSpread.pages,
    prefs.readingDirection
  );

  const progressPercent =
    totalPages > 0
      ? Math.min(
          100,
          Math.max(
            1,
            Math.round(
              (prefs.readingMode === "vertical"
                ? Math.max(verticalScrollRatio, activePage / totalPages)
                : Math.max(...currentSpread.pages) / totalPages) * 100
            )
          )
        )
      : 0;

  const isChapterMarkedRead = progress >= currentChapter.number;
  const pageIndicatorText =
    prefs.readingMode === "vertical"
      ? `Page ${activePage} / ${totalPages}`
      : currentSpread.pages.length > 1
        ? `Pages ${currentSpread.pages[0]}–${currentSpread.pages[1]} / ${totalPages}`
        : `Page ${currentSpread.pages[0]} / ${totalPages}`;

  const canGoPrevPageOrChapter =
    currentSpreadIndex > 0 || activeChapterIndex > 0;
  const canGoNextPageOrChapter =
    currentSpreadIndex < spreads.length - 1 ||
    activeChapterIndex < chapters.length - 1;

  return (
    <div
      ref={readerContainerRef}
      data-reader-mode={prefs.readingMode}
      data-reader-direction={prefs.readingDirection}
      data-immersive-mode={immersiveMode ? "true" : "false"}
      className={`relative flex flex-col overflow-x-hidden transition-colors ${
        BACKGROUND_CLASSES[prefs.backgroundTheme]
      } ${
        immersiveMode || isBrowserFullscreen
          ? "fixed inset-0 z-50 h-screen w-screen overflow-y-auto"
          : "rounded-3xl border border-border shadow-2xl"
      }`}
    >
      {/* ================================================================= */}
      {/* FLOATING RESTORE CONTROLS PILL WHEN CHROME IS HIDDEN              */}
      {/* ================================================================= */}
      {!controlsVisible && (
        <div className="fixed bottom-5 right-5 z-50 flex items-center gap-2">
          <button
            type="button"
            onClick={() => setControlsVisible(true)}
            aria-label="Show reader controls"
            className="inline-flex items-center gap-1.5 rounded-full border border-white/15 bg-background/90 px-4 py-2 text-xs font-semibold text-foreground shadow-xl backdrop-blur-md transition-colors hover:border-primary hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <Eye className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Show Controls</span>
          </button>
        </div>
      )}

      {/* ================================================================= */}
      {/* TOP READER CONTROL BAR                                            */}
      {/* ================================================================= */}
      {controlsVisible && (
        <header
          aria-label="Manga reader header controls"
          className="sticky top-0 z-30 border-b border-border/80 bg-card/95 px-3 py-3 backdrop-blur-md sm:px-5"
        >
          <div className="mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-3">
            {/* Left: Back link + Title + Chapter Badge */}
            <div className="flex min-w-0 items-center gap-2.5">
              <Link
                href={detailHref}
                onClick={() => setImmersiveMode(false)}
                aria-label={`Return to ${title} detail page`}
                className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-border bg-background text-muted-foreground transition-colors hover:border-primary hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <ArrowLeft className="h-4 w-4" aria-hidden="true" />
              </Link>

              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <h1 className="truncate text-sm sm:text-base font-bold text-foreground">
                    {title}
                  </h1>
                  {currentChapter.isDemo && (
                    <Badge
                      variant="outline"
                      className="hidden sm:inline-flex text-[10px] border-amber-500/40 text-amber-400"
                    >
                      Demo
                    </Badge>
                  )}
                </div>
                <p className="truncate text-[11px] text-muted-foreground">
                  {currentChapter.title}
                  {currentChapter.scanlationGroup
                    ? ` · ${currentChapter.scanlationGroup}`
                    : ""}
                </p>
              </div>
            </div>

            {/* Right: Chapter Selector + Mode Quick Switch + Settings + Immersive + Fullscreen + Hide */}
            <div className="flex flex-wrap items-center gap-1.5 sm:gap-2">
              <select
                aria-label="Select chapter"
                value={activeChapterIndex}
                onChange={(e) => goToChapterIndex(Number(e.target.value))}
                className="h-9 max-w-[160px] sm:max-w-[200px] rounded-xl border border-border bg-background px-2.5 text-xs font-medium text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                {chapters.map((ch, idx) => (
                  <option key={ch.id} value={idx}>
                    Ch. {ch.number}
                    {AUTH_ENABLED && progress >= ch.number ? " ✓" : ""}
                  </option>
                ))}
              </select>

              {/* Quick Reading Mode Switcher (Desktop) */}
              <div
                role="group"
                aria-label="Reading mode"
                className="hidden md:inline-flex rounded-xl border border-border bg-background p-0.5 text-xs"
              >
                <button
                  type="button"
                  aria-pressed={prefs.readingMode === "vertical"}
                  onClick={() => updatePreferences({ readingMode: "vertical" })}
                  className={`inline-flex items-center gap-1 rounded-lg px-2.5 py-1.5 font-medium transition-colors ${
                    prefs.readingMode === "vertical"
                      ? "bg-primary text-primary-foreground"
                      : "text-muted-foreground hover:text-foreground"
                  }`}
                >
                  <ScrollText className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>Vertical</span>
                </button>
                <button
                  type="button"
                  aria-pressed={prefs.readingMode === "single"}
                  onClick={() => updatePreferences({ readingMode: "single" })}
                  className={`inline-flex items-center gap-1 rounded-lg px-2.5 py-1.5 font-medium transition-colors ${
                    prefs.readingMode === "single"
                      ? "bg-primary text-primary-foreground"
                      : "text-muted-foreground hover:text-foreground"
                  }`}
                >
                  <Layers className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>Single</span>
                </button>
                <button
                  type="button"
                  aria-pressed={prefs.readingMode === "double"}
                  onClick={() => updatePreferences({ readingMode: "double" })}
                  className={`inline-flex items-center gap-1 rounded-lg px-2.5 py-1.5 font-medium transition-colors ${
                    prefs.readingMode === "double"
                      ? "bg-primary text-primary-foreground"
                      : "text-muted-foreground hover:text-foreground"
                  }`}
                >
                  <Columns2 className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>Double</span>
                </button>
              </div>

              {/* Reader Settings Toggle */}
              <Button
                type="button"
                variant={settingsOpen ? "default" : "outline"}
                size="sm"
                aria-expanded={settingsOpen}
                aria-label="Reader settings"
                onClick={() => setSettingsOpen((o) => !o)}
                className="h-9 gap-1.5 px-3 text-xs"
              >
                <Settings2 className="h-3.5 w-3.5" aria-hidden="true" />
                <span className="hidden sm:inline">Settings</span>
              </Button>

              {/* Distraction-Free Immersive Mode Toggle */}
              <Button
                type="button"
                variant={immersiveMode ? "default" : "outline"}
                size="sm"
                aria-pressed={immersiveMode}
                aria-label={
                  immersiveMode
                    ? "Exit distraction-free mode"
                    : "Enter distraction-free mode"
                }
                title="Distraction-free reading mode"
                onClick={toggleImmersiveMode}
                className="h-9 px-2.5 text-xs"
              >
                {immersiveMode ? (
                  <Minimize2 className="h-4 w-4" aria-hidden="true" />
                ) : (
                  <Maximize2 className="h-4 w-4" aria-hidden="true" />
                )}
              </Button>

              {/* Hide Controls Button */}
              <Button
                type="button"
                variant="ghost"
                size="sm"
                aria-label="Hide reader controls"
                title="Hide controls (H)"
                onClick={() => {
                  setSettingsOpen(false);
                  setControlsVisible(false);
                }}
                className="h-9 px-2.5 text-xs"
              >
                <EyeOff className="h-4 w-4" aria-hidden="true" />
              </Button>
            </div>
          </div>

          {/* =============================================================== */}
          {/* READER SETTINGS PANEL (NON-DISRUPTIVE OVERLAY)                  */}
          {/* =============================================================== */}
          {settingsOpen && (
            <div
              role="region"
              aria-label="Reader preferences"
              className="mx-auto mt-3 max-w-6xl rounded-2xl border border-border bg-background/95 p-4 shadow-2xl space-y-4"
            >
              <div className="flex items-center justify-between">
                <h2 className="text-xs font-bold uppercase tracking-wider text-foreground">
                  Reader Settings
                </h2>
                <button
                  type="button"
                  aria-label="Close reader settings"
                  onClick={() => setSettingsOpen(false)}
                  className="rounded-lg p-1 text-muted-foreground hover:bg-secondary hover:text-foreground"
                >
                  <X className="h-4 w-4" aria-hidden="true" />
                </button>
              </div>

              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-5 text-xs">
                {/* Reading Mode */}
                <div className="space-y-1.5">
                  <p className="font-semibold text-muted-foreground">
                    Reading Mode
                  </p>
                  <div className="flex flex-wrap gap-1.5">
                    {(
                      [
                        { id: "vertical", label: "Vertical" },
                        { id: "single", label: "Single" },
                        { id: "double", label: "Double" },
                      ] as const
                    ).map((opt) => (
                      <button
                        key={opt.id}
                        type="button"
                        aria-pressed={prefs.readingMode === opt.id}
                        onClick={() =>
                          updatePreferences({
                            readingMode: opt.id as MangaReadingMode,
                          })
                        }
                        className={`rounded-lg border px-2.5 py-1 font-medium transition-colors ${
                          prefs.readingMode === opt.id
                            ? "border-primary bg-primary text-primary-foreground"
                            : "border-border bg-card text-muted-foreground hover:text-foreground"
                        }`}
                      >
                        {opt.label}
                      </button>
                    ))}
                  </div>
                </div>

                {/* Reading Direction */}
                <div className="space-y-1.5">
                  <p className="font-semibold text-muted-foreground">
                    Direction
                  </p>
                  <div className="flex flex-wrap gap-1.5">
                    {(
                      [
                        { id: "rtl", label: "RTL (Manga)" },
                        { id: "ltr", label: "LTR (Webtoon)" },
                      ] as const
                    ).map((opt) => (
                      <button
                        key={opt.id}
                        type="button"
                        aria-pressed={prefs.readingDirection === opt.id}
                        onClick={() =>
                          updatePreferences({
                            readingDirection: opt.id as MangaReadingDirection,
                          })
                        }
                        className={`rounded-lg border px-2.5 py-1 font-medium transition-colors ${
                          prefs.readingDirection === opt.id
                            ? "border-primary bg-primary text-primary-foreground"
                            : "border-border bg-card text-muted-foreground hover:text-foreground"
                        }`}
                      >
                        {opt.label}
                      </button>
                    ))}
                  </div>
                </div>

                {/* Image Scaling */}
                <div className="space-y-1.5">
                  <p className="font-semibold text-muted-foreground">
                    Image Fit
                  </p>
                  <div className="flex flex-wrap gap-1.5">
                    {(
                      [
                        { id: "fit-width", label: "Fit Width" },
                        { id: "fit-height", label: "Fit Height" },
                        { id: "original", label: "Original" },
                      ] as const
                    ).map((opt) => (
                      <button
                        key={opt.id}
                        type="button"
                        aria-pressed={prefs.imageScale === opt.id}
                        onClick={() =>
                          updatePreferences({
                            imageScale: opt.id as MangaImageScale,
                          })
                        }
                        className={`rounded-lg border px-2.5 py-1 font-medium transition-colors ${
                          prefs.imageScale === opt.id
                            ? "border-primary bg-primary text-primary-foreground"
                            : "border-border bg-card text-muted-foreground hover:text-foreground"
                        }`}
                      >
                        {opt.label}
                      </button>
                    ))}
                  </div>
                </div>

                {/* Background Theme */}
                <div className="space-y-1.5">
                  <p className="font-semibold text-muted-foreground">
                    Background
                  </p>
                  <div className="flex flex-wrap gap-1.5">
                    {(
                      [
                        { id: "dark", label: "Dark" },
                        { id: "amoled", label: "AMOLED" },
                        { id: "sepia", label: "Sepia" },
                        { id: "slate", label: "Slate" },
                      ] as const
                    ).map((opt) => (
                      <button
                        key={opt.id}
                        type="button"
                        aria-pressed={prefs.backgroundTheme === opt.id}
                        onClick={() =>
                          updatePreferences({
                            backgroundTheme: opt.id as MangaBackgroundTheme,
                          })
                        }
                        className={`rounded-lg border px-2.5 py-1 font-medium transition-colors ${
                          prefs.backgroundTheme === opt.id
                            ? "border-primary bg-primary text-primary-foreground"
                            : "border-border bg-card text-muted-foreground hover:text-foreground"
                        }`}
                      >
                        {opt.label}
                      </button>
                    ))}
                  </div>
                </div>

                {/* Page Spacing & Browser Fullscreen */}
                <div className="space-y-1.5">
                  <p className="font-semibold text-muted-foreground">
                    Page Spacing
                  </p>
                  <div className="flex flex-wrap gap-1.5">
                    {(
                      [
                        { id: "none", label: "Seamless" },
                        { id: "compact", label: "Compact" },
                        { id: "comfortable", label: "Wide" },
                      ] as const
                    ).map((opt) => (
                      <button
                        key={opt.id}
                        type="button"
                        aria-pressed={prefs.pageSpacing === opt.id}
                        onClick={() =>
                          updatePreferences({
                            pageSpacing: opt.id as MangaPageSpacing,
                          })
                        }
                        className={`rounded-lg border px-2.5 py-1 font-medium transition-colors ${
                          prefs.pageSpacing === opt.id
                            ? "border-primary bg-primary text-primary-foreground"
                            : "border-border bg-card text-muted-foreground hover:text-foreground"
                        }`}
                      >
                        {opt.label}
                      </button>
                    ))}
                  </div>
                  <button
                    type="button"
                    onClick={() => void handleToggleFullscreen()}
                    className="mt-1 inline-flex items-center gap-1 text-[11px] font-semibold text-primary hover:underline"
                  >
                    {isBrowserFullscreen
                      ? "Exit Browser Fullscreen (F)"
                      : "Browser Fullscreen (F)"}
                  </button>
                </div>
              </div>
            </div>
          )}
        </header>
      )}

      {/* Demo Advisory Notice (only shown if chapter is explicitly flagged isDemo) */}
      {currentChapter.isDemo && controlsVisible && (
        <div className="mx-auto mt-3 flex w-full max-w-3xl items-start gap-2.5 rounded-xl border border-amber-500/25 bg-amber-500/10 px-3.5 py-2.5 text-xs text-amber-300">
          <Info className="h-4 w-4 shrink-0 mt-0.5" aria-hidden="true" />
          <span>
            <strong>Demonstration Reader:</strong> Showing demo panels for reader
            testing.
          </span>
        </div>
      )}

      {/* ================================================================= */}
      {/* PRIMARY READING VIEWPORT                                          */}
      {/* ================================================================= */}
      <main
        aria-label="Chapter pages"
        className="relative flex-1 w-full px-2 py-4 sm:px-4 sm:py-6"
      >
        {prefs.readingMode === "vertical" ? (
          /* Vertical Continuous Scroll (Webtoon / Manhwa) */
          <div
            ref={verticalContainerRef}
            onClick={(e) => {
              // Gentle single-tap toggle on non-interactive canvas without accidental navigation
              if ((e.target as HTMLElement).closest("button, a, select")) return;
              setHasUserInteracted(true);
            }}
            className={`mx-auto flex w-full max-w-3xl flex-col items-center ${
              SPACING_CLASSES[prefs.pageSpacing]
            }`}
          >
            {currentChapter.pages
              .slice(0, renderWindow.endPage)
              .map((pageUrl, idx) => (
                <ReaderPageImage
                  key={`${currentChapter.id}-p${idx + 1}`}
                  src={pageUrl}
                  pageNumber={idx + 1}
                  totalPages={totalPages}
                  imageScale={prefs.imageScale}
                  dimension={currentChapter.pageDimensions?.[idx] ?? null}
                  eager={idx < 2}
                  onRegisterElement={registerPageElement}
                />
              ))}

            {renderWindow.endPage < totalPages && (
              <div className="py-6 text-center">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => {
                    setHasUserInteracted(true);
                    setHighestMountedPage((prev) =>
                      Math.min(totalPages, prev + 10)
                    );
                  }}
                >
                  Load More Pages ({totalPages - renderWindow.endPage} remaining)
                </Button>
              </div>
            )}

            {/* End of Chapter Transition Banner */}
            <div className="mt-6 flex w-full max-w-2xl flex-col items-center gap-3 rounded-2xl border border-border/80 bg-card/80 p-6 text-center">
              <p className="text-sm font-bold text-foreground">
                End of Chapter {currentChapter.number}
              </p>
              <div className="flex flex-wrap items-center justify-center gap-2.5">
                {activeChapterIndex > 0 && (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={handlePrevChapter}
                  >
                    <ChevronLeft className="mr-1 h-4 w-4" aria-hidden="true" />
                    Previous Chapter
                  </Button>
                )}
                {activeChapterIndex < chapters.length - 1 ? (
                  <Button
                    type="button"
                    size="sm"
                    onClick={handleNextChapter}
                    className="bg-primary text-primary-foreground"
                  >
                    Next Chapter (Ch. {chapters[activeChapterIndex + 1].number})
                    <ChevronRight className="ml-1 h-4 w-4" aria-hidden="true" />
                  </Button>
                ) : (
                  <Button asChild size="sm" variant="outline">
                    <Link href={detailHref}>Back to {title}</Link>
                  </Button>
                )}
              </div>
            </div>
          </div>
        ) : (
          /* Paginated Single-Page & Double-Page Spread Reader */
          <div className="relative mx-auto flex w-full max-w-5xl flex-col items-center gap-4">
            <div
              className="relative w-full select-none"
              onClick={(e) => {
                if ((e.target as HTMLElement).closest("button, a")) return;
                const rect = e.currentTarget.getBoundingClientRect();
                const relX = (e.clientX - rect.left) / Math.max(rect.width, 1);
                if (relX < 0.28) {
                  const step = resolveDirectionalStep("left", prefs.readingDirection);
                  if (step === "next") handleNextSpread();
                  else handlePrevSpread();
                } else if (relX > 0.72) {
                  const step = resolveDirectionalStep("right", prefs.readingDirection);
                  if (step === "next") handleNextSpread();
                  else handlePrevSpread();
                } else {
                  setControlsVisible((v) => !v);
                }
              }}
            >
              <div
                className={`mx-auto grid items-center justify-center ${
                  displayedSpreadPages.length === 2
                    ? "grid-cols-1 lg:grid-cols-2 gap-2 max-w-5xl"
                    : "grid-cols-1 max-w-2xl"
                }`}
              >
                {displayedSpreadPages.map((pageNum) => (
                  <ReaderPageImage
                    key={`${currentChapter.id}-spread-p${pageNum}`}
                    src={currentChapter.pages[pageNum - 1]}
                    pageNumber={pageNum}
                    totalPages={totalPages}
                    imageScale={prefs.imageScale}
                    dimension={currentChapter.pageDimensions?.[pageNum - 1] ?? null}
                    eager={true}
                  />
                ))}
              </div>
            </div>

            <p className="text-[11px] text-muted-foreground text-center">
              Tip: Click left/right edges or press arrow keys ({prefs.readingDirection.toUpperCase()} mode). Tap center or press{" "}
              <kbd className="rounded border border-border px-1 py-0.5 text-[10px]">
                H
              </kbd>{" "}
              to toggle controls.
            </p>
          </div>
        )}
      </main>

      {/* ================================================================= */}
      {/* BOTTOM NAVIGATION & PROGRESS BAR                                  */}
      {/* ================================================================= */}
      {controlsVisible && (
        <footer
          aria-label="Chapter navigation and reading progress"
          className="sticky bottom-0 z-30 border-t border-border/80 bg-card/95 px-3 py-3 backdrop-blur-md sm:px-5"
        >
          <div className="mx-auto max-w-6xl space-y-2.5">
            {/* Reading Progress Indicator */}
            <div className="flex items-center gap-3 text-[11px] text-muted-foreground">
              <span className="font-semibold text-foreground shrink-0">
                {pageIndicatorText}
              </span>
              <div
                role="progressbar"
                aria-label="Chapter reading progress"
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={progressPercent}
                className="h-1.5 flex-1 overflow-hidden rounded-full bg-secondary"
              >
                <div
                  className="h-full rounded-full bg-primary transition-all duration-200"
                  style={{ width: `${progressPercent}%` }}
                />
              </div>
              <span className="shrink-0 font-semibold">{progressPercent}%</span>
            </div>

            {/* Chapter & Page Controls Row */}
            <div className="flex flex-wrap items-center justify-between gap-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={activeChapterIndex <= 0}
                onClick={handlePrevChapter}
                className="h-9 gap-1 px-3 text-xs"
              >
                <ChevronLeft className="h-4 w-4" aria-hidden="true" />
                <span>Prev Ch.</span>
              </Button>

              <div className="flex flex-wrap items-center justify-center gap-2">
                {prefs.readingMode !== "vertical" && (
                  <>
                    <Button
                      type="button"
                      variant="secondary"
                      size="sm"
                      disabled={!canGoPrevPageOrChapter}
                      onClick={handlePrevSpread}
                      className="h-9 gap-1 px-3 text-xs"
                    >
                      <ChevronLeft className="h-3.5 w-3.5" aria-hidden="true" />
                      <span>Prev Page</span>
                    </Button>
                    <Button
                      type="button"
                      variant="secondary"
                      size="sm"
                      disabled={!canGoNextPageOrChapter}
                      onClick={handleNextSpread}
                      className="h-9 gap-1 px-3 text-xs"
                    >
                      <span>Next Page</span>
                      <ChevronRight className="h-3.5 w-3.5" aria-hidden="true" />
                    </Button>
                  </>
                )}

                {AUTH_ENABLED && (
                  <Button
                    type="button"
                    variant={isChapterMarkedRead ? "default" : "outline"}
                    size="sm"
                    disabled={savingProgress}
                    aria-pressed={isChapterMarkedRead}
                    onClick={handleToggleMarkRead}
                    className="h-9 gap-1.5 px-3 text-xs"
                  >
                    {savingProgress ? (
                      <Loader2
                        className="h-3.5 w-3.5 animate-spin"
                        aria-hidden="true"
                      />
                    ) : (
                      <Check className="h-3.5 w-3.5" aria-hidden="true" />
                    )}
                    <span>
                      {isChapterMarkedRead ? "Chapter Read" : "Mark Read"}
                    </span>
                  </Button>
                )}
              </div>

              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={activeChapterIndex >= chapters.length - 1}
                onClick={handleNextChapter}
                className="h-9 gap-1 px-3 text-xs"
              >
                <span>Next Ch.</span>
                <ChevronRight className="h-4 w-4" aria-hidden="true" />
              </Button>
            </div>

            {statusMessage && (
              <p
                role="status"
                aria-live="polite"
                className={`text-center text-xs font-medium ${
                  statusMessage.type === "error"
                    ? "text-rose-400"
                    : "text-emerald-400"
                }`}
              >
                {statusMessage.text}
              </p>
            )}
          </div>
        </footer>
      )}

      {/* Chapter Discussion (visible in normal mode, hidden in distraction-free immersive mode) */}
      {!immersiveMode && !isBrowserFullscreen && AUTH_ENABLED && (
        <div className="mx-auto w-full max-w-5xl px-3 pb-6 pt-4 sm:px-6">
          <div className="rounded-2xl border border-border bg-card p-4 md:p-5">
            <CommentList
              animeId={animeId}
              mediaType="manga"
              chapterNumber={currentChapter.number}
              contextLabel={`Chapter ${currentChapter.number} Discussion (${title})`}
            />
          </div>
        </div>
      )}
    </div>
  );
}
