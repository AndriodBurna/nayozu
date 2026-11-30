import { createClient as createSupabaseJsClient } from "@supabase/supabase-js";
import {
  getClientIdentifier,
  hashRateLimitSubject,
} from "@/lib/security/clientIdentity";

/**
 * Unified Rate-Limiting & Abuse Protection Engine for Nayozu.
 *
 * Architecture:
 * 1. Authenticated user-scoped Server Actions (`enforceUserRateLimit`):
 *    Uses PostgreSQL atomic counters via `public.consume_user_rate_limit(p_action)`
 *    (which derives subject strictly from `auth.uid()` and enforces immutable
 *    server-side limits/windows). Truly distributed & atomic across server instances
 *    once migration `20261130020000_phase4_rate_limiting.sql` is applied.
 *
 * 2. IP-scoped / pre-auth endpoints (`enforceIpRateLimit`, `enforceServerRateLimit`,
 *    failed-only lockouts `peekFailedAttemptRateLimit` / `recordFailedAttemptRateLimit`):
 *    Uses PostgreSQL atomic counters via `service_role`-only
 *    `public.consume_server_rate_limit(...)` / `public.peek_server_rate_limit(...)`
 *    when `SUPABASE_SERVICE_ROLE_KEY` is configured on the server (with HMAC-SHA256
 *    hashed IP/email/room subjects so raw PII is never persisted in DB).
 *
 * 3. Risk-tiered failure semantics (no blanket policy):
 *    - `fail_closed`     : High-risk account security, destructive mutations, auth brute-force,
 *                          email-sending endpoints, and private room invite-code verification.
 *                          Blocks on DB error, RPC timeout, malformed response, or unapplied
 *                          migration. Also blocks in production if `SUPABASE_SERVICE_ROLE_KEY`
 *                          is missing unless `RATE_LIMIT_ALLOW_MEMORY_FALLBACK=true` is explicitly
 *                          set for intentional single-instance deployments.
 *    - `fallback_memory` : Abuse-sensitive content/social mutations and upstream media resolution.
 *                          Degrades to bounded per-instance sliding-window enforcement on transient
 *                          DB failure so service remains available while single-instance floods stay
 *                          capped (NOT shared across instances during fallback).
 *    - `fail_open`       : Low-risk, high-frequency benign interactions (`community_reaction_toggle`,
 *                          `community_rating_submit`, `api_providers`, `api_discover_random`).
 *
 * 4. High-throughput HLS segment proxying (`api_proxy`, 300 req/min):
 *    Intentionally uses the bounded in-memory sliding-window limiter (`preferredBackend: "memory"`)
 *    to avoid hammering Supabase PostgreSQL with hundreds of writes/min per active viewer.
 *    This limit is instance-local; pair with free edge WAF/CDN throttling (e.g. Cloudflare Free
 *    WAF Rate Limiting rule or Vercel Firewall) in multi-instance deployments.
 */

export type RateLimitFailureMode = "fallback_memory" | "fail_closed" | "fail_open";
export type RateLimitPreferredBackend = "postgres" | "memory";

export interface RateLimitPolicy {
  readonly action: string;
  readonly limit: number;
  readonly windowSeconds: number;
  readonly failureMode: RateLimitFailureMode;
  readonly preferredBackend: RateLimitPreferredBackend;
}

export interface RateLimitDecision {
  allowed: boolean;
  remaining: number;
  retryAfterSeconds: number;
  backend: "postgres" | "memory" | "fail_open" | "fail_closed";
  distributed: boolean;
}

export const DEFAULT_RATE_LIMIT_RPC_TIMEOUT_MS = 2500;

/**
 * Authoritative application rate-limit policies.
 * Authenticated user policies MUST match `public.consume_user_rate_limit` in
 * `supabase/migrations/20261130020000_phase4_rate_limiting.sql`.
 */
