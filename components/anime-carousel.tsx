import AnimeCard from "./anime-card";
import type { LibraryEntry } from "@/lib/libraryMap";
import type { Anime } from "@/lib/services/normalizeAnime";

interface AnimeCarouselProps {
  title: string;
  anime: Anime[];
  libraryEntries?: LibraryEntry[];
  userId?: string | null;
}

export default function AnimeCarousel({ title, anime }: AnimeCarouselProps) {
  return (
    <section className="w-full min-w-0 space-y-4">
      <h2 className="text-xl font-bold tracking-tight text-white">{title}</h2>

      {/* Uniform-width horizontal scroller: every card locks to identical dimensions */}
      <div
        data-testid="media-carousel-track"
        className="media-carousel-track"
      >
        {anime.map((item) => (
          <div
            key={item.id}
            data-testid="media-carousel-item"
            className="media-carousel-item"
          >
            <AnimeCard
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
            />
          </div>
        ))}
      </div>
    </section>
  );
}
