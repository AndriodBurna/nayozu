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
  buildAnimeWatchUrl,
  formatRelationType,
  groupEpisodesBySeason,
  resolvePlaybackAvailability,
} = await import("../lib/services/animeDetailEnrichment.ts");

const {
  enforceServerRateLimit,
  resetRateLimitStoreForTests,
  SERVER_RATE_LIMIT_POLICIES,
} = await import("../lib/security/rateLimit.ts");

const { hashRateLimitSubject } = await import(
  "../lib/security/clientIdentity.ts"
);

const ROOT = process.cwd();
const readSource = (rel) => fs.readFileSync(path.resolve(ROOT, rel), "utf8");

test("1. Playback availability strictly separates metadata availability from playable sources", () => {
  // Unreleased anime must NEVER be marked watchable even when AnimeSDK is enabled
  const unreleased = resolvePlaybackAvailability({
    status: "NOT_YET_RELEASED",
    enableAnimeSdk: true,
    videoEpisodesCount: 0,
  });
  assert.equal(unreleased.canWatch, false);
  assert.equal(unreleased.mode, "unreleased");
  assert.ok(unreleased.reason);

  // Official episodes are playable even if AnimeSDK is disabled
  const official = resolvePlaybackAvailability({
    status: "FINISHED",
    enableAnimeSdk: false,
    videoEpisodesCount: 12,
  });
  assert.equal(official.canWatch, true);
  assert.equal(official.mode, "official");
  assert.equal(official.reason, null);

  // Resolver path is available when AnimeSDK is enabled and title is released
  const resolver = resolvePlaybackAvailability({
    status: "RELEASING",
    enableAnimeSdk: true,
    videoEpisodesCount: 0,
  });
  assert.equal(resolver.canWatch, true);
  assert.equal(resolver.mode, "resolver");

  // Released anime with zero official episodes and AnimeSDK disabled must report unavailable
  const unavailable = resolvePlaybackAvailability({
    status: "FINISHED",
    enableAnimeSdk: false,
    videoEpisodesCount: 0,
  });
  assert.equal(unavailable.canWatch, false);
  assert.equal(unavailable.mode, "unavailable");
  assert.ok(unavailable.reason);
});

test("2. Franchise relation formatting, season grouping, and Watch Now URL routing", () => {
  assert.equal(formatRelationType("PREQUEL"), "Prequel");
  assert.equal(formatRelationType("SEQUEL"), "Sequel");
  assert.equal(formatRelationType("SIDE_STORY"), "Side Story");
  assert.equal(formatRelationType("SPIN_OFF"), "Spin-Off");
  assert.equal(formatRelationType("PARENT"), "Parent Story");
  assert.equal(formatRelationType("ALTERNATIVE"), "Alternative");
  assert.equal(formatRelationType("SUMMARY"), "Summary");
  assert.equal(formatRelationType("ADAPTATION"), null);
  assert.equal(formatRelationType(null), null);

  // Watch URL builder handles start & resume routing cleanly
  assert.equal(
    buildAnimeWatchUrl({ animeIdOrSlug: "shingeki-no-kyojin-anime-16498" }),
    "/watch/anime/shingeki-no-kyojin-anime-16498?season=1&ep=1"
  );
  assert.equal(
    buildAnimeWatchUrl({
      animeIdOrSlug: "shingeki-no-kyojin-anime-16498",
      seasonNumber: 2,
      episodeNumber: 5,
      seekSeconds: 325,
    }),
    "/watch/anime/shingeki-no-kyojin-anime-16498?season=2&ep=5&t=325"
  );

  // Season grouping does not fabricate episodes for empty metadata
  assert.deepEqual(groupEpisodesBySeason([]), []);
  const eps = Array.from({ length: 26 }, (_, i) => ({ number: i + 1 }));
  const grouped = groupEpisodesBySeason(eps, 24);
  assert.equal(grouped.length, 2);
  assert.equal(grouped[0].episodes.length, 24);
  assert.equal(grouped[1].episodes.length, 2);
});

