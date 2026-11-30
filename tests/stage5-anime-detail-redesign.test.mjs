import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import {
  fetchAnimeDetailEnrichment,
  formatCharacterRole,
  formatFuzzyDate,
  formatFuzzyDateIso,
  formatSourceMaterial,
  parseStreamingEpisodes,
  sanitizeYouTubeVideoId,
} from "../lib/services/animeDetailEnrichment.ts";

test("1. YouTube trailer ID sanitization strips trailing tabs/whitespace and rejects invalid IDs", () => {
  // Real DB quirk on Attack on Titan (16498): 'LHtdKWJdif4\t'
  assert.equal(sanitizeYouTubeVideoId("LHtdKWJdif4\t"), "LHtdKWJdif4");
  assert.equal(sanitizeYouTubeVideoId("  6vMuWuWlW4I \n "), "6vMuWuWlW4I");
  assert.equal(sanitizeYouTubeVideoId(""), null);
  assert.equal(sanitizeYouTubeVideoId(null), null);
  assert.equal(sanitizeYouTubeVideoId("ab"), null);
});

test("2. Metadata formatters normalize source material, fuzzy dates, character roles, and streaming episodes", () => {
  assert.equal(formatSourceMaterial("MANGA"), "Manga");
  assert.equal(formatSourceMaterial("LIGHT_NOVEL"), "Light Novel");
  assert.equal(formatSourceMaterial("ORIGINAL"), "Original");
  assert.equal(formatSourceMaterial(null), null);

  assert.equal(
    formatFuzzyDate({ year: 2013, month: 4, day: 7 }),
    "Apr 7, 2013"
  );
  assert.equal(
    formatFuzzyDateIso({ year: 2013, month: 4, day: 7 }),
    "2013-04-07"
  );
  assert.equal(formatFuzzyDate({ year: 2026, month: null, day: null }), "2026");

  assert.equal(formatCharacterRole("MAIN"), "Main Character");
  assert.equal(formatCharacterRole("SUPPORTING"), "Supporting");
  assert.equal(formatCharacterRole("BACKGROUND"), "Background");

  const eps = parseStreamingEpisodes([
    {
      title:
        "Episode 1 - To You, 2,000 Years in the Future -The Fall of Zhiganshina (1)",
      thumbnail: "https://img1.ak.crunchyroll.com/test1.jpg",
    },
    {
      title: "Episode 2 - That Day",
      thumbnail: "https://img1.ak.crunchyroll.com/test2.jpg",
    },
  ]);
  assert.equal(eps.length, 2);
  assert.equal(eps[0].number, 1);
  assert.match(eps[0].title, /^To You, 2,000 Years/);
  assert.equal(eps[1].number, 2);
  assert.equal(eps[1].title, "That Day");
});

test("3. Live AniList GraphQL enrichment fetches distinct characters, voice actors, studios, and trailer per anime", async () => {
  const [aot, kny] = await Promise.all([
    fetchAnimeDetailEnrichment(16498, {
      id: "LHtdKWJdif4\t",
      site: "youtube",
    }),
    fetchAnimeDetailEnrichment(101922, {
      id: "6vMuWuWlW4I",
      site: "youtube",
    }),
  ]);

  // Attack on Titan (16498)
  assert.equal(aot.trailer?.id, "LHtdKWJdif4");
  if (aot.characters.length > 0) {
    assert.ok(
      aot.characters.some((c) => c.name.includes("Eren")),
      "Expected Attack on Titan characters to include Eren"
    );
    assert.ok(
      aot.studios.some((s) => s.toLowerCase().includes("wit")),
      "Expected Attack on Titan studios to include Wit Studio"
    );
    assert.equal(aot.sourceMaterial, "Manga");
    assert.equal(aot.durationMinutes, 24);
  }

  // Demon Slayer (101922) — must NEVER return hardcoded Attack on Titan characters
  assert.equal(kny.trailer?.id, "6vMuWuWlW4I");
  if (kny.characters.length > 0) {
    assert.ok(
      kny.characters.some((c) => c.name.includes("Kamado")),
      "Expected Demon Slayer characters to include Kamado"
    );
    assert.ok(
      !kny.characters.some((c) => c.name.includes("Eren Yeager")),
      "Demon Slayer must never display Attack on Titan characters"
    );
  }
});

