import type { Metadata } from "next";
import { notFound } from "next/navigation";
import MediaPlayer from "@/components/media-player";
import { getMediaItem } from "@/components/media-detail";
import ErrorState from "@/components/error";
import { fetchAnimeDetailEnrichment } from "@/lib/services/animeDetailEnrichment";
import {
  extractTmdbIdFromExternalLinks,
  isMovieFormat,
} from "@/lib/services/moviePlayback";
import { resolveAnimeEpisodes } from "@/lib/providers/mediaProviderAdapter";
import { sanitizeSubtitlePreferences } from "@/lib/subtitles/subtitles";
import { sanitizePlaybackPreferences } from "@/lib/player/playerPreferences";
import { createClient } from "@/lib/supabase/server";

type WatchAnimePageProps = {
  params: Promise<{ animeId: string }>;
  searchParams: Promise<{
    season?: string;
    ep?: string;
    t?: string;
    provider?: string;
    lang?: string;
  }>;
};

export async function generateMetadata({
  params,
}: WatchAnimePageProps): Promise<Metadata> {
  const { animeId } = await params;
  try {
    const item = await getMediaItem(decodeURIComponent(animeId), "anime");
    if (!item) {
      return { title: "Watch Anime | Nayozu" };
    }
    return {
      title: `Watch ${item.title} | Nayozu`,
      description:
        item.synopsis?.slice(0, 160) ??
        `Watch ${item.title} episodes on Nayozu.`,
    };
  } catch {
    return { title: "Watch Anime | Nayozu" };
  }
}

export default async function WatchAnimePage({
  params,
  searchParams,
}: WatchAnimePageProps) {
  const [{ animeId }, query] = await Promise.all([params, searchParams]);
  const decodedId = decodeURIComponent(animeId);

  let item: Awaited<ReturnType<typeof getMediaItem>>;
  try {
    item = await getMediaItem(decodedId, "anime");
  } catch {
    return <ErrorState message="Failed to load anime watching page" />;
  }

  if (!item) {
    notFound();
  }

  const supabase = await createClient();
  const [userRes, enrichment] = await Promise.all([
    supabase.auth.getUser(),
    fetchAnimeDetailEnrichment(item.external_id, {
      id: item.trailerId,
      site: item.trailerSite,
    }),
  ]);

  const user = userRes.data.user;
  const userId = user?.id ?? null;
  const initialSubtitlePreferences = user?.user_metadata?.preferences?.subtitles
    ? sanitizeSubtitlePreferences(user.user_metadata.preferences.subtitles)
    : undefined;
  const initialPlaybackPreferences = user?.user_metadata?.preferences?.playback
    ? sanitizePlaybackPreferences(user.user_metadata.preferences.playback)
    : undefined;
  let userProgress = 0;

  if (user) {
    const { data: libRow } = await supabase
      .from("user_anime_library")
      .select("progress")
      .eq("user_id", user.id)
      .eq("anime_id", String(item.external_id))
      .maybeSingle();

    if (libRow && typeof libRow.progress === "number") {
      userProgress = libRow.progress;
    }
  }

  const isMovie = isMovieFormat(item.format);
  const tmdbId = extractTmdbIdFromExternalLinks(item.externalLinks);
  const alternativeTitles = Array.from(
    new Set([
      ...(item.alternativeTitles ?? []),
      ...(enrichment.synonyms ?? []),
    ])
  );

  const parsedSeason = query.season ? Number.parseInt(query.season, 10) : 1;
  const initialSeason =
    !isMovie && Number.isFinite(parsedSeason) && parsedSeason >= 1
      ? parsedSeason
      : 1;

  const parsedEp = query.ep ? Number.parseInt(query.ep, 10) : NaN;
  const initialEpisode = isMovie
    ? undefined
    : Number.isFinite(parsedEp) && parsedEp >= 1
    ? parsedEp
    : userProgress > 0
    ? userProgress
    : 1;

  const parsedSeek = query.t ? Number.parseInt(query.t, 10) : 0;
  const initialSeekSeconds =
    Number.isFinite(parsedSeek) && parsedSeek > 0 ? parsedSeek : 0;

  const initialLanguage =
    query.lang?.toLowerCase() === "dub" ? ("dub" as const) : ("sub" as const);

  const videoEpisodes = resolveAnimeEpisodes({
    id: item.id,
    title: item.title,
    officialVideoId: item.officialVideoId,
    officialVideoKind: item.officialVideoKind,
    officialVideoCredit: item.officialVideoCredit,
    episodeCount: item.episodeCount,
    coverImage: item.coverImage,
  });

  return (
    <div className="mx-auto w-full max-w-6xl space-y-5 pb-10">
      <MediaPlayer
        animeId={String(item.external_id)}
        animeSlug={item.slug}
        backHref={`/anime/${item.slug}`}
        title={item.title}
        mediaFormat={item.format}
        titleRomaji={item.title_romaji}
        titleEnglish={item.titleEnglish}
        titleNative={enrichment.titleNative ?? null}
        alternativeTitles={alternativeTitles}
        releaseYear={item.releaseYear}
        tmdbId={tmdbId}
        episodes={videoEpisodes}
        initialProgress={userProgress}
        initialEpisode={initialEpisode}
        initialSeason={initialSeason}
        initialSeekSeconds={initialSeekSeconds}
        initialProvider={query.provider}
        initialLanguage={initialLanguage}
        initialSubtitlePreferences={initialSubtitlePreferences}
        initialPlaybackPreferences={initialPlaybackPreferences}
        userId={userId}
        coverImage={item.coverImage}
        bannerImage={item.bannerImage}
        totalEpisodesHint={isMovie ? null : item.episodeCount}
        durationMinutesHint={enrichment.durationMinutes}
        streamingEpisodesMeta={isMovie ? [] : enrichment.streamingEpisodes}
        isUnreleased={item.status === "NOT_YET_RELEASED"}
        dedicatedWatchPage={true}
      />
    </div>
  );
}
