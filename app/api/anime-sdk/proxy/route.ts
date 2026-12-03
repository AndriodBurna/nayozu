import { NextRequest, NextResponse } from "next/server";
import { ENABLE_ANIMESDK } from "@/lib/features";
import {
  acquireProxyStreamSlot,
  buildSafeCorsHeaders,
  createByteLimitedStream,
  decryptFlixCloudManifest,
  DEFAULT_UPSTREAM_TIMEOUT_MS,
  extractUniqueProxyParams,
  fetchWithSafeRedirects,
  getClientIdentifier,
  getProxySecret,
  getSanitizedHost,
  isBlockedContentType,
  MAX_MANIFEST_BYTES,
  MAX_SEGMENT_BUFFER_BYTES,
  MAX_STREAM_BYTES,
  parseAllowedUpstreamHeaders,
  parseSafeSingleByteRange,
  PROXY_SECURITY_HEADERS,
  ProxySecurityError,
  readBodyWithLimit,
  resolveSafeMediaContentType,
  rewriteHlsManifest,
  sanitizeUpstreamAcceptRanges,
  sanitizeUpstreamContentLength,
  sanitizeUpstreamContentRange,
  unwrapFlixImageSegment,
  validateProxyTargetUrl,
  verifyProxySignature,
} from "@/lib/services/animeSdkProxy";
import { hashRateLimitSubject } from "@/lib/security/clientIdentity";
import { enforceIpRateLimit } from "@/lib/security/rateLimit";

export const dynamic = "force-dynamic";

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

  // Rate limit per hashed client IP (bounded memory mode for high-frequency HLS segments)
  const rate = await enforceIpRateLimit({
    action: "api_proxy",
    headers: request.headers,
  });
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
  let targetUrl: string | null;
  let hParam: string | null;
  let expParam: string | null;
  let sig: string | null;
  try {
    ({ targetUrl, hParam, expParam, sig } = extractUniqueProxyParams(searchParams));
  } catch (err) {
    if (err instanceof ProxySecurityError) {
      return NextResponse.json(
        { error: "Duplicate proxy query parameters are not permitted" },
        { status: err.status, headers: baseHeaders }
      );
    }
    console.error("[Proxy] Unexpected parameter parsing error");
    return NextResponse.json(
      { error: "Failed to parse proxy request parameters" },
      { status: 500, headers: baseHeaders }
    );
  }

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
  const parsedRange = parseSafeSingleByteRange(range, MAX_STREAM_BYTES);
  if (!parsedRange.ok) {
    return NextResponse.json(
      { error: parsedRange.reason },
      { status: 416, headers: baseHeaders }
    );
  }
  if (parsedRange.header) {
    upstreamHeaders["Range"] = parsedRange.header;
  }

  // Acquire bounded concurrency slot per hashed client IP
  const clientIpKey = hashRateLimitSubject("ip", getClientIdentifier(request.headers));
  const releaseSlot = acquireProxyStreamSlot(clientIpKey);
  if (!releaseSlot) {
    return NextResponse.json(
      { error: "Too many concurrent media streams. Please wait a moment." },
      { status: 429, headers: { ...baseHeaders, "Retry-After": "2" } }
    );
  }
  let slotTransferredToStream = false;

  try {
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

    if (upstream.status === 416) {
      await upstream.body?.cancel().catch(() => {});
      const safeCr = sanitizeUpstreamContentRange(upstream.headers.get("content-range"));
      return NextResponse.json(
        { error: "Requested byte range is not satisfiable" },
        {
          status: 416,
          headers: {
            ...baseHeaders,
            ...(safeCr ? { "Content-Range": safeCr } : {}),
          },
        }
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
      const headCl = sanitizeUpstreamContentLength(upstream.headers.get("content-length"), MAX_STREAM_BYTES);
      if (!headCl.ok) {
        return NextResponse.json(
          { error: "Upstream response exceeds size limit" },
          { status: 413, headers: baseHeaders }
        );
      }
      const headHeaders: Record<string, string> = {
        ...baseHeaders,
        "Content-Type": safeHeadCt,
        "Cache-Control": isHls ? "no-store" : "private, max-age=60",
        "Accept-Ranges": sanitizeUpstreamAcceptRanges(upstream.headers.get("accept-ranges")),
      };
      if (headCl.value && !isHls) headHeaders["Content-Length"] = headCl.value;
      const headCr = sanitizeUpstreamContentRange(upstream.headers.get("content-range"));
      if (headCr) headHeaders["Content-Range"] = headCr;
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

    const safeCl = sanitizeUpstreamContentLength(
      upstream.headers.get("content-length"),
      MAX_STREAM_BYTES
    );
    if (!safeCl.ok) {
      await upstream.body?.cancel().catch(() => {});
      return NextResponse.json(
        { error: "Upstream response exceeds size limit" },
        { status: 413, headers: baseHeaders }
      );
    }

    const responseHeaders: Record<string, string> = {
      ...baseHeaders,
      "Content-Type": safeContentType,
      "Cache-Control": "private, max-age=60",
      "Accept-Ranges": sanitizeUpstreamAcceptRanges(upstream.headers.get("accept-ranges")),
    };

    if (safeCl.value) responseHeaders["Content-Length"] = safeCl.value;

    const safeCr = sanitizeUpstreamContentRange(upstream.headers.get("content-range"));
    if (safeCr) responseHeaders["Content-Range"] = safeCr;

    const limitedBody = upstream.body
      ? createByteLimitedStream(upstream.body, MAX_STREAM_BYTES, releaseSlot)
      : null;

    if (limitedBody) {
      slotTransferredToStream = true;
    }

    return new Response(limitedBody, {
      status: upstream.status,
      headers: responseHeaders,
    });
  } finally {
    if (!slotTransferredToStream) {
      releaseSlot();
    }
  }
}
