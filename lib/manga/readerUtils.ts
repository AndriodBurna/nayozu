import { isSafeClientMediaUrl } from "@/lib/providers/mediaUrlSecurity";
import type { MangaChapter } from "@/lib/providers/mediaProviderAdapter";

export type MangaReadingMode = "vertical" | "single" | "double";
export type MangaReadingDirection = "ltr" | "rtl";
export type MangaImageScale = "fit-width" | "fit-height" | "original";
export type MangaBackgroundTheme = "dark" | "amoled" | "sepia" | "slate";
export type MangaPageSpacing = "none" | "compact" | "comfortable";

export interface MangaReaderPreferences {
  readingMode: MangaReadingMode;
  readingDirection: MangaReadingDirection;
  imageScale: MangaImageScale;
  backgroundTheme: MangaBackgroundTheme;
  pageSpacing: MangaPageSpacing;
  showControlsOnOpen: boolean;
}

export interface MangaResumeState {
  mangaId: string;
  chapterId: string;
  chapterNumber: number;
  pageIndex: number; // 1-based page number
  scrollRatio: number; // 0..1 for vertical reading
  updatedAt: string;
}

export interface PageSpread {
  index: number;
  pages: number[]; // 1-based page numbers in logical reading order (e.g. [1], [2, 3])
}

export const DEFAULT_MANGA_READER_PREFERENCES: MangaReaderPreferences = {
  readingMode: "vertical",
  readingDirection: "ltr",
  imageScale: "fit-width",
  backgroundTheme: "dark",
  pageSpacing: "compact",
  showControlsOnOpen: true,
};

export const CHAPTER_COMPLETION_THRESHOLD = 0.85;

const VALID_MODES: readonly MangaReadingMode[] = ["vertical", "single", "double"];
const VALID_DIRECTIONS: readonly MangaReadingDirection[] = ["ltr", "rtl"];
const VALID_SCALES: readonly MangaImageScale[] = [
  "fit-width",
  "fit-height",
  "original",
];
const VALID_BACKGROUNDS: readonly MangaBackgroundTheme[] = [
  "dark",
  "amoled",
  "sepia",
  "slate",
];
const VALID_SPACINGS: readonly MangaPageSpacing[] = [
  "none",
  "compact",
  "comfortable",
];

/** Sanitizes untrusted or partial reader preference objects strictly against allowlists. */
export function sanitizeMangaReaderPreferences(
  raw: unknown,
  fallback: MangaReaderPreferences = DEFAULT_MANGA_READER_PREFERENCES
): MangaReaderPreferences {
  const obj =
    raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};

  return {
    readingMode: VALID_MODES.includes(obj.readingMode as MangaReadingMode)
      ? (obj.readingMode as MangaReadingMode)
      : fallback.readingMode,
    readingDirection: VALID_DIRECTIONS.includes(
      obj.readingDirection as MangaReadingDirection
    )
      ? (obj.readingDirection as MangaReadingDirection)
      : fallback.readingDirection,
    imageScale: VALID_SCALES.includes(obj.imageScale as MangaImageScale)
      ? (obj.imageScale as MangaImageScale)
      : fallback.imageScale,
    backgroundTheme: VALID_BACKGROUNDS.includes(
      obj.backgroundTheme as MangaBackgroundTheme
    )
      ? (obj.backgroundTheme as MangaBackgroundTheme)
      : fallback.backgroundTheme,
    pageSpacing: VALID_SPACINGS.includes(obj.pageSpacing as MangaPageSpacing)
      ? (obj.pageSpacing as MangaPageSpacing)
      : fallback.pageSpacing,
    showControlsOnOpen:
      typeof obj.showControlsOnOpen === "boolean"
        ? obj.showControlsOnOpen
        : fallback.showControlsOnOpen,
  };
}

/**
 * Resolves sensible content-aware default reading mode & direction from title metadata:
 * - Korean Manhwa (KR) / Chinese Manhua (CN, TW) / Webtoon format -> Vertical + LTR
 * - Japanese Manga (JP) -> Single Page + RTL
 * - Unknown / ambiguous -> Vertical + LTR (always user-adjustable)
 */
export function resolveDefaultReaderSettings(meta?: {
  country?: string | null;
  format?: string | null;
}): Pick<MangaReaderPreferences, "readingMode" | "readingDirection"> {
  const country = (meta?.country || "").trim().toUpperCase();
  const format = (meta?.format || "").trim().toUpperCase();

  if (country === "KR" || country === "CN" || country === "TW" || format === "WEBTOON") {
    return { readingMode: "vertical", readingDirection: "ltr" };
  }
  if (country === "JP") {
    return { readingMode: "single", readingDirection: "rtl" };
  }
  return { readingMode: "vertical", readingDirection: "ltr" };
}

/**
 * Validates a manga page image URL against Nayozu's client media security allowlist.
 * Demo SVG data URLs are permitted ONLY when `isDemo === true`.
 */
