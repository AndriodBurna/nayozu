/**
 * Nayozu — Video Resolution / Quality Detection & Selection Utilities
 *
 * Pure, deterministic helpers for:
 * - Extracting real quality variants from HLS.js master manifests (`hls.levels`)
 * - Handling duplicate heights with differing bitrates and missing resolution metadata
 * - Detecting verified multi-source Direct MP4 variants without inventing fake options
 * - Honoring native HLS and single-file MP4 technical limitations honestly
 * - Switching HLS.js quality levels seamlessly (`hls.nextLevel`) without losing position
 * - Resolving user quality preferences safely without selecting unavailable levels
 */

import { isSafeClientMediaUrl } from "@/lib/providers/mediaUrlSecurity";
import type { SdkStreamItem } from "@/lib/services/animeSdkTypes";

export type QualityPlaybackMode =
  | "hlsjs"
  | "native-hls"
  | "direct-mp4"
  | "direct-mp4-multi"
  | "official"
  | "unknown";

export const STANDARD_QUALITY_HEIGHTS = [
  360, 480, 720, 1080, 1440, 2160,
] as const;

export type StandardQualityHeight = (typeof STANDARD_QUALITY_HEIGHTS)[number];

/**
 * Persisted quality preference:
 * - `"auto"` uses HLS.js adaptive bitrate selection (default)
 * - A positive integer height (e.g. 360, 480, 720, 1080, 1440, 2160) prefers that resolution when available
 */
export type PreferredQuality = "auto" | number;

export interface HlsRawLevelInput {
  height?: number | null;
  width?: number | null;
  bitrate?: number | null;
  maxBitrate?: number | null;
  averageBitrate?: number | null;
  name?: string | null;
  frameRate?: number | null;
  videoCodec?: string | null;
  attrs?: Record<string, string | undefined> | null;
}

export interface VideoQualityOption {
  /** Stable unique identifier for React keys and selection state */
  id: string;
  /** Human-readable display label (e.g. "1080p Full HD", "720p HD", "4.2 Mbps") */
  label: string;
  /** Compact badge label (e.g. "1080p", "720p", "4K", "4.2 Mbps") */
  shortLabel: string;
  /** True pixel height when known, otherwise null */
  height: number | null;
  /** True pixel width when known, otherwise null */
  width: number | null;
  /** Bitrate in bits per second when known, otherwise null */
  bitrate: number | null;
  /** Formatted bitrate string (e.g. "4.5 Mbps", "850 kbps") when known */
  bitrateLabel: string | null;
  /** Frame rate when exposed by manifest */
  frameRate: number | null;
  /** Whether this option represents an HLS.js variant or a separate MP4 stream */
  sourceKind: "hls" | "mp4";
  /** Real level index in `hls.levels` when `sourceKind === "hls"` */
  hlsLevelIndex?: number;
  /** Stream index in `sdkStream.streams` when `sourceKind === "mp4"` */
  mp4StreamIndex?: number;
  /** Verified safe source URL when `sourceKind === "mp4"` */
  mp4SourceUrl?: string;
}

export interface HlsLevelControllerLike {
  levels?: HlsRawLevelInput[];
  currentLevel: number;
  nextLevel: number;
  loadLevel?: number;
  autoLevelEnabled?: boolean;
}

export interface QualitySelectionResult {
  applied: boolean;
  mode: "auto" | "manual";
  appliedLevelIndex: number; // -1 for Auto, >= 0 for manual HLS level
  selectedOptionId: string | null; // null for Auto
  reason?: string;
}

/**
 * Formats a pixel height into Nayozu's canonical user-facing quality labels.
 */
export function formatQualityHeightLabel(height: number): {
  label: string;
  shortLabel: string;
} {
  if (!Number.isFinite(height) || height <= 0) {
    return { label: "Unknown", shortLabel: "Auto" };
  }
  const h = Math.round(height);
  if (h >= 2160) return { label: `${h}p 4K`, shortLabel: h === 2160 ? "4K" : `${h}p` };
  if (h === 1440) return { label: "1440p", shortLabel: "1440p" };
  if (h === 1080) return { label: "1080p Full HD", shortLabel: "1080p" };
  if (h === 720) return { label: "720p HD", shortLabel: "720p" };
  if (h === 480) return { label: "480p", shortLabel: "480p" };
  if (h === 360) return { label: "360p", shortLabel: "360p" };
  return { label: `${h}p`, shortLabel: `${h}p` };
}

