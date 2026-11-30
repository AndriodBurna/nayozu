import { NextRequest, NextResponse } from "next/server";
import {
  searchSdkProvider,
  fetchSdkEpisodes,
  isValidAnimeSdkProviderId,
} from "@/lib/services/animeSdkService";
import {
  checkSlidingWindowRateLimit,
  getClientIdentifier,
} from "@/lib/services/animeSdkProxy";
import { ENABLE_ANIMESDK } from "@/lib/features";

export const dynamic = "force-dynamic";

export async function GET(request: NextRequest) {
  if (!ENABLE_ANIMESDK) {
    return NextResponse.json(
      { success: false, error: "AnimeSDK is currently disabled via feature flag." },
      { status: 403 }
    );
  }

  const clientId = getClientIdentifier(request.headers);
  const rate = checkSlidingWindowRateLimit(`search:${clientId}`, 30, 60_000);
  if (!rate.allowed) {
    return NextResponse.json(
      { success: false, error: "Too many search requests. Please try again shortly." },
      { status: 429, headers: { "Retry-After": String(rate.retryAfterSeconds) } }
    );
  }

  const { searchParams } = new URL(request.url);
  const q = searchParams.get("q")?.replace(/[\x00-\x1f\x7f]/g, "").trim() || null;
  const provider = (searchParams.get("provider") || "animeparadise").trim().toLowerCase();
  const mediaId = searchParams.get("mediaId")?.trim() || null;

  if (!isValidAnimeSdkProviderId(provider) || provider === "auto") {
    return NextResponse.json(
      { success: false, error: "Unsupported provider parameter." },
      { status: 400 }
    );
  }

  if (mediaId) {
    if (
      mediaId.length > 256 ||
      /[\x00-\x1f\x7f\\]/.test(mediaId) ||
      mediaId.includes("..")
    ) {
      return NextResponse.json(
        { success: false, error: "Invalid 'mediaId' parameter." },
        { status: 400 }
      );
    }

    try {
      const episodes = await fetchSdkEpisodes(provider, mediaId);
      return NextResponse.json(
        { success: true, episodes },
        { headers: { "Cache-Control": "no-store" } }
      );
    } catch {
      return NextResponse.json(
        { success: false, error: "Failed to fetch episodes from provider." },
        { status: 502 }
      );
    }
  }

  if (!q) {
    return NextResponse.json(
      { success: false, error: "Missing required 'q' query parameter." },
      { status: 400 }
    );
  }

  if (q.length > 200) {
    return NextResponse.json(
      { success: false, error: "Query 'q' exceeds maximum length." },
      { status: 400 }
    );
  }

  try {
    const results = await searchSdkProvider(provider, q);
    return NextResponse.json(
      { success: true, results },
      { headers: { "Cache-Control": "no-store" } }
    );
  } catch {
    return NextResponse.json(
      { success: false, error: "Provider search failed." },
      { status: 502 }
    );
  }
}
