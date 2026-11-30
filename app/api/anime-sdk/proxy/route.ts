import { NextRequest, NextResponse } from "next/server";
import { ENABLE_ANIMESDK } from "@/lib/features";
import {
  buildSafeCorsHeaders,
  checkSlidingWindowRateLimit,
  createByteLimitedStream,
  decryptFlixCloudManifest,
  DEFAULT_UPSTREAM_TIMEOUT_MS,
  fetchWithSafeRedirects,
  getClientIdentifier,
  getProxySecret,
  getSanitizedHost,
  isBlockedContentType,
  MAX_MANIFEST_BYTES,
  MAX_SEGMENT_BUFFER_BYTES,
  MAX_STREAM_BYTES,
  parseAllowedUpstreamHeaders,
  PROXY_SECURITY_HEADERS,
  ProxySecurityError,
  readBodyWithLimit,
  resolveSafeMediaContentType,
  rewriteHlsManifest,
  unwrapFlixImageSegment,
  validateProxyTargetUrl,
  verifyProxySignature,
} from "@/lib/services/animeSdkProxy";

export const dynamic = "force-dynamic";

const PROXY_RATE_LIMIT = 300;
const PROXY_RATE_WINDOW_MS = 60_000;
const SAFE_RANGE_PATTERN = /^bytes=\d*-\d*(?:,\s*\d*-\d*)*$/;

export async function OPTIONS(request: NextRequest) {
  const corsHeaders = buildSafeCorsHeaders(
    request.headers.get("origin"),
    request.url
  );
  return new Response(null, {
    status: 204,
    headers: {
      ...corsHeaders,
      ...PROXY_SECURITY_HEADERS,
    },
  });
}

export async function GET(request: NextRequest) {
  return handleProxyRequest(request, "GET");
}

export async function HEAD(request: NextRequest) {
  return handleProxyRequest(request, "HEAD");
}

