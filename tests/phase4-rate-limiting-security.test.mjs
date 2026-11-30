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
  getClientIdentifier,
  hashRateLimitSubject,
  normalizeValidatedIp,
  resolveTrustedProxyProvider,
} = await import("../lib/security/clientIdentity.ts");

const {
  checkSlidingWindowRateLimit,
  enforceIpRateLimit,
  enforceServerRateLimit,
  enforceUserRateLimit,
  formatRateLimitError,
  getMemoryRateLimitStoreSize,
  MAX_MEMORY_RATE_LIMIT_KEYS,
  peekFailedAttemptRateLimit,
  recordFailedAttemptRateLimit,
  resetRateLimitStoreForTests,
  SERVER_RATE_LIMIT_POLICIES,
  USER_RATE_LIMIT_POLICIES,
} = await import("../lib/security/rateLimit.ts");

test("1. Client IP extraction blocks cross-provider header spoofing, honors TRUSTED_PROXY_PROVIDER & TRUST_PROXY_HOPS, and normalizes IPv4-mapped IPv6", () => {
  // Vercel deployment ignores forged CF-Connecting-IP and uses x-vercel-forwarded-for
  const spoofedCfOnVercel = new Headers({
    "cf-connecting-ip": "1.1.1.1",
    "x-vercel-forwarded-for": "198.51.100.25",
    "x-forwarded-for": "9.9.9.9, 198.51.100.25",
  });
  assert.equal(resolveTrustedProxyProvider({ VERCEL: "1" }), "vercel");
  assert.equal(getClientIdentifier(spoofedCfOnVercel, { VERCEL: "1" }), "198.51.100.25");
  assert.equal(
    getClientIdentifier(spoofedCfOnVercel, { TRUSTED_PROXY_PROVIDER: "vercel" }),
    "198.51.100.25"
  );

  // Cloudflare deployment ignores forged x-vercel-forwarded-for and x-forwarded-for
  const spoofedVercelOnCf = new Headers({
    "x-vercel-forwarded-for": "2.2.2.2",
    "x-forwarded-for": "3.3.3.3",
    "cf-connecting-ip": "203.0.113.44",
  });
  assert.equal(
    getClientIdentifier(spoofedVercelOnCf, { TRUSTED_PROXY_PROVIDER: "cloudflare" }),
    "203.0.113.44"
  );

  // Fly.io deployment ignores forged CF/Vercel/XFF headers
  const spoofedOnFly = new Headers({
    "cf-connecting-ip": "4.4.4.4",
    "x-vercel-forwarded-for": "5.5.5.5",
    "fly-client-ip": "198.51.100.99",
  });
  assert.equal(
    getClientIdentifier(spoofedOnFly, { FLY_APP_NAME: "nayozu-web" }),
    "198.51.100.99"
  );

  // Direct non-proxied server (TRUST_PROXY_HOPS=0 or TRUSTED_PROXY_PROVIDER=none) rejects ALL spoofed headers
  assert.equal(
    getClientIdentifier(spoofedCfOnVercel, { TRUST_PROXY_HOPS: "0" }),
    "local"
  );
  assert.equal(
    getClientIdentifier(spoofedCfOnVercel, { TRUSTED_PROXY_PROVIDER: "none" }),
    "local"
  );

  // Nginx / XFF multi-hop ignores client-supplied leftmost IPs
  const xffHeaders = new Headers({
    "cf-connecting-ip": "6.6.6.6",
    "x-forwarded-for": "1.2.3.4, 203.0.113.80, 10.0.0.2",
  });
  assert.equal(
    getClientIdentifier(xffHeaders, {
      TRUSTED_PROXY_PROVIDER: "xff",
      TRUST_PROXY_HOPS: "2",
    }),
    "203.0.113.80"
  );

  // IPv4-mapped IPv6 normalizes to canonical IPv4 so attacker cannot double quota
  assert.equal(normalizeValidatedIp("::ffff:203.0.113.50"), "203.0.113.50");
  const v4 = hashRateLimitSubject("ip", "203.0.113.50", { RATE_LIMIT_HASH_SECRET: "test-secret" });
  const v6Mapped = hashRateLimitSubject(
    "ip",
    normalizeValidatedIp("::ffff:203.0.113.50"),
    { RATE_LIMIT_HASH_SECRET: "test-secret" }
  );
  assert.equal(v4, v6Mapped);
  // Hashed subject never leaks raw IP or email
  assert.ok(!v4.includes("203.0.113.50"));
  const emailHash = hashRateLimitSubject("email", "User@Example.COM", {
    RATE_LIMIT_HASH_SECRET: "test-secret",
  });
  assert.ok(!emailHash.includes("example.com"));
  assert.equal(
    emailHash,
    hashRateLimitSubject("email", "user@example.com", {
      RATE_LIMIT_HASH_SECRET: "test-secret",
    })
  );
});