/**
 * Formats a bitrate in bits/sec into a concise readable string (e.g. "4.5 Mbps" or "850 kbps").
 */
export function formatBitrateLabel(bitrate: number | null | undefined): string | null {
  if (typeof bitrate !== "number" || !Number.isFinite(bitrate) || bitrate <= 0) {
    return null;
  }
  if (bitrate >= 1_000_000) {
    const mbps = bitrate / 1_000_000;
    return `${mbps >= 10 ? mbps.toFixed(0) : mbps.toFixed(1)} Mbps`;
  }
  if (bitrate >= 1_000) {
    return `${Math.round(bitrate / 1_000)} kbps`;
  }
  return `${Math.round(bitrate)} bps`;
}

/**
 * Attempts to extract a positive resolution height/width from an HLS level or string label.
 */
export function parseResolutionFromLabel(raw: string | null | undefined): {
  height: number | null;
  width: number | null;
} {
  if (!raw || typeof raw !== "string") return { height: null, width: null };
  const text = raw.trim();
  if (!text) return { height: null, width: null };

  // Match WxH (e.g. "1920x1080")
  const dimMatch = text.match(/(\d{3,4})\s*[xX×]\s*(\d{3,4})/);
  if (dimMatch) {
    const w = Number.parseInt(dimMatch[1], 10);
    const h = Number.parseInt(dimMatch[2], 10);
    if (w > 0 && h > 0 && h <= 8640) {
      return { width: w, height: h };
    }
  }

  // Match explicit height tag (e.g. "1080p", "720p HD", "2160p")
  const pMatch = text.match(/\b(\d{3,4})p\b/i);
  if (pMatch) {
    const h = Number.parseInt(pMatch[1], 10);
    if (h >= 144 && h <= 8640) {
      return { width: null, height: h };
    }
  }

  // Match explicit "4K" / "UHD"
  if (/\b(4k|uhd)\b/i.test(text)) {
    return { width: 3840, height: 2160 };
  }

  return { height: null, width: null };
}

/**
 * Maps slightly cropped widescreen heights (e.g. 1920x1072 or 1280x718) to canonical
 * display heights only when the width confirms the exact standard tier.
 */
function resolveCanonicalHeight(
  rawHeight: number | null,
  rawWidth: number | null
): number | null {
  if (rawHeight && rawHeight > 0) {
    // Preserve exact standard heights or non-standard heights honestly;
    // normalize only tiny encoder mod-16 padding differences (e.g. 1072/1088 -> 1080).
    for (const std of STANDARD_QUALITY_HEIGHTS) {
      if (Math.abs(rawHeight - std) <= 12) {
        return std;
      }
    }
    return Math.round(rawHeight);
  }

  // If height is missing but width is explicitly present from RESOLUTION attribute
  if (rawWidth && rawWidth > 0) {
    if (rawWidth >= 3800) return 2160;
    if (rawWidth >= 2500) return 1440;
    if (rawWidth >= 1900) return 1080;
    if (rawWidth >= 1260) return 720;
    if (rawWidth >= 840) return 480;
    if (rawWidth >= 620) return 360;
  }

  return null;
}

function extractLevelBitrate(level: HlsRawLevelInput): number | null {
  const candidates = [
    level.bitrate,
    level.maxBitrate,
    level.averageBitrate,
    level.attrs?.BANDWIDTH ? Number.parseInt(level.attrs.BANDWIDTH, 10) : null,
    level.attrs?.["AVERAGE-BANDWIDTH"]
      ? Number.parseInt(level.attrs["AVERAGE-BANDWIDTH"], 10)
      : null,
  ];
  for (const val of candidates) {
    if (typeof val === "number" && Number.isFinite(val) && val > 0) {
      return Math.round(val);
    }
  }
  return null;
}

/**
 * Extracts real, selectable quality options from an HLS.js `levels` array.
 *
 * - Never invents resolutions that are not present in the manifest.
 * - Handles duplicate heights with different bitrates cleanly (disambiguating by bitrate
 *   when bitrates meaningfully differ, or deduplicating identical variants).
 * - Handles manifests where RESOLUTION/height metadata is missing by falling back to
 *   honest bitrate-based or variant-index labels.
 * - Sorts highest quality first (height desc, bitrate desc).
 */
