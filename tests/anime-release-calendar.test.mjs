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
  addDaysIso,
  buildScheduleWindowDays,
  buildWindowFetchRangeUnix,
  canWatchScheduledEpisode,
  clampDateIso,
  classifyScheduleDay,
  formatRelativeAiring,
  formatReleaseDateShort,
  formatReleaseTime,
  getCalendarEpisodeWatchUrl,
  groupAndSortScheduleByDay,
  isValidAiringTimestamp,
  isValidIsoDate,
  isValidScheduleItem,
  toDateKeyInTz,
} = await import("../lib/calendar/scheduleUtils.ts");

const ROOT = process.cwd();
const readSource = (rel) => fs.readFileSync(path.resolve(ROOT, rel), "utf8");

test("1. Schedule date calculations, leap years, week navigation, and clamping bounds", () => {
  assert.equal(isValidIsoDate("2026-11-30"), true);
  assert.equal(isValidIsoDate("2024-02-29"), true); // leap year
  assert.equal(isValidIsoDate("2026-02-29"), false); // non-leap year
  assert.equal(isValidIsoDate("2026-02-30"), false);
  assert.equal(isValidIsoDate("not-a-date"), false);
  assert.equal(isValidIsoDate(""), false);

  // Month & year rollover stepping
  assert.equal(addDaysIso("2026-11-30", 1), "2026-12-01");
  assert.equal(addDaysIso("2026-12-31", 1), "2027-01-01");
  assert.equal(addDaysIso("2026-01-01", -1), "2025-12-31");
  assert.equal(addDaysIso("2026-11-30", 7), "2026-12-07");
  assert.equal(addDaysIso("2026-11-30", -7), "2026-11-23");

  // Clamping enforces ±365 day navigation limits
  assert.equal(clampDateIso("2026-12-10", "2026-11-30", 365), "2026-12-10");
  assert.equal(clampDateIso("2030-01-01", "2026-11-30", 365), "2027-11-30");
  assert.equal(clampDateIso("2020-01-01", "2026-11-30", 365), "2025-11-30");
  assert.equal(clampDateIso("invalid", "2026-11-30", 365), "2026-11-30");

  // 7-day rolling window
  const days = buildScheduleWindowDays("2026-11-30", 7);
  assert.equal(days.length, 7);
  assert.equal(days[0].iso, "2026-11-30");
  assert.equal(days[0].weekdayShort, "Mon");
  assert.equal(days[6].iso, "2026-12-06");
  assert.equal(days[6].weekdayShort, "Sun");

  // Fetch window range
  const range = buildWindowFetchRangeUnix("2026-11-30", 7);
  assert.equal(range.endUnix - range.startUnix, 7 * 86400);

  // Day classification (past / today / upcoming)
  assert.equal(classifyScheduleDay("2026-11-29", "2026-11-30"), "past");
  assert.equal(classifyScheduleDay("2026-11-30", "2026-11-30"), "today");
  assert.equal(classifyScheduleDay("2026-12-01", "2026-11-30"), "upcoming");
});

test("2. Local timezone conversion and midnight / UTC boundary handling (no off-by-one errors)", () => {
  // 2026-11-30T22:30:00Z ->
  //   America/Los_Angeles (UTC-8): 2026-11-30 2:30 PM
  //   UTC:                         2026-11-30 10:30 PM
  //   Africa/Kampala (UTC+3):      2026-12-01 1:30 AM  (crosses midnight into Dec 1!)
  //   Asia/Tokyo (UTC+9):          2026-12-01 7:30 AM  (crosses midnight into Dec 1!)
  const lateUtcMs = Date.UTC(2026, 10, 30, 22, 30, 0);
  const lateUtcSec = Math.floor(lateUtcMs / 1000);
  const dt = new Date(lateUtcMs);

  assert.equal(toDateKeyInTz(dt, "America/Los_Angeles"), "2026-11-30");
  assert.equal(toDateKeyInTz(dt, "UTC"), "2026-11-30");
  assert.equal(toDateKeyInTz(dt, "Africa/Kampala"), "2026-12-01");
  assert.equal(toDateKeyInTz(dt, "Asia/Tokyo"), "2026-12-01");
  assert.equal(toDateKeyInTz(dt, "Pacific/Kiritimati"), "2026-12-01");

  // Early UTC timestamp 2026-12-01T02:00:00Z ->
  //   America/Los_Angeles (UTC-8): 2026-11-30 6:00 PM (previous calendar day!)
  //   UTC:                         2026-12-01 2:00 AM
  const earlyUtcMs = Date.UTC(2026, 11, 1, 2, 0, 0);
  assert.equal(toDateKeyInTz(new Date(earlyUtcMs), "America/Los_Angeles"), "2026-11-30");
  assert.equal(toDateKeyInTz(new Date(earlyUtcMs), "UTC"), "2026-12-01");

  // Release time formatting never throws on valid/invalid timezones
  const tokyoTime = formatReleaseTime(lateUtcSec, "Asia/Tokyo");
  assert.ok(tokyoTime && tokyoTime.includes("7:30"), `Expected 7:30 in Tokyo, got ${tokyoTime}`);
  const laTime = formatReleaseTime(lateUtcSec, "America/Los_Angeles");
  assert.ok(laTime && laTime.includes("2:30"), `Expected 2:30 in LA, got ${laTime}`);
  const fallbackTime = formatReleaseTime(lateUtcSec, "Invalid/Timezone");
  assert.ok(fallbackTime && fallbackTime.includes("UTC"));

  const tokyoDate = formatReleaseDateShort(lateUtcSec, "Asia/Tokyo");
  assert.ok(tokyoDate && tokyoDate.includes("Dec 1"), `Expected Dec 1 in Tokyo, got ${tokyoDate}`);
});

