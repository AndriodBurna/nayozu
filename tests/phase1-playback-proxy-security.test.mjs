import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { registerHooks } from "node:module";
import { pathToFileURL } from "node:url";

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith("@/")) {
      const target = path.resolve(process.cwd(), `${specifier.slice(2)}.ts`);
      return nextResolve(pathToFileURL(target).href, context);
    }
    return nextResolve(specifier, context);
  },
});

const {
  acquireProxyStreamSlot,
  assertSafeResolvedHost,
  buildSafeCorsHeaders,
  buildSignedProxyUrl,
  checkSlidingWindowRateLimit,
  computeProxySignature,
  createByteLimitedStream,
  extractUniqueProxyParams,
  fetchWithSafeRedirects,
  getActiveProxyStreamCount,
  getClientIdentifier,
  getProxySecret,
  getProxyVerificationSecrets,
  isBlockedContentType,
  isBlockedIpAddress,
  parseAllowedUpstreamHeaders,
  parseSafeSingleByteRange,
  pinnedHttpFetch,
  ProxySecurityError,
  readBodyWithLimit,
  resetProxyConcurrencyForTests,
  resetRateLimitStoreForTests,
  resolveSafeMediaContentType,
  rewriteHlsManifest,
  rewriteStreamToSameOriginProxy,
  sanitizeUpstreamAcceptRanges,
  sanitizeUpstreamContentLength,
  sanitizeUpstreamContentRange,
  validateProxyTargetUrl,
  verifyProxySignature,
} = await import("../lib/services/animeSdkProxy.ts");

import {
  buildYouTubeEmbedUrl,
  isAllowedEmbedUrl,
  isSafeClientMediaUrl,
  sanitizeExternalHttpUrl,
} from "../lib/providers/mediaUrlSecurity.ts";

const TEST_SECRET = "a".repeat(64);
const TEST_SECRET_OLD = "b".repeat(64);

test("1. SSRF URL validation rejects localhost, private IPv4/IPv6, IPv4-mapped IPv6, metadata, obfuscated IPs, credentials, bad ports, and unsafe protocols", () => {
  const blockedUrls = [
    // Localhost & internal aliases
    "http://localhost/admin",
    "https://localhost./secret",
    "http://sub.localhost/test",
    "http://127.0.0.1/stream.m3u8",
    "http://127.255.255.254/stream.m3u8",
    "http://0.0.0.0/stream.m3u8",
    "http://ip6-localhost/stream.m3u8",
    "http://service.internal/api",
    "http://printer.local/status",
    "http://redis/keys",
    // Private IPv4 & CGNAT & multicast/reserved
    "http://10.0.0.1/internal",
    "http://172.16.0.1/internal",
    "http://172.31.255.254/internal",
    "http://192.168.1.1/router",
    "http://100.64.0.1/cgnat",
    "http://224.0.0.1/multicast",
    "http://255.255.255.255/broadcast",
    // Cloud metadata & link-local & wildcard DNS rebinding domains
    "http://169.254.169.254/latest/meta-data/",
    "http://100.100.100.200/latest/meta-data/",
    "http://metadata.google.internal/computeMetadata/v1/",
    "http://instance-data.ec2.internal/latest/",
    "http://127.0.0.1.nip.io/stream.m3u8",
    "http://169.254.169.254.sslip.io/latest/meta-data/",
    // IPv6 loopback, ULA (including AWS IMDSv2), link-local, multicast, IPv4-mapped IPv6, NAT64
    "http://[::1]/secret",
    "http://[::]/secret",
    "http://[fc00::1]/secret",
    "http://[fd00:ec2::254]/latest/meta-data/",
    "http://[fd12:3456:789a::1]/secret",
    "http://[fe80::1]/secret",
    "http://[febf::1]/secret",
    "http://[ff02::1]/secret",
    "http://[::ffff:127.0.0.1]/secret",
    "http://[::ffff:169.254.169.254]/latest/meta-data/",
    "http://[::ffff:10.0.0.1]/secret",
    "http://[::ffff:7f00:1]/secret",
    "http://[64:ff9b::169.254.169.254]/latest/meta-data/",
    "http://[2001:db8::1]/doc",
    // Obfuscated IPv4
    "http://2130706433/secret",
    "http://0x7f000001/secret",
    "http://0177.0.0.1/secret",
    "http://127.1/secret",
    // Unsafe protocols
    "file:///etc/passwd",
    "ftp://cdn.example.com/video.mp4",
    "gopher://127.0.0.1:6379/_INFO",
    "javascript:alert(1)",
    "data:text/html,<script>alert(1)</script>",
    // Credentials in URL
    "https://user:pass@cdn.example.com/stream.m3u8",
    "https://admin@cdn.example.com/stream.m3u8",
    // Disallowed non-standard ports
    "http://cdn.example.com:6379/keys",
    "https://cdn.example.com:8443/stream.m3u8",
    "http://cdn.example.com:4000/health",
    // Malformed / control characters / oversized
    "not-a-url",
    "https://cdn.example.com/a\r\nb",
    "https://cdn.example.com/" + "a".repeat(2100),
  ];

  for (const url of blockedUrls) {
    const res = validateProxyTargetUrl(url);
    assert.equal(res.ok, false, `Expected URL to be blocked: ${url}`);
  }

  // Valid public media URLs pass default mode
  assert.equal(validateProxyTargetUrl("https://seiryuu.vid-cdn.xyz/master.m3u8").ok, true);
  assert.equal(validateProxyTargetUrl("https://cdn.example.com:443/ep1.ts").ok, true);
  assert.equal(validateProxyTargetUrl("http://cdn.example.com:80/sub.vtt").ok, true);

  // Strict allowlist mode rejects unlisted domains and raw IPs, allows allowlisted domains
  assert.equal(
    validateProxyTargetUrl("https://unlisted-domain.example/a.m3u8", {
      strictHostAllowlist: true,
    }).ok,
    false
  );
  assert.equal(
    validateProxyTargetUrl("https://1.1.1.1/a.m3u8", {
      strictHostAllowlist: true,
    }).ok,
    false
  );
  assert.equal(
    validateProxyTargetUrl("https://seiryuu.vid-cdn.xyz/a.m3u8", {
      strictHostAllowlist: true,
    }).ok,
    true
  );

  // Direct IP range checks
  assert.equal(isBlockedIpAddress("1.1.1.1"), false);
  assert.equal(isBlockedIpAddress("8.8.8.8"), false);
  assert.equal(isBlockedIpAddress("2606:4700:4700::1111"), false);
  assert.equal(isBlockedIpAddress("169.254.169.254"), true);
  assert.equal(isBlockedIpAddress("fd00:ec2::254"), true);
  assert.equal(isBlockedIpAddress("::ffff:192.168.0.1"), true);
});

test("2. DNS resolution check blocks domains resolving to private, loopback, metadata, or mixed public+private IPs", async () => {
  const blockedDnsCases = [
    [{ address: "127.0.0.1", family: 4 }],
    [{ address: "169.254.169.254", family: 4 }],
    [{ address: "10.0.0.5", family: 4 }],
    [{ address: "::1", family: 6 }],
    [{ address: "fd00:ec2::254", family: 6 }],
    [{ address: "::ffff:127.0.0.1", family: 6 }],
    // Mixed public + private (DNS rebinding / multi-record split) must fail closed
    [
      { address: "93.184.216.34", family: 4 },
      { address: "192.168.1.10", family: 4 },
    ],
  ];

  for (const records of blockedDnsCases) {
    await assert.rejects(
      () => assertSafeResolvedHost("rebind.example.com", async () => records),
      (err) => err instanceof ProxySecurityError && err.status === 403
    );
  }

  // Empty DNS response or lookup failure fails closed
  await assert.rejects(
    () => assertSafeResolvedHost("nxdomain.example.com", async () => []),
    (err) => err instanceof ProxySecurityError && err.status === 502
  );

  // Valid public DNS passes
  const ips = await assertSafeResolvedHost("cdn.example.com", async () => [
    { address: "93.184.216.34", family: 4 },
    { address: "2606:2800:220:1:248:1893:25c8:1946", family: 6 },
  ]);
  assert.deepEqual(ips, ["93.184.216.34", "2606:2800:220:1:248:1893:25c8:1946"]);
});

