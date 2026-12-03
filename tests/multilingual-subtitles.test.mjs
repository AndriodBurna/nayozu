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
  applyYouTubeCaptionHints,
  convertSrtToWebVtt,
  DEFAULT_SUBTITLE_PREFERENCES,
  detectSubtitleFormat,
  getActiveCuesAtTime,
  getSubtitleOverlayStyleClasses,
  isSafeSubtitleUrl,
  MAX_SUBTITLE_TEXT_BYTES,
  mergeSubtitlePreferences,
  mergeSubtitleTracks,
  normalizeExternalSubtitleTracks,
  normalizeHlsSubtitleTracks,
  normalizeNativeTextTracks,
  normalizeSubtitleLanguage,
  parseSubtitleContent,
  resolveInitialSubtitleTrackId,
  sanitizeSubtitleCueText,
  sanitizeSubtitlePreferences,
} = await import("../lib/subtitles/subtitles.ts");

const {
  resolveSafeMediaContentType,
  rewriteStreamToSameOriginProxy,
} = await import("../lib/services/animeSdkProxy.ts");

test("1. Track discovery and normalization handles multilingual external VTT/SRT, HLS, and native tracks without fabrication", () => {
  // Never fabricates tracks when source exposes none
  assert.deepEqual(normalizeExternalSubtitleTracks([]), []);
  assert.deepEqual(normalizeExternalSubtitleTracks(null), []);
  assert.deepEqual(normalizeHlsSubtitleTracks([]), []);
  assert.deepEqual(normalizeNativeTextTracks([]), []);

  // Language normalization across ISO-639-1, ISO-639-2, regional codes, and localized labels
  assert.deepEqual(normalizeSubtitleLanguage("eng", "English"), {
    code: "en",
    displayLanguage: "English",
  });
  assert.deepEqual(normalizeSubtitleLanguage("es-419", "Español (Latinoamérica)"), {
    code: "es-419",
    displayLanguage: "Spanish (Latin America)",
  });
  assert.deepEqual(normalizeSubtitleLanguage("pt_BR", "Português (Brasil)"), {
    code: "pt-br",
    displayLanguage: "Portuguese (Brazil)",
  });
  assert.deepEqual(normalizeSubtitleLanguage("ara", "العربية"), {
    code: "ar",
    displayLanguage: "Arabic",
  });
  assert.deepEqual(normalizeSubtitleLanguage("jpn", "日本語"), {
    code: "ja",
    displayLanguage: "Japanese",
  });

  // External track normalization (VTT + SRT + ASS, deduplication, drops unsupported binary .sup)
  const ext = normalizeExternalSubtitleTracks([
    {
      url: "/api/anime-sdk/proxy?url=https%3A%2F%2Fcdn.example.com%2Fsubs%2Fen.vtt&exp=9999999999&sig=abc123",
      language: "eng",
      label: "English (CC)",
      default: true,
    },
    {
      url: "/api/anime-sdk/proxy?url=https%3A%2F%2Fcdn.example.com%2Fsubs%2Fes.srt&exp=9999999999&sig=def456",
      language: "spa",
      label: "Spanish (Latin America)",
    },
    {
      // Duplicate URL must be deduplicated
      url: "/api/anime-sdk/proxy?url=https%3A%2F%2Fcdn.example.com%2Fsubs%2Fes.srt&exp=9999999999&sig=def456",
      language: "es",
      label: "Spanish Duplicate",
    },
    {
      // Supported ASS track must be preserved with format="ass"
      url: "/api/anime-sdk/proxy?url=https%3A%2F%2Fcdn.example.com%2Fsubs%2Ffr.ass&exp=9999999999&sig=ghi789",
      language: "fr",
      label: "French ASS",
      format: "ass",
    },
    {
      // Unsupported binary Blu-ray PGS .sup track must be dropped honestly
      url: "/api/anime-sdk/proxy?url=https%3A%2F%2Fcdn.example.com%2Fsubs%2Fen.sup&exp=9999999999&sig=jkl012",
      language: "en",
      label: "English PGS",
      format: "sup",
    },
  ]);

  assert.equal(ext.length, 3);
  assert.equal(ext[0].languageCode, "en");
  assert.equal(ext[0].displayLanguage, "English");
  assert.equal(ext[0].format, "vtt");
  assert.equal(ext[0].isDefault, true);
  assert.equal(ext[1].languageCode, "es-419");
  assert.equal(ext[1].format, "srt");
  assert.equal(ext[1].isDefault, false);
  assert.equal(ext[2].languageCode, "fr");
  assert.equal(ext[2].format, "ass");
  assert.equal(ext[2].isDefault, false);

  // HLS & native track normalization and merging
  const hls = normalizeHlsSubtitleTracks([
    { name: "Arabic", lang: "ar", default: false, forced: false },
    { name: "English (Forced)", lang: "en", default: false, forced: true },
  ]);
  assert.equal(hls.length, 2);
  assert.equal(hls[0].sourceKind, "hls");
  assert.equal(hls[0].hlsTrackIndex, 0);
  assert.equal(hls[1].isForced, true);

  const native = normalizeNativeTextTracks([
    { kind: "chapters", label: "Chapters", language: "en" }, // ignored
    { kind: "subtitles", label: "Deutsch", language: "de" },
  ]);
  assert.equal(native.length, 1);
  assert.equal(native[0].languageCode, "de");
  assert.equal(native[0].displayLanguage, "German");

  const merged = mergeSubtitleTracks(ext, hls, native);
  assert.equal(merged.length, 6);
});

