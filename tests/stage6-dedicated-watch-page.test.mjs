import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import {
  buildAnimeWatchUrl,
  groupEpisodesBySeason,
} from "../lib/services/animeDetailEnrichment.ts";

const ROOT = process.cwd();

function readProjectFile(relPath) {
  return fs.readFileSync(path.join(ROOT, relPath), "utf8");
}

test("1. Watch Now & Continue Watching navigate to dedicated /watch/anime/[animeId] route with season, episode, and resume timestamp", () => {
  // Default Watch Now with no prior progress -> Season 1, Episode 1
  assert.equal(
    buildAnimeWatchUrl({
      animeIdOrSlug: "shingeki-no-kyojin-anime-16498",
    }),
    "/watch/anime/shingeki-no-kyojin-anime-16498?season=1&ep=1"
  );

  // Continue Watching / Watch Now with saved progress -> restores season, episode, and timestamp
  assert.equal(
    buildAnimeWatchUrl({
      animeIdOrSlug: "shingeki-no-kyojin-anime-16498",
      seasonNumber: 1,
      episodeNumber: 8,
      seekSeconds: 754,
    }),
    "/watch/anime/shingeki-no-kyojin-anime-16498?season=1&ep=8&t=754"
  );

  // Multi-season resume URL
  assert.equal(
    buildAnimeWatchUrl({
      animeIdOrSlug: 16498,
      seasonNumber: 2,
      episodeNumber: 27,
      seekSeconds: 145,
    }),
    "/watch/anime/16498?season=2&ep=27&t=145"
  );

  // Verify AnimeDetailView no longer renders MediaPlayer inline and uses buildAnimeWatchUrl
  const detailViewSrc = readProjectFile("components/anime-detail-view.tsx");
  assert.ok(
    !detailViewSrc.includes("<MediaPlayer"),
    "Anime detail page must not render the video player inline"
  );
  assert.ok(
    detailViewSrc.includes("buildAnimeWatchUrl"),
    "Anime detail page must navigate to the dedicated watch page via buildAnimeWatchUrl"
  );
  assert.ok(
    detailViewSrc.includes("router.push(targetUrl)"),
    "Watch Now and Continue Watching must push the dedicated watching page route"
  );
});

test("2. Season grouping and season selection group episodes accurately without fabricating episodes", () => {
  // Single-cour / 24-episode series stays in Season 1
  const singleSeasonEps = Array.from({ length: 12 }, (_, i) => ({
    number: i + 1,
    title: `Episode ${i + 1}`,
  }));
  const groupedSingle = groupEpisodesBySeason(singleSeasonEps, 24);
  assert.equal(groupedSingle.length, 1);
  assert.equal(groupedSingle[0].seasonNumber, 1);
  assert.equal(groupedSingle[0].label, "Season 1");
  assert.equal(groupedSingle[0].episodes.length, 12);

  // Long-running series (>24 episodes) groups into 24-episode season buckets
  const multiSeasonEps = Array.from({ length: 50 }, (_, i) => ({
    number: i + 1,
    title: `Episode ${i + 1}`,
  }));
  const groupedMulti = groupEpisodesBySeason(multiSeasonEps, 24);
  assert.equal(groupedMulti.length, 3);
  assert.equal(groupedMulti[0].seasonNumber, 1);
  assert.equal(groupedMulti[0].label, "Season 1 (Ep 1–24)");
  assert.equal(groupedMulti[0].episodes.length, 24);
  assert.equal(groupedMulti[1].seasonNumber, 2);
  assert.equal(groupedMulti[1].label, "Season 2 (Ep 25–48)");
  assert.equal(groupedMulti[1].episodes.length, 24);
  assert.equal(groupedMulti[2].seasonNumber, 3);
  assert.equal(groupedMulti[2].label, "Season 3 (Ep 49–50)");
  assert.equal(groupedMulti[2].episodes.length, 2);

  // Explicit season numbers on episodes are respected directly
  const explicitSeasonEps = [
    { number: 1, seasonNumber: 1, title: "S1E1" },
    { number: 2, seasonNumber: 1, title: "S1E2" },
    { number: 3, seasonNumber: 2, title: "S2E1" },
  ];
  const groupedExplicit = groupEpisodesBySeason(explicitSeasonEps, 24);
  assert.equal(groupedExplicit.length, 2);
  assert.equal(groupedExplicit[0].seasonNumber, 1);
  assert.equal(groupedExplicit[0].episodes.length, 2);
  assert.equal(groupedExplicit[1].seasonNumber, 2);
  assert.equal(groupedExplicit[1].episodes.length, 1);

  // Empty episode list returns empty groups (never fabricates episodes)
  assert.deepEqual(groupEpisodesBySeason([], 24), []);
});

