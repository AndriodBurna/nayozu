/**
 * Reusable, zero-dependency multilingual subtitle normalization, safe VTT/SRT/ASS parsing,
 * preference resolution, styling, and security sanitization utilities for Nayozu.
 *
 * Security invariants:
 * - Never trusts external subtitle URLs without strict URL validation (same-origin
 *   `/api/anime-sdk/proxy?...` or strict public `https:` without credentials).
 * - Never renders subtitle text as HTML; strips all HTML/script/WebVTT/ASS tags and
 *   returns strictly plain text suitable for React text nodes.
 * - Rejects HTML/JS payloads and enforces a strict 2 MB subtitle payload size cap.
 * - Never fabricates subtitle tracks when a provider exposes none.
 */

export type SubtitleFormat = "vtt" | "srt" | "ass" | "hls" | "native" | "unknown";
export type SubtitleSourceKind = "external" | "hls" | "native";
export type SubtitleFontSize = "small" | "medium" | "large" | "xlarge";
export type SubtitleBackgroundOpacity = "none" | "medium" | "high" | "solid";

export interface NormalizedSubtitleTrack {
  id: string;
  languageCode: string;
  displayLanguage: string;
  label: string;
  src: string | null;
  format: SubtitleFormat;
  sourceKind: SubtitleSourceKind;
  isDefault: boolean;
  isForced: boolean;
  hlsTrackIndex?: number;
  nativeTrackIndex?: number;
}

export interface SubtitleCue {
  id: string;
  startSeconds: number;
  endSeconds: number;
  text: string;
}

export interface SubtitlePreferences {
  enabled: boolean;
  preferredLanguage: string | null;
  fontSize: SubtitleFontSize;
  backgroundOpacity: SubtitleBackgroundOpacity;
  updatedAt?: string;
}

export interface RawExternalSubtitleInput {
  url?: string | null;
  file?: string | null;
  label?: string | null;
  language?: string | null;
  srclang?: string | null;
  lang?: string | null;
  format?: string | null;
  default?: boolean | null;
  forced?: boolean | null;
}

export interface RawHlsSubtitleTrackInput {
  id?: number;
  name?: string | null;
  lang?: string | null;
  default?: boolean | null;
  forced?: boolean | null;
  autoselect?: boolean | null;
  url?: string | null;
}

export interface RawNativeTextTrackInput {
  kind?: string | null;
  label?: string | null;
  language?: string | null;
  id?: string | null;
}

export const SUBTITLE_PREFS_STORAGE_KEY = "nayozu_subtitle_preferences_v1";
export const MAX_SUBTITLE_TEXT_BYTES = 2 * 1024 * 1024; // 2 MB cap
export const MAX_SUBTITLE_CUES = 10_000;

export const VALID_SUBTITLE_FONT_SIZES: readonly SubtitleFontSize[] = [
  "small",
  "medium",
  "large",
  "xlarge",
];

export const VALID_SUBTITLE_BG_OPACITIES: readonly SubtitleBackgroundOpacity[] = [
  "none",
  "medium",
  "high",
  "solid",
];

export const DEFAULT_SUBTITLE_PREFERENCES: SubtitlePreferences = {
  enabled: true,
  preferredLanguage: null,
  fontSize: "medium",
  backgroundOpacity: "high",
};

// ============================================================================
// Language Normalization
// ============================================================================