test("3. Redirect validation blocks redirects to internal/private/metadata IPs, DNS-rebound targets, and excessive redirect chains", async () => {
  // Redirect from public host to AWS IMDS must abort before contacting IMDS
  let fetchCalls = 0;
  await assert.rejects(
    () =>
      fetchWithSafeRedirects("https://public.example.com/start.m3u8", {
        headers: { Origin: "https://public.example.com" },
        lookupFn: async () => [{ address: "93.184.216.34", family: 4 }],
        fetchFn: async () => {
          fetchCalls += 1;
          return new Response(null, {
            status: 302,
            headers: { location: "http://169.254.169.254/latest/meta-data/" },
          });
        },
      }),
    (err) => err instanceof ProxySecurityError && err.status === 403
  );
  assert.equal(fetchCalls, 1, "Must NEVER fetch the blocked redirect destination");

  // Redirect to a public-looking hostname whose DNS resolves to 127.0.0.1 must fail before hop 2
  fetchCalls = 0;
  await assert.rejects(
    () =>
      fetchWithSafeRedirects("https://public.example.com/start.m3u8", {
        headers: {},
        lookupFn: async (hostname) =>
          hostname === "evil-rebind.example.com"
            ? [{ address: "127.0.0.1", family: 4 }]
            : [{ address: "93.184.216.34", family: 4 }],
        fetchFn: async () => {
          fetchCalls += 1;
          return new Response(null, {
            status: 302,
            headers: { location: "https://evil-rebind.example.com/secret" },
          });
        },
      }),
    (err) => err instanceof ProxySecurityError && err.status === 403
  );
  assert.equal(fetchCalls, 1, "Must block DNS-resolved private redirect before fetching hop 2");

  // Excessive redirect chain (> 5 hops) rejected
  fetchCalls = 0;
  await assert.rejects(
    () =>
      fetchWithSafeRedirects("https://public.example.com/hop0", {
        headers: {},
        lookupFn: async () => [{ address: "93.184.216.34", family: 4 }],
        fetchFn: async (u) => {
          fetchCalls += 1;
          return new Response(null, {
            status: 302,
            headers: { location: `${String(u)}x` },
          });
        },
      }),
    (err) => err instanceof ProxySecurityError && err.code === "TOO_MANY_REDIRECTS"
  );
  assert.equal(fetchCalls, 6);

  // Legitimate public redirect succeeds and strips custom Origin across origins
  const seenOrigins = [];
  const okRes = await fetchWithSafeRedirects("https://cdn-a.example.com/master.m3u8", {
    headers: { Origin: "https://cdn-a.example.com", Referer: "https://cdn-a.example.com/" },
    lookupFn: async () => [{ address: "93.184.216.34", family: 4 }],
    fetchFn: async (u, init) => {
      seenOrigins.push(init?.headers?.Origin ?? null);
      if (String(u).includes("cdn-a")) {
        return new Response(null, {
          status: 302,
          headers: { location: "https://cdn-b.example.com/final.m3u8" },
        });
      }
      return new Response("#EXTM3U\n", { status: 200 });
    },
  });
  assert.equal(okRes.finalUrl, "https://cdn-b.example.com/final.m3u8");
  assert.deepEqual(seenOrigins, ["https://cdn-a.example.com", null]);
});

test("4. HMAC-SHA256 v2 enforces fail-closed production secrets, expiration, canonicalization, tampering defense, and key rotation", () => {
  // Production MUST fail closed when secret is unset or weak (< 32 chars)
  assert.equal(getProxySecret({ NODE_ENV: "production" }), null);
  assert.equal(getProxySecret({ NODE_ENV: "production", ANIMESDK_SIGN_SECRET: "short-secret" }), null);
  assert.equal(
    getProxySecret({ NODE_ENV: "production", ANIMESDK_SIGN_SECRET: TEST_SECRET }),
    TEST_SECRET
  );

  // No static fallback string in dev either (ephemeral random hex >= 64 chars)
  const devSecret = getProxySecret({ NODE_ENV: "development" });
  assert.ok(devSecret && devSecret.length >= 64);
  assert.notEqual(devSecret, "nayozu-anime-sdk-hmac-key");

  // Rotation list includes primary + valid previous secret
  const rotationSecrets = getProxyVerificationSecrets({
    NODE_ENV: "production",
    ANIMESDK_SIGN_SECRET: TEST_SECRET,
    ANIMESDK_SIGN_SECRET_PREVIOUS: TEST_SECRET_OLD,
  });
  assert.deepEqual(rotationSecrets, [TEST_SECRET, TEST_SECRET_OLD]);

  const now = 1_750_000_000;
  const target = "https://cdn.example.com/ep1.m3u8";
  const hParam = Buffer.from(JSON.stringify({ Referer: "https://anizone.to/" })).toString("base64");
  const signedUrl = buildSignedProxyUrl("/api/anime-sdk/proxy", target, hParam, {
    secret: TEST_SECRET,
    ttlSeconds: 300,
    nowSeconds: now,
  });
  const parsed = new URL(signedUrl, "http://localhost:3000");
  const exp = parsed.searchParams.get("exp");
  const sig = parsed.searchParams.get("sig");

  // Valid signature passes
  assert.equal(
    verifyProxySignature({
      targetUrl: target,
      hParam,
      expParam: exp,
      sig,
      method: "GET",
      nowSeconds: now + 100,
      secrets: [TEST_SECRET],
    }).ok,
    true
  );

  // Tampering with URL fails
  assert.equal(
    verifyProxySignature({
      targetUrl: "https://cdn.example.com/ep2.m3u8",
      hParam,
      expParam: exp,
      sig,
      nowSeconds: now + 100,
      secrets: [TEST_SECRET],
    }).ok,
    false
  );

  // Tampering with hParam fails
  assert.equal(
    verifyProxySignature({
      targetUrl: target,
      hParam: Buffer.from(JSON.stringify({ Referer: "https://evil.example/" })).toString("base64"),
      expParam: exp,
      sig,
      nowSeconds: now + 100,
      secrets: [TEST_SECRET],
    }).ok,
    false
  );

  // Tampering with exp fails
  assert.equal(
    verifyProxySignature({
      targetUrl: target,
      hParam,
      expParam: String(Number(exp) + 10),
      sig,
      nowSeconds: now + 100,
      secrets: [TEST_SECRET],
    }).ok,
    false
  );

  // Expired signature replay fails
  const expiredCheck = verifyProxySignature({
    targetUrl: target,
    hParam,
    expParam: exp,
    sig,
    nowSeconds: now + 301,
    secrets: [TEST_SECRET],
  });
  assert.equal(expiredCheck.ok, false);
  assert.equal(expiredCheck.reason, "expired");

  // Absurdly far-future exp rejected even if signed
  const farFutureExp = now + 10 * 365 * 24 * 3600;
  const farFutureSig = computeProxySignature(target, hParam, farFutureExp, TEST_SECRET, "GET");
  assert.equal(
    verifyProxySignature({
      targetUrl: target,
      hParam,
      expParam: String(farFutureExp),
      sig: farFutureSig,
      nowSeconds: now,
      secrets: [TEST_SECRET],
    }).ok,
    false
  );

  // Method binding rejects POST for a GET signature
  assert.equal(
    verifyProxySignature({
      targetUrl: target,
      hParam,
      expParam: exp,
      sig,
      method: "POST",
      nowSeconds: now + 10,
      secrets: [TEST_SECRET],
    }).ok,
    false
  );

  // Canonicalization collision defense (url containing "|h=" vs hParam)
  const sigA = computeProxySignature("https://cdn.example.com/a|h=foo", null, now + 60, TEST_SECRET);
  const sigB = computeProxySignature("https://cdn.example.com/a", "foo", now + 60, TEST_SECRET);
  assert.notEqual(sigA, sigB);

  // Key rotation accepts previous secret
  const oldSigned = buildSignedProxyUrl("/api/anime-sdk/proxy", target, null, {
    secret: TEST_SECRET_OLD,
    ttlSeconds: 300,
    nowSeconds: now,
  });
  const oldParsed = new URL(oldSigned, "http://localhost:3000");
  assert.equal(
    verifyProxySignature({
      targetUrl: target,
      hParam: null,
      expParam: oldParsed.searchParams.get("exp"),
      sig: oldParsed.searchParams.get("sig"),
      nowSeconds: now + 10,
      secrets: [TEST_SECRET, TEST_SECRET_OLD],
    }).ok,
    true
  );
});

