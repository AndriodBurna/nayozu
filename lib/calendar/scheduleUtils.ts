import { buildAnimeWatchUrl } from "@/lib/services/animeDetailEnrichment";

export type CalendarPlaybackSource = "official" | "resolver" | "none";

export interface CalendarScheduleItem {
  id: string;
  airingAt: number; // UNIX timestamp in seconds (UTC)
  episode: number;
  episodeTitle?: string | null;
  totalEpisodes: number | null;
  animeExternalId: number;
  slug: string;
  title: string;
  titleRomaji: string;
  coverImage: string | null;
  format: string | null;
  averageScore: number | null;
  genres: string[];
  inCatalog: boolean;
  /** Server-derived playback capability — never trusted from client input. */
  playbackSource: CalendarPlaybackSource;
}

export interface CalendarDayInfo {
  iso: string;
  weekdayShort: string;
  weekdayLong: string;
  dayNumber: string;
  monthShort: string;
  monthDay: string;
  fullLabel: string;
}

export const CALENDAR_MAX_OFFSET_DAYS = 365;

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** Validates a YYYY-MM-DD calendar date string (including real calendar bounds like Feb 30). */
export function isValidIsoDate(iso: string | null | undefined): iso is string {
  if (!iso || typeof iso !== "string" || !ISO_DATE_RE.test(iso)) return false;
  const [y, m, d] = iso.split("-").map(Number);
  if (m < 1 || m > 12 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, m - 1, d, 12, 0, 0));
  return (
    dt.getUTCFullYear() === y &&
    dt.getUTCMonth() === m - 1 &&
    dt.getUTCDate() === d
  );
}

/** Validates a UNIX timestamp in seconds (must be finite and positive, year 2000–2100). */
export function isValidAiringTimestamp(ts: unknown): ts is number {
  return (
    typeof ts === "number" &&
    Number.isFinite(ts) &&
    ts >= 946_684_800 &&
    ts <= 4_102_444_800
  );
}

/**
 * Formats a Date into YYYY-MM-DD in the specified IANA timezone.
 * Avoids off-by-one-day UTC bugs by extracting timezone-localized date parts.
 */
export function toDateKeyInTz(date: Date, timeZone: string): string {
  if (!(date instanceof Date) || Number.isNaN(date.getTime())) {
    return new Date().toISOString().slice(0, 10);
  }
  try {
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).formatToParts(date);
    const y = parts.find((p) => p.type === "year")?.value;
    const m = parts.find((p) => p.type === "month")?.value;
    const d = parts.find((p) => p.type === "day")?.value;
    if (y && m && d) {
      return `${y}-${m}-${d}`;
    }
  } catch {
    // Fallback to UTC ISO date if timezone string is unsupported
  }
  return date.toISOString().slice(0, 10);
}

/** Parses YYYY-MM-DD into a UTC noon Date to step calendar days safely without DST drift. */
export function parseIsoDateNoonUtc(iso: string): Date {
  if (!isValidIsoDate(iso)) {
    const fallback = new Date().toISOString().slice(0, 10);
    const [fy, fm, fd] = fallback.split("-").map(Number);
    return new Date(Date.UTC(fy, fm - 1, fd, 12, 0, 0));
  }
  const [y, m, d] = iso.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d, 12, 0, 0));
}

/** Steps an ISO calendar date string forward or backward by `days` without DST drift. */
export function addDaysIso(iso: string, days: number): string {
  const dt = parseIsoDateNoonUtc(iso);
  dt.setUTCDate(dt.getUTCDate() + Math.trunc(days));
  return dt.toISOString().slice(0, 10);
}

/** Clamps a target ISO date within ±maxOffsetDays of `anchorTodayIso`. */
export function clampDateIso(
  targetIso: string,
  anchorTodayIso: string,
  maxOffsetDays = CALENDAR_MAX_OFFSET_DAYS
): string {
  const safeAnchor = isValidIsoDate(anchorTodayIso)
    ? anchorTodayIso
    : new Date().toISOString().slice(0, 10);
  if (!isValidIsoDate(targetIso)) return safeAnchor;
  const minIso = addDaysIso(safeAnchor, -maxOffsetDays);
  const maxIso = addDaysIso(safeAnchor, maxOffsetDays);
  if (targetIso < minIso) return minIso;
  if (targetIso > maxIso) return maxIso;
  return targetIso;
}