export const USER_RATE_LIMIT_POLICIES = {
  // High-risk account security & destructive/storage mutations -> FAIL CLOSED
  auth_password_recovery_update: {
    action: "auth_password_recovery_update",
    limit: 5,
    windowSeconds: 900,
    failureMode: "fail_closed",
    preferredBackend: "postgres",
  },
  settings_password_update: {
    action: "settings_password_update",
    limit: 5,
    windowSeconds: 900,
    failureMode: "fail_closed",
    preferredBackend: "postgres",
  },
  settings_avatar_upload: {
    action: "settings_avatar_upload",
    limit: 5,
    windowSeconds: 600,
    failureMode: "fail_closed",
    preferredBackend: "postgres",
  },
  settings_clear_data: {
    action: "settings_clear_data",
    limit: 3,
    windowSeconds: 900,
    failureMode: "fail_closed",
    preferredBackend: "postgres",
  },

  // Abuse-sensitive profile, social, room, and content writes -> FALLBACK MEMORY
  settings_profile_update: {
    action: "settings_profile_update",
    limit: 10,
    windowSeconds: 300,
    failureMode: "fallback_memory",
    preferredBackend: "postgres",
  },
  settings_preferences_update: {
    action: "settings_preferences_update",
    limit: 30,
    windowSeconds: 60,
    failureMode: "fallback_memory",
    preferredBackend: "postgres",
  },
  friends_search: {
    action: "friends_search",
    limit: 30,
    windowSeconds: 60,
    failureMode: "fallback_memory",
    preferredBackend: "postgres",
  },
  friends_request: {
    action: "friends_request",
    limit: 15,
    windowSeconds: 600,
    failureMode: "fallback_memory",
    preferredBackend: "postgres",
  },
  watch_room_create: {
    action: "watch_room_create",
    limit: 6,
    windowSeconds: 600,
    failureMode: "fallback_memory",
    preferredBackend: "postgres",
  },
  watch_room_chat: {
    action: "watch_room_chat",
    limit: 20,
    windowSeconds: 60,
    failureMode: "fallback_memory",
    preferredBackend: "postgres",
  },
  watch_room_invite: {
    action: "watch_room_invite",
    limit: 15,
    windowSeconds: 600,
    failureMode: "fallback_memory",
    preferredBackend: "postgres",
  },
  community_discussion_create: {
    action: "community_discussion_create",
    limit: 6,
    windowSeconds: 600,
    failureMode: "fallback_memory",
    preferredBackend: "postgres",
  },
  community_reply_create: {
    action: "community_reply_create",
    limit: 20,
    windowSeconds: 300,
    failureMode: "fallback_memory",
    preferredBackend: "postgres",
  },
  community_comment_create: {
    action: "community_comment_create",
    limit: 20,
    windowSeconds: 300,
    failureMode: "fallback_memory",
    preferredBackend: "postgres",
  },
  community_review_upsert: {
    action: "community_review_upsert",
    limit: 10,
    windowSeconds: 600,
    failureMode: "fallback_memory",
    preferredBackend: "postgres",
  },
  community_report_submit: {
    action: "community_report_submit",
    limit: 10,
    windowSeconds: 900,
    failureMode: "fallback_memory",
    preferredBackend: "postgres",
  },

  // Low-risk / high-frequency benign UX interactions -> FAIL OPEN
  community_rating_submit: {
    action: "community_rating_submit",
    limit: 30,
    windowSeconds: 300,
    failureMode: "fail_open",
    preferredBackend: "postgres",
  },
  community_reaction_toggle: {
    action: "community_reaction_toggle",
    limit: 60,
    windowSeconds: 60,
    failureMode: "fail_open",
    preferredBackend: "postgres",
  },
} as const satisfies Record<string, RateLimitPolicy>;

export type UserRateLimitAction = keyof typeof USER_RATE_LIMIT_POLICIES;