test("5. Header allowlist blocks header injection, Content-Type validation blocks XSS payloads, and manifest/stream rewriting rejects unsafe URIs", () => {
  const maliciousH = Buffer.from(
    JSON.stringify({
      Referer: "https://anizone.to/watch",
      Origin: "https://anizone.to",
      Host: "169.254.169.254",
      Cookie: "session=stolen",
      Authorization: "Bearer supersecret",
      "X-Forwarded-For": "127.0.0.1",
      "User-Agent": "Evil\r\nX-Injected: true",
      __flixKey: "dGVzdGtleQ==",
    })
  ).toString("base64");

  const parsed = parseAllowedUpstreamHeaders(maliciousH);
  assert.equal(parsed.headers.Referer, "https://anizone.to/watch");
  assert.equal(parsed.headers.Origin, "https://anizone.to");
  assert.equal(parsed.headers.Host, undefined);
  assert.equal(parsed.headers.Cookie, undefined);
  assert.equal(parsed.headers.Authorization, undefined);
  assert.equal(parsed.headers["X-Forwarded-For"], undefined);
  assert.equal(parsed.headers["User-Agent"], undefined, "CRLF-injected User-Agent must be dropped");
  assert.equal(parsed.flixKey, "dGVzdGtleQ==");

  // Private Referer is dropped
  const privateRefH = Buffer.from(
    JSON.stringify({ Referer: "http://127.0.0.1:4000/internal" })
  ).toString("base64");
  assert.equal(parseAllowedUpstreamHeaders(privateRefH).headers.Referer, undefined);

  // Active web content types are blocked (XSS defense)
  for (const badCt of [
    "text/html",
    "text/html; charset=utf-8",
    "image/svg+xml",
    "application/xhtml+xml",
    "text/javascript",
    "application/javascript",
    "application/xml",
  ]) {
    assert.equal(isBlockedContentType(badCt), true, `Must block ${badCt}`);
    assert.equal(resolveSafeMediaContentType(badCt, "https://cdn.example.com/a.ts"), null);
    assert.equal(resolveSafeMediaContentType(badCt, "https://cdn.example.com/sub.vtt"), null);
  }

  // Legitimate media & subtitle content types are allowed
  assert.equal(resolveSafeMediaContentType("video/mp2t", "https://cdn.example.com/seg1.ts"), "video/mp2t");
  assert.equal(resolveSafeMediaContentType("text/vtt", "https://cdn.example.com/en.vtt"), "text/vtt; charset=utf-8");

  // Malicious HLS manifest URIs are NOT signed into proxy URLs
  const evilManifest = [
    "#EXTM3U",
    '#EXT-X-KEY:METHOD=AES-128,URI="http://169.254.169.254/latest/meta-data/"',
    "http://127.0.0.1:6379/secret.ts",
    "file:///etc/passwd",
    "javascript:alert(1)",
    "seg-001.ts",
  ].join("\n");

  const rewritten = rewriteHlsManifest(
    evilManifest,
    "https://cdn.example.com/path/master.m3u8",
    "/api/anime-sdk/proxy",
    null,
    { secret: TEST_SECRET, nowSeconds: 1_750_000_000 }
  );
  assert.ok(!rewritten.includes("169.254.169.254"), "Metadata URI must never be signed");
  assert.ok(!rewritten.includes("127.0.0.1"), "Loopback URI must never be signed");
  assert.ok(!rewritten.includes("file:///"), "File URI must never be signed");
  assert.ok(!rewritten.includes("javascript:"), "JavaScript URI must never be signed");
  assert.ok(
    rewritten.includes("/api/anime-sdk/proxy?url=https%3A%2F%2Fcdn.example.com%2Fpath%2Fseg-001.ts&exp="),
    "Legitimate relative segment must be signed with exp"
  );

  // Compromised provider returning internal/XSS URLs is filtered out before signing
  const rewrittenStream = rewriteStreamToSameOriginProxy(
    {
      type: "video",
      streams: [
        { sourceUrl: "http://169.254.169.254/latest/meta-data/", isHLS: true },
        { sourceUrl: "javascript:alert(1)", isHLS: true },
        {
          sourceUrl: "https://cdn.example.com/master.m3u8",
          isHLS: true,
          headers: { Referer: "https://anizone.to/", Authorization: "Bearer secret" },
          playlistKey: "c2VjcmV0",
          subtitles: [
            { url: "http://127.0.0.1/evil.vtt", label: "Evil", language: "en" },
            { url: "https://cdn.example.com/en.vtt", label: "English", language: "en" },
          ],
        },
      ],
    },
    "/api/anime-sdk/proxy",
    { secret: TEST_SECRET }
  );
  assert.equal(rewrittenStream.streams.length, 1);
  assert.equal(rewrittenStream.streams[0].headers, undefined, "Raw headers must not leak in stream JSON");
  assert.equal(rewrittenStream.streams[0].playlistKey, undefined, "Raw playlistKey must not leak in stream JSON");
  assert.equal(rewrittenStream.streams[0].subtitles?.length, 1);
  assert.ok(rewrittenStream.streams[0].subtitles[0].url.includes("cdn.example.com"));
});