test("2. Preference selection, preferred-language fallback, Subtitles Off, episode switching, and source switching", () => {
  const ep1Tracks = normalizeExternalSubtitleTracks([
    {
      url: "https://cdn.example.com/ep1/en-forced.vtt",
      language: "en",
      label: "English - Signs/Songs",
      forced: true,
    },
    {
      url: "https://cdn.example.com/ep1/en.vtt",
      language: "en",
      label: "English",
      default: true,
    },
    {
      url: "https://cdn.example.com/ep1/es-419.vtt",
      language: "es-419",
      label: "Spanish (Latin America)",
    },
  ]);

  // 2a. Preferred language matches base code ("es" -> "es-419")
  assert.equal(
    resolveInitialSubtitleTrackId(ep1Tracks, {
      ...DEFAULT_SUBTITLE_PREFERENCES,
      enabled: true,
      preferredLanguage: "es",
    }),
    ep1Tracks[2].id
  );

  // 2b. Preferred language prefers full non-forced track over forced signs/songs track
  assert.equal(
    resolveInitialSubtitleTrackId(ep1Tracks, {
      ...DEFAULT_SUBTITLE_PREFERENCES,
      enabled: true,
      preferredLanguage: "en",
    }),
    ep1Tracks[1].id
  );

  // 2c. Preferred language missing -> falls back to source default track
  assert.equal(
    resolveInitialSubtitleTrackId(ep1Tracks, {
      ...DEFAULT_SUBTITLE_PREFERENCES,
      enabled: true,
      preferredLanguage: "ar",
    }),
    ep1Tracks[1].id
  );

  // 2d. No preferred match and no default -> starts Off (null)
  const noDefaultTracks = normalizeExternalSubtitleTracks([
    { url: "https://cdn.example.com/ep2/fr.vtt", language: "fr", label: "French" },
    { url: "https://cdn.example.com/ep2/de.vtt", language: "de", label: "German" },
  ]);
  assert.equal(
    resolveInitialSubtitleTrackId(noDefaultTracks, {
      ...DEFAULT_SUBTITLE_PREFERENCES,
      enabled: true,
      preferredLanguage: "ar",
    }),
    null
  );

  // 2e. User explicitly disabled subtitles (enabled: false) -> NEVER forced on across episodes/sources
  assert.equal(
    resolveInitialSubtitleTrackId(ep1Tracks, {
      ...DEFAULT_SUBTITLE_PREFERENCES,
      enabled: false,
      preferredLanguage: "en",
    }),
    null
  );

  // 2f. Episode & source switching preserves preferred language when available and clears cleanly when missing
  const userPrefs = {
    ...DEFAULT_SUBTITLE_PREFERENCES,
    enabled: true,
    preferredLanguage: "es-419",
  };
  const ep2SourceA = normalizeExternalSubtitleTracks([
    { url: "https://cdn.example.com/ep2/en.vtt", language: "en", label: "English", default: true },
    { url: "https://cdn.example.com/ep2/es-la.vtt", language: "es-419", label: "Spanish (Latin America)" },
  ]);
  const ep2SourceBNoSubs = normalizeExternalSubtitleTracks([]);

  assert.equal(resolveInitialSubtitleTrackId(ep2SourceA, userPrefs), ep2SourceA[1].id);
  assert.equal(resolveInitialSubtitleTrackId(ep2SourceBNoSubs, userPrefs), null);
});

