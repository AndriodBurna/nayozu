# Nayozu Rate-Limiting & Abuse Protection Architecture

This document describes Nayozu's rate-limiting architecture, client IP trust model, per-endpoint thresholds, failure semantics, and operational requirements for multi-instance deployments.

---

## 1. Architecture Overview

Nayozu uses a **hybrid PostgreSQL + bounded in-memory sliding-window** rate-limiting architecture designed for near-zero-budget deployments on Next.js + Supabase without requiring paid external infrastructure (such as Redis or Upstash):

1. **Authenticated user-scoped Server Actions (`enforceUserRateLimit`)**
   - Backed by PostgreSQL atomic counters in `public.rate_limit_buckets` via `public.consume_user_rate_limit(p_action text)` (migration `supabase/migrations/20261130020000_phase4_rate_limiting.sql`).
   - **Distributed & atomic** across multiple server instances once the migration is applied, using zero additional secrets (reuses the caller's authenticated Supabase session).
   - **Abuse-resistant RPC design**: derives subject strictly from `auth.uid()`, enforces an immutable server-side action allowlist and fixed thresholds/windows inside PostgreSQL, and revokes all direct table access on `public.rate_limit_buckets` from `public`, `anon`, and `authenticated`.
   - Falls back to the bounded in-memory sliding-window store if the RPC is unavailable (pre-migration environments or transient DB failures), respecting each policy's configured `failureMode`.

2. **IP-scoped & pre-auth endpoints (`enforceIpRateLimit`, `enforceServerRateLimit`, failed-attempt lockouts)**
   - Backed by PostgreSQL atomic counters via `service_role`-only RPCs (`public.consume_server_rate_limit`, `public.peek_server_rate_limit`) when server-only `SUPABASE_SERVICE_ROLE_KEY` is configured.
   - Subjects (IP addresses, normalized emails, room+actor pairs) are hashed via HMAC-SHA256 / SHA-256 (`hashRateLimitSubject`) before storage so raw PII is never persisted in `public.rate_limit_buckets`.
   - `consume_server_rate_limit`, `peek_server_rate_limit`, `_internal_consume_rate_limit`, and `cleanup_expired_rate_limit_buckets` are strictly revoked from `public`, `anon`, and `authenticated` (`service_role` only).
   - **Important limitation**: When `SUPABASE_SERVICE_ROLE_KEY` is not configured (or before migration deployment), IP-scoped and pre-auth limits run in **instance-local memory mode** and are not shared across multiple server instances.

3. **High-throughput HLS media segment proxy (`/api/anime-sdk/proxy`)**
   - Deliberately runs on the **bounded in-memory sliding-window limiter** (`preferredBackend: "memory"`, 300 req/60s per IP) to prevent video segment playback from saturating PostgreSQL with hundreds of writes per minute per viewer.
   - For multi-instance deployments, pair `/api/anime-sdk/proxy` with edge WAF/CDN rate limiting (Cloudflare/Vercel) or an external Redis/Upstash store.

---

## 2. Client IP Identification & Proxy Trust

Implemented canonically in `lib/security/clientIdentity.ts` (and mirrored in `lib/services/animeSdkProxy.ts`):

- **`TRUSTED_PROXY_PROVIDER`** controls which proxy headers are trusted so attackers cannot forge headers belonging to a different edge platform (for example, sending a spoofed `CF-Connecting-IP` header to a Vercel deployment):
  - `vercel` *(auto-detected when `VERCEL=1`)*: trusts `x-vercel-forwarded-for` (rightmost edge-appended IP), fallback `x-real-ip`. Ignores `cf-connecting-ip`, `fly-client-ip`, and arbitrary `x-forwarded-for`.
  - `cloudflare` *(auto-detected when `CF_PAGES` is set)*: trusts only `cf-connecting-ip`.
  - `fly` *(auto-detected when `FLY_APP_NAME` is set)*: trusts only `fly-client-ip`.
  - `nginx`: trusts `x-real-ip`, fallback rightmost trusted `x-forwarded-for` hop.
  - `xff`: trusts only rightmost `TRUST_PROXY_HOPS` entry in `x-forwarded-for`.
  - `none` *(or `TRUST_PROXY_HOPS=0`)*: trusts no forwarded headers and returns `"local"`.
  - `auto`: auto-detects Vercel/Fly/Cloudflare or `TRUST_PROXY_HOPS=0`; otherwise falls back to platform single-IP headers and rightmost `x-forwarded-for` hop for local/custom reverse-proxy setups.
- **IPv4-mapped IPv6 normalization**: `::ffff:203.0.113.50` is normalized to `203.0.113.50` so callers cannot double their quota by switching IP representations.

---

## 3. Endpoint & Action Rate Limits

### Authenticated User-Scoped Actions (`consume_user_rate_limit`)

| Action Key | Caller | Limit / Window | Failure Mode |
|---|---|---|---|
| `auth_password_recovery_update` | `resetPasswordWithRecoveryAction` | 5 / 15 min | `fallback_memory` |
| `settings_profile_update` | `updateProfileSettingsAction` | 10 / 5 min | `fallback_memory` |
| `settings_password_update` | `updatePasswordAction` | 5 / 15 min | `fallback_memory` |
| `settings_avatar_upload` | `uploadAvatarAction` | 5 / 10 min | `fallback_memory` |
| `settings_clear_data` | `clearAccountDataAction` | 3 / 15 min | `fallback_memory` |
| `friends_search` | `searchUsersForFriendsAction` | 30 / 60 s | `fallback_memory` |
| `friends_request` | `sendFriendRequestAction` | 15 / 10 min | `fallback_memory` |
| `watch_room_create` | `createWatchRoomAction` | 6 / 10 min | `fallback_memory` |
| `watch_room_chat` | `sendWatchRoomChatAction` | 20 / 60 s | `fallback_memory` |
| `watch_room_invite` | `sendWatchRoomInvitationAction` | 15 / 10 min | `fallback_memory` |
| `community_discussion_create` | `createDiscussionAction` / `createCommunityPostAction` | 6 / 10 min | `fallback_memory` |
| `community_reply_create` | `createDiscussionReplyAction` / `createCommunityReplyAction` | 20 / 5 min | `fallback_memory` |
| `community_comment_create` | `createMediaCommentAction` | 20 / 5 min | `fallback_memory` |
| `community_review_upsert` | `upsertReviewAction` | 10 / 10 min | `fallback_memory` |
| `community_rating_submit` | `submitRatingAction` | 30 / 5 min | `fallback_memory` |
| `community_report_submit` | `submitContentReportAction` | 10 / 15 min | `fallback_memory` |
| `community_reaction_toggle` | `toggleReactionAction` | 60 / 60 s | `fail_open` |

### IP-Scoped / Pre-Auth Endpoints (`consume_server_rate_limit` / memory fallback)

| Action Key | Endpoint / Action | Identifier | Limit / Window | Preferred Backend | Failure Mode |
|---|---|---|---|---|---|
| `auth_login_ip` / `auth_login_email` | `loginUserAction` | Hashed IP + hashed email | 10 / 5 min (IP), 6 / 5 min (email) | `postgres` (`service_role`) | `fallback_memory` |
| `auth_register_ip` | `registerUserAction` | Hashed IP | 5 / 15 min | `postgres` (`service_role`) | `fallback_memory` |
| `auth_password_reset_ip` / `_email` | `requestPasswordResetAction` | Hashed IP + hashed email | 5 / 15 min (IP), 3 / 15 min (email) | `postgres` (`service_role`) | `fallback_memory` |
| `auth_resend_verification_ip` / `_email` | `resendVerificationEmailAction` | Hashed IP + hashed email | 5 / 15 min (IP), 3 / 15 min (email) | `postgres` (`service_role`) | `fallback_memory` |
| `watch_room_code_fail` | `verifyWatchRoomAccessAction` | Hashed `(userId OR hashed IP) + roomId` | 5 failed attempts / 5 min | `postgres` (`service_role`, peek + record on failure) | `fallback_memory` |
| `api_resolve` | `GET /api/anime-sdk/resolve` | Hashed IP | 20 / 60 s | `postgres` (`service_role`) | `fallback_memory` |
| `api_search` | `GET /api/anime-sdk/search` | Hashed IP | 30 / 60 s | `postgres` (`service_role`) | `fallback_memory` |
| `api_stream` | `GET /api/anime-sdk/stream` | Hashed IP | 40 / 60 s | `postgres` (`service_role`) | `fallback_memory` |
| `api_providers` | `GET /api/anime-sdk/providers` | Hashed IP | 60 / 60 s | `postgres` (`service_role`) | `fallback_memory` |
| `api_discover_random` | `GET /discover/random` | Hashed IP | 30 / 60 s | `postgres` (`service_role`) | `fallback_memory` |
| `api_proxy` | `GET/HEAD /api/anime-sdk/proxy` | Hashed IP | 300 / 60 s | `memory` (intentional) | `fallback_memory` |

---

## 4. Storage Cleanup & Bounded Growth

- **PostgreSQL (`public.rate_limit_buckets`)**:
  - Indexed on `window_ends_at` (`idx_rate_limit_buckets_window_ends_at`).
  - `_internal_consume_rate_limit` opportunistically purges up to 500 buckets expired >15 minutes ago (~2% of calls).
  - `public.cleanup_expired_rate_limit_buckets(p_batch_size integer default 1000)` (`service_role` only) is provided for scheduled maintenance (e.g., `pg_cron` or periodic maintenance job).
- **In-memory fallback store**:
  - Strictly bounded at `MAX_MEMORY_RATE_LIMIT_KEYS = 5000`.
  - Evicts **expired entries first** before falling back to least-recently-seen eviction, preventing key-spray attacks from evicting active throttled keys.

---

## 5. Environment Configuration & Multi-Instance Requirements

1. **Apply migration** `supabase/migrations/20261130020000_phase4_rate_limiting.sql` to staging/production Supabase (enables distributed user-scoped rate limiting immediately).
2. **Set `TRUSTED_PROXY_PROVIDER`** explicitly in production (`vercel`, `cloudflare`, `fly`, `nginx`, `xff`, or `none`) and `TRUST_PROXY_HOPS` if using `nginx`/`xff`.
3. **Set `RATE_LIMIT_HASH_SECRET`** (32+ random hex bytes) so IP/email hashes are keyed HMAC-SHA256 digests.
4. **Optional for distributed IP/pre-auth limits**: Set server-only `SUPABASE_SERVICE_ROLE_KEY` in hosting secrets (never `NEXT_PUBLIC_`). Without it, IP/pre-auth endpoints fall back to instance-local memory limits.
5. **For high-scale multi-instance `/api/anime-sdk/proxy` throttling**: Configure Cloudflare/Vercel WAF rate-limiting rules on `/api/anime-sdk/proxy` (free/included tier on Cloudflare) or introduce a shared Redis/Upstash store behind `lib/security/rateLimit.ts`.