test("6. Size limits, byte-limited streaming, timeouts, rate limiting, and restricted CORS work as expected", async () => {
  // Declared Content-Length over limit rejected (413)
  const bigDeclared = new Response("small", { headers: { "content-length": "9999999" } });
  await assert.rejects(
    () => readBodyWithLimit(bigDeclared, 1024),
    (err) => err instanceof ProxySecurityError && err.status === 413
  );

  // Undisclosed chunked body over limit rejected (413)
  const bigChunked = new Response(
    new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array(600));
        controller.enqueue(new Uint8Array(600));
        controller.close();
      },
    })
  );
  await assert.rejects(
    () => readBodyWithLimit(bigChunked, 1024),
    (err) => err instanceof ProxySecurityError && err.status === 413
  );

  // createByteLimitedStream aborts oversized stream
  const limited = createByteLimitedStream(
    new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array(800));
        controller.enqueue(new Uint8Array(800));
        controller.close();
      },
    }),
    1000
  );
  await assert.rejects(async () => {
    const reader = limited.getReader();
    while (!(await reader.read()).done) {
      // drain
    }
  });

  // Timeout rejects with 504 UPSTREAM_TIMEOUT
  await assert.rejects(
    () =>
      fetchWithSafeRedirects("https://slow.example.com/video.ts", {
        headers: {},
        timeoutMs: 40,
        lookupFn: async () => [{ address: "93.184.216.34", family: 4 }],
        fetchFn: (_u, init) =>
          new Promise((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => {
              const e = new Error("Aborted");
              e.name = "TimeoutError";
              reject(e);
            });
          }),
      }),
    (err) => err instanceof ProxySecurityError && err.status === 504 && err.code === "UPSTREAM_TIMEOUT"
  );

  // Sliding-window rate limiter enforces quota
  resetRateLimitStoreForTests();
  const key = "test:client-1";
  assert.equal(checkSlidingWindowRateLimit(key, 2, 10_000, 1000).allowed, true);
  assert.equal(checkSlidingWindowRateLimit(key, 2, 10_000, 2000).allowed, true);
  const blocked = checkSlidingWindowRateLimit(key, 2, 10_000, 3000);
  assert.equal(blocked.allowed, false);
  assert.ok(blocked.retryAfterSeconds >= 1);
  // After window expires, allowed again
  assert.equal(checkSlidingWindowRateLimit(key, 2, 10_000, 12_000).allowed, true);

  // CORS never emits wildcard `*`
  const evilCors = buildSafeCorsHeaders("https://evil.example", "https://nayozu.app/api/anime-sdk/proxy", {
    NODE_ENV: "production",
    NEXT_PUBLIC_SITE_URL: "https://nayozu.app",
  });
  assert.equal(evilCors["Access-Control-Allow-Origin"], undefined);

  const sameOriginCors = buildSafeCorsHeaders("https://nayozu.app", "https://nayozu.app/api/anime-sdk/proxy", {
    NODE_ENV: "production",
    NEXT_PUBLIC_SITE_URL: "https://nayozu.app",
  });
  assert.equal(sameOriginCors["Access-Control-Allow-Origin"], "https://nayozu.app");
});

test("7. Frontend embed, external link, and client media URL sanitizers reject XSS payloads and insecure schemes", () => {
  // Embed URL allowlist requires HTTPS, no credentials, standard port, trusted domain
  assert.equal(isAllowedEmbedUrl("https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ?rel=0"), true);
  assert.equal(isAllowedEmbedUrl("http://www.youtube-nocookie.com/embed/dQw4w9WgXcQ"), false);
  assert.equal(isAllowedEmbedUrl("javascript:alert(1)"), false);
  assert.equal(isAllowedEmbedUrl("https://user:pass@www.youtube.com/embed/dQw4w9WgXcQ"), false);
  assert.equal(isAllowedEmbedUrl("https://www.youtube.com:8443/embed/dQw4w9WgXcQ"), false);
  assert.equal(isAllowedEmbedUrl("https://evil-youtube.com/embed/dQw4w9WgXcQ"), false);

  // External link sanitizer blocks javascript:, data:, vbscript:, credentials
  assert.equal(sanitizeExternalHttpUrl("javascript:alert(document.cookie)"), null);
  assert.equal(sanitizeExternalHttpUrl("  JaVaScRiPt:alert(1)"), null);
  assert.equal(sanitizeExternalHttpUrl("data:text/html,<script>alert(1)</script>"), null);
  assert.equal(sanitizeExternalHttpUrl("vbscript:msgbox(1)"), null);
  assert.equal(sanitizeExternalHttpUrl("https://user:pass@crunchyroll.com/watch"), null);
  assert.equal(sanitizeExternalHttpUrl("https://www.crunchyroll.com/series/123"), "https://www.crunchyroll.com/series/123");

  // Client media URL validator (for <video> and <track>)
  assert.equal(isSafeClientMediaUrl("/api/anime-sdk/proxy?url=https%3A%2F%2Fcdn.example.com%2Fa.m3u8&exp=1&sig=a"), true);
  assert.equal(isSafeClientMediaUrl("javascript:alert(1)"), false);
  assert.equal(isSafeClientMediaUrl("data:text/vtt;base64,V0VCVlRU"), false);
  assert.equal(isSafeClientMediaUrl("http://insecure.example.com/sub.vtt"), false);

  // YouTube embed ID sanitization prevents path traversal / query injection
  assert.equal(buildYouTubeEmbedUrl("ab"), "");
  assert.equal(
    buildYouTubeEmbedUrl("dQw4w9WgXcQ?evil=1&../foo"),
    "https://www.youtube-nocookie.com/embed/dQw4w9WgXcQevil1foo?rel=0"
  );
});

test("8. No hardcoded signing secret remains in codebase and client bundles are isolated from animeSdkProxy", () => {
  const filesToCheck = [
    "lib/services/animeSdkProxy.ts",
    "app/api/anime-sdk/proxy/route.ts",
    "scripts/anime-sdk-server.mjs",
  ];
  for (const rel of filesToCheck) {
    const src = fs.readFileSync(path.resolve(process.cwd(), rel), "utf8");
    assert.ok(
      !src.includes("nayozu-anime-sdk-hmac-key"),
      `${rel} must not contain the old hardcoded default HMAC key`
    );
    assert.ok(
      !src.includes('searchParams.get("ct")') && !src.includes('q.get("ct")'),
      `${rel} must not honor unsigned client 'ct' Content-Type override`
    );
  }

  // Client components must not import server-only animeSdkService or animeSdkProxy
  for (const clientFile of [
    "components/media-player.tsx",
    "app/test-stream/stream-tester-client.tsx",
  ]) {
    const src = fs.readFileSync(path.resolve(process.cwd(), clientFile), "utf8");
    assert.ok(
      !src.includes("@/lib/services/animeSdkProxy"),
      `${clientFile} must never import server-only animeSdkProxy`
    );
    assert.ok(
      !src.includes("@/lib/services/animeSdkService"),
      `${clientFile} should import client-safe animeSdkTypes instead of server animeSdkService`
    );
  }
});