export function isSafeMangaPageUrl(url: string, isDemo = false): boolean {
  if (!url || typeof url !== "string") return false;
  const trimmed = url.trim();
  if (!trimmed) return false;
  if (isDemo && trimmed.startsWith("data:image/svg+xml;utf8,")) {
    return true;
  }
  return isSafeClientMediaUrl(trimmed);
}

/**
 * Normalizes, deduplicates, sanitizes page URLs, and sorts chapters in ascending chapter order.
 * Chapters with zero safe pages are excluded rather than rendering broken/unsafe content.
 */
export function normalizeChapters(
  rawChapters: ReadonlyArray<MangaChapter> | null | undefined
): MangaChapter[] {
  if (!Array.isArray(rawChapters) || rawChapters.length === 0) return [];

  const seenKeys = new Set<string>();
  const cleaned: MangaChapter[] = [];

  for (const ch of rawChapters) {
    if (!ch || typeof ch !== "object") continue;
    if (
      typeof ch.number !== "number" ||
      !Number.isFinite(ch.number) ||
      ch.number <= 0
    ) {
      continue;
    }

    const id = typeof ch.id === "string" && ch.id.trim() ? ch.id.trim() : `ch-${ch.number}`;
    const dedupeKey = `${id}:${ch.number}`;
    if (seenKeys.has(dedupeKey)) continue;

    const safePages = Array.isArray(ch.pages)
      ? ch.pages
          .map((p: unknown) => (typeof p === "string" ? p.trim() : ""))
          .filter((p: string) => isSafeMangaPageUrl(p, Boolean(ch.isDemo)))
      : [];

    if (safePages.length === 0) continue;

    seenKeys.add(dedupeKey);
    cleaned.push({
      ...ch,
      id,
      title:
        typeof ch.title === "string" && ch.title.trim()
          ? ch.title.trim()
          : `Chapter ${ch.number}`,
      pages: safePages,
    });
  }

  return cleaned.sort((a, b) => a.number - b.number);
}

/** Builds the canonical Nayozu Manga Reader route URL. */
export function buildMangaReadUrl(params: {
  mangaIdOrSlug: string | number;
  chapterNumber?: number | null;
  page?: number | null;
}): string {
  const idPart = encodeURIComponent(String(params.mangaIdOrSlug).trim());
  const query = new URLSearchParams();
  if (
    typeof params.chapterNumber === "number" &&
    Number.isFinite(params.chapterNumber) &&
    params.chapterNumber > 0
  ) {
    query.set("ch", String(params.chapterNumber));
  }
  if (
    typeof params.page === "number" &&
    Number.isFinite(params.page) &&
    params.page > 1
  ) {
    query.set("page", String(Math.floor(params.page)));
  }
  const qs = query.toString();
  return qs ? `/read/manga/${idPart}?${qs}` : `/read/manga/${idPart}`;
}

/**
 * Builds paginated spreads for Single or Double page reading:
 * - `single`: [[1], [2], [3], ...]
 * - `double`: [[1], [2, 3], [4, 5], ...] (cover page 1 solo so interior spreads align properly)
 */
export function buildPageSpreads(
  totalPages: number,
  mode: "single" | "double"
): PageSpread[] {
  const safeTotal = Math.max(0, Math.floor(totalPages));
  if (safeTotal === 0) return [];

  if (mode === "single" || safeTotal === 1) {
    return Array.from({ length: safeTotal }, (_, i) => ({
      index: i,
      pages: [i + 1],
    }));
  }

  const spreads: PageSpread[] = [{ index: 0, pages: [1] }];
  let p = 2;
  while (p <= safeTotal) {
    const pair = p + 1 <= safeTotal ? [p, p + 1] : [p];
    spreads.push({ index: spreads.length, pages: pair });
    p += 2;
  }
  return spreads;
}

/** Finds the spread index containing `pageNumber` (1-based). */
export function getSpreadIndexForPage(
  spreads: ReadonlyArray<PageSpread>,
  pageNumber: number
): number {
  if (spreads.length === 0) return 0;
  const idx = spreads.findIndex((s) => s.pages.includes(pageNumber));
  return idx >= 0 ? idx : 0;
}

/**
 * Returns the visual left-to-right order of pages in a spread for rendering:
 * - `ltr`: [2, 3] renders 2 on the left, 3 on the right.
 * - `rtl`: [2, 3] renders 3 on the left, 2 on the right (authentic manga spread order).
 */
export function orderSpreadPagesForDisplay(
  spreadPages: ReadonlyArray<number>,
  readingDirection: MangaReadingDirection
): number[] {
  if (spreadPages.length <= 1) return [...spreadPages];
  return readingDirection === "rtl"
    ? [...spreadPages].reverse()
    : [...spreadPages];
}

/**
 * Maps a physical directional navigation input ("left" or "right") to logical
 * reader movement ("next" or "prev") based on reading direction:
 * - In `ltr`: right -> next, left -> prev.
 * - In `rtl`: left -> next, right -> prev.
 */
export function resolveDirectionalStep(
  physicalSide: "left" | "right",
  readingDirection: MangaReadingDirection
): "next" | "prev" {
  if (readingDirection === "rtl") {
    return physicalSide === "left" ? "next" : "prev";
  }
  return physicalSide === "right" ? "next" : "prev";
}

