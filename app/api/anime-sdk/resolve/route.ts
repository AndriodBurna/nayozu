import { NextRequest, NextResponse } from "next/server";
import {
  resolveAnimeStream,
  isValidAnimeSdkProviderId,
} from "@/lib/services/animeSdkService";
import {
  checkSlidingWindowRateLimit,
  getClientIdentifier,
  ProxySecurityError,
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
  const rate = checkSlidingWindowRateLimit(`resolve:${clientId}`, 20, 60_000);
  if (!rate.allowed) {
    return NextResponse.json(
      { success: false, error: "Too many stream resolution requests. Please wait a moment." },
      { status: 429, headers: { "Retry-After": String(rate.retryAfterSeconds) } }
    );
  }

  const { searchParams } = new URL(request.url);
  const rawTitle = (searchParams.get("title") || "").replace(/[\x00-\x1f\x7f]/g, "").trim();
  const rawAnilistId = searchParams.get("anilistId")?.trim() || null;
  const provider = (searchParams.get("provider") || "auto").trim().toLowerCase();
  const episodeStr = searchParams.get("episode");
  const rawLanguage = (searchParams.get("language") || "sub").trim().toLowerCase();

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
      provider,
      episodeNumber: parsedEp,
      language: rawLanguage,
    });

    const status = result.success ? 200 : result.isServerDown ? 503 : 502;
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
