import type { Metadata } from "next";
import { notFound } from "next/navigation";
import MangaReader from "@/components/manga-reader";
import { getMediaItem } from "@/components/media-detail";
import ErrorState from "@/components/error";
import {
  classifyExternalLink,
  deduplicateLinksBySite,
  resolveMangaChapters,
  sanitizeExternalHttpUrl,
} from "@/lib/providers/mediaProviderAdapter";
import {
  DEFAULT_MANGA_READER_PREFERENCES,
  resolveDefaultReaderSettings,
  sanitizeMangaReaderPreferences,
} from "@/lib/manga/readerUtils";
import { createClient } from "@/lib/supabase/server";

type ReadMangaPageProps = {
  params: Promise<{ mangaId: string }>;
  searchParams: Promise<{
    ch?: string;
    page?: string;
  }>;
};

export async function generateMetadata({
  params,
}: ReadMangaPageProps): Promise<Metadata> {
  const { mangaId } = await params;
  try {
    const item = await getMediaItem(decodeURIComponent(mangaId), "manga");
    if (!item) {
      return { title: "Read Manga | Nayozu" };
    }
    return {
      title: `Read ${item.title} | Nayozu`,
      description:
        item.synopsis?.slice(0, 160) ??
        `Read ${item.title} chapters on Nayozu.`,
    };
  } catch {
    return { title: "Read Manga | Nayozu" };
  }
}

export default async function ReadMangaPage({
  params,
  searchParams,
}: ReadMangaPageProps) {
  const [{ mangaId }, query] = await Promise.all([params, searchParams]);
  const decodedId = decodeURIComponent(mangaId);

  let item: Awaited<ReturnType<typeof getMediaItem>>;
  try {
    item = await getMediaItem(decodedId, "manga");
  } catch {
    return <ErrorState message="Failed to load manga reader page" />;
  }

  if (!item) {
    notFound();
  }

  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  const userId = user?.id ?? null;

  let userProgress = 0;
  if (user) {
    const { data: libRows } = await supabase
      .from("user_anime_library")
      .select("anime_id, progress")
      .eq("user_id", user.id)
      .in("anime_id", [`manga:${item.external_id}`, String(item.external_id)]);

    const exactMangaRow = (libRows ?? []).find(
      (r) => String(r.anime_id) === `manga:${item.external_id}`
    );
    const matchedRow = exactMangaRow ?? libRows?.[0];
    if (matchedRow && typeof matchedRow.progress === "number") {
      userProgress = matchedRow.progress;
    }
  }

  const contentDefaults = resolveDefaultReaderSettings({
    country: item.country,
    format: item.format,
  });

  const baseFallbackPrefs = {
    ...DEFAULT_MANGA_READER_PREFERENCES,
    ...contentDefaults,
  };

  const initialReaderPreferences = user?.user_metadata?.preferences?.reader
    ? sanitizeMangaReaderPreferences(
        user.user_metadata.preferences.reader,
        baseFallbackPrefs
      )
    : undefined;

  const parsedCh = query.ch ? Number.parseFloat(query.ch) : NaN;
  const initialChapterNumber =
    Number.isFinite(parsedCh) && parsedCh > 0 ? parsedCh : null;

  const parsedPage = query.page ? Number.parseInt(query.page, 10) : NaN;
  const initialPageNumber =
    Number.isFinite(parsedPage) && parsedPage >= 1 ? parsedPage : 1;

  const chapters = resolveMangaChapters({
    id: item.id,
    title: item.title,
    chapterCount: item.chapterCount,
    externalLinks: item.externalLinks,
  });

  // Collect sanitized official external reading platforms (only authorized http/https links)
  const rawLinks = item.externalLinks || [];
  const authorizedReadingLinks: Array<{ site: string; url: string }> = [];
  for (const link of rawLinks) {
    const safeUrl = sanitizeExternalHttpUrl(link?.url);
    if (!safeUrl) continue;
    const sanitized = { ...link, url: safeUrl };
    if (classifyExternalLink(sanitized) === "streaming") {
      authorizedReadingLinks.push({ site: sanitized.site, url: sanitized.url });
    }
  }
  const externalReadingLinks = deduplicateLinksBySite(authorizedReadingLinks);

  return (
    <div className="mx-auto w-full max-w-6xl space-y-5 pb-12">
      <MangaReader
        animeId={String(item.external_id)}
        slug={item.slug}
        title={item.title}
        coverImage={item.coverImage}
        country={item.country}
        format={item.format}
        chapterCount={item.chapterCount}
        volumeCount={item.volumeCount}
        chapters={chapters}
        externalReadingLinks={externalReadingLinks}
        initialProgress={userProgress}
        initialChapterNumber={initialChapterNumber}
        initialPageNumber={initialPageNumber}
        initialReaderPreferences={initialReaderPreferences}
        userId={userId}
        isDedicatedRoute={true}
      />
    </div>
  );
}