/** Builds a UTC UNIX fetch range `[startUnix, endUnix]` spanning `days` from `windowStartIso`. */
export function buildWindowFetchRangeUnix(
  windowStartIso: string,
  days = 7
): { startUnix: number; endUnix: number } {
  const dt = parseIsoDateNoonUtc(windowStartIso);
  dt.setUTCHours(0, 0, 0, 0);
  const startUnix = Math.floor(dt.getTime() / 1000);
  const clampedDays = Math.max(1, Math.min(Math.trunc(days), 14));
  return {
    startUnix,
    endUnix: startUnix + clampedDays * 86400,
  };
}

/** Formats human-readable weekday & date labels for a calendar ISO date (YYYY-MM-DD). */
export function formatDayHeader(isoDate: string): CalendarDayInfo {
  const dt = parseIsoDateNoonUtc(isoDate);
  const weekdayShort = new Intl.DateTimeFormat("en-US", {
    timeZone: "UTC",
    weekday: "short",
  }).format(dt);
  const weekdayLong = new Intl.DateTimeFormat("en-US", {
    timeZone: "UTC",
    weekday: "long",
  }).format(dt);
  const monthShort = new Intl.DateTimeFormat("en-US", {
    timeZone: "UTC",
    month: "short",
  }).format(dt);
  const dayNumber = String(dt.getUTCDate());
  const monthDay = `${monthShort} ${dayNumber}`;
  const fullLabel = new Intl.DateTimeFormat("en-US", {
    timeZone: "UTC",
    weekday: "long",
    month: "long",
    day: "numeric",
    year: "numeric",
  }).format(dt);

  return {
    iso: isValidIsoDate(isoDate) ? isoDate : dt.toISOString().slice(0, 10),
    weekdayShort,
    weekdayLong,
    dayNumber,
    monthShort,
    monthDay,
    fullLabel,
  };
}

/** Builds a 7-day rolling sequence starting at `windowStartIso`. */
export function buildScheduleWindowDays(
  windowStartIso: string,
  dayCount = 7
): CalendarDayInfo[] {
  const safeCount = Math.max(1, Math.min(Math.trunc(dayCount), 14));
  return Array.from({ length: safeCount }, (_, idx) =>
    formatDayHeader(addDaysIso(windowStartIso, idx))
  );
}

/** Formats a UNIX airing timestamp into localized time (e.g. "2:30 PM EAT" / "11:30 AM UTC"). */
export function formatReleaseTime(
  airingAtSeconds: number,
  timeZone: string
): string | null {
  if (!isValidAiringTimestamp(airingAtSeconds)) return null;
  try {
    return new Intl.DateTimeFormat("en-US", {
      timeZone,
      hour: "numeric",
      minute: "2-digit",
      timeZoneName: "short",
    }).format(new Date(airingAtSeconds * 1000));
  } catch {
    return `${new Date(airingAtSeconds * 1000).toISOString().slice(11, 16)} UTC`;
  }
}

/** Formats a UNIX airing timestamp into a localized short date (e.g. "Mon, Nov 30"). */
export function formatReleaseDateShort(
  airingAtSeconds: number,
  timeZone: string
): string | null {
  if (!isValidAiringTimestamp(airingAtSeconds)) return null;
  try {
    return new Intl.DateTimeFormat("en-US", {
      timeZone,
      weekday: "short",
      month: "short",
      day: "numeric",
    }).format(new Date(airingAtSeconds * 1000));
  } catch {
    return new Date(airingAtSeconds * 1000).toISOString().slice(0, 10);
  }
}

/** Computes an accurate relative countdown or elapsed airing status string. */
export function formatRelativeAiring(
  airingAtSeconds: number,
  nowSeconds: number
): {
  status: "aired" | "airing_soon" | "upcoming" | "unknown";
  aired: boolean;
  label: string;
} {
  if (!isValidAiringTimestamp(airingAtSeconds) || !Number.isFinite(nowSeconds)) {
    return { status: "unknown", aired: false, label: "Time TBA" };
  }

  const diff = Math.floor(airingAtSeconds - nowSeconds);
  const abs = Math.abs(diff);
  const days = Math.floor(abs / 86400);
  const hours = Math.floor((abs % 86400) / 3600);
  const mins = Math.floor((abs % 3600) / 60);

  if (diff <= 0) {
    if (abs < 60) {
      return { status: "aired", aired: true, label: "Just aired" };
    }
    if (days > 0) {
      return { status: "aired", aired: true, label: `Aired ${days}d ${hours}h ago` };
    }
    if (hours > 0) {
      return { status: "aired", aired: true, label: `Aired ${hours}h ${mins}m ago` };
    }
    return { status: "aired", aired: true, label: `Aired ${mins}m ago` };
  }

  const status = diff <= 3600 ? "airing_soon" : "upcoming";
  if (days > 0) {
    return { status, aired: false, label: `Airs in ${days}d ${hours}h` };
  }
  if (hours > 0) {
    return { status, aired: false, label: `Airs in ${hours}h ${mins}m` };
  }
  return { status, aired: false, label: `Airs in ${Math.max(mins, 1)}m` };
}