test("3. Invalid and malicious subtitle URLs are rejected strictly", () => {
  const badUrls = [
    "",
    "javascript:alert(1)",
    "data:text/vtt;base64,V0VCVlRU",
    "blob:https://nayozu.app/1234",
    "file:///etc/passwd",
    "http://cdn.example.com/sub.vtt",
    "https://user:pass@cdn.example.com/sub.vtt",
    "https://127.0.0.1/sub.vtt",
    "https://169.254.169.254/latest/meta-data",
    "https://localhost/sub.vtt",
    "https://10.0.0.5/sub.vtt",
    "/api/anime-sdk/proxy?url=https%3A%2F%2Fcdn.example.com%2Fsub.vtt", // missing sig!
    "/api/other-route?url=https://cdn.example.com/sub.vtt",
    "https://cdn.example.com/sub.vtt\r\nX-Injected: 1",
  ];

  for (const url of badUrls) {
    assert.equal(
      isSafeSubtitleUrl(url),
      false,
      `Expected unsafe subtitle URL to be rejected: ${url}`
    );
  }

  assert.equal(
    isSafeSubtitleUrl(
      "/api/anime-sdk/proxy?url=https%3A%2F%2Fcdn.example.com%2Fsub.vtt&exp=9999999999&sig=deadbeef"
    ),
    true
  );
  assert.equal(isSafeSubtitleUrl("https://cdn.example.com/subs/en.vtt"), true);

  // Normalization drops malicious URLs cleanly
  const normalized = normalizeExternalSubtitleTracks(
    badUrls.map((url, idx) => ({ url, language: "en", label: `Bad ${idx}` }))
  );
  assert.equal(normalized.length, 0);

  // Server-side proxy rewriter drops private/SSRF subtitle URLs and signs valid ones
  const rewritten = rewriteStreamToSameOriginProxy(
    {
      type: "video",
      streams: [
        {
          sourceUrl: "https://cdn.example.com/master.m3u8",
          isHLS: true,
          subtitles: [
            { url: "https://cdn.example.com/subs/en.srt", label: "English", language: "en", format: "srt" },
            { url: "http://127.0.0.1:8080/internal.vtt", label: "SSRF", language: "en" },
          ],
        },
      ],
    },
    "/api/anime-sdk/proxy",
    { secret: "0123456789abcdef0123456789abcdef", nowSeconds: 1_700_000_000 }
  );
  assert.equal(rewritten.streams[0].subtitles?.length, 1);
  assert.ok(rewritten.streams[0].subtitles?.[0].url.startsWith("/api/anime-sdk/proxy?"));
  assert.equal(
    detectSubtitleFormat(rewritten.streams[0].subtitles?.[0].url),
    "srt"
  );
});

