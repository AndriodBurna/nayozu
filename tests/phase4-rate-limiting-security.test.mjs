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

test("1. Proxy trust blocks cross-provider spoofing, production auto-trust spoofing, provider typos, short-chain XFF bypasses, and malformed hop shifts", () => {
  // Vercel ignores forged CF-Connecting-IP, Fly-Client-IP, and XFF
  const spoofedCfOnVercel = new Headers({
    "cf-connecting-ip": "1.1.1.1",
    "fly-client-ip": "7.7.7.7",
    "x-vercel-forwarded-for": "198.51.100.25",
    "x-forwarded-for": "9.9.9.9, 198.51.100.25",
  });
  assert.equal(resolveTrustedProxyProvider({ VERCEL: "1" }), "vercel");
  assert.equal(getClientIdentifier(spoofedCfOnVercel, { VERCEL: "1" }), "198.51.100.25");
  assert.equal(
    getClientIdentifier(spoofedCfOnVercel, { TRUSTED_PROXY_PROVIDER: "vercel" }),
    "198.51.100.25"
  );

  // Attacker rotating forged CF/XFF headers on Vercel gets the EXACT SAME rate-limit identity
  const vA = getClientIdentifier(
    new Headers({ "cf-connecting-ip": "1.1.1.1", "x-forwarded-for": "2.2.2.2", "x-vercel-forwarded-for": "203.0.113.10" }),
    { TRUSTED_PROXY_PROVIDER: "vercel" }
  );
  const vB = getClientIdentifier(
    new Headers({ "cf-connecting-ip": "8.8.8.8", "x-forwarded-for": "9.9.9.9", "x-vercel-forwarded-for": "203.0.113.10" }),
    { TRUSTED_PROXY_PROVIDER: "vercel" }
  );
  assert.equal(vA, "203.0.113.10");
  assert.equal(vA, vB);

  // Cloudflare ignores forged Vercel/Fly/XFF/X-Real-IP headers and rejects multi-IP cf-connecting-ip
  const spoofedOnCf = new Headers({
    "x-vercel-forwarded-for": "2.2.2.2",
    "fly-client-ip": "4.4.4.4",
    "x-real-ip": "5.5.5.5",
    "x-forwarded-for": "3.3.3.3",
    "cf-connecting-ip": "203.0.113.44",
  });
  assert.equal(
    getClientIdentifier(spoofedOnCf, { TRUSTED_PROXY_PROVIDER: "cloudflare" }),
    "203.0.113.44"
  );
  assert.equal(
    getClientIdentifier(
      new Headers({ "cf-connecting-ip": "1.1.1.1, 203.0.113.44" }),
      { TRUSTED_PROXY_PROVIDER: "cloudflare" }
    ),
    "local",
    "Cloudflare single-IP header must reject comma-separated forged lists"
  );

  // Fly.io ignores forged CF/Vercel/XFF headers
  const spoofedOnFly = new Headers({
    "cf-connecting-ip": "4.4.4.4",
    "x-vercel-forwarded-for": "5.5.5.5",
    "x-forwarded-for": "6.6.6.6",
    "fly-client-ip": "198.51.100.99",
  });
  assert.equal(
    getClientIdentifier(spoofedOnFly, { FLY_APP_NAME: "nayozu-web" }),
    "198.51.100.99"
  );

  // Production with unset/'auto' provider and no detected platform MUST fail safe to "none" (blocks header spoofing!)
  assert.equal(resolveTrustedProxyProvider({ NODE_ENV: "production" }), "none");
  assert.equal(
    resolveTrustedProxyProvider({ NODE_ENV: "production", TRUSTED_PROXY_PROVIDER: "auto" }),
    "none"
  );
  assert.equal(
    getClientIdentifier(spoofedOnCf, { NODE_ENV: "production" }),
    "local",
    "Production without configured proxy provider must NOT trust forged CF-Connecting-IP"
  );

  // Typo in TRUSTED_PROXY_PROVIDER must fail safe to "none", NEVER fall back to "auto"
  assert.equal(resolveTrustedProxyProvider({ TRUSTED_PROXY_PROVIDER: "cloudflar" }), "none");
  assert.equal(
    getClientIdentifier(spoofedOnCf, { TRUSTED_PROXY_PROVIDER: "cloudflar" }),
    "local"
  );

  // Explicit TRUST_PROXY_HOPS=0 or TRUSTED_PROXY_PROVIDER=none rejects ALL forwarded headers
  assert.equal(getClientIdentifier(spoofedCfOnVercel, { TRUST_PROXY_HOPS: "0" }), "local");
  assert.equal(getClientIdentifier(spoofedCfOnVercel, { TRUSTED_PROXY_PROVIDER: "none" }), "local");

  // Mathematical XFF hop selection: [attackerSpoof, realClient, proxy1] with TRUST_PROXY_HOPS=2 -> realClient (index N - 2)
  const xff2Hops = new Headers({
    "cf-connecting-ip": "6.6.6.6",
    "x-forwarded-for": "1.2.3.4, 203.0.113.80, 10.0.0.2",
  });
  assert.equal(resolveTrustedProxyProvider({ TRUST_PROXY_HOPS: "2" }), "xff");
  assert.equal(
    getClientIdentifier(xff2Hops, { TRUST_PROXY_HOPS: "2" }),
    "203.0.113.80",
    "Explicit TRUST_PROXY_HOPS must ignore forged CF-Connecting-IP and pick N - H"
  );
  assert.equal(
    getClientIdentifier(xff2Hops, { TRUSTED_PROXY_PROVIDER: "xff", TRUST_PROXY_HOPS: "2" }),
    "203.0.113.80"
  );

  // Direct-bypass defense: when fewer than TRUST_PROXY_HOPS entries exist, MUST NOT trust attacker's leftmost spoofed IP!
  const directBypassShortChain = new Headers({
    "x-forwarded-for": "198.51.100.200",
  });
  assert.equal(
    getClientIdentifier(directBypassShortChain, {
      TRUSTED_PROXY_PROVIDER: "xff",
      TRUST_PROXY_HOPS: "2",
    }),
    "local",
    "Short XFF chain (< TRUST_PROXY_HOPS) indicates bypassed proxy and must fail safe to local"
  );

  // Malformed hop defense: invalid rightmost token must NOT shift hop index leftward into attacker-spoofed entry
  const malformedHopShift = new Headers({
    "x-forwarded-for": "198.51.100.77, not-an-ip, 10.0.0.2",
  });
  assert.equal(
    getClientIdentifier(malformedHopShift, {
      TRUSTED_PROXY_PROVIDER: "xff",
      TRUST_PROXY_HOPS: "2",
    }),
    "local",
    "Malformed entry at N - H must return local rather than shifting left into attacker-supplied IP"
  );

  // Invalid TRUST_PROXY_HOPS value fails safe to "local"
  assert.equal(
    getClientIdentifier(xff2Hops, { TRUSTED_PROXY_PROVIDER: "xff", TRUST_PROXY_HOPS: "-1" }),
    "local"
  );
  assert.equal(
    getClientIdentifier(xff2Hops, { TRUSTED_PROXY_PROVIDER: "xff", TRUST_PROXY_HOPS: "abc" }),
    "local"
  );
});