export const SERVER_RATE_LIMIT_POLICIES = {
  // High-risk auth brute-force, email-sending, OTP callback, and invite-code lockouts -> FAIL CLOSED
  auth_login_ip: {
    action: "auth_login_ip",
    limit: 10,
    windowSeconds: 300,
    failureMode: "fail_closed",
    preferredBackend: "postgres",
  },
  auth_login_email: {
    action: "auth_login_email",
    limit: 6,
    windowSeconds: 300,
    failureMode: "fail_closed",
    preferredBackend: "postgres",
  },
  auth_register_ip: {
    action: "auth_register_ip",
    limit: 5,
    windowSeconds: 900,
    failureMode: "fail_closed",
    preferredBackend: "postgres",
  },
  auth_password_reset_ip: {
    action: "auth_password_reset_ip",
    limit: 5,
    windowSeconds: 900,
    failureMode: "fail_closed",
    preferredBackend: "postgres",
  },
  auth_password_reset_email: {
    action: "auth_password_reset_email",
    limit: 3,
    windowSeconds: 900,
    failureMode: "fail_closed",
    preferredBackend: "postgres",
  },
  auth_resend_verification_ip: {
    action: "auth_resend_verification_ip",
    limit: 5,
    windowSeconds: 900,
    failureMode: "fail_closed",
    preferredBackend: "postgres",
  },
  auth_resend_verification_email: {
    action: "auth_resend_verification_email",
    limit: 3,
    windowSeconds: 900,
    failureMode: "fail_closed",
    preferredBackend: "postgres",
  },
  auth_callback_ip: {
    action: "auth_callback_ip",
    limit: 20,
    windowSeconds: 300,
    failureMode: "fail_closed",
    preferredBackend: "postgres",
  },
  watch_room_code_fail: {
    action: "watch_room_code_fail",
    limit: 5,
    windowSeconds: 300,
    failureMode: "fail_closed",
    preferredBackend: "postgres",
  },
  watch_room_code_actor: {
    action: "watch_room_code_actor",
    limit: 15,
    windowSeconds: 900,
    failureMode: "fail_closed",
    preferredBackend: "postgres",
  },

  // Expensive upstream resolution / external API fan-out -> FALLBACK MEMORY
  api_resolve: {
    action: "api_resolve",
    limit: 20,
    windowSeconds: 60,
    failureMode: "fallback_memory",
    preferredBackend: "postgres",
  },
  api_search: {
    action: "api_search",
    limit: 30,
    windowSeconds: 60,
    failureMode: "fallback_memory",
    preferredBackend: "postgres",
  },
  api_stream: {
    action: "api_stream",
    limit: 40,
    windowSeconds: 60,
    failureMode: "fallback_memory",
    preferredBackend: "postgres",
  },
  api_calendar_week: {
    action: "api_calendar_week",
    limit: 20,
    windowSeconds: 60,
    failureMode: "fallback_memory",
    preferredBackend: "postgres",
  },

  // High-throughput HLS segment proxy -> INTENTIONALLY INSTANCE-LOCAL MEMORY
  api_proxy: {
    action: "api_proxy",
    limit: 300,
    windowSeconds: 60,
    failureMode: "fallback_memory",
    preferredBackend: "memory",
  },

  // Low-risk read/discovery endpoints -> FAIL OPEN
  api_providers: {
    action: "api_providers",
    limit: 60,
    windowSeconds: 60,
    failureMode: "fail_open",
    preferredBackend: "postgres",
  },
  api_discover_random: {
    action: "api_discover_random",
    limit: 30,
    windowSeconds: 60,
    failureMode: "fail_open",
    preferredBackend: "postgres",
  },

  // Authenticated Watchlist / Reading List / Favorite mutations (per hashed userId)
  library_mutation: {
    action: "library_mutation",
    limit: 40,
    windowSeconds: 60,
    failureMode: "fallback_memory",
    preferredBackend: "postgres",
  },
} as const satisfies Record<string, RateLimitPolicy>;

export type ServerRateLimitAction = keyof typeof SERVER_RATE_LIMIT_POLICIES;

// ============================================================================
// Hardened Bounded In-Memory Sliding-Window Store
// ============================================================================

