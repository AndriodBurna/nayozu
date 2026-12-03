import { NextRequest, NextResponse } from "next/server";
import {
  resolveAnimeStream,
  resolveMovieStream,
  isValidAnimeSdkProviderId,
} from "@/lib/services/animeSdkService";
import {
  ProxySecurityError,
} from "@/lib/services/animeSdkProxy";
import {
  isMovieFormat,
  normalizeMediaFormat,
  sanitizePlaybackErrorMessage,
} from "@/lib/services/moviePlayback";
import { enforceIpRateLimit } from "@/lib/security/rateLimit";
import { ENABLE_ANIMESDK } from "@/lib/features";

export const dynamic = "force-dynamic";

function sanitizeOptionalQueryText(
  raw: string | null,
  maxLen = 200
): string | null {
  if (!raw) return null;
  const cleaned = raw.replace(/[\x00-\x1f\x7f]/g, " ").replace(/\s+/g, " ").trim();
  return cleaned ? cleaned.slice(0, maxLen) : null;
}

export async function GET(request: NextRequest) {
  if (!ENABLE_ANIMESDK) {
    return NextResponse.json(
      { success: false, error: "AnimeSDK is currently disabled via feature flag." },
      { status: 403 }
    );
  }

  const rate = await enforceIpRateLimit({
    action: "api_resolve",
    headers: request.headers,
  });
  if (!rate.allowed) {
    return NextResponse.json(
      { success: false, error: "Too many stream resolution requests. Please wait a moment." },
      { status: 429, headers: { "Retry-After": String(rate.retryAfterSeconds) } }
    );
  }

  const { searchParams } = new URL(request.url);
  const rawTitle = (searchParams.get("title") || "").replace(/[\x00-\x1f\x7f]/g, "").trim();
  const rawAnilistId = searchParams.get("anilistId")?.trim() || null;
  const rawTmdbId = searchParams.get("tmdbId")?.trim() || null;
  const rawFormatParam =
    searchParams.get("format")?.trim() ||
    searchParams.get("mediaFormat")?.trim() ||
    null;
  const normalizedFormat = normalizeMediaFormat(rawFormatParam);
  const isMovie = isMovieFormat(normalizedFormat);

  const titleEnglish = sanitizeOptionalQueryText(searchParams.get("titleEnglish"));
  const titleRomaji = sanitizeOptionalQueryText(searchParams.get("titleRomaji"));
  const titleNative = sanitizeOptionalQueryText(searchParams.get("titleNative"));
  const rawAltTitles = searchParams.getAll("altTitle").map((t) => sanitizeOptionalQueryText(t)).filter((t): t is string => Boolean(t)).slice(0, 8);
  const rawYear = searchParams.get("year")?.trim() || null;

  const provider = (searchParams.get("provider") || "auto").trim().toLowerCase();
  const episodeStr = searchParams.get("episode");
  const rawLanguage = (searchParams.get("language") || "sub").trim().toLowerCase();
  const bypassCache = searchParams.get("bypassCache") === "1";

  if (!rawTitle && !rawAnilistId) {
    return NextResponse.json(
      { success: false, error: "Missing required 'title' or 'anilistId' query parameter." },
      { status: 400 }
    );
  }

  if (rawTitle.length > 200) {
    return NextResponse.json(
      { success: false, error: "Query 'title' exceeds maximum length." },
      { status: 400 }
    );
  }

  if (rawAnilistId && !/^\d{1,10}$/.test(rawAnilistId)) {
    return NextResponse.json(
      { success: false, error: "Invalid 'anilistId' parameter." },
      { status: 400 }
    );
  }

  if (rawTmdbId && !/^\d{1,10}$/.test(rawTmdbId)) {
    return NextResponse.json(
      { success: false, error: "Invalid 'tmdbId' parameter." },
      { status: 400 }
    );
  }

  if (rawFormatParam && (rawFormatParam.length > 32 || !/^[a-zA-Z0-9_\s-]+$/.test(rawFormatParam))) {
    return NextResponse.json(
      { success: false, error: "Invalid 'format' parameter." },
      { status: 400 }
    );
  }

  if (rawYear && !/^\d{4}$/.test(rawYear)) {
    return NextResponse.json(
      { success: false, error: "Invalid 'year' parameter." },
      { status: 400 }
    );
  }

  if (!isValidAnimeSdkProviderId(provider)) {
    return NextResponse.json(
      { success: false, error: "Unsupported provider parameter." },
      { status: 400 }
    );
  }

  if (rawLanguage !== "sub" && rawLanguage !== "dub") {
    return NextResponse.json(
      { success: false, error: "Unsupported language parameter. Expected 'sub' or 'dub'." },
      { status: 400 }
    );
  }

  // Dedicated movie playback resolution path — never coerce movies into episode 1
  if (isMovie) {
    try {
      const result = await resolveMovieStream({
        title: rawTitle || titleEnglish || titleRomaji || String(rawAnilistId),
        anilistId: rawAnilistId,
        tmdbId: rawTmdbId,
        titleEnglish,
        titleRomaji,
        titleNative,
        alternativeTitles: rawAltTitles,
        mediaFormat: "MOVIE",
        releaseYear: rawYear,
        provider,
        language: rawLanguage,
      });

      const status = result.success
        ? 200
        : result.isServerDown
        ? 503
        : result.unavailableReason === "timeout"
        ? 504
        : result.unavailableReason === "no_authorized_movie_provider" ||
          result.unavailableReason === "no_results"
        ? 404
        : 502;

      return NextResponse.json(result, {
        status,
        headers: { "Cache-Control": "no-store" },
      });
    } catch (err) {
      if (err instanceof ProxySecurityError) {
        return NextResponse.json(
          { success: false, isMovie: true, error: err.message },
          { status: err.status }
        );
      }
      console.error("[Resolve:Movie] Unhandled movie resolution error");
      return NextResponse.json(
        {
          success: false,
          isMovie: true,
          error: sanitizePlaybackErrorMessage(err, { isMovie: true }),
        },
        { status: 500 }
      );
    }
  }

  const parsedEp = episodeStr ? Number.parseInt(episodeStr, 10) : 1;
  if (episodeStr && (!Number.isInteger(parsedEp) || parsedEp < 1 || parsedEp > 5000)) {
    return NextResponse.json(
      { success: false, error: "Invalid 'episode' parameter. Expected an integer between 1 and 5000." },
      { status: 400 }
    );
  }

  try {
    const result = await resolveAnimeStream({
      title: rawTitle || String(rawAnilistId),
      anilistId: rawAnilistId,
      mediaFormat: normalizedFormat,
      provider,
      episodeNumber: parsedEp,
      language: rawLanguage,
      bypassCache,
    });

    const status = result.success
      ? 200
      : result.isServerDown
      ? 503
      : result.unavailableReason === "timeout"
      ? 504
      : result.unavailableReason === "dub_unavailable"
      ? 404
      : 502;
    return NextResponse.json(result, { status, headers: { "Cache-Control": "no-store" } });
  } catch (err) {
    if (err instanceof ProxySecurityError) {
      return NextResponse.json(
        { success: false, error: err.message },
        { status: err.status }
      );
    }
    console.error("[Resolve] Unhandled resolution error");
    return NextResponse.json(
      { success: false, error: "Failed to resolve anime stream." },
      { status: 500 }
    );
  }
}