async function handleProxyRequest(request: NextRequest, method: "GET" | "HEAD") {
  const corsHeaders = buildSafeCorsHeaders(
    request.headers.get("origin"),
    request.url
  );
  const baseHeaders: Record<string, string> = {
    ...corsHeaders,
    ...PROXY_SECURITY_HEADERS,
  };

  if (!ENABLE_ANIMESDK) {
    return NextResponse.json(
      { error: "Streaming proxy is disabled" },
      { status: 403, headers: baseHeaders }
    );
  }

  // Rate limit per client IP while preserving guest playback
  const clientId = getClientIdentifier(request.headers);
  const rate = checkSlidingWindowRateLimit(
    `proxy:${clientId}`,
    PROXY_RATE_LIMIT,
    PROXY_RATE_WINDOW_MS
  );
  if (!rate.allowed) {
    return NextResponse.json(
      { error: "Too many proxy requests. Please slow down." },
      {
        status: 429,
        headers: {
          ...baseHeaders,
          "Retry-After": String(rate.retryAfterSeconds),
        },
      }
    );
  }

  const { searchParams } = new URL(request.url);
  const targetUrl = searchParams.get("url");
  const hParam = searchParams.get("h");
  const expParam = searchParams.get("exp");
  const sig = searchParams.get("sig");

  // 1. Validate URL param
  if (!targetUrl) {
    return NextResponse.json(
      { error: "Missing required 'url' parameter" },
      { status: 400, headers: baseHeaders }
    );
  }

  const sanitizedHost = getSanitizedHost(targetUrl);

  // 2. Enforce target URL SSRF & protocol/port/credential rules
  const targetCheck = validateProxyTargetUrl(targetUrl);
  if (!targetCheck.ok) {
    console.warn(`[Proxy] 403 Forbidden: Host [${sanitizedHost}] rejected`);
    return NextResponse.json(
      { error: "Target URL is not permitted" },
      { status: 403, headers: baseHeaders }
    );
  }

  // 3. Enforce v2 expiring HMAC-SHA256 signature verification
  const sigResult = verifyProxySignature({
    targetUrl,
    hParam,
    expParam,
    sig,
    method,
  });

  if (!sigResult.ok) {
    if (sigResult.reason === "secret_unconfigured") {
      console.error("[Proxy] 503 Service Unavailable: Signing secret not configured");
      return NextResponse.json(
        { error: "Streaming proxy is not configured" },
        { status: 503, headers: baseHeaders }
      );
    }
    const status = 401;
    const msg =
      sigResult.reason === "expired"
        ? "Proxy signature has expired"
        : "Invalid or missing proxy signature";
    console.warn(`[Proxy] 401 Unauthorized (${sigResult.reason}) for host [${sanitizedHost}]`);
    return NextResponse.json({ error: msg }, { status, headers: baseHeaders });
  }

  // 4. Parse strictly allowlisted upstream headers
  let flixKey: string | null = null;
  let parsedAllowedHeaders: Record<string, string> = {};
  try {
    const parsed = parseAllowedUpstreamHeaders(hParam);
    parsedAllowedHeaders = parsed.headers;
    flixKey = parsed.flixKey;
  } catch (err) {
    const status = err instanceof ProxySecurityError ? err.status : 400;
    return NextResponse.json(
      { error: "Invalid proxy header payload" },
      { status, headers: baseHeaders }
    );
  }

  const upstreamHeaders: Record<string, string> = {
    Accept: "*/*",
    "User-Agent":
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36",
    "Accept-Language": "en-US,en;q=0.9",
    "Accept-Encoding": "identity",
    ...parsedAllowedHeaders,
  };

  const range = request.headers.get("range");
  if (range && range.length <= 128 && SAFE_RANGE_PATTERN.test(range)) {
    upstreamHeaders["Range"] = range;
  }

  // 5. Fetch from upstream provider with DNS-pinned IP & manual redirect validation
  let upstream: Response;
  let finalUrl: string;
  try {
    const fetched = await fetchWithSafeRedirects(targetUrl, {
      method,
      headers: upstreamHeaders,
      signal: request.signal,
      timeoutMs: DEFAULT_UPSTREAM_TIMEOUT_MS,
    });
    upstream = fetched.response;
    finalUrl = fetched.finalUrl;
  } catch (err) {
    if (err instanceof ProxySecurityError) {
      console.warn(`[Proxy] ${err.status} (${err.code}) for host [${sanitizedHost}]`);
      return NextResponse.json(
        { error: err.message },
        { status: err.status, headers: baseHeaders }
      );
    }
    console.error(`[Proxy] Upstream fetch error for host [${sanitizedHost}]`);
    return NextResponse.json(
      { error: "Upstream fetch failed" },
      { status: 502, headers: baseHeaders }
    );
  }

  if (!upstream.ok) {
    await upstream.body?.cancel().catch(() => {});
    console.warn(`[Proxy] Upstream HTTP ${upstream.status} from host [${sanitizedHost}]`);
    return NextResponse.json(
      { error: upstream.status === 404 ? "Upstream media not found" : "Upstream media unavailable" },
      { status: upstream.status === 404 ? 404 : 502, headers: baseHeaders }
    );
  }

  const ct = upstream.headers.get("content-type") || "";
  const cleanUrl = finalUrl.split("?")[0].toLowerCase();
  const isHls =
    ct.toLowerCase().includes("mpegurl") ||
    cleanUrl.endsWith(".m3u8") ||
    Boolean(flixKey && cleanUrl.includes("playlist"));

  if (method === "HEAD") {
    const safeHeadCt = isHls
      ? "application/vnd.apple.mpegurl; charset=utf-8"
      : resolveSafeMediaContentType(ct, cleanUrl);
    if (!safeHeadCt || (isHls && isBlockedContentType(ct) && !flixKey)) {
      return NextResponse.json(
        { error: "Upstream returned disallowed content type" },
        { status: 415, headers: baseHeaders }
      );
    }
    const headHeaders: Record<string, string> = {
      ...baseHeaders,
      "Content-Type": safeHeadCt,
      "Cache-Control": isHls ? "no-store" : "private, max-age=60",
    };
    const headCl = upstream.headers.get("content-length");
    if (headCl && !isHls) headHeaders["Content-Length"] = headCl;
    const headCr = upstream.headers.get("content-range");
    if (headCr) headHeaders["Content-Range"] = headCr;
    const headAr = upstream.headers.get("accept-ranges");
    headHeaders["Accept-Ranges"] = headAr || "bytes";
    return new Response(null, {
      status: upstream.status,
      headers: headHeaders,
    });
  }

  // Always use a fixed same-origin path for rewritten manifest URIs (never trust Host header)
  const proxyBase = "/api/anime-sdk/proxy";

  // 6. Handle HLS manifest rewriting with bounded read, content validation & fresh v2 signatures
  if (isHls) {
    if (isBlockedContentType(ct) && !flixKey) {
      await upstream.body?.cancel().catch(() => {});
      return NextResponse.json(
        { error: "Upstream returned disallowed content type for manifest" },
        { status: 415, headers: baseHeaders }
      );
    }

    let rawBuf: Buffer;
    try {
      rawBuf = await readBodyWithLimit(upstream, MAX_MANIFEST_BYTES);
    } catch (err) {
      const status = err instanceof ProxySecurityError ? err.status : 502;
      return NextResponse.json(
        { error: err instanceof ProxySecurityError ? err.message : "Failed to read manifest" },
        { status, headers: baseHeaders }
      );
    }

    const decryptedManifest = decryptFlixCloudManifest(rawBuf, flixKey);
    if (!decryptedManifest.startsWith("#EXTM3U")) {
      return NextResponse.json(
        { error: "Upstream response is not a valid HLS manifest" },
        { status: 502, headers: baseHeaders }
      );
    }

    const secret = getProxySecret();
    if (!secret) {
      return NextResponse.json(
        { error: "Streaming proxy is not configured" },
        { status: 503, headers: baseHeaders }
      );
    }

    const rewritten = rewriteHlsManifest(
      decryptedManifest,
      finalUrl,
      proxyBase,
      hParam,
      { secret }
    );

    return new Response(rewritten, {
      status: upstream.status,
      headers: {
        ...baseHeaders,
        "Content-Type": "application/vnd.apple.mpegurl; charset=utf-8",
        "Cache-Control": "no-store",
      },
    });
  }

  // 6b. Handle FlixCloud HD-2 PNG/WebP-wrapped MPEG-TS segments with bounded read
  const mightBeFlixImageSegment =
    cleanUrl.endsWith(".png") ||
    cleanUrl.endsWith(".webp") ||
    ct.toLowerCase().includes("image/png") ||
    ct.toLowerCase().includes("image/webp");

  if (
    mightBeFlixImageSegment &&
    (flixKey ||
      sanitizedHost.includes("flix") ||
      upstreamHeaders.Referer?.includes("flix"))
  ) {
    let rawBuf: Buffer;
    try {
      rawBuf = await readBodyWithLimit(upstream, MAX_SEGMENT_BUFFER_BYTES);
    } catch (err) {
      const status = err instanceof ProxySecurityError ? err.status : 502;
      return NextResponse.json(
        { error: err instanceof ProxySecurityError ? err.message : "Failed to read segment" },
        { status, headers: baseHeaders }
      );
    }

    const { body, unwrapped } = unwrapFlixImageSegment(rawBuf);
    if (unwrapped) {
      return new Response(new Uint8Array(body), {
        status: upstream.status,
        headers: {
          ...baseHeaders,
          "Content-Type": "video/mp2t",
          "Content-Length": String(body.length),
          "Cache-Control": "private, max-age=60",
        },
      });
    }

    const fallbackCt = resolveSafeMediaContentType(ct, cleanUrl);
    if (!fallbackCt) {
      return NextResponse.json(
        { error: "Upstream returned disallowed content type" },
        { status: 415, headers: baseHeaders }
      );
    }

    return new Response(new Uint8Array(rawBuf), {
      status: upstream.status,
      headers: {
        ...baseHeaders,
        "Content-Type": fallbackCt,
        "Content-Length": String(rawBuf.length),
      },
    });
  }

  // 7. Non-HLS responses (video segments, subtitle tracks, encryption keys)
  // Never trust client-supplied Content-Type override (`ct` query param removed).
  const safeContentType = resolveSafeMediaContentType(ct, cleanUrl);
  if (!safeContentType) {
    await upstream.body?.cancel().catch(() => {});
    console.warn(`[Proxy] 415 Disallowed content type from host [${sanitizedHost}]`);
    return NextResponse.json(
      { error: "Upstream returned disallowed content type" },
      { status: 415, headers: baseHeaders }
    );
  }

  const cl = upstream.headers.get("content-length");
  if (cl) {
    const declaredBytes = Number.parseInt(cl, 10);
    if (Number.isFinite(declaredBytes) && declaredBytes > MAX_STREAM_BYTES) {
      await upstream.body?.cancel().catch(() => {});
      return NextResponse.json(
        { error: "Upstream response exceeds size limit" },
        { status: 413, headers: baseHeaders }
      );
    }
  }

  const responseHeaders: Record<string, string> = {
    ...baseHeaders,
    "Content-Type": safeContentType,
    "Cache-Control": "private, max-age=60",
  };

  if (cl) responseHeaders["Content-Length"] = cl;

  const cr = upstream.headers.get("content-range");
  if (cr) responseHeaders["Content-Range"] = cr;

  const ar = upstream.headers.get("accept-ranges");
  responseHeaders["Accept-Ranges"] = ar || "bytes";

  const limitedBody = upstream.body
    ? createByteLimitedStream(upstream.body, MAX_STREAM_BYTES)
    : null;

  return new Response(limitedBody, {
    status: upstream.status,
    headers: responseHeaders,
  });
}