interface MemoryRateLimitEntry {
  timestamps: number[];
  windowMs: number;
  limit: number;
  lastSeenMs: number;
}

export const MAX_MEMORY_RATE_LIMIT_KEYS = 5000;
const memoryStore = new Map<string, MemoryRateLimitEntry>();

/**
 * Prunes expired entries first, then evicts the least-recently-seen NON-exhausted
 * entry before falling back to the globally oldest entry if all entries are exhausted.
 * Prevents an attacker from spraying 1-hit keys to evict an active throttled key
 * while strictly bounding memory usage to MAX_MEMORY_RATE_LIMIT_KEYS.
 */
function ensureMemoryCapacity(nowMs: number): void {
  if (memoryStore.size < MAX_MEMORY_RATE_LIMIT_KEYS) return;

  // Pass 1: evict expired entries whose window has elapsed
  for (const [k, entry] of memoryStore.entries()) {
    const cutoff = nowMs - entry.windowMs;
    if (
      entry.timestamps.length === 0 ||
      entry.timestamps[entry.timestamps.length - 1] <= cutoff
    ) {
      memoryStore.delete(k);
    }
    if (memoryStore.size < MAX_MEMORY_RATE_LIMIT_KEYS) return;
  }

  // Pass 2: evict the least-recently-seen entry that is NOT currently exhausted;
  // fall back to globally oldest only if every single entry in the store is exhausted.
  let oldestNonExhaustedKey: string | undefined;
  let oldestNonExhaustedSeen = Infinity;
  let oldestAnyKey: string | undefined;
  let oldestAnySeen = Infinity;

  for (const [k, entry] of memoryStore.entries()) {
    const cutoff = nowMs - entry.windowMs;
    let activeCount = 0;
    for (let i = entry.timestamps.length - 1; i >= 0; i--) {
      if (entry.timestamps[i] > cutoff) activeCount += 1;
      else break;
    }
    const isExhausted = activeCount >= entry.limit;

    if (!isExhausted && entry.lastSeenMs < oldestNonExhaustedSeen) {
      oldestNonExhaustedSeen = entry.lastSeenMs;
      oldestNonExhaustedKey = k;
    }
    if (entry.lastSeenMs < oldestAnySeen) {
      oldestAnySeen = entry.lastSeenMs;
      oldestAnyKey = k;
    }
  }

  const victim = oldestNonExhaustedKey ?? oldestAnyKey;
  if (victim !== undefined) {
    memoryStore.delete(victim);
  }
}

export function checkSlidingWindowRateLimit(
  key: string,
  limit: number,
  windowMs: number,
  nowMs = Date.now()
): { allowed: boolean; remaining: number; retryAfterSeconds: number } {
  const cutoff = nowMs - windowMs;
  let entry = memoryStore.get(key);

  if (!entry) {
    ensureMemoryCapacity(nowMs);
    entry = { timestamps: [], windowMs, limit, lastSeenMs: nowMs };
    memoryStore.set(key, entry);
  } else {
    entry.windowMs = windowMs;
    entry.limit = limit;
    entry.lastSeenMs = nowMs;
  }

  entry.timestamps = entry.timestamps.filter((t) => t > cutoff);

  if (entry.timestamps.length >= limit) {
    const oldest = entry.timestamps[0] ?? nowMs;
    const retryAfterSeconds = Math.max(
      1,
      Math.ceil((oldest + windowMs - nowMs) / 1000)
    );
    return { allowed: false, remaining: 0, retryAfterSeconds };
  }

  entry.timestamps.push(nowMs);
  return {
    allowed: true,
    remaining: Math.max(0, limit - entry.timestamps.length),
    retryAfterSeconds: 0,
  };
}

