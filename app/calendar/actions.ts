"use server";

import { headers } from "next/headers";
import { ENABLE_ANIMESDK } from "@/lib/features";
import {
  isValidAiringTimestamp,
  type CalendarPlaybackSource,
  type CalendarScheduleItem,
} from "@/lib/calendar/scheduleUtils";
import { createClient } from "@/lib/supabase/server";
import {
  enforceIpRateLimit,
  formatRateLimitError,
} from "@/lib/security/rateLimit";

export type { CalendarPlaybackSource, CalendarScheduleItem };

export interface CatalogReleasingFallbackItem {
  externalId: number;
  slug: string;
  title: string;
  coverImage: string | null;
  format: string | null;
  episodes: number | null;
  season: string | null;
  year: number | null;
  averageScore: number | null;
}

export interface CalendarWeekResult {
  providerMode: "anilist_live" | "catalog_fallback";
  items: CalendarScheduleItem[];
  fallbackItems: CatalogReleasingFallbackItem[];
  limitationNotice?: string | null;
  error?: string | null;
}

function buildAnimeSlug(title: string, id: number): string {
  const base = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
  return `${base || "anime"}-anime-${id}`;
}

const AIRING_SCHEDULE_QUERY = `
  query ($page: Int, $perPage: Int, $start: Int, $end: Int) {
    Page(page: $page, perPage: $perPage) {
      pageInfo {
        hasNextPage
      }
      airingSchedules(airingAt_greater: $start, airingAt_lesser: $end, sort: [TIME]) {
        id
        airingAt
        episode
        media {
          id
          isAdult
          format
          episodes
          averageScore
          genres
          title {
            romaji
            english
          }
          coverImage {
            large
            extraLarge
          }
        }
      }
    }
  }
`;