test("2. Sliding-window limiter enforces allow/block thresholds, cooldown resets, namespace isolation, and bounded memory eviction", () => {
  resetRateLimitStoreForTests();
  const t0 = 1_700_000_000_000;

  // Within limit (3/60s)
  const r1 = checkSlidingWindowRateLimit("nsA:user1", 3, 60_000, t0);
  const r2 = checkSlidingWindowRateLimit("nsA:user1", 3, 60_000, t0 + 1000);
  const r3 = checkSlidingWindowRateLimit("nsA:user1", 3, 60_000, t0 + 2000);
  assert.equal(r1.allowed, true);
  assert.equal(r1.remaining, 2);
  assert.equal(r2.allowed, true);
  assert.equal(r2.remaining, 1);
  assert.equal(r3.allowed, true);
  assert.equal(r3.remaining, 0);

  // Exceeding limit is blocked with positive retryAfterSeconds
  const r4 = checkSlidingWindowRateLimit("nsA:user1", 3, 60_000, t0 + 3000);
  assert.equal(r4.allowed, false);
  assert.equal(r4.remaining, 0);
  assert.equal(r4.retryAfterSeconds, 57);

  // Different namespace & different identifier are isolated (no collision)
  const otherNs = checkSlidingWindowRateLimit("nsB:user1", 3, 60_000, t0 + 3000);
  const otherUser = checkSlidingWindowRateLimit("nsA:user2", 3, 60_000, t0 + 3000);
  assert.equal(otherNs.allowed, true);
  assert.equal(otherUser.allowed, true);

  // Partial sliding-window expiration (t0 expired, t0+1000 & t0+2000 still active) allows 1 slot
  const afterFirstExpires = checkSlidingWindowRateLimit("nsA:user1", 3, 60_000, t0 + 60_001);
  assert.equal(afterFirstExpires.allowed, true);
  assert.equal(afterFirstExpires.remaining, 0);

  // Full cooldown expiration resets all slots
  const afterFullWindow = checkSlidingWindowRateLimit("nsA:user1", 3, 60_000, t0 + 121_000);
  assert.equal(afterFullWindow.allowed, true);
  assert.equal(afterFullWindow.remaining, 2);

  // Bounded storage growth: expired keys are pruned first before evicting active throttled keys
  resetRateLimitStoreForTests();
  // Create 4999 expired keys at t0
  for (let i = 0; i < MAX_MEMORY_RATE_LIMIT_KEYS - 1; i++) {
    checkSlidingWindowRateLimit(`expired:${i}`, 5, 1000, t0);
  }
  // Create 1 active exhausted key at t0 + 5000
  for (let i = 0; i < 3; i++) {
    checkSlidingWindowRateLimit("hot:attacker", 3, 60_000, t0 + 5000);
  }
  assert.equal(getMemoryRateLimitStoreSize(), MAX_MEMORY_RATE_LIMIT_KEYS);

  // Inserting 100 new keys must prune expired entries and preserve "hot:attacker" throttle!
  for (let i = 0; i < 100; i++) {
    checkSlidingWindowRateLimit(`fresh:${i}`, 5, 60_000, t0 + 5000);
  }
  assert.ok(getMemoryRateLimitStoreSize() <= MAX_MEMORY_RATE_LIMIT_KEYS);
  const attackerStillBlocked = checkSlidingWindowRateLimit(
    "hot:attacker",
    3,
    60_000,
    t0 + 5500
  );
  assert.equal(
    attackerStillBlocked.allowed,
    false,
    "Expired-first eviction must preserve active throttled entries"
  );
});