export function peekSlidingWindowRateLimit(
  key: string,
  limit: number,
  windowMs: number,
  nowMs = Date.now()
): { allowed: boolean; remaining: number; retryAfterSeconds: number } {
  const entry = memoryStore.get(key);
  if (!entry) {
    return { allowed: true, remaining: limit, retryAfterSeconds: 0 };
  }
  const cutoff = nowMs - windowMs;
  entry.timestamps = entry.timestamps.filter((t) => t > cutoff);
  if (entry.timestamps.length === 0) {
    memoryStore.delete(key);
    return { allowed: true, remaining: limit, retryAfterSeconds: 0 };
  }
  if (entry.timestamps.length >= limit) {
    const oldest = entry.timestamps[0] ?? nowMs;
    const retryAfterSeconds = Math.max(
      1,
      Math.ceil((oldest + windowMs - nowMs) / 1000)
    );
    return { allowed: false, remaining: 0, retryAfterSeconds };
  }
  return {
    allowed: true,
    remaining: Math.max(0, limit - entry.timestamps.length),
    retryAfterSeconds: 0,
  };
}

export function getMemoryRateLimitStoreSize(): number {
  return memoryStore.size;
}

export function resetRateLimitStoreForTests(): void {
  memoryStore.clear();
}

// ============================================================================
// Optional Server-Only Service-Role Supabase Client (for IP/Pre-Auth PG RPCs)
// ============================================================================

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type RateLimitRpcClient = { rpc: (fn: string, args?: Record<string, unknown>) => PromiseLike<{ data: any; error: any }> };

let cachedServiceClient: RateLimitRpcClient | null | undefined;
let warnedMissingServiceRole = false;

export function getServiceRoleRateLimitClient(
  env: Record<string, string | undefined> = process.env
): RateLimitRpcClient | null {
  if (env === process.env && cachedServiceClient !== undefined) {
    return cachedServiceClient;
  }

  const url = (env.NEXT_PUBLIC_SUPABASE_URL || env.SUPABASE_URL || "").trim();
  const serviceKey = (env.SUPABASE_SERVICE_ROLE_KEY || "").trim();

  if (!url || !serviceKey) {
    if (env === process.env) {
      cachedServiceClient = null;
      if (env.NODE_ENV === "production" && !warnedMissingServiceRole) {
        warnedMissingServiceRole = true;
        console.warn(
          "[RateLimit] SUPABASE_SERVICE_ROLE_KEY is not configured; distributed IP/pre-auth rate limits cannot reach PostgreSQL."
        );
      }
    }
    return null;
  }

  const client = createSupabaseJsClient(url, serviceKey, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
      detectSessionInUrl: false,
    },
  });

  if (env === process.env) {
    cachedServiceClient = client;
  }
  return client;
}

export function resetServiceRoleClientForTests(): void {
  cachedServiceClient = undefined;
  warnedMissingServiceRole = false;
}

// ============================================================================
// Unified Enforcement Helpers
// ============================================================================

