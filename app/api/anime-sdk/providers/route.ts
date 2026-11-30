import { NextRequest, NextResponse } from "next/server";
import { checkSdkHealth, ANIMESDK_PROVIDERS } from "@/lib/services/animeSdkService";
import {
  checkSlidingWindowRateLimit,
  getClientIdentifier,
} from "@/lib/services/animeSdkProxy";
import { ENABLE_ANIMESDK } from "@/lib/features";

export const dynamic = "force-dynamic";

export async function GET(request: NextRequest) {
  if (!ENABLE_ANIMESDK) {
    return NextResponse.json(
      { error: "AnimeSDK is currently disabled via feature flag." },
      { status: 403 }
    );
  }

  const clientId = getClientIdentifier(request.headers);
  const rate = checkSlidingWindowRateLimit(`providers:${clientId}`, 60, 60_000);
  if (!rate.allowed) {
    return NextResponse.json(
      { error: "Too many requests. Please try again shortly." },
      { status: 429, headers: { "Retry-After": String(rate.retryAfterSeconds) } }
    );
  }

  const health = await checkSdkHealth();

  const providers = ANIMESDK_PROVIDERS.map((p) => {
    if (p.id === "auto") {
      return {
        ...p,
        available: health.ok,
        status: health.ok ? "available" : "offline",
      };
    }
    const isRegistered = health.providers.includes(p.id);
    const rankInfo = health.latencyRanking?.find((r) => r.name === p.id);
    return {
      ...p,
      available: health.ok && isRegistered,
      status: !health.ok ? "offline" : isRegistered ? "available" : "unregistered",
      ...(rankInfo ? { emaSeconds: rankInfo.ema_seconds } : {}),
    };
  });

  // Never leak internal server baseUrl / local topology to browsers
  return NextResponse.json(
    {
      serverOnline: health.ok,
      proxyEnabled: health.proxy,
      latencyRanking: health.latencyRanking,
      providers,
    },
    { headers: { "Cache-Control": "no-store" } }
  );
}
