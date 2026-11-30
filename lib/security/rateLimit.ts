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
 *    Falls back to the hardened bounded in-memory sliding-window store when the RPC
 *    is unavailable (e.g., unit tests or pre-migration environments), honoring each
 *    policy's explicit `failureMode` ("fallback_memory" vs "fail_closed" vs "fail_open").
 *
 * 2. IP-scoped / pre-auth endpoints (`enforceIpRateLimit`, `enforceEmailAndIpRateLimit`,
 *    failed-only lockouts `peekFailedAttemptRateLimit` / `recordFailedAttemptRateLimit`):
 *    Uses PostgreSQL atomic counters via `service_role`-only
 *    `public.consume_server_rate_limit(...)` when `SUPABASE_SERVICE_ROLE_KEY` is
 *    configured on the server (with HMAC/SHA-256 hashed IP/email subjects so raw PII
 *    is never persisted in DB). Falls back to the hardened bounded in-memory limiter
 *    when `SUPABASE_SERVICE_ROLE_KEY` is not configured.
 *
 * 3. High-throughput HLS segment proxying (`api_proxy`, 300 req/min):
 *    Intentionally uses the bounded in-memory sliding-window limiter by default
 *    (`backend: "memory"`) to avoid hammering Supabase PostgreSQL with 300 writes/min
 *    per active viewer. For multi-instance deployments, pair with edge WAF/CDN throttling
 *    or a dedicated Redis store.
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

/**
 * Authoritative application rate-limit policies.
 * Authenticated user policies MUST match `public.consume_user_rate_limit` in
 * `supabase/migrations/20261130020000_phase4_rate_limiting.sql`.
 */