test("3. Upcoming release grouping by displayed local date, chronological sorting, deduplication, and invalid metadata filtering", () => {
  const baseTs = Math.floor(Date.UTC(2026, 10, 30, 15, 0, 0) / 1000);
  const midnightCrossTs = Math.floor(Date.UTC(2026, 10, 30, 22, 30, 0) / 1000);

  const items = [
    // Out of chronological order
    {
      id: "later",
      airingAt: baseTs + 3600,
      episode: 5,
      episodeTitle: null,
      totalEpisodes: 12,
      animeExternalId: 1002,
      slug: "beta-anime-1002",
      title: "Beta Show",
      titleRomaji: "Beta Show",
      coverImage: null,
      format: "TV",
      averageScore: 80,
      genres: ["Action"],
      inCatalog: true,
      playbackSource: "resolver",
    },
    {
      id: "earlier",
      airingAt: baseTs,
      episode: 2,
      episodeTitle: null,
      totalEpisodes: 24,
      animeExternalId: 1001,
      slug: "alpha-anime-1001",
      title: "Alpha Show",
      titleRomaji: "Alpha Show",
      coverImage: null,
      format: "TV",
      averageScore: 85,
      genres: ["Fantasy"],
      inCatalog: true,
      playbackSource: "official",
    },
    // Duplicate of "earlier" — must be deduplicated
    {
      id: "earlier-dup",
      airingAt: baseTs,
      episode: 2,
      episodeTitle: null,
      totalEpisodes: 24,
      animeExternalId: 1001,
      slug: "alpha-anime-1001",
      title: "Alpha Show",
      titleRomaji: "Alpha Show",
      coverImage: null,
      format: "TV",
      averageScore: 85,
      genres: ["Fantasy"],
      inCatalog: true,
      playbackSource: "official",
    },
    // Midnight boundary item: Nov 30 in UTC, Dec 1 in Asia/Tokyo
    {
      id: "midnight",
      airingAt: midnightCrossTs,
      episode: 9,
      episodeTitle: null,
      totalEpisodes: null,
      animeExternalId: 1003,
      slug: "gamma-anime-1003",
      title: "Gamma Midnight",
      titleRomaji: "Gamma Midnight",
      coverImage: null,
      format: "TV",
      averageScore: null,
      genres: [],
      inCatalog: false,
      playbackSource: "none",
    },
    // Invalid metadata items — must be dropped silently
    {
      id: "bad-ts",
      airingAt: NaN,
      episode: 1,
      totalEpisodes: 12,
      animeExternalId: 1004,
      slug: "bad-1004",
      title: "Bad Timestamp",
      titleRomaji: "Bad Timestamp",
      coverImage: null,
      format: "TV",
      averageScore: null,
      genres: [],
      inCatalog: false,
      playbackSource: "none",
    },
    {
      id: "bad-ep",
      airingAt: baseTs,
      episode: 0,
      totalEpisodes: 12,
      animeExternalId: 1005,
      slug: "bad-ep-1005",
      title: "Bad Episode",
      titleRomaji: "Bad Episode",
      coverImage: null,
      format: "TV",
      averageScore: null,
      genres: [],
      inCatalog: false,
      playbackSource: "none",
    },
  ];

  // Validate helper checks directly
  assert.equal(isValidAiringTimestamp(baseTs), true);
  assert.equal(isValidAiringTimestamp(0), false);
  assert.equal(isValidAiringTimestamp(-100), false);
  assert.equal(isValidAiringTimestamp(NaN), false);
  assert.equal(isValidScheduleItem(items[4]), false);
  assert.equal(isValidScheduleItem(items[5]), false);

  const dayIsos = ["2026-11-30", "2026-12-01"];

  // In UTC: all 3 valid unique items fall on 2026-11-30 in chronological order
  const groupedUtc = groupAndSortScheduleByDay(items, dayIsos, "UTC");
  assert.equal(groupedUtc.get("2026-11-30").length, 3);
  assert.equal(groupedUtc.get("2026-12-01").length, 0);
  assert.deepEqual(
    groupedUtc.get("2026-11-30").map((x) => x.animeExternalId),
    [1001, 1002, 1003]
  );

  // In Asia/Tokyo: 15:00Z + 16:00Z = 00:00 JST + 01:00 JST (Dec 1!), and 22:30Z = 07:30 JST (Dec 1!)
  const groupedTokyo = groupAndSortScheduleByDay(items, dayIsos, "Asia/Tokyo");
  assert.equal(groupedTokyo.get("2026-11-30").length, 0);
  assert.equal(groupedTokyo.get("2026-12-01").length, 3);
});

