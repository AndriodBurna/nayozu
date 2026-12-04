/**
 * Nayozu — Search, AI Discovery Criteria, & Media Upload Magic-Byte Validators
 *
 * Pure, dependency-free helpers shared across `/search`, `/api/search/ai`,
 * `/api/search/visual`, and automated tests.
 */

import type { Anime } from "@/lib/services/normalizeAnime";

export type SearchMode = "text" | "ai" | "image" | "video";
export type SearchMediaFilter = "all" | "anime" | "movies" | "manga" | "users";
export type SearchSortOption = "relevance" | "popularity" | "score" | "newest";

export const MAX_IMAGE_UPLOAD_BYTES = 5 * 1024 * 1024; // 5 MB
export const MAX_VIDEO_UPLOAD_BYTES = 25 * 1024 * 1024; // 25 MB
export const MAX_VIDEO_EXTRACTED_FRAMES = 3;

export const ALLOWED_IMAGE_MIME_TYPES = [
  "image/jpeg",
  "image/png",
  "image/webp",
] as const;

export const ALLOWED_VIDEO_MIME_TYPES = [
  "video/mp4",
  "video/webm",
] as const;

export type SupportedImageMime = (typeof ALLOWED_IMAGE_MIME_TYPES)[number];
export type SupportedVideoMime = (typeof ALLOWED_VIDEO_MIME_TYPES)[number];

export const ASK_AI_EXAMPLE_PROMPTS: readonly string[] = Object.freeze([
  "Find anime where the main character starts weak but becomes powerful",
  "I want a dark psychological anime with a mystery",
  "Recommend anime similar to Frieren",
  "Find a short anime I can finish this weekend",
  "Show me anime with emotional stories but not too much romance",
  "Find movies similar to Your Name",
]);

export const QUICK_SEARCH_SUGGESTIONS: readonly string[] = Object.freeze([
  "Attack on Titan",
  "Frieren",
  "Koe no Katachi",
  "Your Name",
  "Spirited Away",
  "Solo Leveling",
  "Chainsaw Man",
  "Demon Slayer",
]);

/**
 * Strips PostgREST wildcard/filter-breaking characters and control characters.
 */
export function sanitizeSearchQuery(raw: unknown): string {
  if (typeof raw !== "string") return "";
  return raw
    .replace(/[\x00-\x1f\x7f]/g, " ")
    .replace(/[%,()\\*_]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 120);
}

/**
 * Verifies actual binary magic bytes for JPEG, PNG, or WebP images.
 * Never trusts file extensions or client-claimed Content-Type alone.
 */
export function detectImageMagicType(
  bytes: Uint8Array
): SupportedImageMime | null {
  if (!bytes || bytes.length < 12) return null;

  // JPEG: FF D8 FF
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return "image/png";
  }

  // WebP: RIFF....WEBP
  if (
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return "image/webp";
  }

  return null;
}

/**
 * Verifies actual binary magic bytes for MP4 (ISO BMFF `ftyp` box) or WebM (EBML header).
 */
export function detectVideoMagicType(
  bytes: Uint8Array
): SupportedVideoMime | null {
  if (!bytes || bytes.length < 12) return null;

  // WebM / Matroska EBML header: 1A 45 DF A3
  if (
    bytes[0] === 0x1a &&
    bytes[1] === 0x45 &&
    bytes[2] === 0xdf &&
    bytes[3] === 0xa3
  ) {
    return "video/webm";
  }

  // MP4 ISO BMFF box: bytes 4..7 === "ftyp" (66 74 79 70)
  if (
    bytes[4] === 0x66 &&
    bytes[5] === 0x74 &&
    bytes[6] === 0x79 &&
    bytes[7] === 0x70
  ) {
    return "video/mp4";
  }

  return null;
}

export function validateUploadedImage(input: {
  bytes: Uint8Array;
  size: number;
  declaredMime?: string | null;
}):
  | { valid: true; detectedMime: SupportedImageMime }
  | { valid: false; error: string } {
  if (!Number.isFinite(input.size) || input.size <= 0) {
    return { valid: false, error: "Please select a non-empty image file." };
  }
  if (input.size > MAX_IMAGE_UPLOAD_BYTES) {
    return {
      valid: false,
      error: "Image exceeds the 5 MB upload limit. Please use a smaller screenshot.",
    };
  }
  const detectedMime = detectImageMagicType(input.bytes);
  if (!detectedMime) {
    return {
      valid: false,
      error: "Unsupported image format. Please upload a valid JPEG, PNG, or WebP screenshot.",
    };
  }
  if (
    input.declaredMime &&
    input.declaredMime.trim() &&
    !ALLOWED_IMAGE_MIME_TYPES.includes(
      input.declaredMime.trim().toLowerCase() as SupportedImageMime
    )
  ) {
    return {
      valid: false,
      error: "Only JPEG, PNG, and WebP images are supported.",
    };
  }
  return { valid: true, detectedMime };
}