const LANGUAGE_ALIASES: Record<string, { code: string; name: string }> = {
  // English
  en: { code: "en", name: "English" },
  eng: { code: "en", name: "English" },
  english: { code: "en", name: "English" },
  "en-us": { code: "en-us", name: "English (US)" },
  "en-gb": { code: "en-gb", name: "English (UK)" },
  // Japanese
  ja: { code: "ja", name: "Japanese" },
  jp: { code: "ja", name: "Japanese" },
  jpn: { code: "ja", name: "Japanese" },
  japanese: { code: "ja", name: "Japanese" },
  日本語: { code: "ja", name: "Japanese" },
  // Spanish
  es: { code: "es", name: "Spanish" },
  spa: { code: "es", name: "Spanish" },
  spanish: { code: "es", name: "Spanish" },
  espanol: { code: "es", name: "Spanish" },
  español: { code: "es", name: "Spanish" },
  "es-419": { code: "es-419", name: "Spanish (Latin America)" },
  "es-la": { code: "es-419", name: "Spanish (Latin America)" },
  "es-mx": { code: "es-419", name: "Spanish (Latin America)" },
  "es-es": { code: "es-es", name: "Spanish (Spain)" },
  castellano: { code: "es-es", name: "Spanish (Spain)" },
  // Portuguese
  pt: { code: "pt", name: "Portuguese" },
  por: { code: "pt", name: "Portuguese" },
  portuguese: { code: "pt", name: "Portuguese" },
  portugues: { code: "pt", name: "Portuguese" },
  português: { code: "pt", name: "Portuguese" },
  "pt-br": { code: "pt-br", name: "Portuguese (Brazil)" },
  "pt-pt": { code: "pt-pt", name: "Portuguese (Portugal)" },
  // French
  fr: { code: "fr", name: "French" },
  fra: { code: "fr", name: "French" },
  fre: { code: "fr", name: "French" },
  french: { code: "fr", name: "French" },
  francais: { code: "fr", name: "French" },
  français: { code: "fr", name: "French" },
  // German
  de: { code: "de", name: "German" },
  deu: { code: "de", name: "German" },
  ger: { code: "de", name: "German" },
  german: { code: "de", name: "German" },
  deutsch: { code: "de", name: "German" },
  // Arabic
  ar: { code: "ar", name: "Arabic" },
  ara: { code: "ar", name: "Arabic" },
  arabic: { code: "ar", name: "Arabic" },
  العربية: { code: "ar", name: "Arabic" },
  // Italian
  it: { code: "it", name: "Italian" },
  ita: { code: "it", name: "Italian" },
  italian: { code: "it", name: "Italian" },
  italiano: { code: "it", name: "Italian" },
  // Russian
  ru: { code: "ru", name: "Russian" },
  rus: { code: "ru", name: "Russian" },
  russian: { code: "ru", name: "Russian" },
  русский: { code: "ru", name: "Russian" },
  // Korean
  ko: { code: "ko", name: "Korean" },
  kor: { code: "ko", name: "Korean" },
  korean: { code: "ko", name: "Korean" },
  한국어: { code: "ko", name: "Korean" },
  // Chinese
  zh: { code: "zh", name: "Chinese" },
  zho: { code: "zh", name: "Chinese" },
  chi: { code: "zh", name: "Chinese" },
  chinese: { code: "zh", name: "Chinese" },
  "zh-cn": { code: "zh-hans", name: "Chinese (Simplified)" },
  "zh-hans": { code: "zh-hans", name: "Chinese (Simplified)" },
  "zh-tw": { code: "zh-hant", name: "Chinese (Traditional)" },
  "zh-hant": { code: "zh-hant", name: "Chinese (Traditional)" },
  // Turkish
  tr: { code: "tr", name: "Turkish" },
  tur: { code: "tr", name: "Turkish" },
  turkish: { code: "tr", name: "Turkish" },
  türkçe: { code: "tr", name: "Turkish" },
  // Indonesian & Malay
  id: { code: "id", name: "Indonesian" },
  ind: { code: "id", name: "Indonesian" },
  indonesian: { code: "id", name: "Indonesian" },
  ms: { code: "ms", name: "Malay" },
  msa: { code: "ms", name: "Malay" },
  may: { code: "ms", name: "Malay" },
  malay: { code: "ms", name: "Malay" },
  // Vietnamese, Thai, Hindi, Polish, Dutch, Ukrainian, Polish, Hebrew, Swedish
  vi: { code: "vi", name: "Vietnamese" },
  vie: { code: "vi", name: "Vietnamese" },
  vietnamese: { code: "vi", name: "Vietnamese" },
  th: { code: "th", name: "Thai" },
  tha: { code: "th", name: "Thai" },
  thai: { code: "th", name: "Thai" },
  hi: { code: "hi", name: "Hindi" },
  hin: { code: "hi", name: "Hindi" },
  hindi: { code: "hi", name: "Hindi" },
  pl: { code: "pl", name: "Polish" },
  pol: { code: "pl", name: "Polish" },
  polish: { code: "pl", name: "Polish" },
  polski: { code: "pl", name: "Polish" },
  nl: { code: "nl", name: "Dutch" },
  nld: { code: "nl", name: "Dutch" },
  dut: { code: "nl", name: "Dutch" },
  dutch: { code: "nl", name: "Dutch" },
  nederlands: { code: "nl", name: "Dutch" },
  uk: { code: "uk", name: "Ukrainian" },
  ukr: { code: "uk", name: "Ukrainian" },
  ukrainian: { code: "uk", name: "Ukrainian" },
  he: { code: "he", name: "Hebrew" },
  heb: { code: "he", name: "Hebrew" },
  hebrew: { code: "he", name: "Hebrew" },
  sv: { code: "sv", name: "Swedish" },
  swe: { code: "sv", name: "Swedish" },
  swedish: { code: "sv", name: "Swedish" },
  ro: { code: "ro", name: "Romanian" },
  ron: { code: "ro", name: "Romanian" },
  romanian: { code: "ro", name: "Romanian" },
  cs: { code: "cs", name: "Czech" },
  ces: { code: "cs", name: "Czech" },
  czech: { code: "cs", name: "Czech" },
};

const LABEL_LANGUAGE_PATTERNS: Array<{ pattern: RegExp; code: string; name: string }> = [
  { pattern: /\b(spanish|español|espanol)\b.*\b(lat|latin|am[eé]rica|mx|419)\b/i, code: "es-419", name: "Spanish (Latin America)" },
  { pattern: /\b(spanish|español|espanol)\b.*\b(spain|españa|castellano|es)\b/i, code: "es-es", name: "Spanish (Spain)" },
  { pattern: /\b(portuguese|português|portugues)\b.*\b(bra[sz]il|br)\b/i, code: "pt-br", name: "Portuguese (Brazil)" },
  { pattern: /\b(chinese|中文)\b.*\b(trad|hant|tw|hk)\b/i, code: "zh-hant", name: "Chinese (Traditional)" },
  { pattern: /\b(chinese|中文)\b.*\b(simp|hans|cn)\b/i, code: "zh-hans", name: "Chinese (Simplified)" },
  { pattern: /\benglish\b/i, code: "en", name: "English" },
  { pattern: /\bjapanese\b|日本語/i, code: "ja", name: "Japanese" },
  { pattern: /\b(spanish|español|espanol)\b/i, code: "es", name: "Spanish" },
  { pattern: /\b(portuguese|português|portugues)\b/i, code: "pt", name: "Portuguese" },
  { pattern: /\b(french|français|francais)\b/i, code: "fr", name: "French" },
  { pattern: /\b(german|deutsch)\b/i, code: "de", name: "German" },
  { pattern: /\barabic\b|العربية/i, code: "ar", name: "Arabic" },
  { pattern: /\b(italian|italiano)\b/i, code: "it", name: "Italian" },
  { pattern: /\b(russian|русский)\b/i, code: "ru", name: "Russian" },
  { pattern: /\b(korean|한국어)\b/i, code: "ko", name: "Korean" },
  { pattern: /\b(turkish|türkçe)\b/i, code: "tr", name: "Turkish" },
  { pattern: /\b(indonesian|bahasa indonesia)\b/i, code: "id", name: "Indonesian" },
  { pattern: /\b(vietnamese|tiếng việt)\b/i, code: "vi", name: "Vietnamese" },
  { pattern: /\bthai\b/i, code: "th", name: "Thai" },
  { pattern: /\bhindi\b/i, code: "hi", name: "Hindi" },
  { pattern: /\b(polish|polski)\b/i, code: "pl", name: "Polish" },
  { pattern: /\b(dutch|nederlands)\b/i, code: "nl", name: "Dutch" },
];