export function extractHlsQualityOptions(
  levels: HlsRawLevelInput[] | null | undefined
): VideoQualityOption[] {
  if (!Array.isArray(levels) || levels.length === 0) {
    return [];
  }

  interface ParsedEntry {
    levelIndex: number;
    height: number | null;
    width: number | null;
    bitrate: number | null;
    frameRate: number | null;
    rawName: string | null;
  }

  const parsed: ParsedEntry[] = levels.map((lvl, index) => {
    let height =
      typeof lvl?.height === "number" && Number.isFinite(lvl.height) && lvl.height > 0
        ? Math.round(lvl.height)
        : null;
    let width =
      typeof lvl?.width === "number" && Number.isFinite(lvl.width) && lvl.width > 0
        ? Math.round(lvl.width)
        : null;

    if (!height && lvl?.attrs?.RESOLUTION) {
      const fromAttr = parseResolutionFromLabel(lvl.attrs.RESOLUTION);
      height = fromAttr.height;
      width = width ?? fromAttr.width;
    }

    if (!height && lvl?.name) {
      const fromName = parseResolutionFromLabel(lvl.name);
      height = fromName.height;
      width = width ?? fromName.width;
    }

    const canonicalHeight = resolveCanonicalHeight(height, width);
    const bitrate = extractLevelBitrate(lvl ?? {});
    const frameRate =
      typeof lvl?.frameRate === "number" &&
      Number.isFinite(lvl.frameRate) &&
      lvl.frameRate > 0
        ? Math.round(lvl.frameRate)
        : null;

    return {
      levelIndex: index,
      height: canonicalHeight,
      width,
      bitrate,
      frameRate,
      rawName: lvl?.name?.trim() || null,
    };
  });

  // Sort highest resolution first, then highest bitrate first
  parsed.sort((a, b) => {
    const ha = a.height ?? -1;
    const hb = b.height ?? -1;
    if (hb !== ha) return hb - ha;
    const ba = a.bitrate ?? -1;
    const bb = b.bitrate ?? -1;
    if (bb !== ba) return bb - ba;
    return a.levelIndex - b.levelIndex;
  });

  // Deduplicate near-identical duplicate entries (same height and same/near-identical bitrate)
  const kept: ParsedEntry[] = [];
  for (const entry of parsed) {
    const duplicate = kept.find((existing) => {
      if (existing.height !== entry.height) return false;
      // If both have missing height, keep distinct bitrates or distinct entries
      if (existing.height === null) {
        if (existing.bitrate === null && entry.bitrate === null) return false;
        if (existing.bitrate && entry.bitrate) {
          return Math.abs(existing.bitrate - entry.bitrate) < 50_000;
        }
        return false;
      }
      // Same known height: collapse if both have no bitrate or bitrate differs by < 15% and < 150kbps
      if (existing.bitrate === null && entry.bitrate === null) return true;
      if (existing.bitrate !== null && entry.bitrate !== null) {
        const diff = Math.abs(existing.bitrate - entry.bitrate);
        const rel = diff / Math.max(existing.bitrate, entry.bitrate, 1);
        return diff < 150_000 && rel < 0.15;
      }
      return false;
    });

    if (!duplicate) {
      kept.push(entry);
    }
  }

  // Count occurrences per known height to know whether bitrate disambiguation is needed
  const heightCounts = new Map<number, number>();
  for (const entry of kept) {
    if (entry.height !== null) {
      heightCounts.set(entry.height, (heightCounts.get(entry.height) ?? 0) + 1);
    }
  }

  return kept.map((entry, idx) => {
    const bitrateLabel = formatBitrateLabel(entry.bitrate);

    if (entry.height !== null) {
      const base = formatQualityHeightLabel(entry.height);
      const hasDupHeight = (heightCounts.get(entry.height) ?? 0) > 1;
      const label =
        hasDupHeight && bitrateLabel
          ? `${base.label} · ${bitrateLabel}`
          : hasDupHeight
            ? `${base.label} · Stream ${entry.levelIndex + 1}`
            : base.label;

      return {
        id: hasDupHeight
          ? `hls-${entry.height}-lvl-${entry.levelIndex}`
          : `hls-${entry.height}`,
        label,
        shortLabel: base.shortLabel,
        height: entry.height,
        width: entry.width,
        bitrate: entry.bitrate,
        bitrateLabel,
        frameRate: entry.frameRate,
        sourceKind: "hls",
        hlsLevelIndex: entry.levelIndex,
      };
    }

    // Missing resolution metadata — display honest bitrate or stream label, never fake "1080p"
    const label = bitrateLabel
      ? `Stream ${idx + 1} (${bitrateLabel})`
      : entry.rawName
        ? entry.rawName
        : `Stream ${idx + 1}`;
    const shortLabel = bitrateLabel || `Stream ${idx + 1}`;

    return {
      id: `hls-lvl-${entry.levelIndex}`,
      label,
      shortLabel,
      height: null,
      width: entry.width,
      bitrate: entry.bitrate,
      bitrateLabel,
      frameRate: entry.frameRate,
      sourceKind: "hls",
      hlsLevelIndex: entry.levelIndex,
    };
  });
}

