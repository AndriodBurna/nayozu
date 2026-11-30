import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";

const ROOT = process.cwd();

function readText(relPath) {
  return fs.readFileSync(path.resolve(ROOT, relPath), "utf8");
}

function collectSourceFiles(dirs) {
  const results = [];
  function walk(absDir) {
    if (!fs.existsSync(absDir)) return;
    for (const entry of fs.readdirSync(absDir, { withFileTypes: true })) {
      const fullPath = path.join(absDir, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath);
      } else if (/\.(ts|tsx|js|jsx|mjs)$/.test(entry.name)) {
        results.push(fullPath);
      }
    }
  }
  for (const d of dirs) {
    walk(path.resolve(ROOT, d));
  }
  return results;
}

test("1. [V-FIN-01] anime-sdk-server SafeHttpClient enforces DNS-pinned safe redirects and production CORS drops localhost", () => {
  const sdkServerPath = path.resolve(ROOT, "scripts/anime-sdk-server.mjs");
  // Verify valid ES module syntax
  execFileSync(process.execPath, ["--check", sdkServerPath], { stdio: "pipe" });

  const src = readText("scripts/anime-sdk-server.mjs");

  // Production CORS must not unconditionally allowlist localhost/127.0.0.1
  const corsBlockMatch = src.match(/function buildCorsHeaders[\s\S]*?\n\}/);
  assert.ok(corsBlockMatch, "buildCorsHeaders should exist");
  assert.match(
    corsBlockMatch[0],
    /IS_PROD\s*\?\s*\[\]\s*:\s*\[/,
    "buildCorsHeaders must omit localhost origins when IS_PROD is true"
  );

  // SafeHttpClient must disable curlFetch and never call globalThis.fetch without DNS + redirect defense
  const safeClientMatch = src.match(/class SafeHttpClient extends HttpClient[\s\S]*?\n\}/);
  assert.ok(safeClientMatch, "SafeHttpClient class should exist");
  const safeClientSrc = safeClientMatch[0];
  assert.match(safeClientSrc, /fetchWithSafeRedirects\(/, "SafeHttpClient GET/HEAD must use fetchWithSafeRedirects");
  assert.match(safeClientSrc, /assertSafeResolvedHost\(/, "SafeHttpClient non-GET/body requests must validate DNS");
  assert.match(safeClientSrc, /redirect:\s*["']error["']/, "SafeHttpClient non-GET/body requests must set redirect: 'error'");
  assert.match(safeClientSrc, /Shell curlFetch fallback is disabled/, "SafeHttpClient must block curlFetch");
});

test("2. [V-FIN-02] /community page enforces bidirectional blocking via get_bidirectional_blocked_user_ids RPC", () => {
  const src = readText("app/community/page.tsx");
  assert.match(
    src,
    /supabase\.rpc\(["']get_bidirectional_blocked_user_ids["']\)/,
    "app/community/page.tsx must call get_bidirectional_blocked_user_ids RPC"
  );
  assert.match(
    src,
    /excluded_user_id/,
    "app/community/page.tsx must extract excluded_user_id rows from get_bidirectional_blocked_user_ids"
  );
});

test("3. [V-FIN-03] /u/[username] suppresses target reviews, ratings, and discussions when blocked either way", () => {
  const pageSrc = readText("app/u/[username]/page.tsx");
  const clientSrc = readText("app/u/[username]/public-profile-client.tsx");

  const guardIdx = pageSrc.indexOf("if (!initialBlockedEitherWay)");
  const reviewsQueryIdx = pageSrc.indexOf('.from("anime_reviews")');
  const ratingsQueryIdx = pageSrc.indexOf('.from("anime_ratings")');
  const discussionsQueryIdx = pageSrc.indexOf('.from("discussions")');

  assert.ok(guardIdx > 0, "app/u/[username]/page.tsx must guard contribution queries with if (!initialBlockedEitherWay)");
  assert.ok(
    reviewsQueryIdx > guardIdx && ratingsQueryIdx > guardIdx && discussionsQueryIdx > guardIdx,
    "reviews, ratings, and discussions queries must be inside the !initialBlockedEitherWay guard"
  );

  // Client component also defensively hides contributions when user blocks on-page
  assert.match(
    clientSrc,
    /const reviews = isBlockedActive\s*\?\s*\[\]/,
    "PublicProfileClient must hide reviews when isBlockedActive is true"
  );
  assert.match(
    clientSrc,
    /const discussions = isBlockedActive\s*\?\s*\[\]/,
    "PublicProfileClient must hide discussions when isBlockedActive is true"
  );
});

test("4. [V-FIN-04] Active app and shell user_roles lookups handle multi-row roles without .maybeSingle()/.single()", () => {
  const activeRoleQueryFiles = [
    "app/layout.tsx",
    "app/moderation/page.tsx",
    "app/profile/page.tsx",
    "app/settings/page.tsx",
    "app/test-stream/page.tsx",
    "components/shell-context.tsx",
    "lib/actions/communityActions.ts",
  ];

  for (const relPath of activeRoleQueryFiles) {
    const src = readText(relPath);
    const roleMatches = [...src.matchAll(/\.from\(["']user_roles["']\)[\s\S]{0,220}/g)];
    assert.ok(roleMatches.length > 0, `${relPath} should query user_roles`);
    for (const match of roleMatches) {
      assert.equal(
        /\.(maybeSingle|single)\s*\(/.test(match[0]),
        false,
        `${relPath} must not use .maybeSingle() or .single() on user_roles (breaks multi-role admin+moderator users)`
      );
    }
  }
});

test("5. [V-FIN-05] Client/server secret boundary & dangerous sink audit across app/, components/, lib/", () => {
  const files = collectSourceFiles(["app", "components", "lib"]);
  assert.ok(files.length > 50, "Expected to scan active TypeScript/JavaScript source files");

  const allowedServiceRoleFiles = new Set([path.normalize("lib/security/rateLimit.ts")]);
  const dangerousSinkPatterns = [
    { name: "dangerouslySetInnerHTML", re: /\bdangerouslySetInnerHTML\b/ },
    { name: "innerHTML", re: /\.innerHTML\s*=/ },
    { name: "eval()", re: /\beval\s*\(/ },
    { name: "new Function()", re: /\bnew\s+Function\s*\(/ },
    { name: "child_process", re: /from\s+["'](?:node:)?child_process["']|require\(["'](?:node:)?child_process["']\)/ },
    { name: "node:vm", re: /from\s+["'](?:node:)?vm["']|require\(["'](?:node:)?vm["']\)/ },
  ];

  const clientForbiddenPatterns = [
    /SUPABASE_SERVICE_ROLE_KEY/,
    /ANIMESDK_SIGN_SECRET/,
    /RATE_LIMIT_HASH_SECRET/,
    /ANIMESDK_INTERNAL_TOKEN/,
    /from\s+["']@\/lib\/security\/rateLimit["']/,
    /from\s+["']@\/lib\/services\/animeSdkProxy["']/,
  ];

  for (const absPath of files) {
    const relPath = path.normalize(path.relative(ROOT, absPath));
    const src = fs.readFileSync(absPath, "utf8");

    for (const sink of dangerousSinkPatterns) {
      assert.equal(
        sink.re.test(src),
        false,
        `Dangerous sink ${sink.name} found in ${relPath}`
      );
    }

    assert.equal(
      /NEXT_PUBLIC_[A-Z0-9_]*(SERVICE_ROLE|SIGN_SECRET|HASH_SECRET|INTERNAL_TOKEN)/i.test(src),
      false,
      `Secret-bearing NEXT_PUBLIC_ variable found in ${relPath}`
    );

    if (/SUPABASE_SERVICE_ROLE_KEY/.test(src) && !allowedServiceRoleFiles.has(relPath)) {
      assert.fail(`SUPABASE_SERVICE_ROLE_KEY referenced outside allowlisted server module: ${relPath}`);
    }

    const isClient = /^\s*["']use client["']\s*;?/m.test(src);
    if (isClient) {
      for (const pat of clientForbiddenPatterns) {
        assert.equal(
          pat.test(src),
          false,
          `Client module ${relPath} must not reference server-only secrets/modules (${pat})`
        );
      }
    }
  }
});

test("6. Migration chain ordering & SECURITY DEFINER search_path hygiene for stabilization migrations", () => {
  const migDir = path.resolve(ROOT, "supabase/migrations");
  const files = fs
    .readdirSync(migDir)
    .filter((f) => f.endsWith(".sql"))
    .sort();

  assert.ok(files.length >= 25, `Expected at least 25 SQL migrations, found ${files.length}`);

  // Verify chronological prefix monotonicity
  let prevPrefix = "";
  for (const file of files) {
    const m = file.match(/^(\d{14})_/);
    assert.ok(m, `Migration ${file} must start with 14-digit timestamp prefix`);
    assert.ok(m[1] > prevPrefix, `Migration timestamps must be strictly increasing (${prevPrefix} -> ${m[1]})`);
    prevPrefix = m[1];
  }

  // Every SECURITY DEFINER function in Phase 4 / stabilization migrations must set search_path
  const stabilizationMigrations = files.filter((f) => f.startsWith("20261130"));
  assert.ok(stabilizationMigrations.length >= 3, "Expected at least 3 stabilization migrations (20261130*)");

  for (const file of stabilizationMigrations) {
    const sql = fs.readFileSync(path.join(migDir, file), "utf8");
    const fnBlocks = sql.split(/create\s+or\s+replace\s+function/i).slice(1);
    for (const block of fnBlocks) {
      const header = block.split(/\bas\s+\$\$/i)[0] || "";
      if (/security\s+definer/i.test(header)) {
        assert.match(
          header,
          /set\s+search_path\s*=/i,
          `SECURITY DEFINER function in ${file} must explicitly pin search_path`
        );
      }
    }
  }
});

test("7. [V-FIN-06] /auth/callback routes auth errors to /auth/error without being swallowed by sanitizeRedirectPath", () => {
  const src = readText("app/auth/callback/route.ts");
  assert.match(
    src,
    /function buildErrorRedirect\(/,
    "app/auth/callback/route.ts must use a dedicated trusted buildErrorRedirect for /auth/error"
  );
  assert.match(
    src,
    /new URL\(["']\/auth\/error["'],\s*request\.nextUrl\.origin\)/,
    "buildErrorRedirect must construct a same-origin /auth/error URL directly"
  );
  assert.match(
    src,
    /const safePath = sanitizeRedirectPath\(targetPath,\s*["']\/["']\)/,
    "buildRedirect must continue sanitizing all user-supplied post-auth redirect destinations"
  );
});