export function normalizeSubtitleLanguage(
  rawLang?: string | null,
  rawLabel?: string | null
): { code: string; displayLanguage: string } {
  const cleanRawLang = String(rawLang ?? "").trim();
  const cleanRawLabel = String(rawLabel ?? "").trim();

  // Check if the label carries a specific regional variant (e.g. "Spanish (Latin America)"
  // or "Portuguese (Brazil)") even when the language attribute is generic ("spa", "es", "pt").
  let labelMatch: { code: string; displayLanguage: string } | null = null;
  if (cleanRawLabel) {
    const cleanedLabelKey = cleanRawLabel.toLowerCase().replace(/_/g, "-");
    if (LANGUAGE_ALIASES[cleanedLabelKey]) {
      labelMatch = {
        code: LANGUAGE_ALIASES[cleanedLabelKey].code,
        displayLanguage: LANGUAGE_ALIASES[cleanedLabelKey].name,
      };
    } else {
      for (const rule of LABEL_LANGUAGE_PATTERNS) {
        if (rule.pattern.test(cleanRawLabel)) {
          labelMatch = { code: rule.code, displayLanguage: rule.name };
          break;
        }
      }
    }
  }

  let langMatch: { code: string; displayLanguage: string } | null = null;
  if (cleanRawLang) {
    const cleanedLangKey = cleanRawLang.toLowerCase().replace(/_/g, "-");
    if (LANGUAGE_ALIASES[cleanedLangKey]) {
      langMatch = {
        code: LANGUAGE_ALIASES[cleanedLangKey].code,
        displayLanguage: LANGUAGE_ALIASES[cleanedLangKey].name,
      };
    } else {
      for (const rule of LABEL_LANGUAGE_PATTERNS) {
        if (rule.pattern.test(cleanRawLang)) {
          langMatch = { code: rule.code, displayLanguage: rule.name };
          break;
        }
      }
    }
  }

  // Prefer regional label match if it refines a generic base language (e.g. "spa" + "Spanish (Latin America)" -> "es-419")
  if (
    langMatch &&
    labelMatch &&
    labelMatch.code.includes("-") &&
    !langMatch.code.includes("-") &&
    getBaseLanguageCode(labelMatch.code) === getBaseLanguageCode(langMatch.code)
  ) {
    return labelMatch;
  }

  if (langMatch) return langMatch;
  if (labelMatch) return labelMatch;

  // Fallback: accept clean BCP-47 tag (e.g. "fi", "da", "el", "zh-hk")
  const primaryRaw = cleanRawLang.toLowerCase().replace(/_/g, "-");
  if (/^[a-z]{2,3}(?:-[a-z0-9]{2,4})?$/.test(primaryRaw)) {
    const base = primaryRaw.split("-")[0];
    if (LANGUAGE_ALIASES[base]) {
      return {
        code: primaryRaw,
        displayLanguage: LANGUAGE_ALIASES[base].name,
      };
    }
    return {
      code: primaryRaw,
      displayLanguage: cleanRawLabel || primaryRaw.toUpperCase(),
    };
  }

  return {
    code: "und",
    displayLanguage: cleanRawLabel || "Unknown Language",
  };
}

export function getBaseLanguageCode(code: string | null | undefined): string {
  if (!code) return "";
  return code.trim().toLowerCase().replace(/_/g, "-").split("-")[0] || "";
}

// ============================================================================
// URL & Format Security Validation
// ============================================================================

function isBlockedPrivateHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  if (!host || !host.includes(".")) return true;
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host.endsWith(".home.arpa")
  ) {
    return true;
  }
  if (
    /^(127\.|10\.|0\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(host) ||
    host === "::1" ||
    host.startsWith("fc") ||
    host.startsWith("fd") ||
    host.startsWith("fe80")
  ) {
    return true;
  }
  return false;
}

/**
 * Validates that a client-facing subtitle URL is safe to fetch or attach.
 * Permits ONLY:
 * - Same-origin signed proxy URLs (`/api/anime-sdk/proxy?...` with `url=` and `sig=`)
 * - Strict public `https://` URLs with no embedded credentials, control chars, or private hosts.
 * Rejects `javascript:`, `data:`, `blob:`, `http:`, `file:`, and internal hosts.
 */
export function isSafeSubtitleUrl(rawUrl: string | null | undefined): boolean {
  if (!rawUrl || typeof rawUrl !== "string") return false;
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 4096 || /[\x00-\x1f\x7f\s\\]/.test(trimmed)) {
    return false;
  }

  if (trimmed.startsWith("/api/anime-sdk/proxy?")) {
    try {
      const parsed = new URL(trimmed, "https://nayozu.invalid");
      if (parsed.pathname !== "/api/anime-sdk/proxy") return false;
      const target = parsed.searchParams.get("url");
      const sig = parsed.searchParams.get("sig");
      return Boolean(target && sig);
    } catch {
      return false;
    }
  }

  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:") return false;
    if (parsed.username || parsed.password) return false;
    if (parsed.port && parsed.port !== "443") return false;
    if (isBlockedPrivateHost(parsed.hostname)) return false;
    return true;
  } catch {
    return false;
  }
}

const UNSUPPORTED_SUBTITLE_FORMATS = new Set([
  "sup",
  "pgs",
  "idx",
  "sub",
  "vobsub",
  "dvb",
]);

const UNSUPPORTED_SUBTITLE_EXT_RE =
  /\.(sup|pgs|idx|sub|jpg|jpeg|png|webp|gif|html|htm|js|mjs|css|mp4|m3u8|ts)$/i;

function unwrapSubtitleTargetPath(rawUrl?: string | null): string {
  let targetPath = String(rawUrl ?? "").trim().toLowerCase();
  if (targetPath.startsWith("/api/anime-sdk/proxy?")) {
    try {
      const parsed = new URL(targetPath, "https://nayozu.invalid");
      const inner = parsed.searchParams.get("url");
      if (inner) targetPath = inner.toLowerCase();
    } catch {
      // Ignore parse error
    }
  }
  return targetPath.split("?")[0].split("#")[0];
}