test("3. Distributed shared PostgreSQL RPC simulation enforces atomic limits across multiple instances and concurrent requests", async () => {
  resetRateLimitStoreForTests();

  // Simulated shared PostgreSQL `rate_limit_buckets` state accessed by 2 separate app instances
  const sharedBuckets = new Map();
  let nowMs = 1_700_000_000_000;

  function makeSharedRpcClient(callerUid = null) {
    return {
      async rpc(fn, args) {
        if (fn === "consume_user_rate_limit") {
          const policy = USER_RATE_LIMIT_POLICIES[args.p_action];
          if (!policy || !callerUid) {
            return { data: null, error: { code: "22023", message: "invalid" } };
          }
          const key = `u:${policy.action}:${callerUid}`;
          const existing = sharedBuckets.get(key);
          const windowMs = policy.windowSeconds * 1000;
          let count;
          let endsAt;
          if (!existing || existing.endsAt <= nowMs) {
            count = 1;
            endsAt = nowMs + windowMs;
          } else {
            count = Math.min(existing.count + 1, policy.limit + 1);
            endsAt = existing.endsAt;
          }
          sharedBuckets.set(key, { count, endsAt });
          return {
            data: [
              {
                allowed: count <= policy.limit,
                remaining: Math.max(0, policy.limit - count),
                retry_after_seconds:
                  count <= policy.limit ? 0 : Math.max(1, Math.ceil((endsAt - nowMs) / 1000)),
                current_count: count,
              },
            ],
            error: null,
          };
        }
        if (fn === "consume_server_rate_limit") {
          const key = `s:${args.p_namespace}:${args.p_subject_hash}`;
          const existing = sharedBuckets.get(key);
          const windowMs = args.p_window_seconds * 1000;
          let count;
          let endsAt;
          if (!existing || existing.endsAt <= nowMs) {
            count = 1;
            endsAt = nowMs + windowMs;
          } else {
            count = Math.min(existing.count + 1, args.p_limit + 1);
            endsAt = existing.endsAt;
          }
          sharedBuckets.set(key, { count, endsAt });
          return {
            data: [
              {
                allowed: count <= args.p_limit,
                remaining: Math.max(0, args.p_limit - count),
                retry_after_seconds:
                  count <= args.p_limit ? 0 : Math.max(1, Math.ceil((endsAt - nowMs) / 1000)),
                current_count: count,
              },
            ],
            error: null,
          };
        }
        if (fn === "peek_server_rate_limit") {
          const key = `s:${args.p_namespace}:${args.p_subject_hash}`;
          const existing = sharedBuckets.get(key);
          if (!existing || existing.endsAt <= nowMs) {
            return {
              data: [{ allowed: true, remaining: args.p_limit, retry_after_seconds: 0 }],
              error: null,
            };
          }
          return {
            data: [
              {
                allowed: existing.count < args.p_limit,
                remaining: Math.max(0, args.p_limit - existing.count),
                retry_after_seconds:
                  existing.count < args.p_limit
                    ? 0
                    : Math.max(1, Math.ceil((existing.endsAt - nowMs) / 1000)),
              },
            ],
            error: null,
          };
        }
        return { data: null, error: { code: "PGRST202", message: "missing" } };
      },
    };
  }

  // Instance 1 and Instance 2 hit `settings_clear_data` (limit 3 / 15 min) concurrently
  const instance1 = makeSharedRpcClient("user-111");
  const instance2 = makeSharedRpcClient("user-111");
  const burst = await Promise.all([
    enforceUserRateLimit({ supabase: instance1, userId: "user-111", action: "settings_clear_data" }),
    enforceUserRateLimit({ supabase: instance2, userId: "user-111", action: "settings_clear_data" }),
    enforceUserRateLimit({ supabase: instance1, userId: "user-111", action: "settings_clear_data" }),
    enforceUserRateLimit({ supabase: instance2, userId: "user-111", action: "settings_clear_data" }),
    enforceUserRateLimit({ supabase: instance1, userId: "user-111", action: "settings_clear_data" }),
  ]);

  const allowedCount = burst.filter((r) => r.allowed).length;
  const blockedCount = burst.filter((r) => !r.allowed).length;
  assert.equal(allowedCount, 3, "Exactly 3 requests must succeed across both instances");
  assert.equal(blockedCount, 2, "Remaining 2 concurrent requests must be blocked");
  assert.ok(burst.every((r) => r.distributed === true && r.backend === "postgres"));

  // Different user on Instance 2 is NOT impacted
  const otherUser = await enforceUserRateLimit({
    supabase: makeSharedRpcClient("user-222"),
    userId: "user-222",
    action: "settings_clear_data",
  });
  assert.equal(otherUser.allowed, true);

  // Cooldown expiration resets shared bucket
  nowMs += 901_000;
  const afterCooldown = await enforceUserRateLimit({
    supabase: instance2,
    userId: "user-111",
    action: "settings_clear_data",
  });
  assert.equal(afterCooldown.allowed, true);
  assert.equal(afterCooldown.remaining, 2);

  // IP-scoped guest failed invite-code attempts isolate guest IP A from guest IP B (fixes global guest DoS)
  const svcClient = makeSharedRpcClient();
  const roomId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const guestAHash = hashRateLimitSubject("room", `${hashRateLimitSubject("ip", "198.51.100.1")}:${roomId}`);
  const guestBHash = hashRateLimitSubject("room", `${hashRateLimitSubject("ip", "198.51.100.2")}:${roomId}`);

  // Peek before failures is allowed and does NOT increment counter
  for (let i = 0; i < 10; i++) {
    const p = await peekFailedAttemptRateLimit({
      action: "watch_room_code_fail",
      subjectHash: guestAHash,
      serviceClient: svcClient,
    });
    assert.equal(p.allowed, true);
  }
  // 5 failed attempts lock out Guest A
  for (let i = 0; i < 5; i++) {
    await recordFailedAttemptRateLimit({
      action: "watch_room_code_fail",
      subjectHash: guestAHash,
      serviceClient: svcClient,
    });
  }
  const guestALocked = await peekFailedAttemptRateLimit({
    action: "watch_room_code_fail",
    subjectHash: guestAHash,
    serviceClient: svcClient,
  });
  assert.equal(guestALocked.allowed, false);
  assert.equal(guestALocked.distributed, true);

  // Guest B on a different IP is NOT locked out
  const guestBAllowed = await peekFailedAttemptRateLimit({
    action: "watch_room_code_fail",
    subjectHash: guestBHash,
    serviceClient: svcClient,
  });
  assert.equal(guestBAllowed.allowed, true);
});