test("3. Left slide-out episode panel overlays the player from the LEFT without resizing or unmounting the video", () => {
  const playerSrc = readProjectFile("components/media-player.tsx");

  // Closed by default
  assert.match(
    playerSrc,
    /const \[isEpisodePanelOpen, setIsEpisodePanelOpen\] = useState\(false\);/,
    "Episode panel must be closed by default"
  );

  // Trigger button in top player controls
  assert.match(
    playerSrc,
    /data-testid="episodes-drawer-trigger"[\s\S]*?aria-label="Toggle episode panel"[\s\S]*?aria-expanded=\{isEpisodePanelOpen\}[\s\S]*?aria-controls="nayozu-left-episode-panel"/,
    "Top player controls must include an accessible Episodes button triggering the left drawer"
  );

  // Slide-in panel from the LEFT overlaying the player container
  assert.match(
    playerSrc,
    /id="nayozu-left-episode-panel"[\s\S]*?data-testid="left-episode-drawer"[\s\S]*?aria-label="Episodes panel"[\s\S]*?absolute inset-y-0 left-0 z-40[\s\S]*?translate-x-0[\s\S]*?-translate-x-full pointer-events-none/,
    "Episode drawer must be positioned at absolute inset-y-0 left-0 and slide from -translate-x-full to translate-x-0"
  );

  // Video element stays mounted inside the same playerContainerRef regardless of drawer state
  assert.ok(
    !playerSrc.includes("!isEpisodePanelOpen && <video"),
    "Opening the episode drawer must never unmount the <video> element"
  );

  // Verify old open episode grid beneath the player was removed
  assert.ok(
    !playerSrc.includes("Episode selector tabs: for Official stream"),
    "Open episode grid beneath the player must not be rendered"
  );
  assert.ok(
    !playerSrc.includes("Episode selector tabs: for Anivexa / AnimeSDK stream"),
    "Open SDK episode grid beneath the player must not be rendered"
  );
});

