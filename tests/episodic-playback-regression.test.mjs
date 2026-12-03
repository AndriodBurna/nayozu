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
  resolveAnimeStream,
  resetResolutionCacheForTests,
} = await import("../lib/services/animeSdkService.ts");

const {
  isMovieFormat,
  normalizeMediaFormat,
} = await import("../lib/services/moviePlayback.ts");

const {
  extractUniqueProxyParams,
  verifyProxySignature,
} = await import("../lib/services/animeSdkProxy.ts");

const {
  normalizeAnivexaWatchPayload,
  RACE_PROVIDER_ORDER,
} = await import("../Anivexa-API-main/kuhi-race.js");

const ROOT = process.cwd();
const readSource = (rel) => fs.readFileSync(path.resolve(ROOT, rel), "utf8");

function jsonResp(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

test("1. Normal episodic anime request follows /extract/:anilistId episodic API path", async () => {
  resetResolutionCacheForTests();
  const calls = [];

  const mockFetch = async (url) => {
    const u = String(url);
    calls.push(u);
    if (u.endsWith("/health")) {
      return jsonResp({
        status: "ok",
        anivexaProviders: ["anizone", "reanime", "kaa"],
        sdkProviders: ["animeparadise", "anikoto", "megaplay", "allmanga", "gogoanime"],
      });
    }
    if (u.includes("/extract/16498?")) {
      return jsonResp({
        anilist_id: 16498,
        title: "Attack on Titan",
        episode: 1,
        audio: "sub",
        provider: "anizone",
        streams: [
          {
            url: "https://cdn.example.com/aot/ep1/master.m3u8",
            type: "hls",
            quality: "1080p",
          },
        ],
        episodes: {
          sub: [
            { number: 1, title: "To You, in 2000 Years" },
            { number: 2, title: "That Day" },
          ],
          dub: [{ number: 1, title: "To You, in 2000 Years" }],
        },
      });
    }
    return jsonResp({ error: "Not found" }, 404);
  };

  const result = await resolveAnimeStream({
    title: "Shingeki no Kyojin",
    anilistId: 16498,
    mediaFormat: "TV",
    provider: "auto",
    episodeNumber: 1,
    language: "sub",
    fetchImpl: mockFetch,
  });

  assert.equal(result.success, true);
  assert.equal(result.isMovie, false);
  assert.equal(result.provider, "anizone");
  assert.equal(result.anilistId, 16498);
  assert.equal(result.episodes?.length, 2);
  assert.equal(result.activeEpisode?.number, 1);

  const extractCall = calls.find((c) => c.includes("/extract/16498"));
  assert.ok(extractCall, "Must call /extract/16498 for Attack on Titan");
  const parsed = new URL(extractCall);
  assert.equal(parsed.searchParams.get("ep"), "1");
  assert.equal(parsed.searchParams.get("audio"), "sub");
  assert.equal(parsed.searchParams.get("provider"), null);
});

test("2. Format normalization accepts episodic aliases cleanly and never triggers erroneous 400", () => {
  assert.equal(normalizeMediaFormat("TV"), "TV");
  assert.equal(normalizeMediaFormat("TV Series"), "TV");
  assert.equal(normalizeMediaFormat("tv_series"), "TV");
  assert.equal(normalizeMediaFormat("Series"), "TV");
  assert.equal(normalizeMediaFormat("TV-Short"), "TV_SHORT");
  assert.equal(normalizeMediaFormat("OVA"), "OVA");
  assert.equal(normalizeMediaFormat("ONA"), "ONA");
  assert.equal(normalizeMediaFormat("SPECIAL"), "SPECIAL");
  assert.equal(normalizeMediaFormat("MOVIE"), "MOVIE");
  assert.equal(normalizeMediaFormat("Film"), "MOVIE");
  assert.equal(isMovieFormat(normalizeMediaFormat("TV Series")), false);
  assert.equal(isMovieFormat(normalizeMediaFormat("Film")), true);

  // Resolve route allows benign format strings without hard-rejecting episodic playback
  const resolveRouteSrc = readSource("app/api/anime-sdk/resolve/route.ts");
  assert.ok(
    !resolveRouteSrc.includes('Unsupported \'format\' parameter'),
    "Resolve route must not 400-reject benign episodic format strings"
  );

  // Proxy route does not misreport non-ProxySecurityError exceptions as duplicate params
  const proxyRouteSrc = readSource("app/api/anime-sdk/proxy/route.ts");
  assert.match(
    proxyRouteSrc,
    /if \(err instanceof ProxySecurityError\) \{[\s\S]*?Duplicate proxy query parameters are not permitted/
  );
  // Valid single proxy params must pass extractUniqueProxyParams cleanly
  const validParams = extractUniqueProxyParams(
    new URLSearchParams("url=https%3A%2F%2Fcdn.example.com%2Fmaster.m3u8&exp=1796112377&sig=" + "a".repeat(64))
  );
  assert.equal(validParams.targetUrl, "https://cdn.example.com/master.m3u8");
});

test("3. Episodic provider fallback recovers when race returns DASH .mpd or embed-only payload", async () => {
  resetResolutionCacheForTests();
  const requestedPaths = [];

  // Verify kuhi-race.js itself filters out embed-only and DASH (.mpd) payloads
  assert.equal(
    normalizeAnivexaWatchPayload(
      { streams: [{ url: "https://play.vhscdn.to/embed-abc", type: "embed" }] },
      "aniwaves"
    ),
    null,
    "Embed-only payload must not win raceWatch()"
  );
  assert.equal(
    normalizeAnivexaWatchPayload(
      { streams: [{ url: "https://cdn.animeonsen.xyz/video/mp4-dash/abc/1/manifest.mpd", type: "dash" }] },
      "animeonsen"
    ),
    null,
    "DASH .mpd payload must not win raceWatch()"
  );
  assert.equal(RACE_PROVIDER_ORDER[0], "anizone", "Verified HLS provider anizone should lead default race order");

  // Also verify animeSdkService.ts recovers via /watch/anizone if an older sidecar returns .mpd
  const mockFetch = async (url) => {
    const u = String(url);
    requestedPaths.push(new URL(u).pathname);
    if (u.endsWith("/health")) {
      return jsonResp({ status: "ok", anivexaProviders: ["anizone", "reanime", "kaa", "animeonsen"] });
    }
    if (u.includes("/extract/16498")) {
      return jsonResp({
        anilist_id: 16498,
        title: "Attack on Titan",
        episode: 1,
        audio: "sub",
        provider: "animeonsen",
        streams: [
          {
            url: "https://cdn.animeonsen.xyz/video/mp4-dash/abc/1/manifest.mpd",
            type: "mp4",
          },
        ],
        episodes: { sub: [{ number: 1, title: "Episode 1" }], dub: [] },
      });
    }
    if (u.includes("/watch/anizone/16498/sub/anizone-1")) {
      return jsonResp({
        anilistId: 16498,
        episode: 1,
        audio: "sub",
        streams: [
          {
            url: "https://cdn.example.com/anizone/aot-1/master.m3u8",
            type: "hls",
          },
        ],
      });
    }
    return jsonResp({ error: "Not found" }, 404);
  };

  const res = await resolveAnimeStream({
    title: "Shingeki no Kyojin",
    anilistId: 16498,
    mediaFormat: "TV",
    provider: "auto",
    episodeNumber: 1,
    language: "sub",
    fetchImpl: mockFetch,
  });

  assert.equal(res.success, true);
  assert.equal(res.provider, "anizone");
  assert.ok(requestedPaths.includes("/watch/anizone/16498/sub/anizone-1"));
  assert.ok(res.stream?.streams[0]?.sourceUrl.startsWith("/api/anime-sdk/proxy?"));
});

test("4. Episodic fallback falls through from failing Anivexa race to working legacy SDK provider", async () => {
  resetResolutionCacheForTests();

  const mockFetch = async (url) => {
    const u = String(url);
    if (u.endsWith("/health")) {
      return jsonResp({
        status: "ok",
        anivexaProviders: ["anizone", "reanime"],
        sdkProviders: ["anikoto", "animeparadise"],
      });
    }
    if (u.includes("/extract/16498")) {
      return jsonResp({ error: "No working streams found" }, 404);
    }
    // anikoto returns empty search results
    if (u.includes("/search?provider=anikoto")) {
      return jsonResp([]);
    }
    // animeparadise succeeds
    if (u.includes("/search?provider=animeparadise")) {
      return jsonResp([{ id: "animeparadise:aot", title: "Attack on Titan" }]);
    }
    if (u.includes("/content?provider=animeparadise")) {
      return jsonResp([{ id: "animeparadise:ep1", title: "Episode 1", number: 1 }]);
    }
    if (u.includes("/stream?provider=animeparadise")) {
      return jsonResp({
        type: "video",
        streams: [{ sourceUrl: "https://stream.example.com/aot/ep1.m3u8", isHLS: true, quality: "1080p" }],
      });
    }
    return jsonResp({ error: "Not found" }, 404);
  };

  const res = await resolveAnimeStream({
    title: "Shingeki no Kyojin",
    anilistId: 16498,
    mediaFormat: "TV",
    provider: "auto",
    episodeNumber: 1,
    language: "sub",
    fetchImpl: mockFetch,
  });

  assert.equal(res.success, true);
  assert.equal(res.provider, "animeparadise");
  assert.equal(res.isMovie, false);
  const signedUrl = res.stream?.streams[0]?.sourceUrl;
  assert.ok(signedUrl?.startsWith("/api/anime-sdk/proxy?"));

  // Verify the emitted proxy URL has a valid v2 HMAC signature
  const parsed = new URL(signedUrl, "http://localhost");
  const sigCheck = verifyProxySignature({
    targetUrl: parsed.searchParams.get("url") || "",
    hParam: parsed.searchParams.get("h"),
    expParam: parsed.searchParams.get("exp"),
    sig: parsed.searchParams.get("sig"),
    method: "GET",
  });
  assert.equal(sigCheck.ok, true, "Signed episodic stream URL must pass v2 HMAC verification");
});

test("5. All-provider episodic failure returns clean unavailable state without leaking internals", async () => {
  resetResolutionCacheForTests();

  const mockFetch = async (url) => {
    const u = String(url);
    if (u.endsWith("/health")) {
      return jsonResp({
        status: "ok",
        anivexaProviders: ["anizone"],
        sdkProviders: ["anikoto"],
      });
    }
    if (u.includes("/extract/")) {
      return jsonResp({ error: "No working streams found" }, 404);
    }
    if (u.includes("/search?provider=anikoto")) {
      return jsonResp([]);
    }
    return jsonResp({ error: "Not found" }, 404);
  };

  const res = await resolveAnimeStream({
    title: "Nonexistent Show",
    anilistId: 9999999,
    mediaFormat: "TV",
    provider: "auto",
    episodeNumber: 1,
    language: "sub",
    fetchImpl: mockFetch,
  });

  assert.equal(res.success, false);
  assert.equal(res.isMovie, false);
  assert.equal(res.unavailableReason, "no_results");
  assert.ok(res.error && !res.error.includes("stack"));
  assert.ok(Array.isArray(res.attempts) && res.attempts.length >= 2);
});

test("6. Movies remain strictly isolated from episodic providers even when sidecar is online", async () => {
  resetResolutionCacheForTests();
  let sidecarCalls = 0;

  const mockFetch = async () => {
    sidecarCalls++;
    return jsonResp({ status: "ok" });
  };

  const res = await resolveAnimeStream({
    title: "Kimi no Na wa.",
    titleEnglish: "Your Name.",
    anilistId: 21519,
    mediaFormat: "MOVIE",
    episodeNumber: 1,
    provider: "auto",
    language: "sub",
    fetchImpl: mockFetch,
  });

  assert.equal(sidecarCalls, 0, "Movie resolution must NEVER touch episodic sidecar endpoints");
  assert.equal(res.success, false);
  assert.equal(res.isMovie, true);
  assert.equal(res.unavailableReason, "no_authorized_movie_provider");
});

test("7. Concurrent episodic deduplication coalesces without aborting valid playback", async () => {
  resetResolutionCacheForTests();
  let extractCalls = 0;

  const mockFetch = async (url) => {
    const u = String(url);
    if (u.endsWith("/health")) {
      return jsonResp({ status: "ok", anivexaProviders: ["anizone"] });
    }
    if (u.includes("/extract/16498")) {
      extractCalls++;
      await new Promise((r) => setTimeout(r, 50));
      return jsonResp({
        anilist_id: 16498,
        title: "Attack on Titan",
        episode: 1,
        audio: "sub",
        provider: "anizone",
        streams: [{ url: "https://cdn.example.com/aot/ep1.m3u8", type: "hls" }],
        episodes: { sub: [{ number: 1, title: "Episode 1" }], dub: [] },
      });
    }
    return jsonResp({ error: "Not found" }, 404);
  };

  const [r1, r2, r3] = await Promise.all([
    resolveAnimeStream({
      title: "Shingeki no Kyojin",
      anilistId: 16498,
      mediaFormat: "TV",
      provider: "auto",
      episodeNumber: 1,
      language: "sub",
      fetchImpl: mockFetch,
    }),
    resolveAnimeStream({
      title: "Shingeki no Kyojin",
      anilistId: 16498,
      mediaFormat: "TV",
      provider: "auto",
      episodeNumber: 1,
      language: "sub",
      fetchImpl: mockFetch,
    }),
    resolveAnimeStream({
      title: "Shingeki no Kyojin",
      anilistId: 16498,
      mediaFormat: "TV",
      provider: "auto",
      episodeNumber: 1,
      language: "sub",
      fetchImpl: mockFetch,
    }),
  ]);

  assert.equal(extractCalls, 1, "Concurrent identical episodic calls must coalesce into 1 sidecar call");
  assert.equal(r1.success, true);
  assert.equal(r2.success, true);
  assert.equal(r3.success, true);
  assert.equal(r1.stream?.streams[0]?.sourceUrl, r2.stream?.streams[0]?.sourceUrl);
});

test("8. Transient timeout/502 errors are never cached and do not poison subsequent normal requests", async () => {
  resetResolutionCacheForTests();
  let extractAttempt = 0;

  const mockFetch = async (url) => {
    const u = String(url);
    if (u.endsWith("/health")) {
      return jsonResp({ status: "ok", anivexaProviders: ["anizone"], sdkProviders: [] });
    }
    if (u.includes("/extract/16498")) {
      extractAttempt += 1;
      if (extractAttempt === 1) {
        const timeoutErr = new Error("The operation timed out");
        timeoutErr.name = "TimeoutError";
        throw timeoutErr;
      }
      return jsonResp({
        anilist_id: 16498,
        title: "Attack on Titan",
        episode: 4,
        audio: "sub",
        provider: "anizone",
        streams: [{ url: "https://cdn.example.com/aot/ep4/master.m3u8", type: "hls" }],
        episodes: { sub: [{ number: 4, title: "The Night of the Closing Ceremony" }], dub: [] },
      });
    }
    return jsonResp({ error: "Not found" }, 404);
  };

  // First call times out -> honest timeout reason, NOT cached
  const first = await resolveAnimeStream({
    title: "Shingeki no Kyojin",
    anilistId: 16498,
    mediaFormat: "TV",
    provider: "auto",
    episodeNumber: 4,
    language: "sub",
    fetchImpl: mockFetch,
  });
  assert.equal(first.success, false);
  assert.equal(first.unavailableReason, "timeout");

  // Second call WITHOUT bypassCache succeeds immediately instead of hitting poisoned negative cache
  const second = await resolveAnimeStream({
    title: "Shingeki no Kyojin",
    anilistId: 16498,
    mediaFormat: "TV",
    provider: "auto",
    episodeNumber: 4,
    language: "sub",
    fetchImpl: mockFetch,
  });
  assert.equal(second.success, true);
  assert.equal(second.provider, "anizone");
  assert.equal(extractAttempt, 2);

  // Resolve route maps episodic timeout cleanly to HTTP 504
  const resolveRouteSrc = readSource("app/api/anime-sdk/resolve/route.ts");
  assert.match(resolveRouteSrc, /unavailableReason === "timeout"\s*\?\s*504/);
});

test("9. Slow legacy fallback provider does not block fast working legacy provider, and bypassCache retries coalesce", async () => {
  resetResolutionCacheForTests();
  let bypassExtractCalls = 0;

  const mockFetch = async (url, init = {}) => {
    const u = String(url);
    if (u.endsWith("/health")) {
      return jsonResp({
        status: "ok",
        anivexaProviders: ["anizone"],
        sdkProviders: ["animeparadise", "allmanga"],
      });
    }
    if (u.includes("/extract/16498")) {
      bypassExtractCalls += 1;
      return jsonResp({ error: "No streams" }, 404);
    }
    // First legacy provider (animeparadise) hangs until aborted
    if (u.includes("provider=animeparadise")) {
      return new Promise((_, reject) => {
        init?.signal?.addEventListener("abort", () => {
          const e = new Error("Aborted");
          e.name = "AbortError";
          reject(e);
        });
      });
    }
    // Second legacy provider (allmanga) succeeds quickly
    if (u.includes("/search?provider=allmanga")) {
      return jsonResp([{ id: "am-16498", title: "Attack on Titan" }]);
    }
    if (u.includes("/content?provider=allmanga")) {
      return jsonResp([{ id: "am-ep-4", title: "Episode 4", number: 4 }]);
    }
    if (u.includes("/stream?provider=allmanga")) {
      return jsonResp({
        type: "video",
        streams: [{ sourceUrl: "https://cdn.example.com/allmanga/ep4.m3u8", isHLS: true }],
      });
    }
    return jsonResp({ error: "Not found" }, 404);
  };

  const t0 = Date.now();
  const [r1, r2] = await Promise.all([
    resolveAnimeStream({
      title: "Attack on Titan",
      anilistId: 16498,
      mediaFormat: "TV",
      provider: "auto",
      episodeNumber: 4,
      language: "dub",
      bypassCache: true,
      fetchImpl: mockFetch,
    }),
    resolveAnimeStream({
      title: "Attack on Titan",
      anilistId: 16498,
      mediaFormat: "TV",
      provider: "auto",
      episodeNumber: 4,
      language: "dub",
      bypassCache: true,
      fetchImpl: mockFetch,
    }),
  ]);
  const elapsedMs = Date.now() - t0;

  assert.equal(r1.success, true);
  assert.equal(r2.success, true);
  assert.equal(r1.provider, "allmanga");
  assert.equal(bypassExtractCalls, 1, "Concurrent bypassCache retries must coalesce instead of looping");
  assert.ok(elapsedMs < 2000, `Fast provider must win immediately without waiting on hung provider (took ${elapsedMs}ms)`);
});