export function validateUploadedVideo(input: {
  bytes: Uint8Array;
  size: number;
  declaredMime?: string | null;
}):
  | { valid: true; detectedMime: SupportedVideoMime }
  | { valid: false; error: string } {
  if (!Number.isFinite(input.size) || input.size <= 0) {
    return { valid: false, error: "Please select a non-empty video clip." };
  }
  if (input.size > MAX_VIDEO_UPLOAD_BYTES) {
    return {
      valid: false,
      error: "Video clip exceeds the 25 MB limit. Please upload a shorter clip.",
    };
  }
  const detectedMime = detectVideoMagicType(input.bytes);
  if (!detectedMime) {
    return {
      valid: false,
      error: "Unsupported video file. Please upload a valid MP4 or WebM clip.",
    };
  }
  if (
    input.declaredMime &&
    input.declaredMime.trim() &&
    !ALLOWED_VIDEO_MIME_TYPES.includes(
      input.declaredMime.trim().toLowerCase() as SupportedVideoMime
    )
  ) {
    return {
      valid: false,
      error: "Only MP4 and WebM video clips are supported.",
    };
  }
  return { valid: true, detectedMime };
}

export interface AiSearchCriteria {
  mediaType: "all" | "anime" | "movies" | "manga";
  genres: string[];
  keywords: string[];
  candidateTitles: string[];
  maxEpisodes: number | null;
  minScore: number | null;
  summary: string;
  confidence: "high" | "medium" | "low";
}

export function sanitizeAiSearchCriteria(raw: unknown): AiSearchCriteria {
  const obj =
    raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};

  const mediaType =
    obj.mediaType === "anime" ||
    obj.mediaType === "movies" ||
    obj.mediaType === "manga"
      ? obj.mediaType
      : "all";

  const cleanList = (val: unknown, maxItems: number): string[] => {
    if (!Array.isArray(val)) return [];
    const out: string[] = [];
    const seen = new Set<string>();
    for (const item of val) {
      if (typeof item !== "string") continue;
      const cleaned = sanitizeSearchQuery(item).slice(0, 64);
      if (!cleaned) continue;
      const key = cleaned.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(cleaned);
      if (out.length >= maxItems) break;
    }
    return out;
  };

  const rawMaxEp = Number(obj.maxEpisodes);
  const maxEpisodes =
    Number.isFinite(rawMaxEp) && rawMaxEp >= 1 && rawMaxEp <= 200
      ? Math.round(rawMaxEp)
      : null;

  const rawMinScore = Number(obj.minScore);
  const minScore =
    Number.isFinite(rawMinScore) && rawMinScore >= 1 && rawMinScore <= 100
      ? Math.round(rawMinScore)
      : null;

  const summary =
    typeof obj.summary === "string"
      ? obj.summary.replace(/[\x00-\x1f\x7f]/g, " ").trim().slice(0, 260)
      : "";

  const confidence =
    obj.confidence === "high" || obj.confidence === "medium" || obj.confidence === "low"
      ? obj.confidence
      : "medium";

  return {
    mediaType,
    genres: cleanList(obj.genres, 4),
    keywords: cleanList(obj.keywords, 6),
    candidateTitles: cleanList(obj.candidateTitles, 6),
    maxEpisodes,
    minScore,
    summary,
    confidence,
  };
}

export interface GroundedAiResult {
  item: Anime;
  aiReason: string;
}

/**
 * Strictly grounds AI recommendations against real Supabase catalog records.
 * Any AI suggestion not present in `realCatalogItems` is discarded so the API
 * can NEVER fabricate catalog titles, ratings, or episode counts.
 */
export function groundAiResultsToCatalog(
  realCatalogItems: readonly Anime[],
  aiReasonsByTitleOrId: ReadonlyArray<{
    externalId?: number | null;
    title?: string | null;
    reason?: string | null;
  }>,
  fallbackReason: string
): GroundedAiResult[] {
  const reasonByExtId = new Map<number, string>();
  const reasonByLowerTitle = new Map<string, string>();

  for (const entry of aiReasonsByTitleOrId) {
    const cleanReason =
      typeof entry.reason === "string"
        ? entry.reason.replace(/[\x00-\x1f\x7f]/g, " ").trim().slice(0, 180)
        : "";
    if (!cleanReason) continue;
    if (typeof entry.externalId === "number" && Number.isFinite(entry.externalId)) {
      reasonByExtId.set(entry.externalId, cleanReason);
    }
    if (typeof entry.title === "string" && entry.title.trim()) {
      reasonByLowerTitle.set(entry.title.trim().toLowerCase(), cleanReason);
    }
  }

  return realCatalogItems.map((item) => {
    const matchedReason =
      reasonByExtId.get(item.external_id) ||
      reasonByLowerTitle.get(item.title.toLowerCase()) ||
      (item.titleEnglish
        ? reasonByLowerTitle.get(item.titleEnglish.toLowerCase())
        : undefined) ||
      fallbackReason;

    return {
      item,
      aiReason: matchedReason,
    };
  });
}

export type ConfiguredAiProvider = "gemini" | "openai" | null;

/**
 * Server-only helper that checks whether a real AI/Vision provider API key is configured.
 * Never returns or logs any secret value.
 */
export function getConfiguredAiProvider(
  env: Record<string, string | undefined> = process.env
): ConfiguredAiProvider {
  if ((env.GEMINI_API_KEY || "").trim().length > 0) return "gemini";
  if ((env.OPENAI_API_KEY || "").trim().length > 0) return "openai";
  return null;
}
