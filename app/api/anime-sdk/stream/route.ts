import { NextRequest, NextResponse } from "next/server";
import {
  resolveSdkStream,
  isValidAnimeSdkProviderId,
} from "@/lib/services/animeSdkService";
import {
  checkSlidingWindowRateLimit,
  getClientIdentifier,
  ProxySecurityError,
  rewriteStreamToSameOriginProxy,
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
  const rate = checkSlidingWindowRateLimit(`stream:${clientId}`, 40, 60_000);
  if (!rate.allowed) {
    return NextResponse.json(
      { success: false, error: "Too many stream requests. Please slow down." },
      { status: 429, headers: { "Retry-After": String(rate.retryAfterSeconds) } }
    );
  }

  const { searchParams } = new URL(request.url);
  const provider = searchParams.get("provider")?.trim().toLowerCase() || "";
  const unitId = searchParams.get("unitId")?.trim() || "";
  const language = (searchParams.get("language") || "sub").trim().toLowerCase();

  if (!provider || !unitId) {
    return NextResponse.json(
      { success: false, error: "Missing required 'provider' or 'unitId' query parameters." },
      { status: 400 }
    );
  }

  if (!isValidAnimeSdkProviderId(provider) || provider === "auto") {
    return NextResponse.json(
      { success: false, error: "Unsupported provider parameter." },
      { status: 400 }
    );
  }

  if (language !== "sub" && language !== "dub") {
    return NextResponse.json(
      { success: false, error: "Unsupported language parameter." },
      { status: 400 }
    );
  }

  if (
    unitId.length > 256 ||
    /[\x00-\x1f\x7f\\]/.test(unitId) ||
    unitId.includes("..")
  ) {
    return NextResponse.json(
      { success: false, error: "Invalid 'unitId' parameter." },
      { status: 400 }
    );
  }

  try {
    const rawStream = await resolveSdkStream(provider, unitId, language);
    const stream = rewriteStreamToSameOriginProxy(rawStream, "/api/anime-sdk/proxy");
    if (!stream.streams.length) {
      return NextResponse.json(
        { success: false, error: "No valid playable streams returned by provider." },
        { status: 502 }
      );
    }
    return NextResponse.json(
      { success: true, stream },
      { headers: { "Cache-Control": "no-store" } }
    );
  } catch (err) {
    if (err instanceof ProxySecurityError) {
      return NextResponse.json(
        { success: false, error: err.message },
        { status: err.status }
      );
    }
    return NextResponse.json(
      { success: false, error: "Failed to resolve stream." },
      { status: 502 }
    );
  }
}