async function callRpcWithTimeout(
  client: RateLimitRpcClient,
  fn: string,
  args: Record<string, unknown>,
  timeoutMs = DEFAULT_RATE_LIMIT_RPC_TIMEOUT_MS
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
): Promise<{ data: any; error: any }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeoutPromise = new Promise<{ data: null; error: { code: string; message: string } }>(
      (resolve) => {
        timer = setTimeout(() => {
          resolve({
            data: null,
            error: { code: "TIMEOUT", message: "Rate-limit RPC timed out" },
          });
        }, timeoutMs);
      }
    );
    return await Promise.race([Promise.resolve(client.rpc(fn, args)), timeoutPromise]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function parseRpcRow(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  data: any
): { allowed: boolean; remaining: number; retryAfterSeconds: number } | null {
  const row = Array.isArray(data) ? data[0] : data;
  if (!row || typeof row.allowed !== "boolean") return null;
  const remaining = Number(row.remaining ?? 0);
  const retryAfterSeconds = Number(row.retry_after_seconds ?? 0);
  if (!Number.isFinite(remaining) || !Number.isFinite(retryAfterSeconds)) {
    return null;
  }
  return {
    allowed: row.allowed,
    remaining: Math.max(0, Math.floor(remaining)),
    retryAfterSeconds: Math.max(0, Math.ceil(retryAfterSeconds)),
  };
}

function isMemoryFallbackAllowedWhenUnconfigured(
  env: Record<string, string | undefined>
): boolean {
  if (env.NODE_ENV !== "production") return true;
  return (env.RATE_LIMIT_ALLOW_MEMORY_FALLBACK || "").trim().toLowerCase() === "true";
}

function handleBackendFailure(
  memoryKey: string,
  policy: RateLimitPolicy,
  nowMs: number,
  options: {
    mode?: "consume" | "peek";
    unconfiguredClient?: boolean;
    env?: Record<string, string | undefined>;
  } = {}
): RateLimitDecision {
  const mode = options.mode ?? "consume";
  const env = options.env ?? process.env;

  if (policy.failureMode === "fail_closed") {
    // Allow bounded in-memory fallback ONLY when the service-role client is intentionally
    // unconfigured in non-production (local dev/tests) or when explicitly opted in for
    // single-instance hosting via RATE_LIMIT_ALLOW_MEMORY_FALLBACK=true.
    // Real DB errors, timeouts, malformed responses, or missing migrations ALWAYS fail closed.
    if (
      options.unconfiguredClient &&
      isMemoryFallbackAllowedWhenUnconfigured(env)
    ) {
      const mem =
        mode === "peek"
          ? peekSlidingWindowRateLimit(
              memoryKey,
              policy.limit,
              policy.windowSeconds * 1000,
              nowMs
            )
          : checkSlidingWindowRateLimit(
              memoryKey,
              policy.limit,
              policy.windowSeconds * 1000,
              nowMs
            );
      return {
        ...mem,
        backend: "memory",
        distributed: false,
      };
    }

    return {
      allowed: false,
      remaining: 0,
      retryAfterSeconds: Math.min(policy.windowSeconds, 30),
      backend: "fail_closed",
      distributed: false,
    };
  }

  if (policy.failureMode === "fail_open") {
    return {
      allowed: true,
      remaining: policy.limit,
      retryAfterSeconds: 0,
      backend: "fail_open",
      distributed: false,
    };
  }

  // "fallback_memory"
  const mem =
    mode === "peek"
      ? peekSlidingWindowRateLimit(
          memoryKey,
          policy.limit,
          policy.windowSeconds * 1000,
          nowMs
        )
      : checkSlidingWindowRateLimit(
          memoryKey,
          policy.limit,
          policy.windowSeconds * 1000,
          nowMs
        );
  return {
    ...mem,
    backend: "memory",
    distributed: false,
  };
}

/**
 * Enforces an authenticated user-scoped rate limit via PostgreSQL
 * `public.consume_user_rate_limit(p_action)` with risk-tiered failure handling.
 */
export async function enforceUserRateLimit(params: {
  supabase?: RateLimitRpcClient | null;
  userId: string;
  action: UserRateLimitAction;
  failureModeOverride?: RateLimitFailureMode;
  timeoutMs?: number;
  nowMs?: number;
}): Promise<RateLimitDecision> {
  const basePolicy = USER_RATE_LIMIT_POLICIES[params.action];
  if (!basePolicy) {
    return {
      allowed: false,
      remaining: 0,
      retryAfterSeconds: 30,
      backend: "fail_closed",
      distributed: false,
    };
  }
  const policy: RateLimitPolicy = params.failureModeOverride
    ? { ...basePolicy, failureMode: params.failureModeOverride }
    : basePolicy;
  const nowMs = params.nowMs ?? Date.now();
  const memoryKey = `u:${policy.action}:${params.userId}`;

  if (
    policy.preferredBackend === "postgres" &&
    params.supabase &&
    typeof params.supabase.rpc === "function"
  ) {
    try {
      const rpcRes = await callRpcWithTimeout(
        params.supabase,
        "consume_user_rate_limit",
        { p_action: policy.action },
        params.timeoutMs ?? DEFAULT_RATE_LIMIT_RPC_TIMEOUT_MS
      );
      if (!rpcRes?.error) {
        const parsed = parseRpcRow(rpcRes?.data);
        if (parsed) {
          return {
            ...parsed,
            backend: "postgres",
            distributed: true,
          };
        }
      }
    } catch {
      // Fall through to configured failure mode
    }
  }

  return handleBackendFailure(memoryKey, policy, nowMs, { mode: "consume" });
}

/**
 * Enforces a server-scoped (IP / email / room) rate limit via `service_role`-only
 * `public.consume_server_rate_limit(...)` when available, with risk-tiered failure handling.
 */
export async function enforceServerRateLimit(params: {
  action: ServerRateLimitAction;
  subjectHash: string;
  serviceClient?: RateLimitRpcClient | null;
  failureModeOverride?: RateLimitFailureMode;
  env?: Record<string, string | undefined>;
  timeoutMs?: number;
  nowMs?: number;
}): Promise<RateLimitDecision> {
  const basePolicy = SERVER_RATE_LIMIT_POLICIES[params.action];
  if (!basePolicy) {
    return {
      allowed: false,
      remaining: 0,
      retryAfterSeconds: 30,
      backend: "fail_closed",
      distributed: false,
    };
  }
  const policy: RateLimitPolicy = params.failureModeOverride
    ? { ...basePolicy, failureMode: params.failureModeOverride }
    : basePolicy;
  const env = params.env ?? process.env;
  const nowMs = params.nowMs ?? Date.now();
  const normalizedSubject = (params.subjectHash || "unknown").trim().toLowerCase();
  const memoryKey = `s:${policy.action}:${normalizedSubject}`;

  if (policy.preferredBackend === "memory") {
    const mem = checkSlidingWindowRateLimit(
      memoryKey,
      policy.limit,
      policy.windowSeconds * 1000,
      nowMs
    );
    return {
      ...mem,
      backend: "memory",
      distributed: false,
    };
  }

  const client =
    params.serviceClient !== undefined
      ? params.serviceClient
      : getServiceRoleRateLimitClient(env);

  if (!client || typeof client.rpc !== "function") {
    return handleBackendFailure(memoryKey, policy, nowMs, {
      mode: "consume",
      unconfiguredClient: true,
      env,
    });
  }

  try {
    const rpcRes = await callRpcWithTimeout(
      client,
      "consume_server_rate_limit",
      {
        p_namespace: policy.action,
        p_subject_hash: normalizedSubject,
        p_limit: policy.limit,
        p_window_seconds: policy.windowSeconds,
      },
      params.timeoutMs ?? DEFAULT_RATE_LIMIT_RPC_TIMEOUT_MS
    );
    if (!rpcRes?.error) {
      const parsed = parseRpcRow(rpcRes?.data);
      if (parsed) {
        return {
          ...parsed,
          backend: "postgres",
          distributed: true,
        };
      }
    }
  } catch {
    // Fall through to configured failure mode
  }

  return handleBackendFailure(memoryKey, policy, nowMs, {
    mode: "consume",
    unconfiguredClient: false,
    env,
  });
}

/**
 * Convenience wrapper for IP-scoped rate limiting from a request's Headers.
 * Automatically extracts client IP via trusted proxy config and hashes it before storage.
 */
export async function enforceIpRateLimit(params: {
  action: ServerRateLimitAction;
  headers: Pick<Headers, "get">;
  serviceClient?: RateLimitRpcClient | null;
  env?: Record<string, string | undefined>;
  failureModeOverride?: RateLimitFailureMode;
  timeoutMs?: number;
  nowMs?: number;
}): Promise<RateLimitDecision> {
  const env = params.env ?? process.env;
  const rawIp = getClientIdentifier(params.headers, env);
  const subjectHash = hashRateLimitSubject("ip", rawIp, env);
  return enforceServerRateLimit({
    action: params.action,
    subjectHash,
    serviceClient: params.serviceClient,
    failureModeOverride: params.failureModeOverride,
    env,
    timeoutMs: params.timeoutMs,
    nowMs: params.nowMs,
  });
}

/**
 * Peeks at a failed-attempt-only rate limit (e.g., private Watch Together invite codes)
 * without incrementing the counter, so valid attempts are never penalized.
 * Honors each policy's `failureMode` (including `fail_closed` on DB outage/timeout).
 */
export async function peekFailedAttemptRateLimit(params: {
  action: ServerRateLimitAction;
  subjectHash: string;
  serviceClient?: RateLimitRpcClient | null;
  failureModeOverride?: RateLimitFailureMode;
  env?: Record<string, string | undefined>;
  timeoutMs?: number;
  nowMs?: number;
}): Promise<RateLimitDecision> {
  const basePolicy = SERVER_RATE_LIMIT_POLICIES[params.action];
  if (!basePolicy) {
    return {
      allowed: false,
      remaining: 0,
      retryAfterSeconds: 30,
      backend: "fail_closed",
      distributed: false,
    };
  }
  const policy: RateLimitPolicy = params.failureModeOverride
    ? { ...basePolicy, failureMode: params.failureModeOverride }
    : basePolicy;
  const env = params.env ?? process.env;
  const nowMs = params.nowMs ?? Date.now();
  const normalizedSubject = (params.subjectHash || "unknown").trim().toLowerCase();
  const memoryKey = `s:${policy.action}:${normalizedSubject}`;

  const client =
    params.serviceClient !== undefined
      ? params.serviceClient
      : getServiceRoleRateLimitClient(env);

  if (!client || typeof client.rpc !== "function") {
    return handleBackendFailure(memoryKey, policy, nowMs, {
      mode: "peek",
      unconfiguredClient: true,
      env,
    });
  }

  try {
    const rpcRes = await callRpcWithTimeout(
      client,
      "peek_server_rate_limit",
      {
        p_namespace: policy.action,
        p_subject_hash: normalizedSubject,
        p_limit: policy.limit,
      },
      params.timeoutMs ?? DEFAULT_RATE_LIMIT_RPC_TIMEOUT_MS
    );
    if (!rpcRes?.error) {
      const parsed = parseRpcRow(rpcRes?.data);
      if (parsed) {
        return {
          ...parsed,
          backend: "postgres",
          distributed: true,
        };
      }
    }
  } catch {
    // Fall through to configured failure mode
  }

  return handleBackendFailure(memoryKey, policy, nowMs, {
    mode: "peek",
    unconfiguredClient: false,
    env,
  });
}

/**
 * Records a failed attempt against a failed-attempt-only rate limit.
 */
export async function recordFailedAttemptRateLimit(params: {
  action: ServerRateLimitAction;
  subjectHash: string;
  serviceClient?: RateLimitRpcClient | null;
  failureModeOverride?: RateLimitFailureMode;
  env?: Record<string, string | undefined>;
  timeoutMs?: number;
  nowMs?: number;
}): Promise<RateLimitDecision> {
  return enforceServerRateLimit({
    action: params.action,
    subjectHash: params.subjectHash,
    serviceClient: params.serviceClient,
    failureModeOverride: params.failureModeOverride,
    env: params.env,
    timeoutMs: params.timeoutMs,
    nowMs: params.nowMs,
  });
}

/**
 * Formats a consistent, user-friendly cooldown message for rate-limited actions.
 */
export function formatRateLimitError(
  retryAfterSeconds: number,
  actionLabel = "requests"
): string {
  const secs = Math.max(1, Math.ceil(retryAfterSeconds || 1));
  if (secs >= 60) {
    const mins = Math.ceil(secs / 60);
    return `Too many ${actionLabel}. Please wait about ${mins} ${mins === 1 ? "minute" : "minutes"} before trying again.`;
  }
  return `Too many ${actionLabel}. Please wait ${secs} ${secs === 1 ? "second" : "seconds"} before trying again.`;
}