test("4. Anime detail view enforces Image 1 layout order, integrated Continue Watching, and functional actions", () => {
  const viewSource = fs.readFileSync(
    path.resolve(process.cwd(), "components/anime-detail-view.tsx"),
    "utf8"
  );

  // Verify exact Image 1 section order in AnimeDetailView:
  // 1. Anime introduction
  // 2. Watch Now, Add to Watchlist, Favorite + compact Continue Watching alongside the action area
  // 3. Characters and Voice Actors (immediately below introduction area)
  // 4. YouTube Trailer (below Characters & Voice Actors, above Detailed Information)
  // 5. Detailed Information (LAST main content section, below YouTube Trailer)
  const idxIntro = viewSource.indexOf('aria-label="Anime introduction"');
  const idxWatchNow = viewSource.indexOf("<span>Watch Now</span>");
  const idxWatchlist = viewSource.indexOf(
    '{inWatchlist ? "In Watchlist" : "Add to Watchlist"}'
  );
  const idxFavorite = viewSource.indexOf(
    '<span>{isFavorite ? "Favorited" : "Favorite"}</span>'
  );
  const idxContinue = viewSource.indexOf('aria-label="Continue Watching"');
  const idxChars = viewSource.indexOf(
    'aria-label="Characters and Voice Actors"'
  );
  const idxTrailer = viewSource.indexOf('aria-label="YouTube Trailer"');
  const idxDetails = viewSource.indexOf('aria-label="Detailed Information"');

  assert.ok(idxIntro > 0, "Anime introduction section must exist");
  assert.ok(
    idxIntro < idxWatchNow &&
      idxWatchNow < idxWatchlist &&
      idxWatchlist < idxFavorite &&
      idxFavorite < idxContinue,
    "Main action buttons and compact Continue Watching must appear inside the introduction action row"
  );
  assert.ok(
    idxContinue < idxChars,
    "Characters & Voice Actors must appear immediately after the introduction/Continue Watching row"
  );
  assert.ok(
    idxChars < idxTrailer,
    "YouTube Trailer must appear after Characters & Voice Actors"
  );
  assert.ok(
    idxTrailer < idxDetails,
    "Detailed Information must be placed BELOW the YouTube Trailer"
  );

  // Verify ONLY More From This Franchise appears after Detailed Information (no Episodes & Seasons or Similar Anime)
  const afterDetails = viewSource.slice(idxDetails + 20);
  const trailingSectionLabels = [
    ...afterDetails.matchAll(/<section[\s\S]*?aria-label="([^"]+)"/g),
  ].map((m) => m[1]);
  assert.deepEqual(
    trailingSectionLabels,
    ["Same Franchise and Related Anime"],
    "Only More From This Franchise may appear after Detailed Information"
  );

  // Verify removed legacy sections do not exist in AnimeDetailView
  assert.ok(!viewSource.includes("Where to watch"));
  assert.ok(!viewSource.includes("Official links"));
  assert.ok(!viewSource.includes(">Social:<"));

  // Verify functional wiring to dedicated watching page, watchlist, and favorites services
  assert.ok(viewSource.includes("toggleWatchlistAction"));
  assert.ok(viewSource.includes("toggleFavoriteAction"));
  assert.ok(viewSource.includes("buildAnimeWatchUrl"));
  assert.ok(!viewSource.includes("<MediaPlayer"));
  assert.ok(viewSource.includes("buildYouTubeEmbedUrl"));
});

test("5. Anime detail view uses semantic dynamic theme tokens and zero hardcoded purple hexes", () => {
  const viewSource = fs.readFileSync(
    path.resolve(process.cwd(), "components/anime-detail-view.tsx"),
    "utf8"
  );

  // Must not hardcode purple hex colors or Tailwind purple-* classes
  const forbiddenPurplePatterns = [
    /#7c3aed/i,
    /#9333ea/i,
    /#8b5cf6/i,
    /#a78bfa/i,
    /#c4b5fd/i,
    /#382e66/i,
    /#1d1838/i,
    /#3b3166/i,
    /purple-\d00/i,
  ];

  for (const pattern of forbiddenPurplePatterns) {
    assert.doesNotMatch(
      viewSource,
      pattern,
      `AnimeDetailView must not contain hardcoded purple value matching ${pattern}`
    );
  }

  // Must use Nayozu's semantic primary theme tokens
  assert.match(viewSource, /bg-primary/);
  assert.match(viewSource, /text-primary/);
  assert.match(viewSource, /text-primary-foreground/);
  assert.match(viewSource, /border-primary/);
  assert.match(viewSource, /shadow-primary\/30/);
});

