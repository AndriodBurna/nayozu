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
  buildMangaReadUrl,
  buildMangaResumeStorageKey,
  buildPageSpreads,
  buildReaderPrefsStorageKey,
  clampPageNumber,
  computeRenderablePageWindow,
  DEFAULT_MANGA_READER_PREFERENCES,
  getSpreadIndexForPage,
  isSafeMangaPageUrl,
  normalizeChapters,
  orderSpreadPagesForDisplay,
  parseSavedMangaResume,
  resolveDefaultReaderSettings,
  resolveDirectionalStep,
  sanitizeMangaReaderPreferences,
  shouldMarkChapterCompleted,
} = await import("../lib/manga/readerUtils.ts");

const ROOT = process.cwd();
const readSource = (rel) => fs.readFileSync(path.resolve(ROOT, rel), "utf8");

test("1. Smart defaults by origin (Manga JP vs Manhwa KR vs Manhua CN) and reader URL builder", () => {
  assert.deepEqual(resolveDefaultReaderSettings({ country: "JP" }), {
    readingMode: "single",
    readingDirection: "rtl",
  });
  assert.deepEqual(resolveDefaultReaderSettings({ country: "KR" }), {
    readingMode: "vertical",
    readingDirection: "ltr",
  });
  assert.deepEqual(resolveDefaultReaderSettings({ country: "CN" }), {
    readingMode: "vertical",
    readingDirection: "ltr",
  });
  assert.deepEqual(resolveDefaultReaderSettings({ country: null, format: null }), {
    readingMode: "vertical",
    readingDirection: "ltr",
  });

  assert.equal(
    buildMangaReadUrl({ mangaIdOrSlug: "berserk-manga-30002" }),
    "/read/manga/berserk-manga-30002"
  );
  assert.equal(
    buildMangaReadUrl({ mangaIdOrSlug: "berserk-manga-30002", chapterNumber: 12 }),
    "/read/manga/berserk-manga-30002?ch=12"
  );
  assert.equal(
    buildMangaReadUrl({
      mangaIdOrSlug: "berserk-manga-30002",
      chapterNumber: 12,
      page: 5,
    }),
    "/read/manga/berserk-manga-30002?ch=12&page=5"
  );
});

test("2. Chapter normalization sorts in ascending order, deduplicates, and rejects unsafe page URLs", () => {
  assert.equal(isSafeMangaPageUrl("https://cdn.example.com/p1.webp"), true);
  assert.equal(isSafeMangaPageUrl("javascript:alert(1)"), false);
  assert.equal(isSafeMangaPageUrl("data:text/html,<script>alert(1)</script>"), false);
  assert.equal(isSafeMangaPageUrl("data:image/svg+xml;utf8,<svg/>", false), false);
  assert.equal(isSafeMangaPageUrl("data:image/svg+xml;utf8,<svg/>", true), true);

  const normalized = normalizeChapters([
    {
      id: "ch-2",
      number: 2,
      title: "Chapter 2",
      pages: ["https://cdn.example.com/2-1.jpg", "javascript:alert(1)"],
      provider: "creator",
    },
    {
      id: "ch-1",
      number: 1,
      title: "Chapter 1",
      pages: ["https://cdn.example.com/1-1.jpg", "https://cdn.example.com/1-2.jpg"],
      provider: "creator",
    },
    // Duplicate ch-1
    {
      id: "ch-1",
      number: 1,
      title: "Chapter 1 Duplicate",
      pages: ["https://cdn.example.com/1-1.jpg"],
      provider: "creator",
    },
    // Chapter with only unsafe pages -> must be excluded
    {
      id: "ch-bad",
      number: 3,
      title: "Bad Chapter",
      pages: ["javascript:void(0)"],
      provider: "creator",
    },
  ]);

  assert.equal(normalized.length, 2);
  assert.equal(normalized[0].number, 1);
  assert.equal(normalized[1].number, 2);
  assert.deepEqual(normalized[1].pages, ["https://cdn.example.com/2-1.jpg"]);
});