test("9. Live Next.js Production Server enforces proxy security headers, fails closed without secret, rejects unsafe methods/inputs, hides internal baseUrl, and gates /test-stream", async () => {
  const { spawn } = await import("node:child_process");
  const port = 3498;
  const baseUrl = `http://127.0.0.1:${port}`;
  const nextBin = path.resolve(process.cwd(), "node_modules/next/dist/bin/next");

  const prodSecret = "c".repeat(64);
  const envWithSecret = {
    ...process.env,
    NODE_ENV: "production",
    ANIMESDK_SIGN_SECRET: prodSecret,
  };

  const serverProc = spawn(process.execPath, [nextBin, "start", "-p", String(port)], {
    cwd: process.cwd(),
    stdio: ["ignore", "pipe", "pipe"],
    env: envWithSecret,
  });

  try {
    await new Promise((resolve, reject) => {
      const timeout = setTimeout(
        () => reject(new Error("Timed out waiting for Next.js production server")),
        20000
      );
      serverProc.stdout.on("data", (chunk) => {
        const text = chunk.toString();
        if (text.includes("Ready in") || text.includes(String(port))) {
          clearTimeout(timeout);
          resolve();
        }
      });
      serverProc.on("error", (err) => {
        clearTimeout(timeout);
        reject(err);
      });
    });

    // 1. Unsafe HTTP methods rejected with 405
    for (const method of ["POST", "PUT", "DELETE"]) {
      const res = await fetch(`${baseUrl}/api/anime-sdk/proxy`, { method });
      assert.equal(res.status, 405, `Expected 405 for ${method} on /api/anime-sdk/proxy`);
    }

    // 2. Localhost & metadata SSRF rejected with 403 + security headers + no wildcard CORS
    const ssrfRes = await fetch(
      `${baseUrl}/api/anime-sdk/proxy?url=${encodeURIComponent("http://169.254.169.254/latest/meta-data/")}&exp=9999999999&sig=${"a".repeat(64)}`,
      { headers: { Origin: "https://evil.example" } }
    );
    assert.equal(ssrfRes.status, 403);
    assert.equal(ssrfRes.headers.get("access-control-allow-origin"), null);
    assert.equal(ssrfRes.headers.get("x-content-type-options"), "nosniff");
    assert.equal(ssrfRes.headers.get("x-frame-options"), "DENY");
    assert.match(ssrfRes.headers.get("content-security-policy") || "", /default-src 'none'/);

    // 3. Forged/missing HMAC signature rejected with 401 and no secret leaked in response
    const forgedRes = await fetch(
      `${baseUrl}/api/anime-sdk/proxy?url=${encodeURIComponent("https://cdn.example.com/a.m3u8")}&exp=${Math.floor(Date.now() / 1000) + 300}&sig=${"0".repeat(64)}&ct=text/html`
    );
    assert.equal(forgedRes.status, 401);
    const forgedBody = await forgedRes.text();
    assert.ok(!forgedBody.includes(prodSecret), "Response must never leak signing secret");

    // 4. Expired signed URL rejected with 401
    const expiredTs = Math.floor(Date.now() / 1000) - 60;
    const expiredSig = computeProxySignature("https://cdn.example.com/a.m3u8", null, expiredTs, prodSecret, "GET");
    const expiredRes = await fetch(
      `${baseUrl}/api/anime-sdk/proxy?url=${encodeURIComponent("https://cdn.example.com/a.m3u8")}&exp=${expiredTs}&sig=${expiredSig}`
    );
    assert.equal(expiredRes.status, 401);

    // 5. /api/anime-sdk/providers must NOT expose internal baseUrl
    const provRes = await fetch(`${baseUrl}/api/anime-sdk/providers`);
    assert.equal(provRes.status, 200);
    const provJson = await provRes.json();
    assert.equal(provJson.baseUrl, undefined, "Internal sidecar baseUrl must not be exposed");

    // 6. /api/anime-sdk/resolve validates provider, language, episode, and anilistId
    const badProvRes = await fetch(`${baseUrl}/api/anime-sdk/resolve?title=Frieren&provider=../../etc/passwd`);
    assert.equal(badProvRes.status, 400);
    const badEpRes = await fetch(`${baseUrl}/api/anime-sdk/resolve?title=Frieren&episode=-5`);
    assert.equal(badEpRes.status, 400);
    const badLangRes = await fetch(`${baseUrl}/api/anime-sdk/resolve?title=Frieren&language=jp`);
    assert.equal(badLangRes.status, 400);
    const badIdRes = await fetch(`${baseUrl}/api/anime-sdk/resolve?anilistId=123abc`);
    assert.equal(badIdRes.status, 400);

    // 7. /test-stream returns 404 and /protected does not serve starter page (307 redirect to login / 404 when signed in) in production
    const testStreamRes = await fetch(`${baseUrl}/test-stream`);
    assert.equal(testStreamRes.status, 404, "/test-stream must return 404 to unauthenticated visitors in production");
    const protectedRes = await fetch(`${baseUrl}/protected`, { redirect: "manual" });
    assert.ok(
      protectedRes.status === 404 || protectedRes.status === 307,
      `/protected must not render 200 to unauthenticated visitors in production (got ${protectedRes.status})`
    );

    // 8. HEAD /api/anime-sdk/proxy enforces HMAC (401 on forged signature) instead of 405
    const headForgedRes = await fetch(
      `${baseUrl}/api/anime-sdk/proxy?url=${encodeURIComponent("https://cdn.example.com/a.mp4")}&exp=${Math.floor(Date.now() / 1000) + 300}&sig=${"0".repeat(64)}`,
      { method: "HEAD" }
    );
    assert.equal(headForgedRes.status, 401);

    // 9. Global HSTS and frame-ancestors CSP headers are set
    assert.match(provRes.headers.get("strict-transport-security") || "", /max-age=31536000/);
    assert.match(provRes.headers.get("content-security-policy") || "", /frame-ancestors 'self'/);

    // 10. Next.js /api/anime-sdk/proxy rejects duplicate query params (400) and multi-range headers (416)
    const liveDupRes = await fetch(
      `${baseUrl}/api/anime-sdk/proxy?url=${encodeURIComponent("https://cdn.example.com/a.mp4")}&url=${encodeURIComponent("https://cdn.example.com/b.mp4")}&exp=9999999999&sig=${"0".repeat(64)}`
    );
    assert.equal(liveDupRes.status, 400, "Next.js proxy must reject duplicate url params with 400");

    const liveExp = Math.floor(Date.now() / 1000) + 300;
    const liveTarget = "https://cdn.example.com/range-test.mp4";
    const liveSig = computeProxySignature(liveTarget, null, liveExp, prodSecret, "GET");
    const liveMultiRange = await fetch(
      `${baseUrl}/api/anime-sdk/proxy?url=${encodeURIComponent(liveTarget)}&exp=${liveExp}&sig=${liveSig}`,
      { headers: { Range: "bytes=0-10, 20-30" } }
    );
    assert.equal(liveMultiRange.status, 416, "Next.js proxy must reject multi-range Range header with 416");
  } finally {
    serverProc.kill();
  }
});