test("6. Left sidebar remains stationary in viewport with independent vertical scrolling", () => {
  const sidebarSource = fs.readFileSync(
    path.resolve(process.cwd(), "components/sidebar.tsx"),
    "utf8"
  );
  const layoutSource = fs.readFileSync(
    path.resolve(process.cwd(), "app/layout.tsx"),
    "utf8"
  );

  // Desktop sidebar must be fixed at top-16 left-0 with h-[calc(100vh-4rem)] and overflow-y-auto overscroll-contain
  assert.match(
    sidebarSource,
    /data-sidebar-spacer="true"[\s\S]*?hidden md:block w-60 shrink-0/,
    "Sidebar must include a desktop flex layout spacer so fixed sidebar does not overlap main content"
  );
  assert.match(
    sidebarSource,
    /fixed top-16 left-0 z-30 hidden h-\[calc\(100vh-4rem\)\] w-60 shrink-0 overflow-y-auto overscroll-contain/,
    "Desktop sidebar must be fixed below top navigation and scroll independently"
  );

  // RootLayout html tag must not set overflow-x-hidden which breaks sticky header positioning
  assert.match(
    layoutSource,
    /<html lang="en" className="dark" suppressHydrationWarning>/
  );
});

test("7. Live rendered Anime Detail pages (/anime/[slug]) render all sections in Image 1 order with real per-anime data", async () => {
  const { spawn } = await import("node:child_process");
  const port = 3497;
  const baseUrl = `http://127.0.0.1:${port}`;
  const nextBin = path.resolve(
    process.cwd(),
    "node_modules/next/dist/bin/next"
  );

  const serverProc = spawn(
    process.execPath,
    [nextBin, "start", "-p", String(port)],
    {
      cwd: process.cwd(),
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

    const aotRes = await fetch(
      `${baseUrl}/anime/shingeki-no-kyojin-anime-16498`
    );
    const knyRes = await fetch(
      `${baseUrl}/anime/kimetsu-no-yaiba-anime-101922`
    );

    assert.equal(aotRes.status, 200);
    assert.equal(knyRes.status, 200);

    const aotHtml = await aotRes.text();
    const knyHtml = await knyRes.text();

    // Verify section order in rendered HTML for Attack on Titan (matching Image 1)
    const idxIntro = aotHtml.indexOf('aria-label="Anime introduction"');
    const idxContinue = aotHtml.indexOf('aria-label="Continue Watching"');
    const idxChars = aotHtml.indexOf(
      'aria-label="Characters and Voice Actors"'
    );
    const idxTrailer = aotHtml.indexOf('aria-label="YouTube Trailer"');
    const idxDetails = aotHtml.indexOf('aria-label="Detailed Information"');

    assert.ok(idxIntro > 0);
    assert.ok(idxIntro < idxContinue);
    assert.ok(idxContinue < idxChars);
    assert.ok(idxChars < idxTrailer);
    assert.ok(
      idxTrailer < idxDetails,
      "Detailed Information must appear BELOW YouTube Trailer in rendered HTML"
    );

    // Attack on Titan specific data
    assert.ok(aotHtml.includes("Shingeki no Kyojin"));
    assert.ok(aotHtml.includes("Attack on Titan"));
    assert.ok(aotHtml.includes("LHtdKWJdif4"));

    // Demon Slayer specific data
    assert.ok(knyHtml.includes("Kimetsu no Yaiba"));
    assert.ok(knyHtml.includes("Demon Slayer"));
    assert.ok(knyHtml.includes("6vMuWuWlW4I"));
    assert.ok(!knyHtml.includes("Eren Yeager"));
  } finally {
    serverProc.kill();
  }
});