test("3. Single-page and double-page spread pairing, RTL/LTR display order, and directional navigation", () => {
  const singleSpreads = buildPageSpreads(5, "single");
  assert.equal(singleSpreads.length, 5);
  assert.deepEqual(
    singleSpreads.map((s) => s.pages),
    [[1], [2], [3], [4], [5]]
  );

  // Double-page spreads keep cover page 1 solo, then pair [2,3], [4,5], [6]
  const doubleSpreads = buildPageSpreads(6, "double");
  assert.deepEqual(
    doubleSpreads.map((s) => s.pages),
    [[1], [2, 3], [4, 5], [6]]
  );
  assert.equal(getSpreadIndexForPage(doubleSpreads, 3), 1);
  assert.equal(getSpreadIndexForPage(doubleSpreads, 6), 3);

  // LTR vs RTL visual ordering inside a 2-page spread
  assert.deepEqual(orderSpreadPagesForDisplay([2, 3], "ltr"), [2, 3]);
  assert.deepEqual(orderSpreadPagesForDisplay([2, 3], "rtl"), [3, 2]);
  assert.deepEqual(orderSpreadPagesForDisplay([1], "rtl"), [1]);

  // Directional keyboard/tap navigation honors RTL vs LTR
  assert.equal(resolveDirectionalStep("right", "ltr"), "next");
  assert.equal(resolveDirectionalStep("left", "ltr"), "prev");
  assert.equal(resolveDirectionalStep("left", "rtl"), "next");
  assert.equal(resolveDirectionalStep("right", "rtl"), "prev");
});

test("4. Progressive page windowing avoids mounting hundreds of vertical pages simultaneously", () => {
  const initialWindow = computeRenderablePageWindow({
    totalPages: 120,
    anchorPage: 1,
    highestMountedPage: 1,
  });
  assert.equal(initialWindow.startPage, 1);
  assert.equal(initialWindow.endPage, 7);

  const scrolledWindow = computeRenderablePageWindow({
    totalPages: 120,
    anchorPage: 15,
    highestMountedPage: 7,
  });
  assert.equal(scrolledWindow.endPage, 21);
  assert.ok(scrolledWindow.endPage < 120);
});

test("5. Reading progress, completion threshold (never auto-completes on open), and guest vs auth isolation", () => {
  // Opening page 1 of a 10-page chapter must NEVER mark it complete
  assert.equal(
    shouldMarkChapterCompleted({
      readingMode: "single",
      currentPage: 1,
      totalPages: 10,
      hasInteracted: true,
    }),
    false
  );
  assert.equal(
    shouldMarkChapterCompleted({
      readingMode: "vertical",
      currentPage: 1,
      totalPages: 10,
      scrollRatio: 0.1,
      hasInteracted: true,
    }),
    false
  );

  // Reaching >= 85% marks chapter complete
  assert.equal(
    shouldMarkChapterCompleted({
      readingMode: "single",
      currentPage: 9,
      totalPages: 10,
      hasInteracted: true,
    }),
    true
  );
  assert.equal(
    shouldMarkChapterCompleted({
      readingMode: "vertical",
      currentPage: 8,
      totalPages: 10,
      scrollRatio: 0.86,
      hasInteracted: true,
    }),
    true
  );

  // Single-page chapter requires explicit interaction/scroll (not immediate on open)
  assert.equal(
    shouldMarkChapterCompleted({
      readingMode: "single",
      currentPage: 1,
      totalPages: 1,
      scrollRatio: 0,
      hasInteracted: false,
    }),
    false
  );

  // Guest vs authenticated resume keys are strictly isolated
  const guestKey = buildMangaResumeStorageKey(null, "30002");
  const authKey = buildMangaResumeStorageKey("user-uuid-123", "30002");
  assert.notEqual(guestKey, authKey);
  assert.match(guestKey, /:guest:/);
  assert.match(authKey, /:user-uuid-123:/);
  assert.notEqual(
    buildReaderPrefsStorageKey(null),
    buildReaderPrefsStorageKey("user-uuid-123")
  );

  // Resume state parsing rejects mismatched mangaId or corrupted payloads
  const validJson = JSON.stringify({
    mangaId: "30002",
    chapterId: "ch-5",
    chapterNumber: 5,
    pageIndex: 12,
    scrollRatio: 0.65,
    updatedAt: "2026-11-30T12:00:00Z",
  });
  const parsed = parseSavedMangaResume(validJson, "30002");
  assert.equal(parsed?.chapterNumber, 5);
  assert.equal(parsed?.pageIndex, 12);
  assert.equal(parseSavedMangaResume(validJson, "99999"), null);
  assert.equal(parseSavedMangaResume("{bad-json", "30002"), null);
  assert.equal(clampPageNumber(50, 12), 12);
  assert.equal(clampPageNumber(-3, 12), 1);
});