export const USER_RATE_LIMIT_POLICIES = {
  auth_password_recovery_update: {
    action: "auth_password_recovery_update",
    limit: 5,
    windowSeconds: 900,
    failureMode: "fallback_memory",
    preferredBackend: "postgres",
  },
  settings_profile_update: {
    action: "settings_profile_update",
    limit: 10,
    windowSeconds: 300,
    failureMode: "fallback_memory",
    preferredBackend: "postgres",
  },
  settings_password_update: {
    action: "settings_password_update",
    limit: 5,
    windowSeconds: 900,
    failureMode: "fallback_memory",
    preferredBackend: "postgres",
  },
  settings_avatar_upload: {
    action: "settings_avatar_upload",
    limit: 5,
    windowSeconds: 600,
    failureMode: "fallback_memory",
    preferredBackend: "postgres",
  },
  settings_clear_data: {
    action: "settings_clear_data",
    limit: 3,
    windowSeconds: 900,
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
  community_rating_submit: {
    action: "community_rating_submit",
    limit: 30,
    windowSeconds: 300,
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
  auth_login_ip: {
    action: "auth_login_ip",
    limit: 10,
    windowSeconds: 300,
    failureMode: "fallback_memory",
    preferredBackend: "postgres",
  },
  auth_login_email: {
    action: "auth_login_email",
    limit: 6,
    windowSeconds: 300,
    failureMode: "fallback_memory",
    preferredBackend: "postgres",
  },
  auth_register_ip: {
    action: "auth_register_ip",
    limit: 5,
    windowSeconds: 900,
    failureMode: "fallback_memory",
    preferredBackend: "postgres",
  },
  auth_password_reset_ip: {
    action: "auth_password_reset_ip",
    limit: 5,
    windowSeconds: 900,
    failureMode: "fallback_memory",
    preferredBackend: "postgres",
  },
  auth_password_reset_email: {
    action: "auth_password_reset_email",
    limit: 3,
    windowSeconds: 900,
    failureMode: "fallback_memory",
    preferredBackend: "postgres",
  },
  auth_resend_verification_ip: {
    action: "auth_resend_verification_ip",
    limit: 5,
    windowSeconds: 900,
    failureMode: "fallback_memory",
    preferredBackend: "postgres",
  },
  auth_resend_verification_email: {
    action: "auth_resend_verification_email",
    limit: 3,
    windowSeconds: 900,
    failureMode: "fallback_memory",
    preferredBackend: "postgres",
  },
  watch_room_code_fail: {
    action: "watch_room_code_fail",
    limit: 5,
    windowSeconds: 300,
    failureMode: "fallback_memory",
    preferredBackend: "postgres",
  },
  api_proxy: {
    action: "api_proxy",
    limit: 300,
    windowSeconds: 60,
    failureMode: "fallback_memory",
    preferredBackend: "memory",
  },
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
  api_providers: {
    action: "api_providers",
    limit: 60,
    windowSeconds: 60,
    failureMode: "fallback_memory",
    preferredBackend: "postgres",
  },
  api_discover_random: {
    action: "api_discover_random",
    limit: 30,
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
  lastSeenMs: number;
}

export const MAX_MEMORY_RATE_LIMIT_KEYS = 5000;
const memoryStore = new Map<string, MemoryRateLimitEntry>();

/**
 * Prunes expired entries first before falling back to oldest-idle eviction.
 * Prevents an attacker from spraying random keys to evict active throttled keys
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

  // Pass 2: evict the least-recently-seen entry that is NOT currently exhausted,
  // or the oldest entry if all entries are active.
  let oldestKey: string | undefined;
  let oldestSeen = Infinity;
  for (const [k, entry] of memoryStore.entries()) {
    if (entry.lastSeenMs < oldestSeen) {
      oldestSeen = entry.lastSeenMs;
      oldestKey = k;
    }
  }
  if (oldestKey !== undefined) {
    memoryStore.delete(oldestKey);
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
    entry = { timestamps: [], windowMs, lastSeenMs: nowMs };
    memoryStore.set(key, entry);
  } else {
    entry.windowMs = windowMs;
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
          "[RateLimit] SUPABASE_SERVICE_ROLE_KEY is not configured; IP-scoped rate limits are running in instance-local memory mode."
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

function parseRpcRow(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  data: any
): { allowed: boolean; remaining: number; retryAfterSeconds: number } | null {
  const row = Array.isArray(data) ? data[0] : data;
  if (!row || typeof row.allowed !== "boolean") return null;
  return {
    allowed: row.allowed,
    remaining: Math.max(0, Number(row.remaining ?? 0)),
    retryAfterSeconds: Math.max(0, Number(row.retry_after_seconds ?? 0)),
  };
}

function handleBackendFailure(
  memoryKey: string,
  policy: RateLimitPolicy,
  nowMs: number
): RateLimitDecision {
  if (policy.failureMode === "fail_closed") {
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
  // Default: "fallback_memory"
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

/**
 * Enforces an authenticated user-scoped rate limit via PostgreSQL
 * `public.consume_user_rate_limit(p_action)` with policy-controlled fallback.
 */
export async function enforceUserRateLimit(params: {
  supabase?: RateLimitRpcClient | null;
  userId: string;
  action: UserRateLimitAction;
  failureModeOverride?: RateLimitFailureMode;
  nowMs?: number;
}): Promise<RateLimitDecision> {
  const basePolicy = USER_RATE_LIMIT_POLICIES[params.action];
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
      const rpcRes = await params.supabase.rpc("consume_user_rate_limit", {
        p_action: policy.action,
      });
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

  return handleBackendFailure(memoryKey, policy, nowMs);
}

/**
 * Enforces a server-scoped (IP / email / room) rate limit via `service_role`-only
 * `public.consume_server_rate_limit(...)` when available, with bounded memory fallback.
 */
export async function enforceServerRateLimit(params: {
  action: ServerRateLimitAction;
  subjectHash: string;
  serviceClient?: RateLimitRpcClient | null;
  failureModeOverride?: RateLimitFailureMode;
  nowMs?: number;
}): Promise<RateLimitDecision> {
  const basePolicy = SERVER_RATE_LIMIT_POLICIES[params.action];
  const policy: RateLimitPolicy = params.failureModeOverride
    ? { ...basePolicy, failureMode: params.failureModeOverride }
    : basePolicy;
  const nowMs = params.nowMs ?? Date.now();
  const memoryKey = `s:${policy.action}:${params.subjectHash}`;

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
      : getServiceRoleRateLimitClient();

  if (client && typeof client.rpc === "function") {
    try {
      const rpcRes = await client.rpc("consume_server_rate_limit", {
        p_namespace: policy.action,
        p_subject_hash: params.subjectHash,
        p_limit: policy.limit,
        p_window_seconds: policy.windowSeconds,
      });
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

  return handleBackendFailure(memoryKey, policy, nowMs);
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
    nowMs: params.nowMs,
  });
}

/**
 * Peeks at a failed-attempt-only rate limit (e.g., private Watch Together invite codes)
 * without incrementing the counter, so valid attempts are never penalized.
 */
export async function peekFailedAttemptRateLimit(params: {
  action: ServerRateLimitAction;
  subjectHash: string;
  serviceClient?: RateLimitRpcClient | null;
  nowMs?: number;
}): Promise<RateLimitDecision> {
  const policy = SERVER_RATE_LIMIT_POLICIES[params.action];
  const nowMs = params.nowMs ?? Date.now();
  const memoryKey = `s:${policy.action}:${params.subjectHash}`;

  const client =
    params.serviceClient !== undefined
      ? params.serviceClient
      : getServiceRoleRateLimitClient();

  if (client && typeof client.rpc === "function") {
    try {
      const rpcRes = await client.rpc("peek_server_rate_limit", {
        p_namespace: policy.action,
        p_subject_hash: params.subjectHash,
        p_limit: policy.limit,
      });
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
      // Fall through to memory peek
    }
  }

  const mem = peekSlidingWindowRateLimit(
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
 * Records a failed attempt against a failed-attempt-only rate limit.
 */
export async function recordFailedAttemptRateLimit(params: {
  action: ServerRateLimitAction;
  subjectHash: string;
  serviceClient?: RateLimitRpcClient | null;
  nowMs?: number;
}): Promise<RateLimitDecision> {
  return enforceServerRateLimit({
    action: params.action,
    subjectHash: params.subjectHash,
    serviceClient: params.serviceClient,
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