test("4. Episode selection, Next/Previous navigation, and playback controls are wired in MediaPlayer", () => {
  const playerSrc = readProjectFile("components/media-player.tsx");

  // Selecting an episode loads it, closes the episode panel, and syncs progress
  assert.match(
    playerSrc,
    /const handleSelectEpisodeNumber = useCallback\([\s\S]*?setIsEpisodePanelOpen\(false\);[\s\S]*?syncWatchUrlParams\(targetEpNumber, targetSeason, restoreSeek\);[\s\S]*?persistTimestampProgress\(/,
    "Selecting an episode must close the episode panel, update URL params, and persist resume state"
  );

  // Previous and Next episode handlers
  assert.match(playerSrc, /const handlePrevEpisode = useCallback/);
  assert.match(playerSrc, /const handleNextEpisode = useCallback/);
  assert.match(playerSrc, /aria-label="Previous episode"/);
  assert.match(playerSrc, /aria-label="Next episode"/);

  // Bottom playback controls: Play/Pause, Seek -10s/+10s, Volume/Mute, Timeline, Speed, Subtitles, Fullscreen, Expand
  assert.match(playerSrc, /aria-label="Seek timeline"/);
  assert.match(playerSrc, /aria-label="Seek backward 10 seconds"/);
  assert.match(playerSrc, /aria-label="Seek forward 10 seconds"/);
  assert.match(playerSrc, /aria-label="Volume"/);
  assert.match(playerSrc, /data-testid="immersive-mode-toggle"/);
  assert.match(playerSrc, /data-testid="fullscreen-toggle"/);
});

test("5. Normal watching mode vs Immersive mode and Browser Fullscreen exit restoration", () => {
  const shellSrc = readProjectFile("components/shell-context.tsx");
  const headerSrc = readProjectFile("components/header.tsx");
  const sidebarSrc = readProjectFile("components/sidebar.tsx");
  const bottomNavSrc = readProjectFile("components/bottom-nav.tsx");
  const playerSrc = readProjectFile("components/media-player.tsx");

  // ShellContext manages immersiveMode and resets it when leaving /watch/ routes
  assert.match(
    shellSrc,
    /const \[immersiveMode, setImmersiveModeState\] = useState\(false\);/,
    "ShellProvider must default immersiveMode to false (Mode A: Normal watching mode)"
  );
  assert.match(
    shellSrc,
    /if \(!pathname \|\| !pathname\.startsWith\("\/watch\/"\)\) \{[\s\S]*?setImmersiveModeState\(false\);[\s\S]*?\}/,
    "Immersive mode must automatically reset when navigating away from /watch/ routes"
  );

  // Header, Sidebar, and BottomNav hide when immersiveMode is true and restore when false
  assert.match(
    headerSrc,
    /data-immersive-hidden=\{immersiveMode \? "true" : undefined\}/,
    "Header must hide when immersiveMode is active"
  );
  assert.match(
    sidebarSrc,
    /data-immersive-hidden=\{immersiveMode \? "true" : undefined\}/,
    "Sidebar and its desktop spacer must hide when immersiveMode is active"
  );
  assert.match(
    bottomNavSrc,
    /data-immersive-hidden=\{immersiveMode \? "true" : undefined\}/,
    "BottomNav must hide when immersiveMode is active"
  );

  // Exiting native browser fullscreen via Escape or browser controls restores the normal shell
  assert.match(
    playerSrc,
    /const onFullscreenChange = \(\) => \{[\s\S]*?const active = Boolean\(document\.fullscreenElement\);[\s\S]*?setIsFullscreen\(active\);[\s\S]*?if \(!active\) \{[\s\S]*?setImmersiveMode\(false\);[\s\S]*?\}/,
    "Exiting native fullscreen must restore normal application shell (setImmersiveMode(false))"
  );
});

test("6. Progress persistence, completion threshold, and guest vs authenticated isolation", () => {
  const playerSrc = readProjectFile("components/media-player.tsx");

  // Scoped storage keys isolate guest sessions from authenticated users
  assert.match(
    playerSrc,
    /`nayozu:watch-resume:\$\{userId \?\? "guest"\}:\$\{animeId\}`/,
    "Latest resume storage key must be scoped by userId or guest and animeId"
  );
  assert.match(
    playerSrc,
    /`nayozu:watch-resume-episodes:\$\{userId \?\? "guest"\}:\$\{animeId\}`/,
    "Per-episode resume map key must be scoped by userId or guest and animeId"
  );

  // Throttled timeupdate writes + pause & ended writes + existing library upsert action
  assert.match(
    playerSrc,
    /if \(now - lastEmitMs < 4000\) return;/,
    "Periodic progress writes must be throttled to prevent excessive writes"
  );
  assert.match(
    playerSrc,
    /await upsertLibraryEntryAction\(\{[\s\S]*?externalId: extId,[\s\S]*?mediaType: "anime",[\s\S]*?status: isCompleted \? "completed" : "watching",[\s\S]*?progress: newProgress,[\s\S]*?\}\)/,
    "Player must persist progress through the existing upsertLibraryEntryAction service"
  );
});

test("7. Dynamic theme integration: watching page and player use semantic primary tokens and zero hardcoded purple hexes", () => {
  const playerSrc = readProjectFile("components/media-player.tsx");
  const watchPageSrc = readProjectFile("app/watch/anime/[animeId]/page.tsx");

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
      playerSrc,
      pattern,
      `MediaPlayer must not contain hardcoded purple value matching ${pattern}`
    );
    assert.doesNotMatch(
      watchPageSrc,
      pattern,
      `WatchAnimePage must not contain hardcoded purple value matching ${pattern}`
    );
  }

  // Must use semantic primary tokens
  assert.match(playerSrc, /bg-primary/);
  assert.match(playerSrc, /text-primary/);
  assert.match(playerSrc, /text-primary-foreground/);
  assert.match(playerSrc, /border-primary/);
  assert.match(playerSrc, /ring-primary/);
});

test("8. Live Next.js Production Server verification of /watch/anime/[animeId] for slug, numeric ID, and query params", async () => {
  const { spawn } = await import("node:child_process");
  const port = 3499;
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

    // 1. Slug-based watching URL with episode and resume timestamp
    const aotWatchRes = await fetch(
      `${baseUrl}/watch/anime/shingeki-no-kyojin-anime-16498?season=1&ep=8&t=754`
    );
    assert.equal(aotWatchRes.status, 200);
    const aotWatchHtml = await aotWatchRes.text();

    // Verify normal shell (Header & Sidebar) and dedicated player controls render in HTML
    assert.ok(aotWatchHtml.includes("NAYOZU"));
    assert.ok(aotWatchHtml.includes("Shingeki no Kyojin"));
    assert.ok(
      aotWatchHtml.includes('data-testid="episodes-drawer-trigger"'),
      "Episodes button must be rendered in player controls"
    );
    assert.ok(
      aotWatchHtml.includes('id="nayozu-left-episode-panel"'),
      "Left slide-out episode panel must be mounted in the player"
    );
    assert.ok(
      aotWatchHtml.includes('data-testid="immersive-mode-toggle"'),
      "Immersive mode Expand toggle must be rendered in player controls"
    );
    assert.ok(
      aotWatchHtml.includes('data-testid="fullscreen-toggle"'),
      "Fullscreen toggle must be rendered in player controls"
    );
    assert.ok(
      aotWatchHtml.includes('href="/anime/shingeki-no-kyojin-anime-16498"'),
      "Back to anime detail page link must point to /anime/shingeki-no-kyojin-anime-16498"
    );

    // 2. Numeric external_id watching URL (/watch/anime/101922)
    const knyWatchRes = await fetch(
      `${baseUrl}/watch/anime/101922?season=1&ep=1`
    );
    assert.equal(knyWatchRes.status, 200);
    const knyWatchHtml = await knyWatchRes.text();
    assert.ok(knyWatchHtml.includes("Kimetsu no Yaiba"));
    assert.ok(
      knyWatchHtml.includes('href="/anime/kimetsu-no-yaiba-anime-101922"')
    );
  } finally {
    serverProc.kill();
  }
});