test("2. IPv4/IPv6 canonicalization, port stripping, zone-ID rejection, and HMAC subject hashing prevent quota multiplication & PII leaks", () => {
  // All IPv4-mapped IPv6 variants collapse to canonical dotted IPv4
  assert.equal(normalizeValidatedIp("203.0.113.50"), "203.0.113.50");
  assert.equal(normalizeValidatedIp("203.0.113.50:54321"), "203.0.113.50");
  assert.equal(normalizeValidatedIp("::ffff:203.0.113.50"), "203.0.113.50");
  assert.equal(normalizeValidatedIp("::FFFF:203.0.113.50"), "203.0.113.50");
  assert.equal(normalizeValidatedIp("0:0:0:0:0:ffff:203.0.113.50"), "203.0.113.50");
  assert.equal(normalizeValidatedIp("::ffff:cb00:7132"), "203.0.113.50");
  assert.equal(normalizeValidatedIp("[::ffff:203.0.113.50]:443"), "203.0.113.50");

  // All equivalent IPv6 representations collapse to canonical RFC 5952 lowercase
  assert.equal(normalizeValidatedIp("2001:0db8:0000:0000:0000:0000:0000:0001"), "2001:db8::1");
  assert.equal(normalizeValidatedIp("2001:DB8::0001"), "2001:db8::1");
  assert.equal(normalizeValidatedIp("[2001:0db8::1]:8443"), "2001:db8::1");
  assert.equal(normalizeValidatedIp("0:0:0:0:0:0:0:1"), "::1");
  // Single zero group is NOT compressed per RFC 5952
  assert.equal(normalizeValidatedIp("2001:0db8:0000:0001:0001:0001:0001:0001"), "2001:db8:0:1:1:1:1:1");

  // Zone IDs, commas, whitespace, octal-looking IPv4, bad ports rejected
  assert.equal(normalizeValidatedIp("fe80::1%eth0"), null);
  assert.equal(normalizeValidatedIp("203.0.113.50:99999"), null);
  assert.equal(normalizeValidatedIp("203.0.113.50, 1.1.1.1"), null);
  assert.equal(normalizeValidatedIp("010.0.0.1"), null);

  // Direct hashRateLimitSubject("ip", ...) canonicalizes IPv4/IPv6 automatically
  const secretEnv = { RATE_LIMIT_HASH_SECRET: "a".repeat(64) };
  const hV4 = hashRateLimitSubject("ip", "203.0.113.50", secretEnv);
  const hMappedHex = hashRateLimitSubject("ip", "::ffff:cb00:7132", secretEnv);
  const hMappedFull = hashRateLimitSubject("ip", "0:0:0:0:0:ffff:203.0.113.50", secretEnv);
  assert.equal(hV4, hMappedHex);
  assert.equal(hV4, hMappedFull);
  assert.ok(hV4.startsWith("ip_") && hV4.length === 35, "Expected ip_ + 32 hex chars (128-bit)");
  assert.ok(!hV4.includes("203.0.113.50"));

  const hV6Short = hashRateLimitSubject("ip", "2001:db8::1", secretEnv);
  const hV6Expanded = hashRateLimitSubject("ip", "2001:0DB8:0000:0000:0000:0000:0000:0001", secretEnv);
  assert.equal(hV6Short, hV6Expanded);

  // Secret rotation produces a distinct digest without leaking raw subject or secret
  const rotatedHash = hashRateLimitSubject("ip", "203.0.113.50", {
    RATE_LIMIT_HASH_SECRET: "b".repeat(64),
  });
  assert.notEqual(hV4, rotatedHash);
  assert.ok(!rotatedHash.includes("bbbb"));

  // Email normalization & no PII leak
  const emailHash = hashRateLimitSubject("email", "  User@Example.COM ", secretEnv);
  assert.equal(emailHash, hashRateLimitSubject("email", "user@example.com", secretEnv));
  assert.ok(!emailHash.includes("example.com"));
});

