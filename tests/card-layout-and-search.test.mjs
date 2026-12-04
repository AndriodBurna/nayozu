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
  detectImageMagicType,
  detectVideoMagicType,
  getConfiguredAiProvider,
  groundAiResultsToCatalog,
  MAX_IMAGE_UPLOAD_BYTES,
  MAX_VIDEO_UPLOAD_BYTES,
  sanitizeAiSearchCriteria,
  sanitizeSearchQuery,
  validateUploadedImage,
  validateUploadedVideo,
} = await import("../lib/search/discovery.ts");

function readSource(relPath) {
  return fs.readFileSync(path.resolve(process.cwd(), relPath), "utf8");
}

// ============================================================================
// 1. GLOBAL CARD SYSTEM & CSS CONTRACTS
// ============================================================================

test("1. Shared poster card CSS enforces uniform widths, 2:3 aspect ratio, and zero flex collapse", () => {
  const globalsCss = readSource("app/globals.css");
  assert.match(globalsCss, /\.media-grid\s*\{/);
  assert.match(globalsCss, /grid-template-columns:\s*repeat\(2,\s*minmax\(0,\s*1fr\)\)/);
  assert.match(globalsCss, /\.media-carousel-track\s*\{/);
  assert.match(globalsCss, /\.media-carousel-item\s*\{[\s\S]*min-width:\s*156px;[\s\S]*max-width:\s*156px;/);
  assert.match(globalsCss, /\.media-poster-card[\s\S]*width:\s*100%;[\s\S]*height:\s*100%;[\s\S]*min-width:\s*0;/);
  assert.match(globalsCss, /\.media-poster-frame[\s\S]*aspect-ratio:\s*2\s*\/\s*3;/);
  assert.match(globalsCss, /object-fit:\s*cover;/);

  const cardSrc = readSource("components/anime-card.tsx");
  assert.match(cardSrc, /media-poster-card/);
  assert.match(cardSrc, /w-full h-full min-w-0/);
  assert.match(cardSrc, /aspect-\[2\/3\]/);
  assert.match(cardSrc, /object-cover/);
  assert.match(cardSrc, /truncate/);

  const carouselSrc = readSource("components/anime-carousel.tsx");
  assert.match(carouselSrc, /media-carousel-track/);
  assert.match(carouselSrc, /media-carousel-item/);
  assert.match(carouselSrc, /min-w-0/);

  // Previously broken Tailwind classes fixed
  const libSrc = readSource("components/library-collection-client.tsx");
  assert.ok(!libSrc.includes("w-22"), "Invalid Tailwind class w-22 must be replaced with valid width");
  const reviewSrc = readSource("components/review-card.tsx");
  assert.ok(!reviewSrc.includes("bg-[#101827/80]"), "Invalid Tailwind opacity syntax must be fixed");
});

// ============================================================================
// 2. SEARCH SANITIZATION, MEDIA MAGIC-BYTE VALIDATION & AI GROUNDING
// ============================================================================

test("2. Text search sanitization neutralizes PostgREST filter wildcards and control chars", () => {
  assert.equal(sanitizeSearchQuery("  Attack on Titan  "), "Attack on Titan");
  assert.equal(sanitizeSearchQuery("test%,()*_\\inject\n\r"), "test inject");
  assert.equal(sanitizeSearchQuery(""), "");
  assert.equal(sanitizeSearchQuery(null), "");
  assert.equal(sanitizeSearchQuery("a".repeat(200)).length, 120);
});

test("3. Image upload validation enforces JPEG/PNG/WebP magic bytes and 5 MB limit", () => {
  const validJpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0]);
  const validPng = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
  const validWebp = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50]);
  const spoofedHtml = new TextEncoder().encode("<html><script>alert(1)</script></html>");

  assert.equal(detectImageMagicType(validJpeg), "image/jpeg");
  assert.equal(detectImageMagicType(validPng), "image/png");
  assert.equal(detectImageMagicType(validWebp), "image/webp");
  assert.equal(detectImageMagicType(spoofedHtml), null);

  assert.equal(validateUploadedImage({ bytes: validPng, size: 1024, declaredMime: "image/png" }).valid, true);
  assert.equal(validateUploadedImage({ bytes: spoofedHtml, size: 100, declaredMime: "image/jpeg" }).valid, false);
  assert.equal(
    validateUploadedImage({ bytes: validJpeg, size: MAX_IMAGE_UPLOAD_BYTES + 1, declaredMime: "image/jpeg" }).valid,
    false
  );
  assert.equal(validateUploadedImage({ bytes: validJpeg, size: 1024, declaredMime: "image/svg+xml" }).valid, false);
});