export function detectSubtitleFormat(
  rawUrl?: string | null,
  rawFormat?: string | null
): SubtitleFormat {
  const cleanPath = unwrapSubtitleTargetPath(rawUrl);
  if (UNSUPPORTED_SUBTITLE_EXT_RE.test(cleanPath)) {
    return "unknown";
  }

  const fmt = String(rawFormat ?? "").trim().toLowerCase();
  if (UNSUPPORTED_SUBTITLE_FORMATS.has(fmt)) return "unknown";
  if (fmt === "vtt" || fmt === "webvtt") return "vtt";
  if (fmt === "srt" || fmt === "subrip") return "srt";
  if (fmt === "ass" || fmt === "ssa") return "ass";
  if (fmt === "hls") return "hls";
  if (fmt === "native") return "native";

  if (cleanPath.endsWith(".vtt") || cleanPath.includes("/captions")) return "vtt";
  if (cleanPath.endsWith(".srt")) return "srt";
  if (cleanPath.endsWith(".ass") || cleanPath.endsWith(".ssa")) return "ass";

  return "unknown";
}

function sanitizeTrackLabel(raw: string | null | undefined, fallback: string): string {
  const stripped = String(raw ?? "")
    .replace(/<[^>]*>/g, "")
    .replace(/[\x00-\x1f\x7f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 64);
  return stripped || fallback;
}

// ============================================================================
// Track Normalization & Merging
// ============================================================================

export function normalizeExternalSubtitleTracks(
  rawSubs: RawExternalSubtitleInput[] | null | undefined
): NormalizedSubtitleTrack[] {
  if (!Array.isArray(rawSubs) || rawSubs.length === 0) return [];

  const seenUrls = new Set<string>();
  const tracks: NormalizedSubtitleTrack[] = [];

  for (const sub of rawSubs) {
    if (!sub || typeof sub !== "object") continue;
    const rawUrl = (sub.url || sub.file || "").trim();
    if (!rawUrl || seenUrls.has(rawUrl) || !isSafeSubtitleUrl(rawUrl)) {
      continue;
    }

    // Explicitly skip unsupported binary/image/active formats (e.g. .sup Blu-ray PGS, .idx, .html, .js)
    const rawFmt = String(sub.format ?? "").trim().toLowerCase();
    const cleanTargetPath = unwrapSubtitleTargetPath(rawUrl);
    if (
      UNSUPPORTED_SUBTITLE_FORMATS.has(rawFmt) ||
      UNSUPPORTED_SUBTITLE_EXT_RE.test(cleanTargetPath)
    ) {
      continue;
    }

    const detected = detectSubtitleFormat(rawUrl, rawFmt);

    seenUrls.add(rawUrl);

    const { code, displayLanguage } = normalizeSubtitleLanguage(
      sub.language || sub.srclang || sub.lang,
      sub.label
    );
    const rawPreferredLabel =
      sub.label && sub.label.trim().toLowerCase() !== "subtitle"
        ? sub.label
        : sub.language || sub.lang || sub.srclang || displayLanguage;
    const cleanLabel = sanitizeTrackLabel(rawPreferredLabel, displayLanguage);
    const isForced =
      Boolean(sub.forced) || /\b(forced|signs?\s*[/&]\s*songs?)\b/i.test(cleanLabel);

    const format: SubtitleFormat =
      detected === "srt" ? "srt" : detected === "ass" ? "ass" : "vtt";

    tracks.push({
      id: `ext:${code}:${tracks.length}`,
      languageCode: code,
      displayLanguage,
      label: cleanLabel,
      src: rawUrl,
      format,
      sourceKind: "external",
      isDefault: Boolean(sub.default),
      isForced,
    });
  }

  return tracks;
}

export function normalizeHlsSubtitleTracks(
  rawHlsTracks: RawHlsSubtitleTrackInput[] | null | undefined
): NormalizedSubtitleTrack[] {
  if (!Array.isArray(rawHlsTracks) || rawHlsTracks.length === 0) return [];

  const tracks: NormalizedSubtitleTrack[] = [];
  for (let i = 0; i < rawHlsTracks.length; i++) {
    const raw = rawHlsTracks[i];
    if (!raw || typeof raw !== "object") continue;

    const { code, displayLanguage } = normalizeSubtitleLanguage(raw.lang, raw.name);
    const cleanLabel = sanitizeTrackLabel(raw.name, displayLanguage);
    const isForced =
      Boolean(raw.forced) || /\b(forced|signs?\s*[/&]\s*songs?)\b/i.test(cleanLabel);

    tracks.push({
      id: `hls:${code}:${i}`,
      languageCode: code,
      displayLanguage,
      label: cleanLabel,
      src: null,
      format: "hls",
      sourceKind: "hls",
      isDefault: Boolean(raw.default),
      isForced,
      hlsTrackIndex: i,
    });
  }

  return tracks;
}

export function normalizeNativeTextTracks(
  rawTracks: RawNativeTextTrackInput[] | null | undefined
): NormalizedSubtitleTrack[] {
  if (!Array.isArray(rawTracks) || rawTracks.length === 0) return [];

  const tracks: NormalizedSubtitleTrack[] = [];
  for (let i = 0; i < rawTracks.length; i++) {
    const raw = rawTracks[i];
    if (!raw) continue;
    const kind = String(raw.kind ?? "").toLowerCase();
    if (kind && kind !== "subtitles" && kind !== "captions") continue;

    const { code, displayLanguage } = normalizeSubtitleLanguage(
      raw.language,
      raw.label
    );
    const cleanLabel = sanitizeTrackLabel(raw.label, displayLanguage);
    const isForced = /\b(forced|signs?\s*[/&]\s*songs?)\b/i.test(cleanLabel);

    tracks.push({
      id: `native:${code}:${i}`,
      languageCode: code,
      displayLanguage,
      label: cleanLabel,
      src: null,
      format: "native",
      sourceKind: "native",
      isDefault: false,
      isForced,
      nativeTrackIndex: i,
    });
  }

  return tracks;
}

/**
 * Merges external, HLS, and native tracks while avoiding duplicates across
 * identical sourceKind + languageCode + label pairs.
 */
export function mergeSubtitleTracks(
  externalTracks: NormalizedSubtitleTrack[],
  hlsTracks: NormalizedSubtitleTrack[] = [],
  nativeTracks: NormalizedSubtitleTrack[] = []
): NormalizedSubtitleTrack[] {
  const merged: NormalizedSubtitleTrack[] = [];
  const seen = new Set<string>();

  for (const track of [...externalTracks, ...hlsTracks, ...nativeTracks]) {
    const dedupeKey =
      track.sourceKind === "external" && track.src
        ? `src:${track.src}`
        : `${track.sourceKind}:${track.languageCode}:${track.label.toLowerCase()}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    merged.push(track);
  }

  return merged;
}

// ============================================================================
// Safe Subtitle Text Sanitization & VTT/SRT Parsing
// ============================================================================

const DANGEROUS_DOCUMENT_RE =
  /^\s*(?:<!doctype\s+html|<html\b|<head\b|<body\b|<script\b|<svg\b|<\?xml\b)/i;

/**
 * Strips all HTML, script, style, WebVTT tags, and ASS formatting overrides
 * from subtitle cue text so it can ONLY be rendered as inert plain text.
 */
export function sanitizeSubtitleCueText(raw: string): string {
  if (!raw || typeof raw !== "string") return "";

  let text = raw
    // Remove script/style element bodies completely before stripping tags
    .replace(/<script\b[\s\S]*?<\/script>/gi, "")
    .replace(/<style\b[\s\S]*?<\/style>/gi, "")
    // Remove WebVTT timestamp tags (<00:01:02.000>) & all HTML/XML/VTT markup tags
    .replace(/<[^>]*>/g, "")
    // Remove unclosed angle-bracket tag fragments (e.g. "<img src=x onerror=alert(1)")
    .replace(/<[a-z!/][^>\n]*/gi, "")
    // Remove ASS/SSA override blocks like {\an8} or {\i1}
    .replace(/\{\\[^}]*\}/g, "")
    // Normalize line endings & strip control chars except newline
    .replace(/\r\n?/g, "\n")
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "");

  // Decode safe basic text entities (rendered strictly as React text, never HTML)
  text = text
    .replace(/&nbsp;/gi, " ")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&amp;/gi, "&");

  // Trim per-line whitespace and collapse excessive blank lines
  return text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .join("\n")
    .trim();
}

/**
 * Parses a WebVTT or SRT timestamp (`HH:MM:SS.mmm`, `HH:MM:SS,mmm`, or `MM:SS.mmm`)
 * into seconds. Returns `null` if malformed.
 */
export function parseSubtitleTimestamp(raw: string): number | null {
  const cleaned = raw.trim().replace(",", ".");
  const match = cleaned.match(/^(?:(\d{1,3}):)?(\d{1,2}):(\d{1,2})(?:\.(\d{1,3}))?$/);
  if (!match) return null;

  const hours = match[1] ? Number.parseInt(match[1], 10) : 0;
  const minutes = Number.parseInt(match[2], 10);
  const seconds = Number.parseInt(match[3], 10);
  const msStr = (match[4] || "0").padEnd(3, "0");
  const ms = Number.parseInt(msStr, 10);

  if (
    !Number.isFinite(hours) ||
    !Number.isFinite(minutes) ||
    !Number.isFinite(seconds) ||
    !Number.isFinite(ms) ||
    minutes >= 60 ||
    seconds >= 60
  ) {
    return null;
  }

  return hours * 3600 + minutes * 60 + seconds + ms / 1000;
}

const TIMESTAMP_LINE_RE =
  /^((?:\d{1,3}:)?\d{1,2}:\d{1,2}(?:[.,]\d{1,3})?)\s*-->\s*((?:\d{1,3}:)?\d{1,2}:\d{1,2}(?:[.,]\d{1,3})?)(?:\s+.*)?$/;

/**
 * Parses an ASS/SSA timestamp (`H:MM:SS.cc` or `HH:MM:SS.mmm`) into seconds.
 */
export function parseAssTimestamp(raw: string): number | null {
  const cleaned = raw.trim().replace(",", ".");
  const match = cleaned.match(/^(\d{1,3}):(\d{1,2}):(\d{1,2})(?:\.(\d{1,3}))?$/);
  if (!match) return null;

  const hours = Number.parseInt(match[1], 10);
  const minutes = Number.parseInt(match[2], 10);
  const seconds = Number.parseInt(match[3], 10);
  const fracRaw = match[4] || "0";
  // ASS uses centiseconds (.cc = 10ms units); 3 digits are milliseconds; 1 digit is tenths
  const ms =
    fracRaw.length === 1
      ? Number.parseInt(fracRaw, 10) * 100
      : fracRaw.length === 2
        ? Number.parseInt(fracRaw, 10) * 10
        : Number.parseInt(fracRaw.slice(0, 3), 10);

  if (
    !Number.isFinite(hours) ||
    !Number.isFinite(minutes) ||
    !Number.isFinite(seconds) ||
    !Number.isFinite(ms) ||
    minutes >= 60 ||
    seconds >= 60
  ) {
    return null;
  }

  return hours * 3600 + minutes * 60 + seconds + ms / 1000;
}

/**
 * Safely parses Advanced SubStation Alpha (.ass / .ssa) dialogue lines into sanitized
 * plain-text cues. Strips drawing commands (`{\p1}...`), override tags (`{...}`),
 * comments, and any HTML/script markup.
 */
export function parseAssSubtitleContent(rawContent: string): SubtitleCue[] {
  if (!rawContent || typeof rawContent !== "string") return [];
  if (rawContent.length > MAX_SUBTITLE_TEXT_BYTES) return [];

  const stripped = rawContent.replace(/^\uFEFF/, "");
  if (DANGEROUS_DOCUMENT_RE.test(stripped)) {
    return [];
  }

  const lines = stripped.replace(/\r\n?/g, "\n").split("\n");
  let inEvents = false;
  let startIdx = 1;
  let endIdx = 2;
  let textIdx = 9;
  const cues: SubtitleCue[] = [];
  const seenCues = new Set<string>();

  for (const rawLine of lines) {
    if (cues.length >= MAX_SUBTITLE_CUES) break;
    const line = rawLine.trim();
    if (!line || line.startsWith(";")) continue;

    if (line.startsWith("[") && line.endsWith("]")) {
      inEvents = line.toLowerCase() === "[events]";
      continue;
    }

    if (inEvents && /^format\s*:/i.test(line)) {
      const fields = line
        .slice(line.indexOf(":") + 1)
        .split(",")
        .map((f) => f.trim().toLowerCase());
      const sIdx = fields.indexOf("start");
      const eIdx = fields.indexOf("end");
      const tIdx = fields.indexOf("text");
      if (sIdx >= 0 && eIdx >= 0 && tIdx >= 0) {
        startIdx = sIdx;
        endIdx = eIdx;
        textIdx = tIdx;
      }
      continue;
    }

    if (!/^dialogue\s*:/i.test(line)) continue;

    const payload = line.slice(line.indexOf(":") + 1).trimStart();
    // Split only up to textIdx commas so commas inside the dialogue text remain intact
    const fields: string[] = [];
    let cursor = 0;
    for (let i = 0; i < textIdx; i++) {
      const comma = payload.indexOf(",", cursor);
      if (comma === -1) break;
      fields.push(payload.slice(cursor, comma).trim());
      cursor = comma + 1;
    }
    if (fields.length < Math.max(startIdx, endIdx) + 1) continue;
    const rawTextField = payload.slice(cursor);

    const startSeconds = parseAssTimestamp(fields[startIdx]);
    const endSeconds = parseAssTimestamp(fields[endIdx]);
    if (
      startSeconds === null ||
      endSeconds === null ||
      endSeconds <= startSeconds
    ) {
      continue;
    }

    // Skip ASS vector drawing commands (e.g. `{\p1}m 0 0 l 100 100{\p0}`)
    if (/\{[^}]*\\p[1-9]\d*[^}]*\}/i.test(rawTextField)) {
      continue;
    }

    // Replace ASS line-break & hard-space escapes, remove all `{...}` override blocks, then sanitize
    const preprocessed = rawTextField
      .replace(/\{[^}]*\}/g, "")
      .replace(/\\N|\\n/g, "\n")
      .replace(/\\h/g, " ");

    const safeText = sanitizeSubtitleCueText(preprocessed);
    if (!safeText) continue;

    const dedupeKey = `${startSeconds.toFixed(2)}|${endSeconds.toFixed(2)}|${safeText}`;
    if (seenCues.has(dedupeKey)) continue;
    seenCues.add(dedupeKey);

    cues.push({
      id: `cue-${cues.length}`,
      startSeconds,
      endSeconds,
      text: safeText,
    });
  }

  cues.sort((a, b) => a.startSeconds - b.startSeconds);
  return cues;
}

/**
 * Parses WebVTT (.vtt), SubRip (.srt), or ASS/SSA (.ass/.ssa) text safely into
 * sanitized plain-text cues. Rejects HTML/JS payloads and caps parsed bytes and cue count.
 */
export function parseSubtitleContent(rawContent: string): SubtitleCue[] {
  if (!rawContent || typeof rawContent !== "string") return [];
  if (rawContent.length > MAX_SUBTITLE_TEXT_BYTES) return [];

  // Strip UTF-8 BOM
  const stripped = rawContent.replace(/^\uFEFF/, "");
  if (DANGEROUS_DOCUMENT_RE.test(stripped)) {
    return [];
  }

  // Detect ASS/SSA documents (contain [Events] or Dialogue: lines without VTT/SRT `-->` arrows)
  if (
    /(?:^|\r?\n)\s*(?:\[Events\]|\[Script Info\]|Dialogue\s*:)/i.test(stripped) &&
    !/-->/.test(stripped.slice(0, 4096))
  ) {
    return parseAssSubtitleContent(stripped);
  }

  const normalized = stripped.replace(/\r\n?/g, "\n");
  const blocks = normalized.split(/\n{2,}/);
  const cues: SubtitleCue[] = [];

  for (const block of blocks) {
    if (cues.length >= MAX_SUBTITLE_CUES) break;

    const lines = block
      .split("\n")
      .map((l) => l.trimEnd());
    if (lines.length === 0) continue;

    const firstLine = lines[0].trim();
    if (
      !firstLine ||
      firstLine.startsWith("WEBVTT") ||
      firstLine.startsWith("NOTE") ||
      firstLine.startsWith("STYLE") ||
      firstLine.startsWith("REGION")
    ) {
      continue;
    }

    let timingLineIdx = -1;
    let timingMatch: RegExpMatchArray | null = null;

    for (let i = 0; i < Math.min(lines.length, 3); i++) {
      const m = lines[i].trim().match(TIMESTAMP_LINE_RE);
      if (m) {
        timingLineIdx = i;
        timingMatch = m;
        break;
      }
    }

    if (timingLineIdx === -1 || !timingMatch) continue;

    const startSeconds = parseSubtitleTimestamp(timingMatch[1]);
    const endSeconds = parseSubtitleTimestamp(timingMatch[2]);
    if (
      startSeconds === null ||
      endSeconds === null ||
      endSeconds <= startSeconds
    ) {
      continue;
    }

    const rawText = lines.slice(timingLineIdx + 1).join("\n");
    const safeText = sanitizeSubtitleCueText(rawText);
    if (!safeText) continue;

    cues.push({
      id: `cue-${cues.length}`,
      startSeconds,
      endSeconds,
      text: safeText,
    });
  }

  cues.sort((a, b) => a.startSeconds - b.startSeconds);
  return cues;
}

function formatVttTimestamp(totalSeconds: number): string {
  const safe = Math.max(0, totalSeconds);
  const hours = Math.floor(safe / 3600);
  const minutes = Math.floor((safe % 3600) / 60);
  const seconds = Math.floor(safe % 60);
  const ms = Math.round((safe - Math.floor(safe)) * 1000);
  return `${String(hours).padStart(2, "0")}:${String(minutes).padStart(
    2,
    "0"
  )}:${String(seconds).padStart(2, "0")}.${String(ms).padStart(3, "0")}`;
}

/**
 * Safely converts an SRT (or VTT) payload into a sanitized WebVTT string.
 */
export function convertSrtToWebVtt(rawSrt: string): string {
  const cues = parseSubtitleContent(rawSrt);
  if (cues.length === 0) return "WEBVTT\n\n";
  const body = cues
    .map(
      (c, idx) =>
        `${idx + 1}\n${formatVttTimestamp(c.startSeconds)} --> ${formatVttTimestamp(
          c.endSeconds
        )}\n${c.text}`
    )
    .join("\n\n");
  return `WEBVTT\n\n${body}\n`;
}

/**
 * Returns all cues active at `currentTimeSeconds`.
 */
export function getActiveCuesAtTime(
  cues: SubtitleCue[],
  currentTimeSeconds: number
): SubtitleCue[] {
  if (!Array.isArray(cues) || cues.length === 0) return [];
  if (!Number.isFinite(currentTimeSeconds) || currentTimeSeconds < 0) return [];
  return cues.filter(
    (c) => currentTimeSeconds >= c.startSeconds && currentTimeSeconds < c.endSeconds
  );
}

// ============================================================================
// Preferences Sanitization, Resolution & Styling
// ============================================================================

export function sanitizeSubtitlePreferences(raw: unknown): SubtitlePreferences {
  const obj =
    raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};

  const enabled =
    typeof obj.enabled === "boolean"
      ? obj.enabled
      : DEFAULT_SUBTITLE_PREFERENCES.enabled;

  let preferredLanguage: string | null = null;
  if (typeof obj.preferredLanguage === "string" && obj.preferredLanguage.trim()) {
    const normalized = normalizeSubtitleLanguage(obj.preferredLanguage);
    if (normalized.code !== "und") {
      preferredLanguage = normalized.code;
    }
  }

  const fontSize = VALID_SUBTITLE_FONT_SIZES.includes(
    obj.fontSize as SubtitleFontSize
  )
    ? (obj.fontSize as SubtitleFontSize)
    : DEFAULT_SUBTITLE_PREFERENCES.fontSize;

  const backgroundOpacity = VALID_SUBTITLE_BG_OPACITIES.includes(
    obj.backgroundOpacity as SubtitleBackgroundOpacity
  )
    ? (obj.backgroundOpacity as SubtitleBackgroundOpacity)
    : DEFAULT_SUBTITLE_PREFERENCES.backgroundOpacity;

  const rawUpdatedAt =
    typeof obj.updatedAt === "string" && Number.isFinite(Date.parse(obj.updatedAt))
      ? obj.updatedAt
      : undefined;

  return {
    enabled,
    preferredLanguage,
    fontSize,
    backgroundOpacity,
    ...(rawUpdatedAt ? { updatedAt: rawUpdatedAt } : {}),
  };
}

function resolveSubtitlePrefsStorageKey(scopeKey?: string | null): string {
  const clean = (scopeKey ?? "").trim();
  return clean
    ? `${SUBTITLE_PREFS_STORAGE_KEY}:${clean}`
    : `${SUBTITLE_PREFS_STORAGE_KEY}:guest`;
}

export function loadLocalSubtitlePreferences(
  scopeKey?: string | null
): SubtitlePreferences | null {
  if (typeof window === "undefined") return null;
  try {
    const scopedKey = resolveSubtitlePrefsStorageKey(scopeKey);
    const raw = window.localStorage.getItem(scopedKey);
    if (raw) {
      return sanitizeSubtitlePreferences(JSON.parse(raw));
    }
    // Only fall back to legacy unscoped key for guest sessions so a guest's
    // local storage never overwrites a signed-in user's account preferences.
    const isGuest = !scopeKey || scopeKey === "guest";
    if (isGuest) {
      const legacy = window.localStorage.getItem(SUBTITLE_PREFS_STORAGE_KEY);
      if (legacy) {
        return sanitizeSubtitlePreferences(JSON.parse(legacy));
      }
    }
    return null;
  } catch {
    return null;
  }
}

export function saveLocalSubtitlePreferences(
  prefs: SubtitlePreferences,
  scopeKey?: string | null
): void {
  if (typeof window === "undefined") return;
  try {
    const scopedKey = resolveSubtitlePrefsStorageKey(scopeKey);
    window.localStorage.setItem(
      scopedKey,
      JSON.stringify(sanitizeSubtitlePreferences(prefs))
    );
  } catch {
    // Ignore storage quota/privacy mode errors
  }
}

/**
 * Reconciles server-persisted and scoped local subtitle preferences without
 * letting stale server props overwrite newer local selections or letting
 * guest storage overwrite a signed-in account's preferences.
 */
export function mergeSubtitlePreferences(
  serverPrefs: SubtitlePreferences | null | undefined,
  localPrefs: SubtitlePreferences | null | undefined
): SubtitlePreferences {
  if (serverPrefs && !localPrefs) {
    return sanitizeSubtitlePreferences(serverPrefs);
  }
  if (localPrefs && !serverPrefs) {
    return sanitizeSubtitlePreferences(localPrefs);
  }
  if (serverPrefs && localPrefs) {
    const serverMs = serverPrefs.updatedAt ? Date.parse(serverPrefs.updatedAt) : 0;
    const localMs = localPrefs.updatedAt ? Date.parse(localPrefs.updatedAt) : 0;
    if (Number.isFinite(localMs) && localMs > (Number.isFinite(serverMs) ? serverMs : 0)) {
      return sanitizeSubtitlePreferences(localPrefs);
    }
    return sanitizeSubtitlePreferences(serverPrefs);
  }
  return DEFAULT_SUBTITLE_PREFERENCES;
}

/**
 * Resolves which subtitle track (if any) should be selected for a source:
 * 1. If the user explicitly disabled subtitles (`enabled === false`) -> `null` (Off).
 * 2. If no tracks are available -> `null`.
 * 3. If `preferredLanguage` matches an available track (exact code, else base language,
 *    preferring non-forced full tracks over forced signs/songs tracks) -> that track.
 * 4. Otherwise, if a track is marked `isDefault === true` -> that track.
 * 5. Otherwise -> `null` (start with subtitles off).
 */
export function resolveInitialSubtitleTrackId(
  tracks: NormalizedSubtitleTrack[],
  preferences: SubtitlePreferences
): string | null {
  if (!preferences.enabled) return null;
  if (!Array.isArray(tracks) || tracks.length === 0) return null;

  if (preferences.preferredLanguage) {
    const prefExact = preferences.preferredLanguage.toLowerCase();
    const prefBase = getBaseLanguageCode(prefExact);

    const exactMatches = tracks.filter(
      (t) => t.languageCode.toLowerCase() === prefExact
    );
    if (exactMatches.length > 0) {
      const nonForced = exactMatches.find((t) => !t.isForced);
      return (nonForced ?? exactMatches[0]).id;
    }

    if (prefBase) {
      const baseMatches = tracks.filter(
        (t) => getBaseLanguageCode(t.languageCode) === prefBase
      );
      if (baseMatches.length > 0) {
        const nonForced = baseMatches.find((t) => !t.isForced);
        return (nonForced ?? baseMatches[0]).id;
      }
    }
  }

  const defaultTrack = tracks.find((t) => t.isDefault);
  if (defaultTrack) return defaultTrack.id;

  return null;
}

export function getSubtitleOverlayStyleClasses(
  prefs: Pick<SubtitlePreferences, "fontSize" | "backgroundOpacity">
): { textClass: string; boxClass: string } {
  const textClassBySize: Record<SubtitleFontSize, string> = {
    small: "text-xs sm:text-sm leading-snug",
    medium: "text-sm sm:text-base md:text-lg leading-snug",
    large: "text-base sm:text-lg md:text-xl leading-snug",
    xlarge: "text-lg sm:text-xl md:text-2xl leading-snug",
  };

  const boxClassByBg: Record<SubtitleBackgroundOpacity, string> = {
    none: "bg-transparent [text-shadow:_0_2px_6px_rgb(0_0_0_/_95%),_0_0_2px_rgb(0_0_0_/_100%)]",
    medium: "bg-black/50 backdrop-blur-[2px]",
    high: "bg-black/75 backdrop-blur-sm",
    solid: "bg-black/95",
  };

  return {
    textClass: textClassBySize[prefs.fontSize] ?? textClassBySize.medium,
    boxClass: boxClassByBg[prefs.backgroundOpacity] ?? boxClassByBg.high,
  };
}

/**
 * Safely applies optional YouTube embed caption hint parameters (`cc_load_policy`, `cc_lang_pref`)
 * ONLY to verified YouTube embed URLs. Never modifies non-YouTube URLs.
 * Note: YouTube iframes still manage actual caption rendering inside the cross-origin iframe.
 */
export function applyYouTubeCaptionHints(
  rawEmbedUrl: string,
  prefs: SubtitlePreferences
): string {
  if (!rawEmbedUrl) return rawEmbedUrl;
  try {
    const parsed = new URL(rawEmbedUrl);
    const host = parsed.hostname.toLowerCase();
    const isYouTube =
      host === "www.youtube.com" ||
      host === "youtube.com" ||
      host === "www.youtube-nocookie.com";
    if (!isYouTube || parsed.protocol !== "https:") return rawEmbedUrl;

    if (prefs.enabled && prefs.preferredLanguage) {
      const langTag = getBaseLanguageCode(prefs.preferredLanguage);
      if (/^[a-z]{2,3}$/.test(langTag)) {
        parsed.searchParams.set("cc_load_policy", "1");
        parsed.searchParams.set("cc_lang_pref", langTag);
      }
    } else {
      parsed.searchParams.delete("cc_load_policy");
      parsed.searchParams.delete("cc_lang_pref");
    }
    return parsed.toString();
  } catch {
    return rawEmbedUrl;
  }
}

export interface RawHlsAudioTrackInput {
  id?: number;
  name?: string | null;
  lang?: string | null;
  default?: boolean | null;
}

/**
 * Selects the best HLS `#EXT-X-MEDIA:TYPE=AUDIO` track index for `"sub"` (Japanese/native)
 * or `"dub"` (English) on multi-audio HLS streams (e.g. FlixCloud / Krussdomi).
 * Returns `-1` when no tracks exist or no confident language match is found.
 */
export function selectHlsAudioTrackIndex(
  audioTracks: RawHlsAudioTrackInput[] | null | undefined,
  preferredAudio: "sub" | "dub"
): number {
  if (!Array.isArray(audioTracks) || audioTracks.length === 0) return -1;

  const isDubTrack = (t: RawHlsAudioTrackInput): boolean => {
    const lang = String(t?.lang ?? "").trim().toLowerCase().replace(/_/g, "-");
    const name = String(t?.name ?? "").trim().toLowerCase();
    return (
      lang === "en" ||
      lang === "eng" ||
      lang.startsWith("en-") ||
      /\b(english|dub|dubbed)\b/i.test(name)
    );
  };

  const isSubTrack = (t: RawHlsAudioTrackInput): boolean => {
    const lang = String(t?.lang ?? "").trim().toLowerCase().replace(/_/g, "-");
    const name = String(t?.name ?? "").trim().toLowerCase();
    return (
      lang === "ja" ||
      lang === "jpn" ||
      lang === "jp" ||
      lang.startsWith("ja-") ||
      /\b(japanese|native|original|sub|jpn)\b/i.test(name)
    );
  };

  const matcher = preferredAudio === "dub" ? isDubTrack : isSubTrack;
  return audioTracks.findIndex((t) => Boolean(t && matcher(t)));
}
