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
  buildMoviePlaybackMetadata,
  buildMovieWatchUrl,
  extractOfficialMovieViewingLinks,
  extractTmdbIdFromExternalLinks,
  getAuthorizedMovieProviders,
  getProviderCapability,
  isMovieFormat,
  normalizeMediaFormat,
  PROVIDER_CAPABILITIES,
  sanitizePlaybackErrorMessage,
} = await import("../lib/services/moviePlayback.ts");

const {
  buildAnimeWatchUrl,
  resolvePlaybackAvailability,
} = await import("../lib/services/animeDetailEnrichment.ts");

const {
  resolveAnimeStream,
  resolveMovieStream,
  resetResolutionCacheForTests,
} = await import("../lib/services/animeSdkService.ts");

const { resolveAnimeEpisodes } = await import(
  "../lib/providers/mediaProviderAdapter.ts"
);

const ROOT = process.cwd();
const readSource = (rel) => fs.readFileSync(path.resolve(ROOT, rel), "utf8");

test("1. Movie metadata is normalized and passed completely to the movie resolver", async () => {
  resetResolutionCacheForTests();

  const tmdbFromLinks = extractTmdbIdFromExternalLinks([
    { site: "Official Site", url: "https://www.kiminona.com/" },
    { site: "TMDB", url: "https://www.themoviedb.org/movie/372058-kimi-no-na-wa" },
  ]);
  assert.equal(tmdbFromLinks, 372058);

  const meta = buildMoviePlaybackMetadata({
    anilistId: 21519,
    tmdbId: tmdbFromLinks,
    title: "Kimi no Na wa.",
    titleRomaji: "Kimi no Na wa.",
    titleEnglish: "Your Name.",
    titleNative: "君の名は。",
    alternativeTitles: ["Your Name.", "Kimi no Na wa.", "Tu nombre", "Il tuo nome"],
    releaseYear: 2016,
    durationMinutes: 106,
  });

  assert.equal(meta.anilistId, 21519);
  assert.equal(meta.tmdbId, 372058);
  assert.equal(meta.title, "Kimi no Na wa.");
  assert.equal(meta.titleRomaji, "Kimi no Na wa.");
  assert.equal(meta.titleEnglish, "Your Name.");
  assert.equal(meta.titleNative, "君の名は。");
  assert.deepEqual(meta.alternativeTitles, ["Tu nombre", "Il tuo nome"]);
  assert.equal(meta.mediaFormat, "MOVIE");
  assert.equal(meta.mediaType, "anime");
  assert.equal(meta.releaseYear, 2016);
  assert.equal(meta.durationMinutes, 106);

  // Verify the resolver receives all fields verbatim
  let capturedMetadata = null;
  let capturedOpts = null;
  await resolveMovieStream({
    title: "Kimi no Na wa.",
    anilistId: 21519,
    tmdbId: 372058,
    titleRomaji: "Kimi no Na wa.",
    titleEnglish: "Your Name.",
    titleNative: "君の名は。",
    alternativeTitles: ["Tu nombre"],
    releaseYear: 2016,
    durationMinutes: 106,
    language: "sub",
    movieResolver: async (m, opts) => {
      capturedMetadata = m;
      capturedOpts = opts;
      return null;
    },
  });

  assert.ok(capturedMetadata, "Movie resolver must be invoked with movie metadata");
  assert.equal(capturedMetadata.anilistId, 21519);
  assert.equal(capturedMetadata.tmdbId, 372058);
  assert.equal(capturedMetadata.titleEnglish, "Your Name.");
  assert.equal(capturedMetadata.titleRomaji, "Kimi no Na wa.");
  assert.equal(capturedMetadata.titleNative, "君の名は。");
  assert.equal(capturedMetadata.mediaFormat, "MOVIE");
  assert.deepEqual(capturedMetadata.alternativeTitles, ["Tu nombre"]);
  assert.equal(capturedOpts.language, "sub");
  assert.ok(capturedOpts.signal instanceof AbortSignal);
});