test("10. Phase D: pinnedHttpFetch pins socket IP (no second DNS lookup), preserves Host, supports Range 206 seeking and HEAD", async () => {
  const http = await import("node:http");
  const sampleVideoBytes = Buffer.from("0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ");
  let seenHostHeader = null;
  let seenMethods = [];

  const server = http.createServer((req, res) => {
    seenHostHeader = req.headers.host;
    seenMethods.push(req.method);
    const range = req.headers.range;
    if (req.method === "HEAD") {
      res.writeHead(200, {
        "Content-Type": "video/mp4",
        "Content-Length": String(sampleVideoBytes.length),
        "Accept-Ranges": "bytes",
      });
      res.end();
      return;
    }
    if (range === "bytes=0-9") {
      const slice = sampleVideoBytes.subarray(0, 10);
      res.writeHead(206, {
        "Content-Type": "video/mp4",
        "Content-Range": `bytes 0-9/${sampleVideoBytes.length}`,
        "Content-Length": String(slice.length),
        "Accept-Ranges": "bytes",
      });
      res.end(slice);
      return;
    }
    res.writeHead(200, {
      "Content-Type": "application/vnd.apple.mpegurl",
    });
    res.end("#EXTM3U\n#EXT-X-VERSION:3\nseg1.ts\n");
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();

  try {
    // Use an unresolvable public-looking hostname, pinned directly to our local test server IP!
    // If pinnedHttpFetch performed an OS DNS lookup, this request would fail with ENOTFOUND.
    const virtualUrl = new URL(`http://cdn.nonexistent-pinned-test.invalid:${port}/video.mp4`);

    // 1. Range 206 Partial Content seeking
    const rangeRes = await pinnedHttpFetch(
      virtualUrl,
      { address: "127.0.0.1", family: 4 },
      { method: "GET", headers: { Range: "bytes=0-9" } }
    );
    assert.equal(rangeRes.status, 206);
    assert.equal(rangeRes.headers.get("content-range"), `bytes 0-9/${sampleVideoBytes.length}`);
    assert.equal(await rangeRes.text(), "0123456789");
    assert.equal(seenHostHeader, `cdn.nonexistent-pinned-test.invalid:${port}`);

    // 2. HEAD support returns null body and preserves Content-Length & Accept-Ranges
    const headRes = await pinnedHttpFetch(
      virtualUrl,
      { address: "127.0.0.1", family: 4 },
      { method: "HEAD", headers: {} }
    );
    assert.equal(headRes.status, 200);
    assert.equal(headRes.headers.get("content-length"), String(sampleVideoBytes.length));
    assert.equal(headRes.headers.get("accept-ranges"), "bytes");
    assert.equal(await headRes.text(), "");
    assert.deepEqual(seenMethods, ["GET", "HEAD"]);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("11. Phase D: getClientIdentifier resists X-Forwarded-For spoofing and prefers trusted edge headers", () => {
  // Leftmost spoofed IPs in X-Forwarded-For must NOT change client identifier when rightmost proxy IP is constant
  const h1 = new Headers({ "x-forwarded-for": "1.1.1.1, 203.0.113.50" });
  const h2 = new Headers({ "x-forwarded-for": "2.2.2.2, 3.3.3.3, 203.0.113.50" });
  assert.equal(getClientIdentifier(h1, {}), "203.0.113.50");
  assert.equal(getClientIdentifier(h2, {}), "203.0.113.50");

  // Multi-hop reverse proxy configuration (TRUST_PROXY_HOPS=2) picks the right trusted hop
  const h3 = new Headers({ "x-forwarded-for": "9.9.9.9, 198.51.100.42, 10.0.0.5" });
  assert.equal(getClientIdentifier(h3, { TRUST_PROXY_HOPS: "2" }), "198.51.100.42");

  // Trusted platform headers take precedence over spoofed X-Forwarded-For
  const hCf = new Headers({
    "x-forwarded-for": "8.8.8.8",
    "cf-connecting-ip": "198.51.100.77",
  });
  assert.equal(getClientIdentifier(hCf, {}), "198.51.100.77");

  const hVercel = new Headers({
    "x-forwarded-for": "8.8.8.8",
    "x-vercel-forwarded-for": "198.51.100.88",
  });
  assert.equal(getClientIdentifier(hVercel, {}), "198.51.100.88");

  // Garbage / non-IP X-Forwarded-For falls back safely to "local"
  const hJunk = new Headers({ "x-forwarded-for": "not-an-ip, <script>" });
  assert.equal(getClientIdentifier(hJunk, {}), "local");
});

test("12. Phase D: Anivexa providers & sidecar eliminate RCE (vm), shell execution (child_process), /tmp cookie jars, and bind 127.0.0.1 with env scrubbing", () => {
  const megaplaySrc = fs.readFileSync(
    path.join(process.cwd(), "Anivexa-API-main", "extractors", "megaplay.js"),
    "utf8"
  );
  assert.ok(!/runInNewContext|node:vm|from\s+["']vm["']/.test(megaplaySrc), "megaplay.js must not import vm or call runInNewContext");

  const animedunyaSrc = fs.readFileSync(
    path.join(process.cwd(), "Anivexa-API-main", "providers", "animedunya.js"),
    "utf8"
  );
  assert.ok(!/child_process|execSync|execFile/.test(animedunyaSrc), "animedunya.js must not use child_process");
  assert.ok(!/stack:\s*err\.stack/.test(animedunyaSrc), "animedunya.js must not leak stack traces");

  const anidbappSrc = fs.readFileSync(
    path.join(process.cwd(), "Anivexa-API-main", "providers", "anidbapp.js"),
    "utf8"
  );
  assert.ok(!/child_process|execFile|execSync/.test(anidbappSrc), "anidbapp.js must not spawn curl via child_process");
  assert.ok(!anidbappSrc.includes("/tmp/anidbapp_cookies.txt"), "anidbapp.js must not write cookies to /tmp");
  assert.ok(!/stack:\s*err\.stack|Raw-ERROR/.test(anidbappSrc), "anidbapp.js must not leak raw bodies or stack traces");

  const kuhiSrc = fs.readFileSync(
    path.join(process.cwd(), "Anivexa-API-main", "kuhi-race.js"),
    "utf8"
  );
  assert.ok(kuhiSrc.includes("MAX_TITLE_CACHE_ENTRIES"), "kuhi-race.js must bound titleSearchCache");
  assert.ok(kuhiSrc.includes("maxOutputLength"), "kuhi-race.js must bound zlib.gunzipSync output length");

  const sidecarSrc = fs.readFileSync(
    path.join(process.cwd(), "scripts", "anime-sdk-server.mjs"),
    "utf8"
  );
  assert.ok(sidecarSrc.includes('ANIMESDK_BIND_HOST || "127.0.0.1"'), "Sidecar must default bind host to 127.0.0.1");
  assert.ok(sidecarSrc.includes("SENSITIVE_ENV_PREFIXES"), "Sidecar must scrub sensitive parent env vars before loading providers");
  assert.ok(sidecarSrc.includes("ANIMESDK_INTERNAL_TOKEN"), "Sidecar must support optional internal token auth");
  assert.ok(sidecarSrc.includes("pinnedHttpFetch"), "Sidecar proxy must use IP-pinned fetch");
});

test("13. Phase 1 Audit: Redirect security blocks HTTPS->HTTP downgrade, detects redirect loops immediately, strips sensitive cross-origin headers, and blocks DNS rebinding", async () => {
  const publicLookup = async () => [{ address: "93.184.216.34", family: 4 }];

  // 1. HTTPS -> HTTP downgrade MUST be blocked with 403 HTTPS_DOWNGRADE_BLOCKED
  await assert.rejects(
    () =>
      fetchWithSafeRedirects("https://cdn.example.com/start.m3u8", {
        headers: {},
        lookupFn: publicLookup,
        fetchFn: async () =>
          new Response(null, {
            status: 302,
            headers: { location: "http://cdn.example.com/downgraded.m3u8" },
          }),
      }),
    (err) => err instanceof ProxySecurityError && err.status === 403 && err.code === "HTTPS_DOWNGRADE_BLOCKED"
  );

  // 2. Redirect loop (A -> B -> A) MUST fail immediately on hop 2 (before burning maxRedirects=5)
  let loopFetches = 0;
  await assert.rejects(
    () =>
      fetchWithSafeRedirects("https://a.example.com/one", {
        headers: {},
        maxRedirects: 5,
        lookupFn: publicLookup,
        fetchFn: async (url) => {
          loopFetches += 1;
          const next =
            url === "https://a.example.com/one"
              ? "https://b.example.com/two"
              : "https://a.example.com/one";
          return new Response(null, { status: 302, headers: { location: next } });
        },
      }),
    (err) => err instanceof ProxySecurityError && err.code === "REDIRECT_LOOP"
  );
  assert.equal(loopFetches, 2, "Redirect loop must stop immediately upon revisiting a URL");

  // 3. Cross-origin HTTPS redirect strips Origin, Cookie, and Authorization
  const seenHeaders = [];
  const okRedirect = await fetchWithSafeRedirects("https://origin-a.example.com/vid.mp4", {
    headers: {
      Origin: "https://origin-a.example.com",
      Cookie: "session=secret",
      Authorization: "Bearer supersecret",
      Referer: "https://origin-a.example.com/watch",
    },
    lookupFn: publicLookup,
    fetchFn: async (url, init) => {
      seenHeaders.push({ url, headers: { ...(init?.headers || {}) } });
      if (url.startsWith("https://origin-a.example.com")) {
        return new Response(null, {
          status: 302,
          headers: { location: "https://origin-b.example.com/final.mp4" },
        });
      }
      return new Response("ok", { status: 200, headers: { "content-type": "video/mp4" } });
    },
  });
  assert.equal(okRedirect.finalUrl, "https://origin-b.example.com/final.mp4");
  assert.equal(seenHeaders[1].headers.Origin, undefined);
  assert.equal(seenHeaders[1].headers.Cookie, undefined);
  assert.equal(seenHeaders[1].headers.Authorization, undefined);

  // 4. DNS rebinding across redirect hops: hop 1 public IP -> hop 2 resolves to AWS IMDS 169.254.169.254
  let dnsCalls = 0;
  await assert.rejects(
    () =>
      fetchWithSafeRedirects("https://rebind.example.com/step1", {
        headers: {},
        lookupFn: async () => {
          dnsCalls += 1;
          return dnsCalls === 1
            ? [{ address: "93.184.216.34", family: 4 }]
            : [{ address: "169.254.169.254", family: 4 }];
        },
        fetchFn: async () =>
          new Response(null, {
            status: 302,
            headers: { location: "https://rebind.example.com/step2" },
          }),
      }),
    (err) => err instanceof ProxySecurityError && err.status === 403 && err.code === "DNS_BLOCKED_IP"
  );

  // 5. IPv4-translated IPv6 (::ffff:0:0:0/96) blocked
  assert.equal(isBlockedIpAddress("::ffff:0:127.0.0.1"), true);
  assert.equal(isBlockedIpAddress("::ffff:0:169.254.169.254"), true);
});

test("14. Phase 1 Audit: Duplicate query params, Range validation, method binding, Content-Type blocking, client abort, and concurrency slots", async () => {
  // 1. HTTP Parameter Pollution (duplicate url/h/exp/sig) rejected with 400
  assert.throws(
    () =>
      extractUniqueProxyParams(
        new URLSearchParams("url=https://a.example.com/a.mp4&url=https://b.example.com/b.mp4&exp=1&sig=a")
      ),
    (err) => err instanceof ProxySecurityError && err.status === 400 && err.code === "DUPLICATE_QUERY_PARAM"
  );
  assert.throws(
    () => extractUniqueProxyParams(new URLSearchParams("url=https://a.example.com/a.mp4&sig=1&sig=2")),
    (err) => err instanceof ProxySecurityError && err.code === "DUPLICATE_QUERY_PARAM"
  );

  // 2. Method binding: GET-signed URL must fail verification for POST
  const secret = "d".repeat(64);
  const now = 1_800_000_000;
  const exp = now + 300;
  const sig = computeProxySignature("https://cdn.example.com/v.mp4", null, exp, secret, "GET");
  assert.equal(
    verifyProxySignature({
      targetUrl: "https://cdn.example.com/v.mp4",
      expParam: String(exp),
      sig,
      method: "GET",
      nowSeconds: now,
      secrets: [secret],
    }).ok,
    true
  );
  assert.equal(
    verifyProxySignature({
      targetUrl: "https://cdn.example.com/v.mp4",
      expParam: String(exp),
      sig,
      method: "HEAD",
      nowSeconds: now,
      secrets: [secret],
    }).ok,
    true
  );
  assert.equal(
    verifyProxySignature({
      targetUrl: "https://cdn.example.com/v.mp4",
      expParam: String(exp),
      sig,
      method: "POST",
      nowSeconds: now,
      secrets: [secret],
    }).ok,
    false
  );

  // 3. Single byte Range validation rejects multi-range, empty, inverted, and oversized ranges
  assert.deepEqual(parseSafeSingleByteRange("bytes=0-1023"), { ok: true, header: "bytes=0-1023" });
  assert.deepEqual(parseSafeSingleByteRange("bytes=500-"), { ok: true, header: "bytes=500-" });
  assert.deepEqual(parseSafeSingleByteRange("bytes=-256"), { ok: true, header: "bytes=-256" });
  assert.equal(parseSafeSingleByteRange("bytes=0-1, 2-3").ok, false);
  assert.equal(parseSafeSingleByteRange("bytes=-").ok, false);
  assert.equal(parseSafeSingleByteRange("bytes=500-100").ok, false);
  assert.equal(parseSafeSingleByteRange("bytes=0-999999999", 1024).ok, false);
  assert.equal(parseSafeSingleByteRange("items=0-10").ok, false);

  // Content-Range & Content-Length & Accept-Ranges sanitization
  assert.equal(sanitizeUpstreamContentRange("bytes 0-9/100"), "bytes 0-9/100");
  assert.equal(sanitizeUpstreamContentRange("bytes */100"), "bytes */100");
  assert.equal(sanitizeUpstreamContentRange("bytes 50-10/100"), null);
  assert.equal(sanitizeUpstreamContentRange("bytes 0-100/100"), null);
  assert.equal(sanitizeUpstreamContentLength("2048", 1024).ok, false);
  assert.deepEqual(sanitizeUpstreamContentLength("512", 1024), { ok: true, value: "512", bytes: 512 });
  assert.equal(sanitizeUpstreamAcceptRanges("none"), "none");
  assert.equal(sanitizeUpstreamAcceptRanges("evil-header"), "bytes");

  // 4. Expanded blocked Content-Types rejected even on media/subtitle URL paths
  for (const blockedCt of [
    "application/json",
    "text/event-stream",
    "multipart/byteranges; boundary=abc",
    "application/pdf",
    "application/wasm",
    "text/html; charset=utf-8",
    "image/svg+xml",
  ]) {
    assert.equal(isBlockedContentType(blockedCt), true, `Expected ${blockedCt} to be blocked`);
    assert.equal(
      resolveSafeMediaContentType(blockedCt, "https://cdn.example.com/sub.vtt"),
      null,
      `Expected ${blockedCt} to be rejected on .vtt path`
    );
  }

  // 5. Proxy stream concurrency guard caps per-IP slots and releases cleanly on stream close/cancel
  resetProxyConcurrencyForTests();
  const s1 = acquireProxyStreamSlot("ip_1", { maxTotal: 10, maxPerIp: 2 });
  const s2 = acquireProxyStreamSlot("ip_1", { maxTotal: 10, maxPerIp: 2 });
  const s3 = acquireProxyStreamSlot("ip_1", { maxTotal: 10, maxPerIp: 2 });
  assert.ok(s1 && s2 && s3 === null, "Per-IP concurrency cap must reject 3rd concurrent stream");
  assert.equal(getActiveProxyStreamCount(), 2);

  // Wire slot release into createByteLimitedStream and verify client cancel releases both upstream reader and slot
  let upstreamCancelled = false;
  const endlessStream = new ReadableStream({
    pull(controller) {
      controller.enqueue(new Uint8Array(128));
    },
    cancel() {
      upstreamCancelled = true;
    },
  });
  const limited = createByteLimitedStream(endlessStream, 1024, s1);
  const reader = limited.getReader();
  await reader.read();
  await reader.cancel("client disconnected");
  assert.equal(upstreamCancelled, true, "Cancelling downstream must cancel upstream reader");
  assert.equal(getActiveProxyStreamCount(), 1, "Cancelling stream must release concurrency slot");
  s2();
  assert.equal(getActiveProxyStreamCount(), 0);

  // 6. rewriteStreamToSameOriginProxy strips unallowlisted headers from pre-wrapped /proxy? URLs & drops private subtitles
  const evilH = Buffer.from(
    JSON.stringify({ Cookie: "session=hijack", Authorization: "Bearer leak", Referer: "https://cdn.example.com/" })
  ).toString("base64");
  const rewritten = rewriteStreamToSameOriginProxy(
    {
      type: "video",
      streams: [
        {
          sourceUrl: `/proxy?url=${encodeURIComponent("https://cdn.example.com/master.m3u8")}&h=${encodeURIComponent(evilH)}`,
          subtitles: [
            { url: "http://169.254.169.254/latest/meta-data/", label: "Evil", language: "en" },
            { url: "https://cdn.example.com/en.vtt", label: "English", language: "en" },
          ],
        },
      ],
    },
    "/api/anime-sdk/proxy",
    { secret, nowSeconds: now }
  );
  assert.equal(rewritten.streams.length, 1);
  const rewrittenUrl = new URL(rewritten.streams[0].sourceUrl, "http://localhost");
  const decodedH = JSON.parse(Buffer.from(rewrittenUrl.searchParams.get("h") || "", "base64").toString("utf8"));
  assert.equal(decodedH.Cookie, undefined, "Cookie must be stripped before signing hParam");
  assert.equal(decodedH.Authorization, undefined, "Authorization must be stripped before signing hParam");
  assert.equal(decodedH.Referer, "https://cdn.example.com/");
  assert.equal(rewritten.streams[0].subtitles?.length, 1, "Private metadata subtitle URL must be dropped");

  // 7. Client AbortSignal aborts pinnedHttpFetch promptly
  const http = await import("node:http");
  let serverSocketClosed = false;
  const slowServer = http.createServer((_req, res) => {
    res.on("close", () => {
      serverSocketClosed = true;
    });
    // Intentionally never respond (slow upstream)
  });
  await new Promise((resolve) => slowServer.listen(0, "127.0.0.1", resolve));
  const { port } = slowServer.address();
  try {
    const abortCtrl = new AbortController();
    setTimeout(() => abortCtrl.abort(), 40);
    await assert.rejects(() =>
      pinnedHttpFetch(
        new URL(`http://slow.nonexistent.invalid:${port}/hang.mp4`),
        { address: "127.0.0.1", family: 4 },
        { headers: {}, signal: abortCtrl.signal, idleTimeoutMs: 5000 }
      )
    );
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(serverSocketClosed, true, "Client abort must tear down slow upstream socket");
  } finally {
    slowServer.close();
  }
});

test("15. Phase 1 Audit: Provider execution containment (SafeHttpClient blocks curlFetch RCE, Byse PoW bounded, worker.js host-check fixed)", async () => {
  // 1. SafeHttpClient inside scripts/anime-sdk-server.mjs disables anime-sdk curlFetch (execSync RCE)
  const sidecarSrc = fs.readFileSync(path.join(process.cwd(), "scripts", "anime-sdk-server.mjs"), "utf8");
  assert.ok(sidecarSrc.includes("class SafeHttpClient extends HttpClient"));
  assert.ok(sidecarSrc.includes("async curlFetch()"));
  assert.ok(sidecarSrc.includes("new SafeHttpClient()"));
  assert.ok(sidecarSrc.includes('"ANIMESDK_SIGN_SECRET"'), "Sidecar must scrub ANIMESDK_SIGN_SECRET from process.env before importing providers");
  assert.ok(sidecarSrc.includes('"RATE_LIMIT_"'), "Sidecar must scrub RATE_LIMIT_* from process.env before importing providers");

  // 2. Behavioral test: Anivexa Byse extractor refuses unsafe PoW difficulty (prevents infinite CPU DoS)
  const { extractByse } = await import("../Anivexa-API-main/extractors/byse.js");
  await assert.rejects(
    () =>
      extractByse("https://bysesayeveum.com/e/abc123", {
        fetchImpl: async (url) => {
          if (String(url).includes("/embed/details")) {
            return new Response(JSON.stringify({}), { status: 200 });
          }
          if (String(url).includes("/challenge")) {
            return new Response(JSON.stringify({ nonce: "n", difficulty: 64 }), { status: 200 });
          }
          return new Response("{}", { status: 200 });
        },
      }),
    /unsafe Byse PoW difficulty/i
  );

  // 3. Behavioral test: Anivexa proxy/worker.js rejects lookalike domain evil-anidb.app
  const { default: worker } = await import("../Anivexa-API-main/proxy/worker.js");
  const evilRes = await worker.fetch(new Request("https://worker.test/?url=https://evil-anidb.app/secret"));
  assert.equal(evilRes.status, 403, "worker.js must reject suffix-spoofed domain evil-anidb.app");
  const httpRes = await worker.fetch(new Request("https://worker.test/?url=http://anidb.app/insecure"));
  assert.equal(httpRes.status, 403, "worker.js must reject cleartext http:// targets");
});

test("16. Phase 1 Audit: AnimeSDK sidecar boundary enforces internal token auth, blocks unsafe prod 0.0.0.0 bind, rejects duplicate params & multi-range", async () => {
  const { spawn } = await import("node:child_process");
  const sidecarPath = path.resolve(process.cwd(), "scripts/anime-sdk-server.mjs");

  // 1. Production non-loopback bind WITHOUT ANIMESDK_INTERNAL_TOKEN MUST fail closed immediately
  const failClosedCode = await new Promise((resolve) => {
    const p = spawn(process.execPath, [sidecarPath], {
      cwd: process.cwd(),
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        NODE_ENV: "production",
        ANIMESDK_BIND_HOST: "0.0.0.0",
        ANIMESDK_PORT: "4197",
        ANIMESDK_INTERNAL_TOKEN: "",
      },
    });
    p.on("exit", (code) => resolve(code));
  });
  assert.notEqual(failClosedCode, 0, "Sidecar must refuse non-loopback production bind without ANIMESDK_INTERNAL_TOKEN");

  // 2. Start sidecar on 127.0.0.1 with internal token and test live auth + proxy validation
  const port = 4198;
  const token = "t".repeat(48);
  const signSecret = "s".repeat(64);
  const sidecarProc = spawn(process.execPath, [sidecarPath], {
    cwd: process.cwd(),
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env,
      NODE_ENV: "test",
      ANIMESDK_BIND_HOST: "127.0.0.1",
      ANIMESDK_PORT: String(port),
      ANIMESDK_INTERNAL_TOKEN: token,
      ANIMESDK_SIGN_SECRET: signSecret,
      SUPABASE_SERVICE_ROLE_KEY: "should-be-scrubbed-secret",
    },
  });

  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Timed out starting AnimeSDK sidecar")), 15000);
      sidecarProc.stdout.on("data", (chunk) => {
        if (chunk.toString().includes(`127.0.0.1:${port}`)) {
          clearTimeout(timer);
          resolve();
        }
      });
      sidecarProc.on("exit", (code) => {
        clearTimeout(timer);
        reject(new Error(`Sidecar exited early with code ${code}`));
      });
    });

    const base = `http://127.0.0.1:${port}`;
    // Direct unauthenticated request to /providers/status rejected with 401
    const unauth = await fetch(`${base}/providers/status`);
    assert.equal(unauth.status, 401);

    // Wrong token rejected with 401
    const wrongTok = await fetch(`${base}/providers/status`, {
      headers: { "x-animesdk-token": "wrong-token" },
    });
    assert.equal(wrongTok.status, 401);

    // Valid token succeeds with 200
    const authOk = await fetch(`${base}/providers/status`, {
      headers: { "x-animesdk-token": token },
    });
    assert.equal(authOk.status, 200);

    // Duplicate query param on /proxy rejected with 400
    const dupRes = await fetch(
      `${base}/proxy?url=${encodeURIComponent("https://cdn.example.com/a.mp4")}&url=${encodeURIComponent("https://cdn.example.com/b.mp4")}&exp=9999999999&sig=${"0".repeat(64)}`
    );
    assert.equal(dupRes.status, 400);

    // Validly signed /proxy request with multi-range header rejected with 416 BEFORE upstream fetch
    const exp = Math.floor(Date.now() / 1000) + 300;
    const target = "https://cdn.example.com/video.mp4";
    const sig = computeProxySignature(target, null, exp, signSecret, "GET");
    const multiRangeRes = await fetch(
      `${base}/proxy?url=${encodeURIComponent(target)}&exp=${exp}&sig=${sig}`,
      { headers: { Range: "bytes=0-10, 20-30" } }
    );
    assert.equal(multiRangeRes.status, 416, "Sidecar /proxy must reject multi-range requests with 416");
  } finally {
    sidecarProc.kill();
  }
});