test("6. Reader preference sanitization, settings persistence, shell immersive mode, and security isolation", () => {
  const sanitized = sanitizeMangaReaderPreferences({
    readingMode: "double",
    readingDirection: "rtl",
    imageScale: "fit-height",
    backgroundTheme: "amoled",
    pageSpacing: "none",
    showControlsOnOpen: false,
  });
  assert.equal(sanitized.readingMode, "double");
  assert.equal(sanitized.readingDirection, "rtl");
  assert.equal(sanitized.backgroundTheme, "amoled");
  assert.equal(sanitized.showControlsOnOpen, false);

  // Invalid values fall back safely
  const fallback = sanitizeMangaReaderPreferences({
    readingMode: "hacked",
    backgroundTheme: "<script>",
  });
  assert.equal(fallback.readingMode, DEFAULT_MANGA_READER_PREFERENCES.readingMode);
  assert.equal(
    fallback.backgroundTheme,
    DEFAULT_MANGA_READER_PREFERENCES.backgroundTheme
  );

  // Settings action persists reader preferences using existing rate-limited action
  const settingsSrc = readSource("app/settings/actions.ts");
  assert.match(settingsSrc, /reader\?:\s*MangaReaderPreferences/);
  assert.match(settingsSrc, /sanitizeMangaReaderPreferences\(obj\.reader\)/);

  // Shell context supports immersiveMode on /read/ routes
  const shellSrc = readSource("components/shell-context.tsx");
  assert.match(shellSrc, /pathname\.startsWith\("\/read\/"\)/);

  // MangaReader security & UX contracts
  const readerSrc = readSource("components/manga-reader.tsx");
  // Must NOT perform direct client DB writes to user_anime_library
  assert.doesNotMatch(readerSrc, /\.from\(["']user_anime_library["']\)/);
  assert.match(readerSrc, /upsertLibraryEntryAction/);
  assert.match(readerSrc, /updateUserPreferencesAction/);
  // Broken image retry & honest unavailable state
  assert.match(readerSrc, /Retry Page/);
  assert.match(readerSrc, /No In-Site Chapter Source Linked/);
  assert.match(readerSrc, /overflow-x-hidden/);
  // Client bundle isolation
  assert.doesNotMatch(readerSrc, /lib\/security\/rateLimit|SUPABASE_SERVICE_ROLE_KEY/);
});

test("7. Live Next.js production server renders /read/manga/[mangaId] honestly and returns 404 for unknown manga", async () => {
  const { spawn } = await import("node:child_process");
  const port = 3503;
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

    // Real manga ID (Berserk = 30002 on AniList) resolves cleanly via getMediaItem
    const res = await fetch(`${baseUrl}/read/manga/30002`);
    assert.equal(res.status, 200);
    const html = await res.text();

    assert.ok(html.includes("Berserk"), "Expected real manga title Berserk");
    assert.ok(
      html.includes("No In-Site Chapter Source Linked") ||
        html.includes("Chapter pages"),
      "Expected honest reader UI state on /read/manga/[mangaId]"
    );
    assert.ok(html.includes("Return to Manga Details") || html.includes("Back to"));

    // Non-existent slug must return 404
    const notFoundRes = await fetch(
      `${baseUrl}/read/manga/nonexistent-manga-slug-xyz`
    );
    assert.equal(notFoundRes.status, 404);
  } finally {
    serverProc.kill();
  }
});