test("4. Countdown formatting, Watch routing, and honest playback availability enforcement", () => {
  const nowSec = Math.floor(Date.UTC(2026, 10, 30, 18, 0, 0) / 1000);

  // Countdown labels
  assert.equal(formatRelativeAiring(nowSec - 20, nowSec).label, "Just aired");
  assert.equal(formatRelativeAiring(nowSec - 7500, nowSec).label, "Aired 2h 5m ago");
  assert.equal(formatRelativeAiring(nowSec + 1800, nowSec).status, "airing_soon");
  assert.equal(formatRelativeAiring(nowSec + 1800, nowSec).label, "Airs in 30m");
  assert.equal(formatRelativeAiring(nowSec + 90000, nowSec).status, "upcoming");
  assert.equal(formatRelativeAiring(nowSec + 90000, nowSec).label, "Airs in 1d 1h");
  assert.equal(formatRelativeAiring(NaN, nowSec).label, "Time TBA");

  // Un-aired episode MUST NOT expose Watch action even with official stream
  assert.equal(
    canWatchScheduledEpisode(
      { airingAt: nowSec + 600, episode: 4, playbackSource: "official" },
      nowSec
    ),
    false
  );

  // Already-aired episode with playbackSource="none" MUST NOT expose Watch action
  assert.equal(
    canWatchScheduledEpisode(
      { airingAt: nowSec - 600, episode: 4, playbackSource: "none" },
      nowSec
    ),
    false
  );

  // Already-aired episode with server-verified playbackSource ("official" or "resolver") CAN expose Watch action
  assert.equal(
    canWatchScheduledEpisode(
      { airingAt: nowSec - 600, episode: 4, playbackSource: "official" },
      nowSec
    ),
    true
  );
  assert.equal(
    canWatchScheduledEpisode(
      { airingAt: nowSec - 600, episode: 4, playbackSource: "resolver" },
      nowSec
    ),
    true
  );

  // Watch URL builder routes cleanly to dedicated Watch page with season & episode
  assert.equal(
    getCalendarEpisodeWatchUrl({ slug: "frieren-anime-154587", episode: 12 }),
    "/watch/anime/frieren-anime-154587?season=1&ep=12"
  );
  assert.equal(
    getCalendarEpisodeWatchUrl({ slug: "frieren-anime-154587", episode: 26 }),
    "/watch/anime/frieren-anime-154587?season=2&ep=26"
  );
});

test("5. Sidebar integration, server rate limiting, theme tokens, and client/server isolation", () => {
  const navSrc = readSource("lib/nav.ts");
  assert.match(navSrc, /label:\s*"Release Calendar",\s*href:\s*"\/calendar"/);

  const actionsSrc = readSource("app/calendar/actions.ts");
  assert.match(actionsSrc, /"use server"/);
  assert.match(actionsSrc, /enforceIpRateLimit/);
  assert.match(actionsSrc, /action:\s*"api_calendar_week"/);
  assert.match(actionsSrc, /AbortSignal\.timeout\(/);
  assert.match(actionsSrc, /episodeTitle:\s*null/);
  assert.match(actionsSrc, /official_video_id/);

  const clientSrc = readSource("app/calendar/calendar-client.tsx");
  assert.match(clientSrc, /Anime Release Calendar/);
  assert.match(clientSrc, /role="alert"/);
  assert.match(clientSrc, /Retry/);
  assert.match(clientSrc, /Airing Today/);
  assert.match(clientSrc, /canWatchScheduledEpisode/);

  // Must not hardcode purple hexes and must never import server-only security modules
  assert.doesNotMatch(clientSrc, /#7c3aed|#9333ea|#8b5cf6|purple-\d00/i);
  assert.doesNotMatch(clientSrc, /lib\/security\/rateLimit|SUPABASE_SERVICE_ROLE_KEY/);

  // Dedicated skeleton loading file exists
  const loadingSrc = readSource("app/calendar/loading.tsx");
  assert.match(loadingSrc, /aria-busy="true"/);
});

test("6. Live Next.js production server renders /calendar with Anime Release Calendar heading, controls, and sidebar link", async () => {
  const { spawn } = await import("node:child_process");
  const port = 3501;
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

    const res = await fetch(`${baseUrl}/calendar`);
    assert.equal(res.status, 200);
    const html = await res.text();

    assert.ok(html.includes("Anime Release Calendar"), "Page title must render");
    assert.ok(html.includes("Release Calendar"), "Sidebar Release Calendar link must render");
    assert.ok(html.includes('aria-label="7-day schedule date selector"'), "7-day selector must render");
    assert.ok(html.includes('aria-label="Select schedule date"'), "Accessible date picker must render");
    assert.ok(html.includes("Prev 7 Days") && html.includes("Next 7 Days") && html.includes("Today"));
    assert.ok(html.includes("7-Day Schedule") && html.includes("Day View"));
  } finally {
    serverProc.kill();
  }
});