test("3. Watchlist and Favorite server actions reuse user_anime_library, enforce auth/RLS, and apply library_mutation rate limiting", async () => {
  const policy = SERVER_RATE_LIMIT_POLICIES.library_mutation;
  assert.ok(policy, "library_mutation policy must exist in SERVER_RATE_LIMIT_POLICIES");
  assert.ok(policy.limit >= 1 && policy.limit <= 10000);
  assert.ok(policy.windowSeconds >= 1 && policy.windowSeconds <= 86400);

  // Behavioral rate-limit enforcement check (memory fallback without service role client)
  resetRateLimitStoreForTests();
  const subjectHash = hashRateLimitSubject("user", "test-user-library-rl");
  for (let i = 0; i < policy.limit; i++) {
    const res = await enforceServerRateLimit({
      action: "library_mutation",
      subjectHash,
      serviceClient: null,
    });
    assert.equal(res.allowed, true, `Request ${i + 1} should be allowed`);
  }
  const blocked = await enforceServerRateLimit({
    action: "library_mutation",
    subjectHash,
    serviceClient: null,
  });
  assert.equal(blocked.allowed, false, "Request beyond limit must be blocked");
  assert.ok(blocked.retryAfterSeconds >= 1);
  resetRateLimitStoreForTests();

  // Verify libraryActions.ts server-side guarantees
  const actionsSrc = readSource("lib/actions/libraryActions.ts");
  assert.match(actionsSrc, /"use server"/);
  assert.match(actionsSrc, /enforceLibraryMutationLimit/);
  assert.match(actionsSrc, /action:\s*"library_mutation"/);
  assert.match(actionsSrc, /supabase\.auth\.getUser\(\)/);
  assert.match(actionsSrc, /onConflict:\s*"user_id,anime_id"/);
  assert.match(actionsSrc, /fav:\$\{input\.mediaType\}:\$\{extId\}/);
  assert.match(actionsSrc, /revalidatePath\("\/anime\/\[slug\]",\s*"page"\)/);
});