test("4. Video upload validation enforces MP4/WebM magic bytes and 25 MB limit", () => {
  const validMp4 = new Uint8Array([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d]);
  const validWebm = new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81, 0x01, 0x42, 0xf7, 0x81]);
  const fakeMp4 = new TextEncoder().encode("#!/bin/sh\nrm -rf /\n");

  assert.equal(detectVideoMagicType(validMp4), "video/mp4");
  assert.equal(detectVideoMagicType(validWebm), "video/webm");
  assert.equal(detectVideoMagicType(fakeMp4), null);

  assert.equal(validateUploadedVideo({ bytes: validMp4, size: 2048, declaredMime: "video/mp4" }).valid, true);
  assert.equal(validateUploadedVideo({ bytes: validWebm, size: 2048, declaredMime: "video/webm" }).valid, true);
  assert.equal(validateUploadedVideo({ bytes: fakeMp4, size: 64, declaredMime: "video/mp4" }).valid, false);
  assert.equal(
    validateUploadedVideo({ bytes: validMp4, size: MAX_VIDEO_UPLOAD_BYTES + 1, declaredMime: "video/mp4" }).valid,
    false
  );
});

test("5. AI discovery grounds strictly to real catalog records and never exposes API keys", () => {
  assert.equal(getConfiguredAiProvider({}), null);
  assert.equal(getConfiguredAiProvider({ GEMINI_API_KEY: "test-key" }), "gemini");
  assert.equal(getConfiguredAiProvider({ OPENAI_API_KEY: "test-key" }), "openai");

  const criteria = sanitizeAiSearchCriteria({
    mediaType: "movies",
    genres: ["Drama", "Drama", "Romance"],
    keywords: ["emotional", "time travel"],
    candidateTitles: ["Kimi no Na wa.", "Fake Hallucinated Film"],
    maxEpisodes: 12,
    minScore: 80,
    summary: "Emotional animated films",
    confidence: "high",
  });
  assert.equal(criteria.mediaType, "movies");
  assert.deepEqual(criteria.genres, ["Drama", "Romance"]);

  // Grounding keeps ONLY real DB rows and drops any AI hallucinations
  const realCatalog = [
    { id: "uuid-1", external_id: 21519, title: "Kimi no Na wa.", titleEnglish: "Your Name." },
  ];
  const grounded = groundAiResultsToCatalog(
    realCatalog,
    [
      { title: "Your Name.", reason: "Matches emotional time-crossed romance criteria." },
      { title: "Fake Hallucinated Film", reason: "Does not exist in DB." },
    ],
    "Matched catalog record."
  );
  assert.equal(grounded.length, 1);
  assert.equal(grounded[0].item.external_id, 21519);
  assert.match(grounded[0].aiReason, /emotional time-crossed/i);

  // Client search code reuses AnimeGrid and never references server AI keys
  const searchClientSrc = readSource("app/search/search-client.tsx");
  assert.match(searchClientSrc, /import AnimeGrid from "@\/components\/anime-grid"/);
  assert.ok(!searchClientSrc.includes("GEMINI_API_KEY") && !searchClientSrc.includes("OPENAI_API_KEY"));
});

test("6. Global SearchBar renders synchronous SSR form and isolates useSearchParams inside zero-DOM Suspense", () => {
  const src = readSource("components/search-bar.tsx");
  assert.ok(!src.includes("suppressHydrationWarning"), "SearchBar must not use suppressHydrationWarning");
  assert.match(src, /<Suspense\s+fallback=\{null\}>/, "useSearchParams sync must be isolated inside <Suspense fallback={null}>");
  assert.match(src, /function SearchBarQuerySync/, "useSearchParams must be isolated in SearchBarQuerySync");
  // Ensure default export returns <form directly (never wrapped in <Suspense> with a <div> fallback)
  const defaultExportIdx = src.indexOf("export default function SearchBar");
  assert.ok(defaultExportIdx > 0);
  const defaultBody = src.slice(defaultExportIdx);
  assert.match(defaultBody, /return\s*\(\s*<form\b/, "SearchBar must return <form> synchronously on server and client");
  assert.ok(!defaultBody.includes("useSearchParams("), "SearchBar root component must not call useSearchParams directly");

  // Search must NOT appear in permanent sidebar navigation (NAV_MAIN)
  const navSrc = readSource("lib/nav.ts");
  assert.ok(!navSrc.includes('href: "/search"'), "Search must not be included in sidebar NAV_MAIN");
});
