/**
 * Nayozu — Persistent Video Quality & Audio Enhancement Preferences
 *
 * Reuses the exact same user-scoped localStorage + account `user_metadata.preferences`
 * architecture used by Nayozu's subtitle and manga reader preferences (zero DB tables).
 */

import {
  AUDIO_BOOST_DEFAULT_PERCENT,
  clampAudioBoostPercent,
} from "@/lib/player/audioEnhancer";
import {
  STANDARD_QUALITY_HEIGHTS,
  type PreferredQuality,
} from "@/lib/player/videoQuality";

export interface PlaybackPreferences {
  preferredQuality: PreferredQuality;
  audioBoostPercent: number;
  autoLoudness: boolean;
  updatedAt?: string;
}

export const PLAYBACK_PREFS_STORAGE_KEY = "nayozu_playback_preferences_v1";

export const DEFAULT_PLAYBACK_PREFERENCES: PlaybackPreferences = {
  preferredQuality: "auto",
  audioBoostPercent: AUDIO_BOOST_DEFAULT_PERCENT, // 100% (normal, boost disabled)
  autoLoudness: false,
};

const VALID_PREFERRED_HEIGHTS = new Set<number>(STANDARD_QUALITY_HEIGHTS);

function sanitizePreferredQuality(raw: unknown): PreferredQuality {
  if (raw === "auto" || raw === null || raw === undefined) return "auto";
  if (typeof raw === "number" && Number.isFinite(raw)) {
    const rounded = Math.round(raw);
    if (VALID_PREFERRED_HEIGHTS.has(rounded)) return rounded;
    if (rounded >= 144 && rounded <= 4320) return rounded;
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim().toLowerCase();
    if (trimmed === "auto") return "auto";
    const match = trimmed.match(/^(\d{3,4})p?$/);
    if (match) {
      const parsed = Number.parseInt(match[1], 10);
      if (parsed >= 144 && parsed <= 4320) return parsed;
    }
  }
  return "auto";
}

/**
 * Strictly sanitizes untrusted or partial playback preference payloads.
 * Defaults to Auto quality, 100% audio boost (disabled), and Auto Loudness Off.
 */
export function sanitizePlaybackPreferences(raw: unknown): PlaybackPreferences {
  const obj =
    raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};

  const preferredQuality = sanitizePreferredQuality(obj.preferredQuality);
  const audioBoostPercent = clampAudioBoostPercent(obj.audioBoostPercent);
  const autoLoudness =
    typeof obj.autoLoudness === "boolean"
      ? obj.autoLoudness
      : DEFAULT_PLAYBACK_PREFERENCES.autoLoudness;

  const rawUpdatedAt =
    typeof obj.updatedAt === "string" && Number.isFinite(Date.parse(obj.updatedAt))
      ? obj.updatedAt
      : undefined;

  return {
    preferredQuality,
    audioBoostPercent,
    autoLoudness,
    ...(rawUpdatedAt ? { updatedAt: rawUpdatedAt } : {}),
  };
}

function resolvePlaybackPrefsStorageKey(scopeKey?: string | null): string {
  const clean = (scopeKey ?? "").trim();
  return clean
    ? `${PLAYBACK_PREFS_STORAGE_KEY}:${clean}`
    : `${PLAYBACK_PREFS_STORAGE_KEY}:guest`;
}

export function loadLocalPlaybackPreferences(
  scopeKey?: string | null,
  storage?: Pick<Storage, "getItem"> | null
): PlaybackPreferences | null {
  const targetStorage =
    storage !== undefined
      ? storage
      : typeof window !== "undefined"
        ? window.localStorage
        : null;
  if (!targetStorage) return null;

  try {
    const scopedKey = resolvePlaybackPrefsStorageKey(scopeKey);
    const raw = targetStorage.getItem(scopedKey);
    if (raw) {
      return sanitizePlaybackPreferences(JSON.parse(raw));
    }
    return null;
  } catch {
    return null;
  }
}

export function saveLocalPlaybackPreferences(
  prefs: PlaybackPreferences,
  scopeKey?: string | null,
  storage?: Pick<Storage, "setItem"> | null
): void {
  const targetStorage =
    storage !== undefined
      ? storage
      : typeof window !== "undefined"
        ? window.localStorage
        : null;
  if (!targetStorage) return;

  try {
    const scopedKey = resolvePlaybackPrefsStorageKey(scopeKey);
    targetStorage.setItem(
      scopedKey,
      JSON.stringify(sanitizePlaybackPreferences(prefs))
    );
  } catch {
    // Ignore storage quota / private browsing errors
  }
}

/**
 * Reconciles server-persisted and user-scoped local playback preferences without letting
 * stale server props overwrite newer local selections or guest storage bleed into accounts.
 */
export function mergePlaybackPreferences(
  serverPrefs: PlaybackPreferences | null | undefined,
  localPrefs: PlaybackPreferences | null | undefined
): PlaybackPreferences {
  if (serverPrefs && !localPrefs) {
    return sanitizePlaybackPreferences(serverPrefs);
  }
  if (localPrefs && !serverPrefs) {
    return sanitizePlaybackPreferences(localPrefs);
  }
  if (serverPrefs && localPrefs) {
    const serverMs = serverPrefs.updatedAt ? Date.parse(serverPrefs.updatedAt) : 0;
    const localMs = localPrefs.updatedAt ? Date.parse(localPrefs.updatedAt) : 0;
    if (
      Number.isFinite(localMs) &&
      localMs > (Number.isFinite(serverMs) ? serverMs : 0)
    ) {
      return sanitizePlaybackPreferences(localPrefs);
    }
    return sanitizePlaybackPreferences(serverPrefs);
  }
  return DEFAULT_PLAYBACK_PREFERENCES;
}