/** Filters out malformed or incomplete schedule entries without fabricating missing data. */
export function isValidScheduleItem(
  item: Partial<CalendarScheduleItem> | null | undefined
): item is CalendarScheduleItem {
  if (!item || typeof item !== "object") return false;
  if (!isValidAiringTimestamp(item.airingAt)) return false;
  if (
    typeof item.episode !== "number" ||
    !Number.isInteger(item.episode) ||
    item.episode < 1
  ) {
    return false;
  }
  if (
    typeof item.animeExternalId !== "number" ||
    !Number.isFinite(item.animeExternalId) ||
    item.animeExternalId <= 0
  ) {
    return false;
  }
  if (!item.slug || typeof item.slug !== "string" || !item.slug.trim()) {
    return false;
  }
  if (!item.title || typeof item.title !== "string" || !item.title.trim()) {
    return false;
  }
  return true;
}

/**
 * Groups validated schedule items by their displayed local date in `timeZone`,
 * deduplicating identical `(animeExternalId, episode, airingAt)` entries and sorting
 * chronologically by `airingAt` (then title, then episode).
 */
export function groupAndSortScheduleByDay(
  items: ReadonlyArray<CalendarScheduleItem>,
  dayIsos: ReadonlyArray<string>,
  timeZone: string
): Map<string, CalendarScheduleItem[]> {
  const map = new Map<string, CalendarScheduleItem[]>();
  for (const iso of dayIsos) {
    map.set(iso, []);
  }

  const seenKeys = new Set<string>();
  for (const item of items) {
    if (!isValidScheduleItem(item)) continue;
    const dedupeKey = `${item.animeExternalId}:${item.episode}:${item.airingAt}`;
    if (seenKeys.has(dedupeKey)) continue;
    seenKeys.add(dedupeKey);

    const localDayKey = toDateKeyInTz(new Date(item.airingAt * 1000), timeZone);
    const bucket = map.get(localDayKey);
    if (bucket) {
      bucket.push(item);
    }
  }

  for (const [, list] of map) {
    list.sort((a, b) => {
      if (a.airingAt !== b.airingAt) return a.airingAt - b.airingAt;
      const titleCmp = a.title.localeCompare(b.title);
      if (titleCmp !== 0) return titleCmp;
      return a.episode - b.episode;
    });
  }

  return map;
}

/**
 * Honest Watch action eligibility:
 * An episode may offer a Watch link ONLY if:
 *   1. It has a valid airing timestamp and has ALREADY aired (`airingAt <= nowSeconds`), AND
 *   2. Playback availability was legitimately established on the server (`playbackSource !== "none"`).
 * Un-aired episodes and titles without established playback routes MUST link only to their detail page.
 */
export function canWatchScheduledEpisode(
  item: Pick<CalendarScheduleItem, "airingAt" | "episode" | "playbackSource">,
  nowSeconds: number
): boolean {
  if (!isValidAiringTimestamp(item.airingAt) || !Number.isFinite(nowSeconds)) {
    return false;
  }
  if (typeof item.episode !== "number" || !Number.isInteger(item.episode) || item.episode < 1) {
    return false;
  }
  if (item.playbackSource !== "official" && item.playbackSource !== "resolver") {
    return false;
  }
  return item.airingAt <= nowSeconds;
}

/** Builds the canonical Nayozu Watch page URL for an eligible aired episode. */
export function getCalendarEpisodeWatchUrl(
  item: Pick<CalendarScheduleItem, "slug" | "episode">
): string {
  const seasonNumber =
    item.episode > 24 ? Math.floor((item.episode - 1) / 24) + 1 : 1;
  return buildAnimeWatchUrl({
    animeIdOrSlug: item.slug,
    seasonNumber,
    episodeNumber: Math.max(1, Math.floor(item.episode)),
  });
}

/** Classifies a calendar date relative to `todayIso`. */
export function classifyScheduleDay(
  dayIso: string,
  todayIso: string
): "past" | "today" | "upcoming" {
  if (dayIso === todayIso) return "today";
  return dayIso < todayIso ? "past" : "upcoming";
}