test("3. Sliding-window limiter enforces quotas, cooldown resets, namespace isolation, and spray-resistant bounded memory eviction", () => {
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

  // Namespace & identifier isolation
  assert.equal(checkSlidingWindowRateLimit("nsB:user1", 3, 60_000, t0 + 3000).allowed, true);
  assert.equal(checkSlidingWindowRateLimit("nsA:user2", 3, 60_000, t0 + 3000).allowed, true);

  // Partial & full sliding-window expiration
  assert.equal(checkSlidingWindowRateLimit("nsA:user1", 3, 60_000, t0 + 60_001).allowed, true);
  const afterFull = checkSlidingWindowRateLimit("nsA:user1", 3, 60_000, t0 + 121_000);
  assert.equal(afterFull.allowed, true);
  assert.equal(afterFull.remaining, 2);

  // Pass 1 eviction: expired entries are pruned before active exhausted entries
  resetRateLimitStoreForTests();
  for (let i = 0; i < MAX_MEMORY_RATE_LIMIT_KEYS - 1; i++) {
    checkSlidingWindowRateLimit(`expired:${i}`, 5, 1000, t0);
  }
  for (let i = 0; i < 3; i++) {
    checkSlidingWindowRateLimit("hot:attacker", 3, 60_000, t0 + 5000);
  }
  assert.equal(getMemoryRateLimitStoreSize(), MAX_MEMORY_RATE_LIMIT_KEYS);
  for (let i = 0; i < 100; i++) {
    checkSlidingWindowRateLimit(`fresh:${i}`, 5, 60_000, t0 + 5000);
  }
  assert.ok(getMemoryRateLimitStoreSize() <= MAX_MEMORY_RATE_LIMIT_KEYS);
  assert.equal(
    checkSlidingWindowRateLimit("hot:attacker", 3, 60_000, t0 + 5500).allowed,
    false,
    "Pass 1 expired-first eviction must preserve active throttled entries"
  );

  // Pass 2 eviction: spraying 1-hit active keys MUST evict non-exhausted spray keys instead of an older exhausted attacker!
  resetRateLimitStoreForTests();
  // Attacker exhausts quota FIRST (has the oldest lastSeenMs!)
  for (let i = 0; i < 3; i++) {
    checkSlidingWindowRateLimit("hot:oldest-attacker", 3, 60_000, t0 + 100);
  }
  // Spray 5500 active 1-hit non-exhausted keys at later timestamps
  for (let i = 0; i < MAX_MEMORY_RATE_LIMIT_KEYS + 500; i++) {
    checkSlidingWindowRateLimit(`spray:${i}`, 300, 60_000, t0 + 200 + i);
  }
  assert.equal(
    getMemoryRateLimitStoreSize(),
    MAX_MEMORY_RATE_LIMIT_KEYS,
    "Memory store must stay strictly bounded at MAX_MEMORY_RATE_LIMIT_KEYS"
  );
  assert.equal(
    checkSlidingWindowRateLimit("hot:oldest-attacker", 3, 60_000, t0 + 10_000).allowed,
    false,
    "Pass 2 eviction must evict non-exhausted spray entries before evicting an exhausted attacker"
  );
});