test("4. Backend failure modes honor fallback_memory, fail_closed, and fail_open explicitly", async () => {
  resetRateLimitStoreForTests();
  const brokenRpc = {
    async rpc() {
      return { data: null, error: { code: "08006", message: "connection failure" } };
    },
  };

  // fallback_memory: falls back to bounded in-memory limiter and still enforces threshold
  const fb1 = await enforceUserRateLimit({
    supabase: brokenRpc,
    userId: "user-fb",
    action: "settings_clear_data", // limit 3
    failureModeOverride: "fallback_memory",
    nowMs: 1000,
  });
  const fb2 = await enforceUserRateLimit({
    supabase: brokenRpc,
    userId: "user-fb",
    action: "settings_clear_data",
    failureModeOverride: "fallback_memory",
    nowMs: 1100,
  });
  const fb3 = await enforceUserRateLimit({
    supabase: brokenRpc,
    userId: "user-fb",
    action: "settings_clear_data",
    failureModeOverride: "fallback_memory",
    nowMs: 1200,
  });
  const fb4 = await enforceUserRateLimit({
    supabase: brokenRpc,
    userId: "user-fb",
    action: "settings_clear_data",
    failureModeOverride: "fallback_memory",
    nowMs: 1300,
  });
  assert.equal(fb1.allowed, true);
  assert.equal(fb1.backend, "memory");
  assert.equal(fb1.distributed, false);
  assert.equal(fb2.allowed, true);
  assert.equal(fb3.allowed, true);
  assert.equal(fb4.allowed, false);

  // fail_closed: immediately rejects on DB error
  const closed = await enforceServerRateLimit({
    action: "auth_login_ip",
    subjectHash: "ip_failclosed",
    serviceClient: brokenRpc,
    failureModeOverride: "fail_closed",
  });
  assert.equal(closed.allowed, false);
  assert.equal(closed.backend, "fail_closed");
  assert.ok(closed.retryAfterSeconds > 0);

  // fail_open: permits low-risk endpoint on DB error without crashing
  const open = await enforceUserRateLimit({
    supabase: brokenRpc,
    userId: "user-open",
    action: "community_reaction_toggle",
  });
  assert.equal(open.allowed, true);
  assert.equal(open.backend, "fail_open");

  // api_proxy deliberately stays on memory backend (never hits PG on every HLS segment)
  let rpcCalledForProxy = false;
  const spyRpc = {
    async rpc() {
      rpcCalledForProxy = true;
      return { data: [], error: null };
    },
  };
  const proxyRes = await enforceIpRateLimit({
    action: "api_proxy",
    headers: new Headers({ "x-vercel-forwarded-for": "203.0.113.10" }),
    serviceClient: spyRpc,
    env: { VERCEL: "1" },
  });
  assert.equal(proxyRes.allowed, true);
  assert.equal(proxyRes.backend, "memory");
  assert.equal(rpcCalledForProxy, false, "High-frequency HLS proxy must NOT issue per-segment DB RPCs");

  // Friendly cooldown error formatting
  assert.match(formatRateLimitError(12, "sign-in attempts"), /12 seconds/i);
  assert.match(formatRateLimitError(125, "sign-in attempts"), /3 minutes/i);
});