test("2. Movies are never silently converted into Season 1 Episode 1", () => {
  assert.equal(isMovieFormat("MOVIE"), true);
  assert.equal(isMovieFormat("movie"), true);
  assert.equal(isMovieFormat("TV"), false);
  assert.equal(normalizeMediaFormat("movie"), "MOVIE");
  assert.equal(normalizeMediaFormat("invalid_format"), null);

  // Movie URLs never include season= or ep=
  const movieUrl = buildMovieWatchUrl({
    animeIdOrSlug: "kimi-no-na-wa-anime-21519",
  });
  assert.equal(movieUrl, "/watch/anime/kimi-no-na-wa-anime-21519?format=movie");
  assert.ok(!movieUrl.includes("season="));
  assert.ok(!movieUrl.includes("ep="));

  const movieResumeUrl = buildAnimeWatchUrl({
    animeIdOrSlug: "kimi-no-na-wa-anime-21519",
    seasonNumber: 1,
    episodeNumber: 1,
    seekSeconds: 1840,
    format: "MOVIE",
  });
  assert.equal(
    movieResumeUrl,
    "/watch/anime/kimi-no-na-wa-anime-21519?format=movie&t=1840"
  );
  assert.ok(!movieResumeUrl.includes("season="));
  assert.ok(!movieResumeUrl.includes("ep="));

  // Verify MediaPlayer sends format=MOVIE without episode= for movies
  const playerSrc = readSource("components/media-player.tsx");
  assert.match(
    playerSrc,
    /if \(isMovie\) \{[\s\S]*?params\.set\("format", "MOVIE"\)[\s\S]*?\} else \{[\s\S]*?params\.set\("episode", String\(epNum\)\)/,
    "MediaPlayer must send format=MOVIE without episode parameter for movies"
  );
  assert.match(
    playerSrc,
    /Feature Film • \$\{currentEpTitle\}/,
    "MediaPlayer must render Feature Film title framing for movies instead of E1"
  );
});

test("3. Movie resolution and episodic resolution remain strictly separated", async () => {
  resetResolutionCacheForTests();

  // Provider capability registry explicitly marks only authorized movie sources
  const authorizedMovieProviders = getAuthorizedMovieProviders();
  assert.deepEqual(
    authorizedMovieProviders.map((p) => p.id),
    ["official"]
  );
  for (const episodicOnly of ["anineko", "anikoto", "megaplay", "allmanga", "aniwaves"]) {
    const cap = getProviderCapability(episodicOnly);
    assert.ok(cap, `Expected capability entry for ${episodicOnly}`);
    assert.equal(cap.supportsMovies, false);
    assert.equal(cap.authorized, false);
  }
  assert.ok(PROVIDER_CAPABILITIES.length >= 19);

  // Calling resolveAnimeStream with mediaFormat="MOVIE" routes strictly to movie resolution
  // and does NOT touch the episodic sidecar or convert to episode 1
  const movieRes = await resolveAnimeStream({
    title: "Kimetsu no Yaiba: Mugen Ressha-hen",
    titleEnglish: "Demon Slayer -Kimetsu no Yaiba- The Movie: Mugen Train",
    anilistId: 112151,
    mediaFormat: "MOVIE",
    episodeNumber: 1,
    provider: "auto",
    language: "sub",
  });

  assert.equal(movieRes.success, false);
  assert.equal(movieRes.isMovie, true);
  assert.equal(movieRes.mediaFormat, "MOVIE");
  assert.equal(movieRes.unavailableReason, "no_authorized_movie_provider");
  assert.equal(movieRes.episodes, undefined);
  assert.equal(movieRes.activeEpisode, undefined);
  assert.equal(movieRes.attempts?.[0]?.status, "unsupported_format");

  // API route separates movie handling from episodic handling
  const resolveRouteSrc = readSource("app/api/anime-sdk/resolve/route.ts");
  assert.match(resolveRouteSrc, /if \(isMovie\) \{[\s\S]*?resolveMovieStream\(/);
  assert.match(resolveRouteSrc, /resolveAnimeStream\(/);
});

test("4. Provider timeout handling enforces bounded timeout without infinite retries or stack leaks", async () => {
  resetResolutionCacheForTests();

  let calls = 0;
  const started = Date.now();
  const res = await resolveMovieStream({
    title: "Your Name.",
    anilistId: 21519,
    timeoutMs: 250,
    maxRetries: 2,
    movieResolver: async (_meta, { signal }) => {
      calls++;
      return await new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => {
          const err = new Error("Aborted due to timeout\n    at internalScraper (/app/secret.js:42:9)");
          err.name = "TimeoutError";
          reject(err);
        });
      });
    },
  });
  const elapsed = Date.now() - started;

  assert.equal(res.success, false);
  assert.equal(res.isMovie, true);
  assert.equal(res.unavailableReason, "timeout");
  assert.equal(calls, 1, "Timeouts must not be retried repeatedly");
  assert.ok(elapsed < 1500, `Expected fast bounded timeout, took ${elapsed}ms`);
  assert.equal(res.attempts?.[0]?.status, "timeout");
  assert.ok(
    !String(res.error || "").includes("internalScraper") &&
      !String(res.error || "").includes("/app/secret.js"),
    "Timeout errors must never expose stack traces or internal paths"
  );
});

test("5. No-result and unauthorized provider responses return clean unavailable states", async () => {
  resetResolutionCacheForTests();

  // Case A: Resolver returns null (no match found)
  const emptyRes = await resolveMovieStream({
    title: "Demon Slayer: Mugen Train",
    anilistId: 112151,
    movieResolver: async () => null,
  });
  assert.equal(emptyRes.success, false);
  assert.equal(emptyRes.isMovie, true);
  assert.equal(emptyRes.unavailableReason, "no_results");
  assert.equal(emptyRes.stream, undefined);
  assert.equal(emptyRes.attempts?.[0]?.status, "search_empty");

  // Case B: Resolver returns an unauthorized provider payload (must be rejected)
  resetResolutionCacheForTests();
  const unauthRes = await resolveMovieStream({
    title: "Demon Slayer: Mugen Train",
    anilistId: 112151,
    movieResolver: async () => ({
      provider: "unofficial-scraper",
      authorized: false,
      stream: {
        type: "video",
        streams: [{ sourceUrl: "https://cdn.example.com/movie.m3u8", isHLS: true }],
      },
    }),
  });
  assert.equal(unauthRes.success, false);
  assert.equal(unauthRes.unavailableReason, "no_authorized_movie_provider");
  assert.equal(unauthRes.stream, undefined);

  // Case C: Resolver throws a raw stack trace -> sanitized user-facing message
  resetResolutionCacheForTests();
  const sanitized = sanitizePlaybackErrorMessage(
    new Error('Raw-ERROR HTTP 500 at resolveSeries (C:\\Users\\secret\\provider.js:12:4)'),
    { isMovie: true }
  );
  assert.ok(!sanitized.includes("Raw-ERROR"));
  assert.ok(!sanitized.includes("C:\\Users"));
  assert.ok(!sanitized.includes("resolveSeries"));
});

test("6. Duplicate movie resolution calls are deduplicated (in-flight and short TTL cache)", async () => {
  resetResolutionCacheForTests();

  let resolverCalls = 0;
  const mockedResolver = async () => {
    resolverCalls++;
    await new Promise((r) => setTimeout(r, 60));
    return {
      provider: "official-partner",
      providerName: "Official Partner",
      authorized: true,
      stream: {
        type: "video",
        streams: [
          {
            sourceUrl: "https://cdn.example.com/movies/your-name/master.m3u8",
            isHLS: true,
            quality: "1080p",
            language: "sub",
          },
        ],
      },
    };
  };

  // Fire 3 concurrent requests for the same movie -> must coalesce into 1 resolver call
  const [r1, r2, r3] = await Promise.all([
    resolveMovieStream({
      title: "Your Name.",
      anilistId: 21519,
      movieResolver: mockedResolver,
    }),
    resolveMovieStream({
      title: "Your Name.",
      anilistId: 21519,
      movieResolver: mockedResolver,
    }),
    resolveMovieStream({
      title: "Your Name.",
      anilistId: 21519,
      movieResolver: mockedResolver,
    }),
  ]);

  assert.equal(resolverCalls, 1, "Concurrent duplicate movie requests must coalesce into 1 call");
  assert.equal(r1.success, true);
  assert.equal(r2.success, true);
  assert.equal(r3.success, true);

  // Immediate subsequent call hits short-TTL cache -> still 1 resolver call
  const r4 = await resolveMovieStream({
    title: "Your Name.",
    anilistId: 21519,
    movieResolver: mockedResolver,
  });
  assert.equal(resolverCalls, 1, "Repeated immediate request must use cached resolution");
  assert.equal(r4.success, true);

  // Client player also deduplicates & aborts stale requests
  const playerSrc = readSource("components/media-player.tsx");
  assert.match(playerSrc, /activeResolveKeyRef\.current === requestKey/);
  assert.match(playerSrc, /resolveAbortRef\.current\.abort\(\)/);
});

test("7. Valid confirmed movie source loads cleanly (both authorized stream and official embed)", async () => {
  resetResolutionCacheForTests();

  // Case A: Authorized movie stream resolver returns valid HLS stream -> rewritten to signed same-origin proxy
  const res = await resolveMovieStream({
    title: "Your Name.",
    anilistId: 21519,
    tmdbId: 372058,
    movieResolver: async () => ({
      provider: "licensed-movies",
      providerName: "Licensed Movies",
      authorized: true,
      stream: {
        type: "video",
        streams: [
          {
            sourceUrl: "https://cdn.example.com/films/your-name.m3u8",
            isHLS: true,
            quality: "1080p",
            language: "sub",
          },
        ],
      },
    }),
  });

  assert.equal(res.success, true);
  assert.equal(res.isMovie, true);
  assert.equal(res.mediaFormat, "MOVIE");
  assert.equal(res.provider, "licensed-movies");
  assert.equal(res.episodes, undefined, "Movies must not fabricate episode lists");
  assert.ok(res.stream?.streams?.length === 1);
  assert.ok(
    res.stream.streams[0].sourceUrl.startsWith("/api/anime-sdk/proxy?"),
    "Valid movie stream URL must be rewritten to signed same-origin proxy"
  );

  // Case B: Official video configured in DB -> resolveAnimeEpisodes & availability confirm playable
  const officialUnits = resolveAnimeEpisodes({
    id: "movie-official-1",
    title: "Authorized Short Film",
    officialVideoId: "dQw4w9WgXcQ",
    officialVideoKind: "video",
    officialVideoCredit: "Official Studio Channel",
    episodeCount: 1,
  });
  assert.equal(officialUnits.length, 1);
  assert.ok(officialUnits[0].embedUrl.includes("youtube-nocookie.com/embed/dQw4w9WgXcQ"));

  const avail = resolvePlaybackAvailability({
    status: "FINISHED",
    enableAnimeSdk: true,
    videoEpisodesCount: officialUnits.length,
    format: "MOVIE",
  });
  assert.equal(avail.canWatch, true);
  assert.equal(avail.mode, "official");
});

test("8. No valid movie source shows honest unavailable state instead of broken player", () => {
  // Even with ENABLE_ANIMESDK=true, a released movie without an official/confirmed source is NOT marked watchable
  const movieAvail = resolvePlaybackAvailability({
    status: "FINISHED",
    enableAnimeSdk: true,
    videoEpisodesCount: 0,
    format: "MOVIE",
  });
  assert.equal(movieAvail.canWatch, false);
  assert.equal(movieAvail.mode, "unavailable");
  assert.match(
    movieAvail.reason || "",
    /authorized playable movie source/i
  );

  // Unreleased movie stays unreleased
  const unreleasedMovie = resolvePlaybackAvailability({
    status: "NOT_YET_RELEASED",
    enableAnimeSdk: true,
    videoEpisodesCount: 0,
    format: "MOVIE",
  });
  assert.equal(unreleasedMovie.canWatch, false);
  assert.equal(unreleasedMovie.mode, "unreleased");

  // MediaPlayer renders dedicated movie unavailable state with back link
  const playerSrc = readSource("components/media-player.tsx");
  assert.match(playerSrc, /data-testid=\{isMovie \? "movie-unavailable-state" : "playback-error-state"\}/);
  assert.match(playerSrc, /Movie Playback Unavailable/);
  assert.match(playerSrc, /Back to Movie Details/);
});

test("9. Provider failure does not break movie detail page and live movie API returns clean unavailable JSON", async () => {
  resetResolutionCacheForTests();

  // Transient error retries at most once (bounded retry) and settles cleanly without throwing
  let attempts = 0;
  const errRes = await resolveMovieStream({
    title: "Your Name.",
    anilistId: 21519,
    maxRetries: 1,
    movieResolver: async () => {
      attempts++;
      throw new Error("HTTP 503 upstream failed at SecretProvider (C:\\internal\\stack.js:99)");
    },
  });
  assert.equal(attempts, 2, "Transient 503 error should retry at most once (1 initial + 1 retry)");
  assert.equal(errRes.success, false);
  assert.equal(errRes.unavailableReason, "provider_error");
  assert.ok(!String(errRes.error || "").includes("SecretProvider"));
  assert.ok(!String(errRes.error || "").includes("C:\\internal"));

  // AnimeDetailView passes format to resolvePlaybackAvailability and does not fetch providers during SSR
  const detailViewSrc = readSource("components/anime-detail-view.tsx");
  assert.match(
    detailViewSrc,
    /resolvePlaybackAvailability\(\{[\s\S]*?format: item\.format,[\s\S]*?\}\)/
  );

  // Live Next.js production server verification: movie detail page + /api/anime-sdk/resolve?format=MOVIE
  const { spawn } = await import("node:child_process");
  const port = 3512;
  const baseUrl = `http://127.0.0.1:${port}`;
  const nextBin = path.resolve(ROOT, "node_modules/next/dist/bin/next");

  const serverProc = spawn(
    process.execPath,
    [nextBin, "start", "-p", String(port)],
    {
      cwd: ROOT,
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, NODE_ENV: "production" },
    }
  );

  try {
    await new Promise((resolve, reject) => {
      const timeout = setTimeout(
        () => reject(new Error("Timed out waiting for Next.js server")),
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

    // 1. Movie detail page renders cleanly with 200 in Option A Anime Film Catalog & Community mode
    const detailRes = await fetch(`${baseUrl}/anime/21519`);
    assert.equal(detailRes.status, 200, "Movie detail page must render cleanly with HTTP 200");
    const detailHtml = await detailRes.text();
    assert.ok(
      detailHtml.includes("Kimi no Na wa") || detailHtml.includes("Your Name"),
      "Movie detail page must display movie metadata"
    );
    assert.ok(
      !detailHtml.includes("No Stream Available"),
      "Catalog movie detail page must not present a disabled 'No Stream Available' primary button"
    );
    assert.ok(
      !detailHtml.includes("No authorized playable movie source is currently available for this title"),
      "Catalog movie detail page must not show the old unavailable warning banner in the main hero"
    );
    assert.ok(
      detailHtml.includes("Anime Film Catalog") &&
        detailHtml.includes("Add to Watchlist") &&
        detailHtml.includes("Mark as Watched"),
      "Catalog movie detail page must present intentional catalog & library actions"
    );
    assert.ok(
      detailHtml.includes("Release Year") && !detailHtml.includes("Season &amp; Year"),
      "Movie detail page must display Release Year rather than Season & Year"
    );

    // 2. Movie resolve API returns clean 404 unavailable JSON without stack traces or episodic conversion
    const apiRes = await fetch(
      `${baseUrl}/api/anime-sdk/resolve?format=MOVIE&anilistId=21519&title=Kimi%20no%20Na%20wa.&titleEnglish=Your%20Name.`
    );
    assert.equal(apiRes.status, 404);
    const apiJson = await apiRes.json();
    assert.equal(apiJson.success, false);
    assert.equal(apiJson.isMovie, true);
    assert.equal(apiJson.mediaFormat, "MOVIE");
    assert.equal(apiJson.unavailableReason, "no_authorized_movie_provider");
    assert.ok(!JSON.stringify(apiJson).includes("at "));
    assert.equal(apiJson.episodes, undefined);

    // 3. Direct movie watch URL renders honest Movie watch page without episodic drawer button
    const watchRes = await fetch(`${baseUrl}/watch/anime/21519?format=movie`);
    assert.equal(watchRes.status, 200);
    const watchHtml = await watchRes.text();
    assert.ok(watchHtml.includes("Feature Film"));
    assert.ok(!watchHtml.includes('data-testid="episodes-drawer-trigger"'));
  } finally {
    serverProc.kill();
  }
});

test("10. Existing episodic anime playback routing and availability remain fully functional", () => {
  // Episodic TV anime still resolves via resolver when ENABLE_ANIMESDK is true
  const tvAvail = resolvePlaybackAvailability({
    status: "FINISHED",
    enableAnimeSdk: true,
    videoEpisodesCount: 0,
    format: "TV",
  });
  assert.equal(tvAvail.canWatch, true);
  assert.equal(tvAvail.mode, "resolver");

  // Episodic watch URL still carries season & ep parameters
  assert.equal(
    buildAnimeWatchUrl({
      animeIdOrSlug: "shingeki-no-kyojin-anime-16498",
      seasonNumber: 1,
      episodeNumber: 5,
      seekSeconds: 120,
      format: "TV",
    }),
    "/watch/anime/shingeki-no-kyojin-anime-16498?season=1&ep=5&t=120"
  );

  // Sidecar /extract runs raceWatch concurrently with bounded episode list fetch
  const serverSrc = readSource("scripts/anime-sdk-server.mjs");
  assert.match(serverSrc, /Promise\.all\(\[racePromise, mergedPromise\]\)/);
  assert.match(serverSrc, /delete parsed\.stack;/);
});

test("11. Official external viewing links are strictly validated, deduplicated, and kept separate from trailers", () => {
  const links = extractOfficialMovieViewingLinks(
    [
      { site: "Official Site", url: "http://www.kiminona.com/", type: "INFO", language: "Japanese" },
      { site: "Twitter", url: "https://twitter.com/kiminona_movie", type: "SOCIAL", language: "Japanese" },
      { site: "YouTube", url: "https://www.youtube.com/watch?v=xU47nhruN-Q", type: "STREAMING", language: "English" },
      { site: "EvilXSS", url: "javascript:alert(1)", type: "STREAMING", language: "English" },
      { site: "InsecureStream", url: "http://netflix.com/title/80161371", type: "STREAMING", language: "English" },
      { site: "Netflix", url: "https://www.netflix.com/title/80161371", type: "STREAMING", language: null },
      { site: "Crunchyroll", url: "https://www.crunchyroll.com/your-name", type: "STREAMING", language: null },
      { site: "Max", url: "https://play.max.com/movie/jp-version", type: "STREAMING", language: "Japanese" },
      { site: "Max", url: "https://play.max.com/movie/en-version", type: "STREAMING", language: "English" },
    ],
    { trailerId: "xU47nhruN-Q" }
  );

  assert.deepEqual(
    links.map((l) => l.site),
    ["Netflix", "Crunchyroll", "Max"],
    "Must keep only verified HTTPS streaming platforms, excluding info, social, YouTube trailers, HTTP, and XSS"
  );
  assert.equal(
    links.find((l) => l.site === "Max")?.url,
    "https://play.max.com/movie/en-version",
    "Must deduplicate platforms by site name preferring English entries"
  );

  // Never invents links when none exist
  assert.deepEqual(extractOfficialMovieViewingLinks([]), []);
  assert.deepEqual(extractOfficialMovieViewingLinks(null), []);
  assert.deepEqual(
    extractOfficialMovieViewingLinks([
      { site: "Official Site", url: "https://example.com", type: "INFO" },
      { site: "Twitter", url: "https://x.com/example", type: "SOCIAL" },
    ]),
    []
  );
});

test("12. Option A Movie Detail & /movies catalog preserve community actions and keep playback security intact", () => {
  const detailViewSrc = readSource("components/anime-detail-view.tsx");
  assert.match(detailViewSrc, /isMovieCatalogMode\s*=\s*isMovie\s*&&\s*!playbackAvailability\.canWatch/);
  assert.match(detailViewSrc, /upsertLibraryEntryAction/);
  assert.match(detailViewSrc, /Mark as Watched/);
  assert.match(detailViewSrc, /MediaReviewsSection/);
  assert.match(detailViewSrc, /CommentList/);
  assert.match(detailViewSrc, /extractOfficialMovieViewingLinks/);
  assert.match(detailViewSrc, /id="where-to-watch"/);
  assert.match(detailViewSrc, /id="official-trailer"/);
  assert.match(detailViewSrc, /label:\s*"Release Year"/);

  const browserSrc = readSource("components/media-browser.tsx");
  assert.match(browserSrc, /getAvailableReleaseYears/);
  assert.match(browserSrc, /aria-label="Release Year"/);
  assert.match(browserSrc, /Popular Films/);
  assert.match(browserSrc, /Top Rated Films/);
});