test("4. Distributed PostgreSQL RPC simulation enforces atomic concurrent limits, guest code isolation, and cross-room spraying protection", async () => {
  resetRateLimitStoreForTests();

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
          const count = !existing || existing.endsAt <= nowMs ? 1 : Math.min(existing.count + 1, policy.limit + 1);
          const endsAt = !existing || existing.endsAt <= nowMs ? nowMs + windowMs : existing.endsAt;
          sharedBuckets.set(key, { count, endsAt });
          return {
            data: [{
              allowed: count <= policy.limit,
              remaining: Math.max(0, policy.limit - count),
              retry_after_seconds: count <= policy.limit ? 0 : Math.max(1, Math.ceil((endsAt - nowMs) / 1000)),
              current_count: count,
            }],
            error: null,
          };
        }
        if (fn === "consume_server_rate_limit") {
          const key = `s:${args.p_namespace}:${String(args.p_subject_hash).toLowerCase()}`;
          const existing = sharedBuckets.get(key);
          const windowMs = args.p_window_seconds * 1000;
          const count = !existing || existing.endsAt <= nowMs ? 1 : Math.min(existing.count + 1, args.p_limit + 1);
          const endsAt = !existing || existing.endsAt <= nowMs ? nowMs + windowMs : existing.endsAt;
          sharedBuckets.set(key, { count, endsAt });
          return {
            data: [{
              allowed: count <= args.p_limit,
              remaining: Math.max(0, args.p_limit - count),
              retry_after_seconds: count <= args.p_limit ? 0 : Math.max(1, Math.ceil((endsAt - nowMs) / 1000)),
              current_count: count,
            }],
            error: null,
          };
        }
        if (fn === "peek_server_rate_limit") {
          const key = `s:${args.p_namespace}:${String(args.p_subject_hash).toLowerCase()}`;
          const existing = sharedBuckets.get(key);
          if (!existing || existing.endsAt <= nowMs) {
            return { data: [{ allowed: true, remaining: args.p_limit, retry_after_seconds: 0 }], error: null };
          }
          return {
            data: [{
              allowed: existing.count < args.p_limit,
              remaining: Math.max(0, args.p_limit - existing.count),
              retry_after_seconds: existing.count < args.p_limit ? 0 : Math.max(1, Math.ceil((existing.endsAt - nowMs) / 1000)),
            }],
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

  assert.equal(burst.filter((r) => r.allowed).length, 3);
  assert.equal(burst.filter((r) => !r.allowed).length, 2);
  assert.ok(burst.every((r) => r.distributed === true && r.backend === "postgres"));

  // Different user is unaffected
  const otherUser = await enforceUserRateLimit({
    supabase: makeSharedRpcClient("user-222"),
    userId: "user-222",
    action: "settings_clear_data",
  });
  assert.equal(otherUser.allowed, true);

  // Unknown/invalid action fails closed safely
  const unknownUserAction = await enforceUserRateLimit({
    supabase: instance1,
    userId: "user-111",
    // @ts-expect-error testing invalid action rejection at runtime
    action: "nonexistent_action",
  });
  assert.equal(unknownUserAction.allowed, false);
  assert.equal(unknownUserAction.backend, "fail_closed");

  // Cooldown expiration resets shared bucket
  nowMs += 901_000;
  const afterCooldown = await enforceUserRateLimit({
    supabase: instance2,
    userId: "user-111",
    action: "settings_clear_data",
  });
  assert.equal(afterCooldown.allowed, true);
  assert.equal(afterCooldown.remaining, 2);

  // Guest failed invite-code attempts: Guest A lockout NEVER locks out Guest B, and cross-room spraying is capped
  const svcClient = makeSharedRpcClient();
  const room1 = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const guestATag = hashRateLimitSubject("ip", "198.51.100.1");
  const guestBTag = hashRateLimitSubject("ip", "198.51.100.2");
  const guestARoom1 = hashRateLimitSubject("room", `${guestATag}:${room1}`);
  const guestBRoom1 = hashRateLimitSubject("room", `${guestBTag}:${room1}`);
  const guestAActor = hashRateLimitSubject("room", `actor:${guestATag}`);

  // Peek does NOT increment
  for (let i = 0; i < 10; i++) {
    const p = await peekFailedAttemptRateLimit({
      action: "watch_room_code_fail",
      subjectHash: guestARoom1,
      serviceClient: svcClient,
    });
    assert.equal(p.allowed, true);
  }
  // 5 failed attempts lock out Guest A on room1
  for (let i = 0; i < 5; i++) {
    await recordFailedAttemptRateLimit({
      action: "watch_room_code_fail",
      subjectHash: guestARoom1,
      serviceClient: svcClient,
    });
  }
  assert.equal(
    (await peekFailedAttemptRateLimit({ action: "watch_room_code_fail", subjectHash: guestARoom1, serviceClient: svcClient })).allowed,
    false
  );
  // Guest B on room1 is STILL allowed
  assert.equal(
    (await peekFailedAttemptRateLimit({ action: "watch_room_code_fail", subjectHash: guestBRoom1, serviceClient: svcClient })).allowed,
    true
  );
  // Cross-room spraying by Guest A hits watch_room_code_actor (15/15m)
  for (let i = 0; i < 15; i++) {
    await recordFailedAttemptRateLimit({
      action: "watch_room_code_actor",
      subjectHash: guestAActor,
      serviceClient: svcClient,
    });
  }
  assert.equal(
    (await peekFailedAttemptRateLimit({ action: "watch_room_code_actor", subjectHash: guestAActor, serviceClient: svcClient })).allowed,
    false,
    "Cross-room invite-code spraying must be locked out via watch_room_code_actor"
  );
});

test("5. Risk-tiered failure modes enforce fail_closed, fallback_memory, fail_open, RPC timeouts, malformed rows, and production service-role gating", async () => {
  resetRateLimitStoreForTests();
  const brokenRpc = {
    async rpc() {
      return { data: null, error: { code: "08006", message: "connection failure" } };
    },
  };
  const malformedRpc = {
    async rpc() {
      return { data: [{ unexpected: "shape" }], error: null };
    },
  };
  const hangingRpc = {
    rpc() {
      return new Promise(() => {
        // intentionally never resolves
      });
    },
  };

  // High-risk account security policies MUST fail_closed by default on DB error, malformed response, and timeout
  assert.equal(USER_RATE_LIMIT_POLICIES.settings_clear_data.failureMode, "fail_closed");
  assert.equal(USER_RATE_LIMIT_POLICIES.settings_password_update.failureMode, "fail_closed");
  assert.equal(USER_RATE_LIMIT_POLICIES.auth_password_recovery_update.failureMode, "fail_closed");
  assert.equal(USER_RATE_LIMIT_POLICIES.settings_avatar_upload.failureMode, "fail_closed");
  assert.equal(SERVER_RATE_LIMIT_POLICIES.auth_login_ip.failureMode, "fail_closed");
  assert.equal(SERVER_RATE_LIMIT_POLICIES.auth_register_ip.failureMode, "fail_closed");
  assert.equal(SERVER_RATE_LIMIT_POLICIES.auth_callback_ip.failureMode, "fail_closed");
  assert.equal(SERVER_RATE_LIMIT_POLICIES.watch_room_code_fail.failureMode, "fail_closed");
  assert.equal(SERVER_RATE_LIMIT_POLICIES.watch_room_code_actor.failureMode, "fail_closed");

  const clearErr = await enforceUserRateLimit({
    supabase: brokenRpc,
    userId: "user-fc",
    action: "settings_clear_data",
  });
  assert.equal(clearErr.allowed, false);
  assert.equal(clearErr.backend, "fail_closed");

  const malformedRes = await enforceServerRateLimit({
    action: "auth_login_ip",
    subjectHash: "ip_malformed",
    serviceClient: malformedRpc,
  });
  assert.equal(malformedRes.allowed, false);
  assert.equal(malformedRes.backend, "fail_closed");

  const timedOutRes = await enforceServerRateLimit({
    action: "auth_login_ip",
    subjectHash: "ip_timeout",
    serviceClient: hangingRpc,
    timeoutMs: 30,
  });
  assert.equal(timedOutRes.allowed, false);
  assert.equal(timedOutRes.backend, "fail_closed");

  // peekFailedAttemptRateLimit MUST also honor fail_closed on DB error / timeout
  const peekFailed = await peekFailedAttemptRateLimit({
    action: "watch_room_code_fail",
    subjectHash: "room_broken",
    serviceClient: brokenRpc,
  });
  assert.equal(peekFailed.allowed, false);
  assert.equal(peekFailed.backend, "fail_closed");

  // Missing SUPABASE_SERVICE_ROLE_KEY in production MUST fail_closed for sensitive policies unless explicitly opted in
  const prodNoServiceKey = await enforceServerRateLimit({
    action: "auth_login_ip",
    subjectHash: "ip_prod_nosvc",
    serviceClient: null,
    env: { NODE_ENV: "production" },
  });
  assert.equal(prodNoServiceKey.allowed, false);
  assert.equal(prodNoServiceKey.backend, "fail_closed");

  // Explicit single-instance escape hatch allows bounded memory fallback
  const prodOptInSingleInstance = await enforceServerRateLimit({
    action: "auth_login_ip",
    subjectHash: "ip_prod_single",
    serviceClient: null,
    env: { NODE_ENV: "production", RATE_LIMIT_ALLOW_MEMORY_FALLBACK: "true" },
  });
  assert.equal(prodOptInSingleInstance.allowed, true);
  assert.equal(prodOptInSingleInstance.backend, "memory");
  assert.equal(prodOptInSingleInstance.distributed, false);

  // Moderate-risk abuse policies degrade to fallback_memory and still enforce quota per instance
  const fb1 = await enforceUserRateLimit({
    supabase: brokenRpc,
    userId: "user-fb",
    action: "watch_room_create",
    failureModeOverride: "fallback_memory",
    nowMs: 1000,
  });
  assert.equal(fb1.allowed, true);
  assert.equal(fb1.backend, "memory");
  assert.equal(fb1.distributed, false);

  // Low-risk policies fail open cleanly without crashing
  const openReaction = await enforceUserRateLimit({
    supabase: brokenRpc,
    userId: "user-open",
    action: "community_reaction_toggle",
  });
  assert.equal(openReaction.allowed, true);
  assert.equal(openReaction.backend, "fail_open");

  const openDiscover = await enforceServerRateLimit({
    action: "api_discover_random",
    subjectHash: "ip_open",
    serviceClient: brokenRpc,
  });
  assert.equal(openDiscover.allowed, true);
  assert.equal(openDiscover.backend, "fail_open");

  // api_proxy deliberately stays on memory backend (zero per-segment DB RPCs)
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
  assert.equal(proxyRes.distributed, false);
  assert.equal(rpcCalledForProxy, false, "High-frequency HLS proxy must NOT issue per-segment DB RPCs");

  assert.match(formatRateLimitError(12, "sign-in attempts"), /12 seconds/i);
  assert.match(formatRateLimitError(125, "sign-in attempts"), /3 minutes/i);
});

test("6. Migration SQL invariants, single-source delegation, and endpoint wiring checks hold", () => {
  const migSql = fs.readFileSync(
    path.join(
      process.cwd(),
      "supabase",
      "migrations",
      "20261130020000_phase4_rate_limiting.sql"
    ),
    "utf8"
  );

  // Must use timezone-safe now() (never timezone('utc', now()) assigned to timestamptz)
  assert.ok(
    !migSql.includes("timezone('utc', now())"),
    "Migration must use now() instead of timezone('utc', now()) to prevent session TimeZone drift"
  );

  // Table lockdown & strict privilege revocations
  assert.ok(migSql.includes("alter table public.rate_limit_buckets enable row level security;"));
  assert.ok(migSql.includes("revoke all on table public.rate_limit_buckets from public, anon, authenticated;"));
  assert.ok(migSql.includes("revoke all on function public._internal_consume_rate_limit"));
  assert.ok(migSql.includes("revoke all on function public.consume_user_rate_limit(text) from public, anon;"));
  assert.ok(migSql.includes("revoke all on function public.consume_server_rate_limit"));
  assert.ok(migSql.includes("revoke all on function public.peek_server_rate_limit"));
  assert.ok(migSql.includes("revoke all on function public.cleanup_expired_rate_limit_buckets"));
  assert.ok(migSql.includes("v_subj text := lower(trim(coalesce(p_subject_hash, '')));"));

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

  // Every policy in SERVER_RATE_LIMIT_POLICIES fits SQL parameter bounds
  for (const [action, policy] of Object.entries(SERVER_RATE_LIMIT_POLICIES)) {
    assert.ok(policy.limit >= 1 && policy.limit <= 10000, `Invalid limit for ${action}`);
    assert.ok(policy.windowSeconds >= 1 && policy.windowSeconds <= 86400, `Invalid window for ${action}`);
  }

  // Verify animeSdkProxy delegates to canonical clientIdentity & rateLimit (zero duplicate stores/IP parsers)
  const proxyLibSrc = fs.readFileSync(path.join(process.cwd(), "lib", "services", "animeSdkProxy.ts"), "utf8");
  assert.ok(proxyLibSrc.includes('@/lib/security/clientIdentity'));
  assert.ok(proxyLibSrc.includes('@/lib/security/rateLimit'));
  assert.ok(!proxyLibSrc.includes("const rateLimitStore = new Map"));

  // Verify newly hardened endpoints are wired
  const callbackSrc = fs.readFileSync(path.join(process.cwd(), "app", "auth", "callback", "route.ts"), "utf8");
  assert.ok(callbackSrc.includes("auth_callback_ip"));
  const calendarSrc = fs.readFileSync(path.join(process.cwd(), "app", "calendar", "actions.ts"), "utf8");
  assert.ok(calendarSrc.includes("api_calendar_week"));
  const watchSrc = fs.readFileSync(path.join(process.cwd(), "app", "watch-together", "actions.ts"), "utf8");
  assert.ok(watchSrc.includes("watch_room_code_fail") && watchSrc.includes("watch_room_code_actor"));
  const settingsSrc = fs.readFileSync(path.join(process.cwd(), "app", "settings", "actions.ts"), "utf8");
  assert.ok(settingsSrc.includes("settings_preferences_update"));
});