test("4. Explicit removals: Episodes & Seasons, Similar & Recommended Anime, Where to Watch, Official Links, and Social Links are excluded from anime detail pages", () => {
  const viewSrc = readSource("components/anime-detail-view.tsx");
  const mediaDetailSrc = readSource("components/media-detail.tsx");

  // Removed sections from both redesign & correction must NOT exist in AnimeDetailView
  assert.doesNotMatch(viewSrc, /Where to watch/i);
  assert.doesNotMatch(viewSrc, /Official links/i);
  assert.doesNotMatch(viewSrc, /Social Links|>Social:</i);
  assert.doesNotMatch(viewSrc, /Season and Episode Guide|Episodes &amp; Seasons|Episodes & Seasons/i);
  assert.doesNotMatch(viewSrc, /Similar and Recommended Anime|Similar &amp; Recommended Anime|similarTitles/i);
  assert.doesNotMatch(viewSrc, /groupEpisodesBySeason/);

  // Popularity must never be misleadingly labeled as "ratings"
  assert.doesNotMatch(viewSrc, /popularityCompact[\s\S]{0,60}ratings/i);
  assert.match(viewSrc, /popularityCompact\} members/);

  // MediaDetail fallback links must be strictly gated to Manga only and must not pass similarTitles to AnimeDetailView
  assert.match(mediaDetailSrc, /\{isManga && streamingLinks\.length > 0 &&/);
  assert.match(mediaDetailSrc, /\{isManga && \(hasTrailer \|\| infoLinks\.length > 0\) &&/);
  assert.match(mediaDetailSrc, /\{isManga && socialLinks\.length > 0 &&/);
  assert.doesNotMatch(mediaDetailSrc, /similarTitles=/);
});

test("5. Accessibility, guest auth redirect, prop-sync persistence, franchise-only section, and client/server isolation in AnimeDetailView", () => {
  const viewSrc = readSource("components/anime-detail-view.tsx");

  // Accessibility attributes
  assert.match(viewSrc, /aria-label="Breadcrumb"/);
  assert.match(viewSrc, /aria-pressed=\{inWatchlist\}/);
  assert.match(viewSrc, /aria-pressed=\{isFavorite\}/);
  assert.match(viewSrc, /aria-expanded=\{introSynopsisExpanded\}/);
  assert.match(viewSrc, /aria-expanded=\{showAllCharacters\}/);
  assert.match(viewSrc, /role="progressbar"/);
  assert.match(viewSrc, /role="status"/);
  assert.match(viewSrc, /aria-live="polite"/);

  // Guest auth flow preserves return destination
  assert.match(
    viewSrc,
    /router\.push\(`\/login\?next=\$\{encodeURIComponent\(`\/anime\/\$\{item\.slug\}`\)\}`\)/
  );

  // Server state sync on refresh/return
  assert.match(viewSrc, /setLibraryStatus\(initialLibraryStatus\)/);
  assert.match(viewSrc, /setIsFavorite\(initialFavorite\)/);

  // Client bundle isolation: never imports server-only security or secret modules
  assert.doesNotMatch(viewSrc, /lib\/security\/rateLimit/);
  assert.doesNotMatch(viewSrc, /lib\/services\/animeSdkProxy/);
  assert.doesNotMatch(viewSrc, /SUPABASE_SERVICE_ROLE_KEY/);

  // Reuses existing AnimeCard for More From This Franchise (disappears cleanly when empty)
  assert.match(viewSrc, /import AnimeCard from "@\/components\/anime-card"/);
  assert.match(viewSrc, /\{franchiseTitles\.length > 0 && \(\s*<section[\s\S]*?aria-label="Same Franchise and Related Anime"/);
  assert.match(viewSrc, /More From This Franchise/);
});

test("6. Live Next.js production server renders redesigned Anime Detail page with franchise-only addition and zero removed sections", async () => {
  const { spawn } = await import("node:child_process");
  const port = 3499;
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

    const res = await fetch(
      `${baseUrl}/anime/shingeki-no-kyojin-anime-16498`
    );
    assert.equal(res.status, 200);
    const html = await res.text();

    // Core hero, controls, and semantic regions
    assert.ok(html.includes('aria-label="Anime introduction"'));
    assert.ok(html.includes("Watch Now"));
    assert.ok(html.includes("Add to Watchlist"));
    assert.ok(html.includes("Favorite"));
    assert.ok(html.includes('aria-label="Continue Watching"'));
    assert.ok(html.includes('aria-label="Detailed Information"'));

    // Real metadata present & honest labeling
    assert.ok(html.includes("Shingeki no Kyojin"));
    assert.ok(html.includes("TV Series") || html.includes("TV"));
    assert.ok(html.includes("Season &amp; Year"));
    assert.ok(html.includes("members"));

    // Only new additional-content section: More From This Franchise
    assert.ok(
      html.includes('aria-label="Same Franchise and Related Anime"') &&
        html.includes("More From This Franchise"),
      "Expected More From This Franchise section on Attack on Titan detail page"
    );

    // Removed sections must NOT appear anywhere in rendered HTML
    assert.ok(!html.includes('aria-label="Season and Episode Guide"'));
    assert.ok(!html.includes("Episodes &amp; Seasons"));
    assert.ok(!html.includes('aria-label="Similar and Recommended Anime"'));
    assert.ok(!html.includes("Similar &amp; Recommended Anime"));
    assert.ok(!html.includes("Where to watch"));
    assert.ok(!html.includes("Official links"));
    assert.ok(!html.includes(">Social:<"));
  } finally {
    serverProc.kill();
  }
});