/**
 * Computes which 1-based page indices should currently be mounted in vertical mode
 * to avoid fetching hundreds of images simultaneously on long chapters.
 */
export function computeRenderablePageWindow(params: {
  totalPages: number;
  anchorPage: number;
  highestMountedPage?: number;
  behindCount?: number;
  aheadCount?: number;
}): { startPage: number; endPage: number } {
  const total = Math.max(0, Math.floor(params.totalPages));
  if (total === 0) return { startPage: 0, endPage: 0 };

  const behind = Math.max(1, params.behindCount ?? 2);
  const ahead = Math.max(2, params.aheadCount ?? 6);
  const clampedAnchor = Math.min(Math.max(Math.floor(params.anchorPage), 1), total);
  const prevHighest = Math.min(
    Math.max(Math.floor(params.highestMountedPage ?? 1), 1),
    total
  );

  // Always start from page 1 up to max(prevHighest, anchor + ahead) so vertical scroll height stays stable
  // without sudden top-scroll jumps, while still deferring pages far below the viewport.
  const endPage = Math.min(total, Math.max(prevHighest, clampedAnchor + ahead));
  const startPage = Math.max(1, Math.min(1, clampedAnchor - behind));
  return { startPage, endPage };
}

/**
 * Determines whether a chapter has crossed the completion threshold.
 * Strictly prevents marking a chapter complete immediately upon opening page 1 of a multi-page chapter.
 */
export function shouldMarkChapterCompleted(params: {
  readingMode: MangaReadingMode;
  currentPage: number;
  totalPages: number;
  scrollRatio?: number;
  hasInteracted?: boolean;
}): boolean {
  const total = Math.max(0, Math.floor(params.totalPages));
  if (total === 0) return false;

  // For single-page chapters, require explicit user interaction/scroll so merely opening never auto-completes
  if (total === 1) {
    return Boolean(params.hasInteracted) && (params.scrollRatio ?? 0) >= CHAPTER_COMPLETION_THRESHOLD;
  }

  const page = Math.min(Math.max(Math.floor(params.currentPage), 1), total);

  if (params.readingMode === "vertical") {
    const ratio = Number.isFinite(params.scrollRatio)
      ? Math.min(Math.max(params.scrollRatio as number, 0), 1)
      : page / total;
    return ratio >= CHAPTER_COMPLETION_THRESHOLD || page >= total;
  }

  // Paginated modes (single / double): must advance past page 1 and reach >= 85% or final page
  if (page <= 1) return false;
  return page / total >= CHAPTER_COMPLETION_THRESHOLD || page >= total;
}

/** Builds a strictly user-isolated storage key so guest and authenticated resume states never leak. */
export function buildMangaResumeStorageKey(
  userId: string | null | undefined,
  mangaExternalId: string | number
): string {
  const scope = userId && userId.trim() ? userId.trim() : "guest";
  return `nayozu:manga-resume:${scope}:${String(mangaExternalId).trim()}`;
}

export function buildReaderPrefsStorageKey(
  userId: string | null | undefined
): string {
  const scope = userId && userId.trim() ? userId.trim() : "guest";
  return `nayozu:manga-reader-prefs:${scope}`;
}

/** Parses and validates a saved MangaResumeState from JSON without trusting raw storage values. */
export function parseSavedMangaResume(
  raw: string | null | undefined,
  expectedMangaId: string
): MangaResumeState | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<MangaResumeState>;
    if (!parsed || typeof parsed !== "object") return null;
    if (String(parsed.mangaId || "") !== String(expectedMangaId)) return null;
    if (
      typeof parsed.chapterNumber !== "number" ||
      !Number.isFinite(parsed.chapterNumber) ||
      parsed.chapterNumber <= 0
    ) {
      return null;
    }
    const pageIndex =
      typeof parsed.pageIndex === "number" &&
      Number.isFinite(parsed.pageIndex) &&
      parsed.pageIndex >= 1
        ? Math.floor(parsed.pageIndex)
        : 1;
    const scrollRatio =
      typeof parsed.scrollRatio === "number" && Number.isFinite(parsed.scrollRatio)
        ? Math.min(Math.max(parsed.scrollRatio, 0), 1)
        : 0;
    return {
      mangaId: String(expectedMangaId),
      chapterId:
        typeof parsed.chapterId === "string" && parsed.chapterId.trim()
          ? parsed.chapterId.trim()
          : `ch-${parsed.chapterNumber}`,
      chapterNumber: parsed.chapterNumber,
      pageIndex,
      scrollRatio,
      updatedAt:
        typeof parsed.updatedAt === "string" && parsed.updatedAt
          ? parsed.updatedAt
          : new Date().toISOString(),
    };
  } catch {
    return null;
  }
}

export function clampPageNumber(page: number, totalPages: number): number {
  const safeTotal = Math.max(1, Math.floor(totalPages));
  if (!Number.isFinite(page)) return 1;
  return Math.min(Math.max(Math.floor(page), 1), safeTotal);
}