/**
 * Extracts verified selectable quality options when a provider exposes multiple distinct
 * direct MP4 stream files.
 *
 * Returns an empty array if there is only 0 or 1 valid direct MP4 file so the UI never
 * invents fake resolutions.
 */
export function extractDirectMp4QualityOptions(
  streams: SdkStreamItem[] | null | undefined
): VideoQualityOption[] {
  if (!Array.isArray(streams) || streams.length < 2) {
    return [];
  }

  const seenUrls = new Set<string>();
  const mp4Candidates: Array<{
    streamIndex: number;
    sourceUrl: string;
    height: number | null;
    width: number | null;
    rawQuality: string;
  }> = [];

  for (let i = 0; i < streams.length; i++) {
    const s = streams[i];
    if (!s || s.isHLS !== false || !s.sourceUrl) continue;
    if (!isSafeClientMediaUrl(s.sourceUrl)) continue;
    if (seenUrls.has(s.sourceUrl)) continue;
    seenUrls.add(s.sourceUrl);

    const rawQuality = String(s.quality || "").trim();
    const parsed = parseResolutionFromLabel(rawQuality);
    mp4Candidates.push({
      streamIndex: i,
      sourceUrl: s.sourceUrl,
      height: resolveCanonicalHeight(parsed.height, parsed.width),
      width: parsed.width,
      rawQuality,
    });
  }

  // Only expose a multi-MP4 quality selector when 2+ genuinely distinct MP4 URLs exist
  if (mp4Candidates.length < 2) {
    return [];
  }

  // Sort highest known height first
  mp4Candidates.sort((a, b) => (b.height ?? -1) - (a.height ?? -1));

  return mp4Candidates.map((item, idx) => {
    if (item.height !== null) {
      const base = formatQualityHeightLabel(item.height);
      return {
        id: `mp4-${item.height}-${item.streamIndex}`,
        label: base.label,
        shortLabel: base.shortLabel,
        height: item.height,
        width: item.width,
        bitrate: null,
        bitrateLabel: null,
        frameRate: null,
        sourceKind: "mp4",
        mp4StreamIndex: item.streamIndex,
        mp4SourceUrl: item.sourceUrl,
      };
    }

    const fallbackLabel =
      item.rawQuality && item.rawQuality.toLowerCase() !== "auto"
        ? item.rawQuality
        : `MP4 Source ${idx + 1}`;
    return {
      id: `mp4-src-${item.streamIndex}`,
      label: fallbackLabel,
      shortLabel: fallbackLabel,
      height: null,
      width: item.width,
      bitrate: null,
      bitrateLabel: null,
      frameRate: null,
      sourceKind: "mp4",
      mp4StreamIndex: item.streamIndex,
      mp4SourceUrl: item.sourceUrl,
    };
  });
}

/**
 * Resolves a persisted user quality preference against the real available options
 * for the active playback source.
 *
 * - Returns `null` when preference is `"auto"`.
 * - Returns the matching option (highest bitrate first) when the exact preferred height exists.
 * - Returns `null` (never fabricates or forces an unavailable resolution) when the preferred
 *   height is absent from the active source.
 */
