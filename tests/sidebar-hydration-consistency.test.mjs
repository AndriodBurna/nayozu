import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const ROOT = process.cwd();
const readSource = (rel) => fs.readFileSync(path.resolve(ROOT, rel), "utf8");

test("1. Canonical navigation config defines frozen Release Calendar entry with unique hrefs", () => {
  const navSrc = readSource("lib/nav.ts");

  // Single canonical label for /calendar must be "Release Calendar"
  assert.match(
    navSrc,
    /\{\s*label:\s*"Release Calendar",\s*href:\s*"\/calendar",\s*icon:\s*Calendar,\s*ready:\s*true\s*\}/,
    "lib/nav.ts must define /calendar with label 'Release Calendar'"
  );
  assert.doesNotMatch(
    navSrc,
    /label:\s*"Calendar",\s*href:\s*"\/calendar"/,
    "Stale 'Calendar' label must not exist in lib/nav.ts"
  );
  assert.match(navSrc, /Object\.freeze\(\[/, "NAV_MAIN must be frozen to prevent runtime mutation");
});

test("2. Sidebar renders NAV_MAIN deterministically without suppressHydrationWarning or mount deferral", () => {
  const sidebarSrc = readSource("components/sidebar.tsx");

  assert.doesNotMatch(
    sidebarSrc,
    /suppressHydrationWarning/,
    "Sidebar must not suppress hydration warnings"
  );
  assert.doesNotMatch(
    sidebarSrc,
    /typeof window/,
    "Sidebar must not branch on typeof window during render"
  );
  assert.match(
    sidebarSrc,
    /const pathname = usePathname\(\) \?\? "";/,
    "Sidebar must normalize usePathname() deterministically"
  );
  assert.match(
    sidebarSrc,
    /NAV_MAIN\.map\(\(item\) =>[\s\S]*?key=\{item\.href\}[\s\S]*?href=\{item\.href\}[\s\S]*?<span>\{item\.label\}<\/span>/,
    "Sidebar main nav links must use stable key={item.href} and deterministic <span>{item.label}</span>"
  );
});

test("3. Live Next.js SSR renders identical 'Release Calendar' label and active state across routes", async () => {
  const { spawn } = await import("node:child_process");
  const port = 3505;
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

    for (const route of ["/", "/anime", "/calendar"]) {
      const res = await fetch(`${baseUrl}${route}`);
      assert.equal(res.status, 200, `Expected 200 on ${route}`);
      const html = await res.text();

      const calendarLinks = [
        ...html.matchAll(/<a[^>]*href="\/calendar"[^>]*>[\s\S]*?<\/a>/g),
      ].map((m) => m[0]);

      assert.ok(
        calendarLinks.length >= 2,
        `Expected desktop and mobile sidebar /calendar links on ${route}, found ${calendarLinks.length}`
      );

      for (const linkHtml of calendarLinks) {
        const textOnly = linkHtml.replace(/<[^>]+>/g, "").trim();
        assert.equal(
          textOnly,
          "Release Calendar",
          `SSR /calendar link on ${route} must render 'Release Calendar', got '${textOnly}'`
        );
        if (route === "/calendar") {
          assert.ok(
            linkHtml.includes('aria-current="page"'),
            `Active /calendar link on /calendar must have aria-current="page"`
          );
        } else {
          assert.ok(
            !linkHtml.includes('aria-current="page"'),
            `/calendar link on ${route} must not be marked active`
          );
        }
      }
    }
  } finally {
    serverProc.kill();
  }
});