test("4. WebVTT & SRT parsing, cue timing, SRT-to-VTT conversion, and strict XSS sanitization", () => {
  // 4a. WebVTT with BOM, NOTE, STYLE, cue settings, and XSS injection attempts
  const vttPayload = `\uFEFFWEBVTT

NOTE This comment must be ignored

STYLE
::cue { color: red; }

00:00:01.000 --> 00:00:04.500 align:center
<b>Hello</b> <script>alert("xss")</script>world!
<img src=x onerror=alert(1)>Second &amp; safe line

00:05.000 --> 00:08.250
<v Speaker>Third line with {\\an8}override &quot;quotes&quot;
`;

  const vttCues = parseSubtitleContent(vttPayload);
  assert.equal(vttCues.length, 2);
  assert.equal(vttCues[0].startSeconds, 1);
  assert.equal(vttCues[0].endSeconds, 4.5);
  assert.equal(vttCues[0].text, "Hello world!\nSecond & safe line");
  assert.ok(!vttCues[0].text.includes("<script"));
  assert.ok(!vttCues[0].text.includes("onerror"));
  assert.equal(vttCues[1].startSeconds, 5);
  assert.equal(vttCues[1].text, 'Third line with override "quotes"');

  // Active cue timing lookup
  assert.equal(getActiveCuesAtTime(vttCues, 0.5).length, 0);
  assert.equal(getActiveCuesAtTime(vttCues, 2.0).length, 1);
  assert.equal(getActiveCuesAtTime(vttCues, 2.0)[0].text, "Hello world!\nSecond & safe line");
  assert.equal(getActiveCuesAtTime(vttCues, 4.5).length, 0);
  assert.equal(getActiveCuesAtTime(vttCues, 6.0).length, 1);

  // 4b. SRT with comma milliseconds & CRLF + conversion to sanitized WebVTT
  const srtPayload =
    "1\r\n00:00:02,250 --> 00:00:05,750\r\n<i>First SRT line</i>\r\nLine two\r\n\r\n" +
    "2\r\n00:01:10,000 --> 00:01:12,500\r\n<svg onload=alert(1)>Clean dialogue\r\n";

  const srtCues = parseSubtitleContent(srtPayload);
  assert.equal(srtCues.length, 2);
  assert.equal(srtCues[0].startSeconds, 2.25);
  assert.equal(srtCues[0].endSeconds, 5.75);
  assert.equal(srtCues[0].text, "First SRT line\nLine two");
  assert.equal(srtCues[1].startSeconds, 70);
  assert.equal(srtCues[1].text, "Clean dialogue");

  const convertedVtt = convertSrtToWebVtt(srtPayload);
  assert.ok(convertedVtt.startsWith("WEBVTT\n\n"));
  assert.ok(convertedVtt.includes("00:00:02.250 --> 00:00:05.750"));
  assert.ok(!convertedVtt.includes("<svg"));

  // 4c. Rejects HTML/JS payloads & oversized subtitle bodies
  assert.deepEqual(
    parseSubtitleContent("<!DOCTYPE html><html><body><script>alert(1)</script></body></html>"),
    []
  );
  assert.deepEqual(
    parseSubtitleContent("00:00:01.000 --> 00:00:02.000\n" + "A".repeat(MAX_SUBTITLE_TEXT_BYTES + 10)),
    []
  );
  assert.equal(sanitizeSubtitleCueText("<img src=x onerror=alert(1)"), "");

  // 4d. Proxy MIME validation accepts safe VTT/SRT and rejects HTML/JS
  assert.equal(
    resolveSafeMediaContentType("text/vtt", "https://cdn.example.com/sub.vtt"),
    "text/vtt; charset=utf-8"
  );
  assert.equal(
    resolveSafeMediaContentType("application/x-subrip", "https://cdn.example.com/sub.srt"),
    "text/plain; charset=utf-8"
  );
  assert.equal(
    resolveSafeMediaContentType("text/html", "https://cdn.example.com/sub.vtt"),
    null
  );
  assert.equal(
    resolveSafeMediaContentType("application/javascript", "https://cdn.example.com/sub.srt"),
    null
  );
});

