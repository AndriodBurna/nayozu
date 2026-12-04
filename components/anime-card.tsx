"use client";

import Link from "next/link";
import Image from "next/image";
import { useState } from "react";
import { Sparkles, Star } from "lucide-react";

export interface AnimeCardProps {
  externalId?: number;
  title: string;
  image: string | null;
  averageScore?: number | null;
  episodes?: number | null;
  slug: string;
  mediaType?: "anime" | "manga";
  subtitle?: string;
  format?: string | null;
  year?: number | null;
  season?: string | null;
  status?: string | null;
  genres?: string[];
  synopsis?: string | null;
  showExtendedMeta?: boolean;
  /** Optional AI-generated match explanation (visually separated from factual catalog metadata). */
  aiMatchReason?: string | null;
}

const formatLabel = (fmt?: string | null) => {
  if (!fmt) return null;
  if (fmt === "TV_SHORT") return "TV Short";
  if (fmt === "MOVIE") return "Movie";
  if (fmt === "SPECIAL") return "Special";
  return fmt;
};

export default function AnimeCard({
  title,
  image,
  averageScore,
  episodes,
  slug,
  mediaType = "anime",
  subtitle,
  format,
  year,
  season,
  status,
  genres,
  synopsis,
  showExtendedMeta = false,
  aiMatchReason = null,
}: AnimeCardProps) {
  const [imgFailed, setImgFailed] = useState(false);

  const scoreFormatted =
    typeof averageScore === "number" && averageScore > 0
      ? averageScore > 10
        ? (averageScore / 10).toFixed(1)
        : averageScore.toFixed(1)
      : null;

  const isUpcoming = status === "NOT_YET_RELEASED";
  const badgeText = formatLabel(format);
  const releaseWindow = isUpcoming
    ? [season ? season.charAt(0) + season.slice(1).toLowerCase() : null, year]
        .filter(Boolean)
        .join(" ") || "TBA"
    : year
      ? String(year)
      : null;

  return (
    <Link
      href={`/${mediaType}/${slug}`}
      data-testid="media-poster-card"
      className="media-poster-card group relative w-full h-full min-w-0 flex flex-col overflow-hidden rounded-2xl bg-[#121624] border border-[#1b2238] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
    >
      {/* Fixed 2:3 Aspect Ratio Poster Frame */}
      <div className="media-poster-frame relative aspect-[2/3] w-full shrink-0 overflow-hidden bg-[#181d30]">
        {image && !imgFailed ? (
          <Image
            src={image}
            alt={title}
            fill
            loading="lazy"
            sizes="(max-width: 640px) 46vw, (max-width: 1024px) 28vw, 220px"
            className="h-full w-full object-cover transition-transform duration-300 group-hover:scale-105"
            onError={() => setImgFailed(true)}
          />
        ) : (
          <div className="flex h-full w-full items-center justify-center px-3 text-center text-xs text-zinc-500">
            No Poster
          </div>
        )}
        <div className="pointer-events-none absolute inset-0 bg-gradient-to-t from-[#0e121d] via-transparent to-transparent opacity-60" />

        {/* Format / Upcoming badges when available */}
        {(badgeText || isUpcoming) && (
          <div className="pointer-events-none absolute top-2.5 left-2.5 right-2.5 flex items-center justify-between gap-1.5">
            {badgeText ? (
              <span className="rounded-md bg-black/75 border border-white/10 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-zinc-200 backdrop-blur-md">
                {badgeText}
              </span>
            ) : (
              <span />
            )}
            {isUpcoming && (
              <span className="rounded-md bg-primary/90 px-2 py-0.5 text-[10px] font-bold uppercase tracking-wide text-primary-foreground shadow-sm">
                Upcoming
              </span>
            )}
          </div>
        )}
      </div>

      {/* Consistent Card Body */}
      <div className="flex flex-1 min-w-0 flex-col gap-1.5 p-3">
        <h3
          title={title}
          className="truncate text-xs sm:text-sm font-semibold leading-snug text-white group-hover:text-primary transition-colors"
        >
          {title}
        </h3>

        <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] sm:text-xs text-zinc-400">
          {scoreFormatted ? (
            <span className="inline-flex items-center gap-1 font-semibold text-amber-400">
              <Star className="h-3 w-3 fill-amber-400 stroke-none shrink-0" aria-hidden="true" />
              {scoreFormatted}
            </span>
          ) : isUpcoming ? (
            <span className="font-medium text-primary">{releaseWindow}</span>
          ) : !subtitle ? (
            <span className="text-zinc-500">Unrated</span>
          ) : null}

          {!isUpcoming && releaseWindow ? (
            <span className="truncate">• {releaseWindow}</span>
          ) : null}

          {format === "MOVIE" ? (
            !releaseWindow ? (
              <span>• Movie</span>
            ) : null
          ) : episodes ? (
            <span className="shrink-0">• {episodes} eps</span>
          ) : null}

          {subtitle ? <span className="truncate">{subtitle}</span> : null}
        </div>

        {showExtendedMeta && genres && genres.length > 0 && (
          <div className="flex flex-wrap gap-1 pt-0.5">
            {genres.slice(0, 2).map((genreName) => (
              <span
                key={genreName}
                className="rounded bg-[#1a2035] px-1.5 py-0.5 text-[10px] font-medium text-zinc-300"
              >
                {genreName}
              </span>
            ))}
          </div>
        )}

        {showExtendedMeta && synopsis && (
          <p className="line-clamp-2 text-[11px] leading-relaxed text-zinc-400 pt-0.5">
            {synopsis}
          </p>
        )}

        {aiMatchReason && (
          <div className="mt-auto pt-2 border-t border-white/5">
            <p className="flex items-start gap-1.5 text-[11px] leading-snug text-zinc-300">
              <Sparkles
                className="mt-0.5 h-3 w-3 shrink-0 text-primary"
                aria-hidden="true"
              />
              <span className="line-clamp-2">{aiMatchReason}</span>
            </p>
          </div>
        )}
      </div>
    </Link>
  );
}
