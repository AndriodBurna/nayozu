import AnimeCard from "./anime-card";
import type { LibraryEntry } from "@/lib/libraryMap";
import type { Anime } from "@/lib/services/normalizeAnime";

interface AnimeGridProps {
  anime: Anime[];
  libraryEntries?: LibraryEntry[];
  userId?: string | null;
  /** Kept so existing callers still compile; grid sizes itself responsively via .media-grid in globals.css. */
  columns?: number;
  showExtendedMeta?: boolean;
  aiReasonsById?: ReadonlyMap<string, string>;
}

export default function AnimeGrid({
  anime,
  showExtendedMeta = false,
  aiReasonsById,
}: AnimeGridProps) {
  return (
    <div data-testid="media-grid" className="media-grid">
      {anime.map((item) => (
        <AnimeCard
          key={item.id}
          externalId={item.external_id}
          title={item.title}
          image={item.image}
          averageScore={item.averageScore}
          episodes={item.episodes}
          slug={item.slug}
          mediaType={
            item.mediaType ||
            (item.media_type as "anime" | "manga") ||
            "anime"
          }
          format={item.format}
          year={item.year}
          season={item.season}
          status={item.status}
          genres={item.genres?.map((g) => g.name)}
          synopsis={item.synopsis}
          showExtendedMeta={showExtendedMeta}
          aiMatchReason={
            aiReasonsById?.get(String(item.external_id)) ??
            aiReasonsById?.get(item.id) ??
            null
          }
        />
      ))}
    </div>
  );
}
