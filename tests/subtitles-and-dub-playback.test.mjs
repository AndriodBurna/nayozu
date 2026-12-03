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
  buildSignedProxyUrl,
  fetchWithSafeRedirects,
  parseAllowedUpstreamHeaders,
  ProxySecurityError,
  resolveSafeMediaContentType,
  validateProxyTargetUrl,
  verifyProxySignature,
} = await import("../lib/services/animeSdkProxy.ts");

const {
  DEFAULT_SUBTITLE_PREFERENCES,
  detectSubtitleFormat,
  getActiveCuesAtTime,
  normalizeExternalSubtitleTracks,
  parseAssSubtitleContent,
  parseSubtitleContent,
  resolveInitialSubtitleTrackId,
  selectHlsAudioTrackIndex,
} = await import("../lib/subtitles/subtitles.ts");

const {
  normalizeAnivexaWatchPayload,
} = await import("../Anivexa-API-main/kuhi-race.js");

const ROOT = process.cwd();
const readSource = (rel) => fs.readFileSync(path.resolve(ROOT, rel), "utf8");
const TEST_SECRET = "0123456789abcdef0123456789abcdef";

function jsonResp(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

test("1 & 2. Sub resolution preserves supported subtitle tracks (VTT, SRT, ASS), drops binary .sup, and signs proxy URLs", async () => {
  resetResolutionCacheForTests();

  // Verify Anivexa payload normalization preserves ASS/SRT labels and drops binary .sup
  const normalizedWatch = normalizeAnivexaWatchPayload(
    {
      streams: [
        {
          url: "https://seiryuu.vid-cdn.xyz/ep3/master.m3u8",
          type: "hls",
          server: "AniZone",
          subtitles: [
            {
              url: "https://seiryuu.vid-cdn.xyz/ep3/subtitles/0_en.ass",
              label: "English [MTBB]",
              srclang: "en",
              format: "ass",
              default: true,
            },
            {
              url: "https://fetch1.subtites4you.com/ep3/eng_10.srt",
              language: "English (English [USBD])",
              format: "srt",
              default: false,
            },
            {
              url: "https://fetch1.subtites4you.com/ep3/eng_10.sup",
              language: "English (English [USBD])_1",
              format: "sup",
              default: false,
            },
          ],
        },
      ],
    },
    "anizone"
  );

  assert.ok(normalizedWatch);
  assert.equal(normalizedWatch.subtitles.length, 2, "Binary .sup must be dropped while ASS and SRT are preserved");
  assert.equal(normalizedWatch.subtitles[0].format, "ass");
  assert.equal(normalizedWatch.subtitles[0].label, "English [MTBB]");
  assert.equal(normalizedWatch.subtitles[1].format, "srt");
  assert.equal(normalizedWatch.subtitles[1].label, "English (English [USBD])");

  // Full resolver flow preserves and signs subtitle tracks via /api/anime-sdk/proxy
  const mockFetch = async (url) => {
    const u = String(url);
    if (u.endsWith("/health")) {
      return jsonResp({ status: "ok", anivexaProviders: ["anizone", "reanime", "kaa"] });
    }
    if (u.includes("/extract/16498")) {
      return jsonResp({
        anilist_id: 16498,
        title: "Attack on Titan",
        episode: 3,
        audio: "sub",
        provider: "anizone",
        streams: [
          {
            url: "https://seiryuu.vid-cdn.xyz/ep3/master.m3u8",
            type: "hls",
            quality: "AniZone",
          },
        ],
        subtitles: [
          {
            url: "https://seiryuu.vid-cdn.xyz/ep3/subtitles/0_en.ass",
            label: "English [MTBB]",
            language: "en",
            format: "ass",
            default: true,
          },
          {
            url: "https://seiryuu.vid-cdn.xyz/ep3/subtitles/1_es.vtt",
            label: "Spanish",
            language: "es",
            format: "vtt",
            default: false,
          },
          {
            url: "https://seiryuu.vid-cdn.xyz/ep3/subtitles/bad.sup",
            label: "Binary PGS",
            language: "en",
            format: "sup",
          },
          {
            url: "http://127.0.0.1:8080/internal.vtt",
            label: "SSRF Blocked",
            language: "en",
            format: "vtt",
          },
        ],
        episodes: { sub: [{ number: 3, title: "A Dim Light Amid Despair" }], dub: [] },
      });
    }
    return jsonResp({ error: "Not found" }, 404);
  };

  const res = await resolveAnimeStream({
    title: "Shingeki no Kyojin",
    anilistId: 16498,
    mediaFormat: "TV",
    provider: "auto",
    episodeNumber: 3,
    language: "sub",
    fetchImpl: mockFetch,
  });

  assert.equal(res.success, true);
  assert.equal(res.language, "sub");
  const subs = res.stream?.streams[0]?.subtitles ?? [];
  assert.equal(subs.length, 2, "Must preserve valid ASS & VTT tracks while dropping .sup and SSRF URLs");
  assert.ok(subs[0].url.startsWith("/api/anime-sdk/proxy?"));
  assert.equal(detectSubtitleFormat(subs[0].url, subs[0].format), "ass");
  assert.equal(detectSubtitleFormat(subs[1].url, subs[1].format), "vtt");

  // Signed subtitle proxy URL must pass v2 HMAC verification
  const parsedSub = new URL(subs[0].url, "http://localhost");
  const sigCheck = verifyProxySignature({
    targetUrl: parsedSub.searchParams.get("url") || "",
    hParam: parsedSub.searchParams.get("h"),
    expParam: parsedSub.searchParams.get("exp"),
    sig: parsedSub.searchParams.get("sig"),
    method: "GET",
  });
  assert.equal(sigCheck.ok, true);

  // Proxy MIME helper accepts .ass / .srt / .vtt and blocks active content
  assert.equal(
    resolveSafeMediaContentType("text/plain", "https://seiryuu.vid-cdn.xyz/0_en.ass"),
    "text/plain; charset=utf-8"
  );
  assert.equal(
    resolveSafeMediaContentType("text/html", "https://seiryuu.vid-cdn.xyz/0_en.ass"),
    null
  );

  // Player-side track normalizer keeps ASS & VTT tracks cleanly and auto-selects default English track
  const normalizedTracks = normalizeExternalSubtitleTracks(subs);
  assert.equal(normalizedTracks.length, 2);
  assert.equal(normalizedTracks[0].format, "ass");
  assert.equal(normalizedTracks[0].languageCode, "en");
  assert.equal(
    resolveInitialSubtitleTrackId(normalizedTracks, DEFAULT_SUBTITLE_PREFERENCES),
    normalizedTracks[0].id
  );
});

test("3. Supported subtitle formats (ASS/SSA, SRT, WebVTT) parse safely and render active cues", () => {
  const assPayload = `\uFEFF[Script Info]
Title: [Erai-raws] 03
ScriptType: v4.00+

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
Comment: 0,0:00:01.00,0:00:03.00,Default,,0,0,0,,Should be ignored
Dialogue: 10,0:01:38.80,0:01:39.96,Default,,0,0,0,,{\\an8\\i1}Hey, you!
Dialogue: 10,0:01:45.89,0:01:49.22,Default,,0,0,0,,I see! <script>alert(1)</script>That's a ridiculous name! \\NDid your parents give it to you?!
Dialogue: 0,0:01:50.00,0:01:52.00,Signs,,0,0,0,,{\\p1}m 0 0 l 100 0 100 100 0 100{\\p0}
`;

  const assCues = parseSubtitleContent(assPayload);
  assert.equal(assCues.length, 2, "Must parse Dialogue lines while skipping Comment and {\p1} vector drawings");
  assert.equal(assCues[0].startSeconds, 98.8);
  assert.equal(assCues[0].endSeconds, 99.96);
  assert.equal(assCues[0].text, "Hey, you!");
  assert.equal(
    assCues[1].text,
    "I see! That's a ridiculous name!\nDid your parents give it to you?!"
  );
  assert.ok(!assCues[1].text.includes("<script"));
  assert.equal(getActiveCuesAtTime(assCues, 99.0)[0]?.text, "Hey, you!");
  assert.equal(getActiveCuesAtTime(assCues, 100.0).length, 0);

  // Direct parseAssSubtitleContent rejects HTML payloads
  assert.deepEqual(parseAssSubtitleContent("<html><body><script>x</script></body></html>"), []);

  // SRT and WebVTT continue to parse cleanly
  const srtCues = parseSubtitleContent("1\n00:00:15,330 --> 00:00:20,168\nUnknown are the names\nof the flowers\n");
  assert.equal(srtCues.length, 1);
  assert.equal(srtCues[0].text, "Unknown are the names\nof the flowers");

  const vttCues = parseSubtitleContent("WEBVTT\n\n00:00:01.000 --> 00:00:03.500\nClean VTT cue\n");
  assert.equal(vttCues.length, 1);
  assert.equal(vttCues[0].text, "Clean VTT cue");
});

test("4. Missing subtitles produce an honest empty state without fabricating tracks", () => {
  assert.deepEqual(normalizeExternalSubtitleTracks([]), []);
  assert.deepEqual(
    normalizeExternalSubtitleTracks([
      { url: "https://cdn.example.com/subs/track.sup", format: "sup", language: "en" },
    ]),
    []
  );
  assert.equal(resolveInitialSubtitleTrackId([], DEFAULT_SUBTITLE_PREFERENCES), null);

  const playerSrc = readSource("components/media-player.tsx");
  assert.ok(playerSrc.includes('data-testid="no-subtitles-state"'));
  assert.ok(playerSrc.includes("No selectable subtitle tracks"));
});

test("5 & 6. Switching Sub to Dub sends language=dub and Sub/Dub caches never contaminate each other", async () => {
  resetResolutionCacheForTests();
  const extractUrls = [];

  const mockFetch = async (url) => {
    const u = String(url);
    if (u.endsWith("/health")) {
      return jsonResp({ status: "ok", anivexaProviders: ["anizone", "reanime", "kaa"] });
    }
    if (u.includes("/extract/16498")) {
      extractUrls.push(u);
      const parsed = new URL(u);
      const audio = parsed.searchParams.get("audio");
      if (audio === "dub") {
        return jsonResp({
          anilist_id: 16498,
          title: "Attack on Titan",
          episode: 3,
          audio: "dub",
          provider: "reanime",
          streams: [
            {
              url: "https://fetch8.flixcloud.cc/_v8/dub-ep3/master.m3u8",
              type: "hls",
              quality: "HD-2",
              headers: { Referer: "https://flixcloud.cc/", Origin: "https://flixcloud.cc" },
            },
          ],
          subtitles: [],
          episodes: { sub: [{ number: 3 }], dub: [{ number: 3 }] },
        });
      }
      return jsonResp({
        anilist_id: 16498,
        title: "Attack on Titan",
        episode: 3,
        audio: "sub",
        provider: "anizone",
        streams: [{ url: "https://seiryuu.vid-cdn.xyz/sub-ep3/master.m3u8", type: "hls" }],
        subtitles: [
          {
            url: "https://seiryuu.vid-cdn.xyz/sub-ep3/0_en.ass",
            label: "English [MTBB]",
            language: "en",
            format: "ass",
            default: true,
          },
        ],
        episodes: { sub: [{ number: 3 }], dub: [{ number: 3 }] },
      });
    }
    return jsonResp({ error: "Not found" }, 404);
  };

  const subRes = await resolveAnimeStream({
    title: "Shingeki no Kyojin",
    anilistId: 16498,
    mediaFormat: "TV",
    provider: "auto",
    episodeNumber: 3,
    language: "sub",
    fetchImpl: mockFetch,
  });

  const dubRes = await resolveAnimeStream({
    title: "Shingeki no Kyojin",
    anilistId: 16498,
    mediaFormat: "TV",
    provider: "auto",
    episodeNumber: 3,
    language: "dub",
    fetchImpl: mockFetch,
  });

  // Repeat Sub call should hit SUB cache (not DUB cache!) without a 3rd extract call
  const subCachedRes = await resolveAnimeStream({
    title: "Shingeki no Kyojin",
    anilistId: 16498,
    mediaFormat: "TV",
    provider: "auto",
    episodeNumber: 3,
    language: "sub",
    fetchImpl: mockFetch,
  });

  assert.equal(extractUrls.length, 2, "SUB and DUB must resolve independently; repeated SUB hits isolated cache");
  const subCall = new URL(extractUrls[0]);
  const dubCall = new URL(extractUrls[1]);
  assert.equal(subCall.searchParams.get("audio"), "sub");
  assert.equal(subCall.searchParams.get("dub"), null);
  assert.equal(dubCall.searchParams.get("audio"), "dub");
  assert.equal(dubCall.searchParams.get("dub"), "true");

  assert.equal(subRes.provider, "anizone");
  assert.equal(subRes.language, "sub");
  assert.equal(dubRes.provider, "reanime");
  assert.equal(dubRes.language, "dub");
  assert.equal(subCachedRes.provider, "anizone");
  assert.notEqual(subRes.stream?.streams[0]?.sourceUrl, dubRes.stream?.streams[0]?.sourceUrl);

  // Verify Miruro fallback in kuhi-race.js never contaminates DUB with SUB episodes
  const kuhiRaceSrc = readSource("Anivexa-API-main/kuhi-race.js");
  assert.ok(
    !kuhiRaceSrc.includes("provInfo?.episodes?.[audio] || provInfo?.episodes?.sub"),
    "Miruro fallback must NEVER fall back from DUB to SUB episodes"
  );

  // Verify HLS multi-audio track selection picks English for DUB and Japanese for SUB
  const multiAudioTracks = [
    { id: 0, lang: "jpn", name: "Native", default: true },
    { id: 1, lang: "eng", name: "English", default: false },
  ];
  assert.equal(selectHlsAudioTrackIndex(multiAudioTracks, "sub"), 0);
  assert.equal(selectHlsAudioTrackIndex(multiAudioTracks, "dub"), 1);
});

test("7. Changing language safely cancels old requests, tears down previous stream, and resets subtitle state", () => {
  const playerSrc = readSource("components/media-player.tsx");
  assert.ok(playerSrc.includes("episodeFetchAbortRef"), "Must abort in-flight episode fetches on language switch");
  assert.ok(playerSrc.includes("resolveAbortRef.current.abort()"), "Must abort in-flight resolve requests on language switch");
  assert.ok(playerSrc.includes("videoEl.removeAttribute(\"src\")"), "Must clear stale <video> src on teardown");
  assert.ok(playerSrc.includes("hlsRef.current.destroy()"), "Must destroy previous HLS.js instance");
  assert.ok(playerSrc.includes("AUDIO_TRACKS_UPDATED"), "Must sync HLS audio track when switching SUB/DUB");
  assert.ok(playerSrc.includes("selectHlsAudioTrackIndex"), "Must use selectHlsAudioTrackIndex for multi-audio HLS streams");
});

test("8 & 9. Dub resolution returns valid signed source with provider headers when available, and clean UI state when unavailable", async () => {
  resetResolutionCacheForTests();

  // Case A: Dub available with provider Referer + Origin headers
  const mockDubAvailable = async (url) => {
    const u = String(url);
    if (u.endsWith("/health")) {
      return jsonResp({ status: "ok", anivexaProviders: ["reanime", "kaa"] });
    }
    if (u.includes("/extract/16498")) {
      return jsonResp({
        anilist_id: 16498,
        title: "Attack on Titan",
        episode: 3,
        audio: "dub",
        provider: "reanime",
        streams: [
          {
            url: "https://fetch8.flixcloud.cc/_v8/dub3/master.m3u8",
            type: "hls",
            quality: "HD-2",
            headers: { Referer: "https://flixcloud.cc/", Origin: "https://flixcloud.cc" },
          },
        ],
        episodes: { sub: [{ number: 3 }], dub: [{ number: 3 }] },
      });
    }
    return jsonResp({ error: "Not found" }, 404);
  };

  const dubOk = await resolveAnimeStream({
    title: "Attack on Titan",
    anilistId: 16498,
    mediaFormat: "TV",
    provider: "auto",
    episodeNumber: 3,
    language: "dub",
    fetchImpl: mockDubAvailable,
  });

  assert.equal(dubOk.success, true);
  assert.equal(dubOk.language, "dub");
  assert.equal(dubOk.provider, "reanime");
  const dubUrl = new URL(dubOk.stream.streams[0].sourceUrl, "http://localhost");
  const parsedHeaders = parseAllowedUpstreamHeaders(dubUrl.searchParams.get("h"));
  assert.equal(parsedHeaders.headers.Referer, "https://flixcloud.cc/");
  assert.equal(parsedHeaders.headers.Origin, "https://flixcloud.cc");

  // Case B: Dub unavailable returns clean honest dub_unavailable state
  resetResolutionCacheForTests();
  const mockDubUnavailable = async (url) => {
    const u = String(url);
    if (u.endsWith("/health")) {
      return jsonResp({ status: "ok", anivexaProviders: ["anizone", "reanime"], sdkProviders: [] });
    }
    return jsonResp({ error: "No working streams found" }, 404);
  };

  const dubMissing = await resolveAnimeStream({
    title: "Sub Only Anime",
    anilistId: 999991,
    mediaFormat: "TV",
    provider: "auto",
    episodeNumber: 3,
    language: "dub",
    fetchImpl: mockDubUnavailable,
  });

  assert.equal(dubMissing.success, false);
  assert.equal(dubMissing.language, "dub");
  assert.equal(dubMissing.unavailableReason, "dub_unavailable");
  assert.match(dubMissing.error || "", /dub/i);

  const playerSrc = readSource("components/media-player.tsx");
  assert.ok(playerSrc.includes('data-dub-unavailable={!isMovie && selectedLanguage === "dub" ? "true" : undefined}'));
  assert.ok(playerSrc.includes("Dub Audio Unavailable"));
  assert.ok(playerSrc.includes("Try SUB Audio"));
});

test("10, 11 & 12. Proxy 403 conditions (non-standard port redirect) stay rejected while valid signed URLs work and invalid/expired/disallowed hosts fail", async () => {
  // 10. Redirect to non-standard port (e.g. animegg -> vidcache.net:8161) is rejected cleanly with 403 BLOCKED_REDIRECT_TARGET
  await assert.rejects(
    () =>
      fetchWithSafeRedirects("https://www.animegg.org/play/67940/video.mp4?for=123", {
        headers: { Referer: "https://www.animegg.org/" },
        lookupFn: async () => [{ address: "104.21.10.20", family: 4 }],
        fetchFn: async () =>
          new Response(null, {
            status: 302,
            headers: { Location: "https://vidcache.net:8161/a20261201/video.mp4" },
          }),
      }),
    (err) => {
      assert.ok(err instanceof ProxySecurityError);
      assert.equal(err.status, 403);
      assert.equal(err.code, "BLOCKED_REDIRECT_TARGET");
      assert.match(err.message, /port/i);
      return true;
    }
  );

  // Verify animegg is excluded from auto-race so it cannot trigger 403 over compliant providers
  const kuhiRaceSrc = readSource("Anivexa-API-main/kuhi-race.js");
  assert.ok(kuhiRaceSrc.includes('AUTO_RACE_EXCLUDED_PROVIDERS = new Set(["animegg"])'));

  // 11. Valid signed URL continues to verify cleanly
  const now = 1_750_000_000;
  const hParam = Buffer.from(
    JSON.stringify({ Referer: "https://flixcloud.cc/", Origin: "https://flixcloud.cc" })
  ).toString("base64");
  const signed = buildSignedProxyUrl(
    "/api/anime-sdk/proxy",
    "https://fetch8.flixcloud.cc/_v8/test/master.m3u8",
    hParam,
    { secret: TEST_SECRET, nowSeconds: now, ttlSeconds: 600 }
  );
  const parsed = new URL(signed, "http://localhost");
  assert.equal(
    verifyProxySignature({
      targetUrl: parsed.searchParams.get("url") || "",
      hParam: parsed.searchParams.get("h"),
      expParam: parsed.searchParams.get("exp"),
      sig: parsed.searchParams.get("sig"),
      nowSeconds: now + 60,
      secrets: [TEST_SECRET],
    }).ok,
    true
  );

  // 12. Invalid signature, expired timestamp, disallowed host, and non-standard port remain rejected
  assert.equal(
    verifyProxySignature({
      targetUrl: parsed.searchParams.get("url") || "",
      hParam: parsed.searchParams.get("h"),
      expParam: parsed.searchParams.get("exp"),
      sig: "0".repeat(64),
      nowSeconds: now + 60,
      secrets: [TEST_SECRET],
    }).reason,
    "invalid_signature"
  );
  assert.equal(
    verifyProxySignature({
      targetUrl: parsed.searchParams.get("url") || "",
      hParam: parsed.searchParams.get("h"),
      expParam: parsed.searchParams.get("exp"),
      sig: parsed.searchParams.get("sig"),
      nowSeconds: now + 900,
      secrets: [TEST_SECRET],
    }).reason,
    "expired"
  );
  assert.equal(validateProxyTargetUrl("http://127.0.0.1/secret").ok, false);
  assert.equal(validateProxyTargetUrl("http://169.254.169.254/latest/meta-data").ok, false);
  assert.equal(validateProxyTargetUrl("https://vidcache.net:8161/video.mp4").ok, false);
});

test("13. Movie playback remains strictly isolated for both Sub and Dub requests", async () => {
  resetResolutionCacheForTests();
  let sidecarCalls = 0;

  const mockFetch = async () => {
    sidecarCalls++;
    return jsonResp({ status: "ok" });
  };

  const movieDub = await resolveAnimeStream({
    title: "Kimetsu no Yaiba: Mugen Ressha-hen",
    titleEnglish: "Demon Slayer: Mugen Train",
    anilistId: 112151,
    mediaFormat: "MOVIE",
    episodeNumber: 1,
    provider: "auto",
    language: "dub",
    fetchImpl: mockFetch,
  });

  assert.equal(sidecarCalls, 0);
  assert.equal(movieDub.success, false);
  assert.equal(movieDub.isMovie, true);
  assert.equal(movieDub.unavailableReason, "no_authorized_movie_provider");
});