test("5. Preference sanitization, styling classes, YouTube caption hints, and MediaPlayer security/UI contracts", () => {
  // Preference sanitization
  const sanitized = sanitizeSubtitlePreferences({
    enabled: false,
    preferredLanguage: "ESPANOL",
    fontSize: "xlarge",
    backgroundOpacity: "solid",
  });
  assert.deepEqual(sanitized, {
    enabled: false,
    preferredLanguage: "es",
    fontSize: "xlarge",
    backgroundOpacity: "solid",
  });

  // Invalid preference values fall back safely
  const fallback = sanitizeSubtitlePreferences({
    enabled: "yes",
    preferredLanguage: "<script>",
    fontSize: "giant",
    backgroundOpacity: "neon",
  });
  assert.deepEqual(fallback, DEFAULT_SUBTITLE_PREFERENCES);

  // Styling classes resolve for every size & background option
  for (const fontSize of ["small", "medium", "large", "xlarge"]) {
    for (const backgroundOpacity of ["none", "medium", "high", "solid"]) {
      const styles = getSubtitleOverlayStyleClasses({ fontSize, backgroundOpacity });
      assert.ok(styles.textClass.length > 0);
      assert.ok(styles.boxClass.length > 0);
    }
  }

  // YouTube embed hints applied ONLY to YouTube HTTPS URLs
  const ytEnabled = applyYouTubeCaptionHints(
    "https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ?rel=0",
    { ...DEFAULT_SUBTITLE_PREFERENCES, enabled: true, preferredLanguage: "es-419" }
  );
  assert.ok(ytEnabled.includes("cc_load_policy=1"));
  assert.ok(ytEnabled.includes("cc_lang_pref=es"));

  const ytDisabled = applyYouTubeCaptionHints(ytEnabled, {
    ...DEFAULT_SUBTITLE_PREFERENCES,
    enabled: false,
    preferredLanguage: "es-419",
  });
  assert.ok(!ytDisabled.includes("cc_load_policy="));

  const nonYt = "https://player.vimeo.com/video/123456";
  assert.equal(
    applyYouTubeCaptionHints(nonYt, {
      ...DEFAULT_SUBTITLE_PREFERENCES,
      enabled: true,
      preferredLanguage: "en",
    }),
    nonYt
  );

  // MediaPlayer static security & architecture invariants
  const playerSrc = fs.readFileSync(
    path.join(process.cwd(), "components", "media-player.tsx"),
    "utf8"
  );
  assert.ok(!playerSrc.includes("dangerouslySetInnerHTML"), "MediaPlayer must never render subtitles via dangerouslySetInnerHTML");
  assert.ok(!/\bz-15\b/.test(playerSrc), "MediaPlayer must use valid Tailwind v3 z-[15], not invalid z-15");
  assert.ok(playerSrc.includes("z-[15]"), "Subtitle overlay must have explicit Tailwind v3 z-[15]");
  assert.ok(playerSrc.includes("max-h-[calc(100%-3.75rem)]"), "Subtitle menu must bound height inside compact mobile player viewports");
  assert.ok(playerSrc.includes("hls.subtitleDisplay = false"), "HLS.js must suppress native double-rendering on init");
  assert.ok(playerSrc.includes("SUBTITLE_TRACKS_UPDATED"), "MediaPlayer must discover HLS subtitle tracks");
  assert.ok(playerSrc.includes("AbortController"), "MediaPlayer must abort in-flight subtitle fetches on track/source change");
  assert.ok(playerSrc.includes('data-testid="subtitle-menu-button"'), "MediaPlayer must render dedicated CC button");
  assert.ok(playerSrc.includes('data-testid="subtitle-menu"'), "MediaPlayer must render dedicated subtitle menu");
  assert.ok(playerSrc.includes('data-testid="subtitle-overlay"'), "MediaPlayer must render sanitized subtitle overlay");
  assert.ok(playerSrc.includes("updateUserPreferencesAction"), "MediaPlayer must sync subtitle preferences via existing settings action");

  // Signed-in vs local preference merge & timestamp precedence (prevents stale overwrite)
  const serverOlder = {
    enabled: true,
    preferredLanguage: "fr",
    fontSize: "medium",
    backgroundOpacity: "high",
    updatedAt: "2026-11-30T10:00:00.000Z",
  };
  const localNewer = {
    enabled: true,
    preferredLanguage: "es",
    fontSize: "large",
    backgroundOpacity: "solid",
    updatedAt: "2026-11-30T10:05:00.000Z",
  };
  const serverNewer = {
    enabled: false,
    preferredLanguage: "ja",
    fontSize: "small",
    backgroundOpacity: "none",
    updatedAt: "2026-11-30T11:00:00.000Z",
  };
  assert.equal(mergeSubtitlePreferences(serverOlder, localNewer).preferredLanguage, "es");
  assert.equal(mergeSubtitlePreferences(serverNewer, localNewer).enabled, false);
  assert.equal(mergeSubtitlePreferences(serverNewer, localNewer).preferredLanguage, "ja");
  assert.equal(mergeSubtitlePreferences(serverOlder, null).preferredLanguage, "fr");
  assert.ok(
    !getSubtitleOverlayStyleClasses({ fontSize: "medium", backgroundOpacity: "high" }).boxClass.includes("backdrop-blur-xs"),
    "Must use valid Tailwind v3 backdrop-blur-sm instead of invalid backdrop-blur-xs"
  );

  const watchPageSrc = fs.readFileSync(
    path.join(process.cwd(), "app", "watch", "anime", "[animeId]", "page.tsx"),
    "utf8"
  );
  assert.ok(
    watchPageSrc.includes("initialSubtitlePreferences"),
    "Watch page must pass persisted subtitle preferences to MediaPlayer"
  );
});