export function resolvePreferredQualityOption(
  options: VideoQualityOption[],
  preferredQuality: PreferredQuality
): {
  matchedOption: VideoQualityOption | null;
  preferredUnavailable: boolean;
} {
  if (preferredQuality === "auto") {
    return { matchedOption: null, preferredUnavailable: false };
  }
  if (!Array.isArray(options) || options.length === 0) {
    return { matchedOption: null, preferredUnavailable: true };
  }

  const targetHeight = Math.round(preferredQuality);
  // Options are already sorted highest bitrate first for a given height
  const exact = options.find((opt) => opt.height === targetHeight) ?? null;
  if (exact) {
    return { matchedOption: exact, preferredUnavailable: false };
  }

  return { matchedOption: null, preferredUnavailable: true };
}

/**
 * Applies either Auto ABR (`"auto"`) or a validated manual quality option to an HLS.js instance.
 *
 * Uses `hls.nextLevel` so switching happens seamlessly without restarting playback or losing
 * the current playback position. Validates that the requested level genuinely exists before
 * applying it.
 */
export function applyHlsQualitySelection(
  hls: HlsLevelControllerLike | null | undefined,
  selection: "auto" | VideoQualityOption,
  availableOptions: VideoQualityOption[]
): QualitySelectionResult {
  if (!hls) {
    return {
      applied: false,
      mode: "auto",
      appliedLevelIndex: -1,
      selectedOptionId: null,
      reason: "HLS player instance is not active.",
    };
  }

  if (selection === "auto") {
    hls.nextLevel = -1;
    if (typeof hls.loadLevel === "number" && hls.currentLevel !== -1) {
      // Setting nextLevel = -1 in HLS.js restores ABR cleanly without flushing current buffer
      hls.loadLevel = -1;
    }
    return {
      applied: true,
      mode: "auto",
      appliedLevelIndex: -1,
      selectedOptionId: null,
    };
  }

  if (
    selection.sourceKind !== "hls" ||
    typeof selection.hlsLevelIndex !== "number" ||
    !Number.isInteger(selection.hlsLevelIndex) ||
    selection.hlsLevelIndex < 0
  ) {
    return {
      applied: false,
      mode: "auto",
      appliedLevelIndex: -1,
      selectedOptionId: null,
      reason: "Selected quality option is not a valid HLS level.",
    };
  }

  const existsInOptions = availableOptions.some(
    (opt) =>
      opt.id === selection.id && opt.hlsLevelIndex === selection.hlsLevelIndex
  );
  const totalLevels = Array.isArray(hls.levels) ? hls.levels.length : 0;
  if (!existsInOptions || selection.hlsLevelIndex >= totalLevels) {
    return {
      applied: false,
      mode: "auto",
      appliedLevelIndex: -1,
      selectedOptionId: null,
      reason: "Requested quality level is not available for this stream.",
    };
  }

  // Seamless switch: sets manual level (disabling ABR) without restarting or losing position
  hls.nextLevel = selection.hlsLevelIndex;

  return {
    applied: true,
    mode: "manual",
    appliedLevelIndex: selection.hlsLevelIndex,
    selectedOptionId: selection.id,
  };
}

/**
 * Finds the quality option corresponding to a currently active HLS level index.
 */
export function findQualityOptionByHlsLevelIndex(
  options: VideoQualityOption[],
  levelIndex: number
): VideoQualityOption | null {
  if (!Number.isInteger(levelIndex) || levelIndex < 0) return null;
  return options.find((opt) => opt.hlsLevelIndex === levelIndex) ?? null;
}

/**
 * Returns an honest, user-facing explanation when manual quality selection is not supported
 * for the current playback mode.
 */
export function getQualityLimitationMessage(
  mode: QualityPlaybackMode,
  optionCount: number,
  detectedVideoHeight: number | null
): string | null {
  const heightHint =
    detectedVideoHeight && detectedVideoHeight > 0
      ? ` (${formatQualityHeightLabel(detectedVideoHeight).shortLabel})`
      : "";

  switch (mode) {
    case "official":
      return "Official embeds manage video quality inside the embedded player.";
    case "native-hls":
      return `Your browser's native HLS player manages quality automatically${heightHint}. Manual resolution switching is not supported in native HLS mode.`;
    case "direct-mp4":
      return `Single-file MP4 stream${heightHint}. This source provides one fixed video quality.`;
    case "hlsjs":
      if (optionCount <= 1) {
        return `This HLS stream exposes a single quality variant${heightHint}.`;
      }
      return null;
    case "direct-mp4-multi":
      return null;
    default:
      return "Quality options will appear once the video manifest loads.";
  }
}