export async function fetchCalendarWeekAction(input: {
  startUnix: number;
  endUnix: number;
}): Promise<CalendarWeekResult> {
  const reqHeaders = await headers();
  const rate = await enforceIpRateLimit({
    action: "api_calendar_week",
    headers: reqHeaders,
  });
  if (!rate.allowed) {
    return {
      providerMode: "catalog_fallback",
      items: [],
      fallbackItems: [],
      limitationNotice: null,
      error: formatRateLimitError(rate.retryAfterSeconds, "schedule requests"),
    };
  }

  const supabase = await createClient();

  // Validate, clamp to a max 14-day window, and quantize to UTC hour boundaries
  // so attackers cannot bust Next.js fetch caching by shifting timestamps by 1 second.
  const nowSec = Math.floor(Date.now() / 1000);
  const rawStart = Number.isFinite(input.startUnix) ? Math.floor(input.startUnix) : nowSec;
  const rawEnd = Number.isFinite(input.endUnix)
    ? Math.floor(input.endUnix)
    : rawStart + 7 * 86400;
  const clampedStart = Math.max(nowSec - 365 * 86400, Math.min(rawStart, nowSec + 365 * 86400));
  const clampedEnd = Math.max(
    clampedStart + 86400,
    Math.min(rawEnd, clampedStart + 14 * 86400)
  );
  const quantizedStart = Math.floor(clampedStart / 3600) * 3600;
  const quantizedEnd = Math.ceil(clampedEnd / 3600) * 3600;

  // Pad window by 14 hours on each side to cover all IANA timezone offsets (-12h to +14h)
  const start = quantizedStart - 14 * 3600;
  const end = quantizedEnd + 14 * 3600;

  try {
    interface RawAiringNode {
      id: number;
      airingAt: number;
      episode: number;
      media?: {
        id: number;
        isAdult?: boolean;
        format?: string | null;
        episodes?: number | null;
        averageScore?: number | null;
        genres?: string[] | null;
        title?: { romaji?: string | null; english?: string | null } | null;
        coverImage?: { large?: string | null; extraLarge?: string | null } | null;
      } | null;
    }

    const rawNodes: RawAiringNode[] = [];
    for (let page = 1; page <= 3; page++) {
      const res = await fetch("https://graphql.anilist.co", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify({
          query: AIRING_SCHEDULE_QUERY,
          variables: { page, perPage: 50, start, end },
        }),
        next: { revalidate: 900 },
        signal: AbortSignal.timeout(7000),
      });

      if (!res.ok) {
        throw new Error(`AniList schedule API returned HTTP ${res.status}`);
      }

      const json = await res.json();
      const pageData = json?.data?.Page;
      const list = Array.isArray(pageData?.airingSchedules)
        ? (pageData.airingSchedules as RawAiringNode[])
        : [];

      rawNodes.push(...list);

      if (!pageData?.pageInfo?.hasNextPage) {
        break;
      }
    }

    // Filter out adult content, invalid timestamps, and invalid episode numbers
    const validNodes = rawNodes.filter(
      (n) =>
        n?.media &&
        !n.media.isAdult &&
        isValidAiringTimestamp(n.airingAt) &&
        typeof n.episode === "number" &&
        Number.isInteger(n.episode) &&
        n.episode >= 1
    );

    const mediaIds = Array.from(
      new Set(validNodes.map((n) => Number(n.media!.id)))
    );

    const catalogSlugMap = new Map<
      number,
      {
        slug: string;
        cover: string | null;
        title: string;
        hasOfficialVideo: boolean;
      }
    >();

    if (mediaIds.length > 0) {
      const { data: dbMatches } = await supabase
        .from("anime")
        .select(
          "external_id, slug, cover_image_url, title_romaji, title_english, official_video_id"
        )
        .eq("media_type", "anime")
        .in("external_id", mediaIds);

      for (const row of dbMatches ?? []) {
        catalogSlugMap.set(Number(row.external_id), {
          slug: row.slug,
          cover: row.cover_image_url ?? null,
          title: row.title_english || row.title_romaji,
          hasOfficialVideo: Boolean(
            typeof row.official_video_id === "string" &&
              row.official_video_id.trim()
          ),
        });
      }
    }

    const seenKeys = new Set<string>();
    const items: CalendarScheduleItem[] = [];

    for (const node of validNodes) {
      const m = node.media!;
      const extId = Number(m.id);
      if (!Number.isFinite(extId) || extId <= 0) continue;

      const dedupeKey = `${extId}:${node.episode}:${node.airingAt}`;
      if (seenKeys.has(dedupeKey)) continue;
      seenKeys.add(dedupeKey);

      const dbMatch = catalogSlugMap.get(extId);
      const romaji = m.title?.romaji || m.title?.english || `Anime #${extId}`;
      const displayTitle = dbMatch?.title || m.title?.english || romaji;
      const slug = dbMatch?.slug || buildAnimeSlug(romaji, extId);
      const cover =
        dbMatch?.cover ||
        m.coverImage?.extraLarge ||
        m.coverImage?.large ||
        null;

      // Establish playback capability strictly on the server
      const playbackSource: CalendarPlaybackSource = dbMatch?.hasOfficialVideo
        ? "official"
        : ENABLE_ANIMESDK
          ? "resolver"
          : "none";

      items.push({
        id: `${node.id}-${extId}-ep${node.episode}`,
        airingAt: node.airingAt,
        episode: node.episode,
        episodeTitle: null, // AniList airingSchedules does not provide per-episode titles
        totalEpisodes:
          typeof m.episodes === "number" && m.episodes > 0 ? m.episodes : null,
        animeExternalId: extId,
        slug,
        title: displayTitle,
        titleRomaji: romaji,
        coverImage: cover,
        format: m.format ?? null,
        averageScore:
          typeof m.averageScore === "number" && m.averageScore > 0
            ? m.averageScore
            : null,
        genres: Array.isArray(m.genres) ? m.genres.slice(0, 3) : [],
        inCatalog: Boolean(dbMatch),
        playbackSource,
      });
    }

    return {
      providerMode: "anilist_live",
      items,
      fallbackItems: [],
      limitationNotice: null,
      error: null,
    };
  } catch (err) {
    // Honest fallback: query local Supabase catalog for status = 'RELEASING' without fabricating dates/times
    const { data: releasingRows, error: dbErr } = await supabase
      .from("anime")
      .select(
        "external_id, slug, title_romaji, title_english, cover_image_url, format, episodes, season, season_year, average_score"
      )
      .eq("media_type", "anime")
      .eq("status", "RELEASING")
      .order("popularity", { ascending: false, nullsFirst: false })
      .limit(36);

    if (dbErr) {
      return {
        providerMode: "catalog_fallback",
        items: [],
        fallbackItems: [],
        limitationNotice: null,
        error:
          "Failed to load episode schedule from both AniList and the local catalog.",
      };
    }

    const fallbackItems: CatalogReleasingFallbackItem[] = (
      releasingRows ?? []
    ).map((r) => ({
      externalId: Number(r.external_id),
      slug: r.slug,
      title: r.title_english || r.title_romaji,
      coverImage: r.cover_image_url ?? null,
      format: r.format ?? null,
      episodes: r.episodes ? Number(r.episodes) : null,
      season: r.season ?? null,
      year: r.season_year ? Number(r.season_year) : null,
      averageScore: r.average_score ? Number(r.average_score) : null,
    }));

    const reason =
      err instanceof Error ? err.message : "Provider schedule unavailable";

    return {
      providerMode: "catalog_fallback",
      items: [],
      fallbackItems,
      limitationNotice: `Live episode airing timestamps from AniList could not be reached (${reason}). Showing currently releasing series from the local Nayozu catalog below — exact airing days and times are not stored in the local database and are never fabricated.`,
      error: null,
    };
  }
}