test("5. Migration SQL policies stay in exact 1:1 sync with USER_RATE_LIMIT_POLICIES and enforce strict RLS/EXECUTE isolation", () => {
  const migSql = fs.readFileSync(
    path.join(
      process.cwd(),
      "supabase",
      "migrations",
      "20261130020000_phase4_rate_limiting.sql"
    ),
    "utf8"
  );

  // Table lockdown
  assert.ok(migSql.includes("alter table public.rate_limit_buckets enable row level security;"));
  assert.ok(migSql.includes("revoke all on table public.rate_limit_buckets from public, anon, authenticated;"));

  // Safe search_path & explicit privilege revocations on every SECURITY DEFINER RPC
  assert.ok(migSql.includes("revoke all on function public._internal_consume_rate_limit"));
  assert.ok(migSql.includes("revoke all on function public.consume_user_rate_limit(text) from public, anon;"));
  assert.ok(migSql.includes("revoke all on function public.consume_server_rate_limit"));
  assert.ok(migSql.includes("revoke all on function public.peek_server_rate_limit"));
  assert.ok(migSql.includes("revoke all on function public.cleanup_expired_rate_limit_buckets"));

  // Every action in USER_RATE_LIMIT_POLICIES must exist in SQL CASE with matching limit & window
  for (const [action, policy] of Object.entries(USER_RATE_LIMIT_POLICIES)) {
    const pattern = new RegExp(
      `when\\s+'${action}'\\s+then\\s+v_limit\\s*:=\\s*${policy.limit};\\s*v_window_seconds\\s*:=\\s*${policy.windowSeconds};`
    );
    assert.match(
      migSql,
      pattern,
      `SQL migration consume_user_rate_limit must match TS policy for ${action} (${policy.limit}/${policy.windowSeconds}s)`
    );
  }

  // Verify SERVER_RATE_LIMIT_POLICIES all have safe bounds matching SQL checks
  for (const [action, policy] of Object.entries(SERVER_RATE_LIMIT_POLICIES)) {
    assert.ok(policy.limit >= 1 && policy.limit <= 10000, `Invalid limit for ${action}`);
    assert.ok(
      policy.windowSeconds >= 1 && policy.windowSeconds <= 86400,
      `Invalid window for ${action}`
    );
  }
});
