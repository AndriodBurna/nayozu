# Nayozu Rate-Limiting & Abuse Protection Architecture

This document describes Nayozu's rate-limiting architecture, client IP trust model, risk-tiered failure policies, SQL security controls, hashing/privacy guarantees, and operational requirements for single-instance vs. multi-instance deployments.

---

## 1. Architecture Overview

Nayozu uses a **hybrid PostgreSQL + bounded in-memory sliding-window** architecture built for near-zero-budget deployments on Next.js + Supabase without paid external Redis infrastructure:

1. **Distributed Authenticated User-Scoped Actions (`enforceUserRateLimit`)**
   - Backed by PostgreSQL atomic counters in `public.rate_limit_buckets` via `public.consume_user_rate_limit(p_action text)` (migration `supabase/migrations/20261130020000_phase4_rate_limiting.sql`).
   - **Distributed & atomic across server instances** once the migration is applied, using the caller's authenticated Supabase session (no service-role key required).
   - **Abuse-resistant RPC design**: derives subject strictly from `auth.uid()`, enforces an immutable server-side action allowlist and fixed limits/windows inside PostgreSQL, uses timezone-independent `now()` (`timestamptz`), and revokes all direct privileges on `public.rate_limit_buckets` from `public`, `anon`, and `authenticated`.
   - Enforces a `2500ms` RPC timeout so a hung database connection degrades deterministically according to each policy's `failureMode`.

2. **Distributed IP-Scoped & Pre-Auth Endpoints (`enforceIpRateLimit`, `enforceServerRateLimit`, failed-attempt lockouts)**
   - Backed by PostgreSQL atomic counters via `service_role`-only RPCs (`public.consume_server_rate_limit`, `public.peek_server_rate_limit`) when server-only `SUPABASE_SERVICE_ROLE_KEY` is configured.
   - Subjects (canonicalized IPs, normalized emails, room+actor pairs) are hashed via keyed HMAC-SHA256 (`hashRateLimitSubject`, 128-bit hex digest) before storage so raw PII or invite codes are never persisted in `public.rate_limit_buckets` or logged.
   - `_internal_consume_rate_limit`, `consume_server_rate_limit`, `peek_server_rate_limit`, and `cleanup_expired_rate_limit_buckets` are strictly revoked from `public`, `anon`, and `authenticated` (`service_role` only).

3. **Intentionally Instance-Local High-Throughput Media Proxy (`/api/anime-sdk/proxy`)**
   - Deliberately runs on the **bounded in-memory sliding-window limiter** (`preferredBackend: "memory"`, 300 req/60s per hashed IP) to avoid issuing hundreds of PostgreSQL writes per minute per active HLS viewer.
   - **Explicitly instance-local (not distributed across replicas).**
   - **Free / zero-budget multi-instance edge hardening options**:
     - **Cloudflare Free Plan WAF Rate Limiting Rule**: Cloudflare Free includes 1 custom rate-limiting rule (IP-based, 10-second counting period). Configure a rule matching `URI Path equals /api/anime-sdk/proxy` (e.g., > 60 requests / 10s per IP → Block/429) at the CDN edge before requests hit Next.js instances.
     - **Vercel Firewall (Hobby/Pro)**: Configure a custom WAF rate-limit or bot-mitigation rule on `/api/anime-sdk/proxy` when hosted on Vercel.

---

## 2. Client IP Identification & Proxy Trust (`lib/security/clientIdentity.ts`)

`lib/security/clientIdentity.ts` is the single canonical source of truth (re-exported by `lib/services/animeSdkProxy.ts` to prevent drift):

### Trusted Proxy Providers (`TRUSTED_PROXY_PROVIDER`)

| Value | Trusted Header(s) | Ignored Headers |
|---|---|---|
| `cloudflare` *(auto when `CF_PAGES` set)* | Single-IP `cf-connecting-ip` only | `x-vercel-forwarded-for`, `fly-client-ip`, `x-real-ip`, `x-forwarded-for` |
| `vercel` *(auto when `VERCEL=1`/`true`)* | Rightmost `x-vercel-forwarded-for`, fallback single-IP `x-real-ip` | `cf-connecting-ip`, `fly-client-ip`, `x-forwarded-for` |
| `fly` *(auto when `FLY_APP_NAME` set)* | Single-IP `fly-client-ip` only | `cf-connecting-ip`, `x-vercel-forwarded-for`, `x-real-ip`, `x-forwarded-for` |
| `nginx` | Single-IP `x-real-ip`, fallback `x-forwarded-for` at `N - TRUST_PROXY_HOPS` | `cf-connecting-ip`, `x-vercel-forwarded-for`, `fly-client-ip` |
| `xff` *(auto when `TRUST_PROXY_HOPS` is 1..10)* | `x-forwarded-for` strictly at `N - TRUST_PROXY_HOPS` | All other headers |
| `none` *(or `TRUST_PROXY_HOPS=0`, or unrecognized provider typo)* | **None** — always returns `"local"` | All forwarded headers |
| `auto` | Auto-detects `VERCEL`, `FLY_APP_NAME`, `CF_PAGES`, `TRUST_PROXY_HOPS`. **In `NODE_ENV=production` on an unrecognized host without `TRUST_PROXY_HOPS`, fails safe to `"none"`** (never trusts spoofable headers). | Platform headers from other providers |

### Mathematical Verification of `TRUST_PROXY_HOPS`

For $H = \text{TRUST\_PROXY\_HOPS}$ trusted reverse proxies in front of Nayozu (`Client -> Proxy_1 -> ... -> Proxy_H -> App`), each proxy appends the peer IP to the right of `X-Forwarded-For`:

```text
X-Forwarded-For: [attackerSpoof_1, ...], realClientIp, proxy_1, ..., proxy_{H-1}
Index:                                   N - H         N - H + 1     N - 1
```

- `extractXffTrustedHopIp` splits the **raw** comma-separated list (length $N$) *before* IP validation so a malformed token can never shift selection leftward into attacker-controlled entries.
- If $N < H$ (for example, a direct request bypassing a reverse proxy), it returns `null` → `"local"` rather than falling back to index `0` (which could be attacker-spoofed).
- Otherwise it validates strictly `rawParts[N - H]`.

### IPv4 & IPv6 Canonicalization

`normalizeValidatedIp` (also applied inside `hashRateLimitSubject("ip", ...)`):
- Strips safe port suffixes (`203.0.113.50:54321`, `[2001:db8::1]:443`) and rejects whitespace, commas, control characters, and IPv6 zone IDs (`%eth0`).
- Collapses **all** IPv4-mapped IPv6 forms (`::ffff:203.0.113.50`, `0:0:0:0:0:ffff:203.0.113.50`, `::ffff:cb00:7132`) to canonical dotted IPv4 (`203.0.113.50`).
- Formats all IPv6 addresses into canonical RFC 5952 compressed lowercase (`2001:0db8:0000:0000::0001` → `2001:db8::1`), preventing attackers from multiplying quotas via alternate IP syntax.

---

## 3. Risk-Tiered Failure & Fallback Semantics

Nayozu does **not** use a blanket failure policy. Every action is classified into one of three tiers:

| Failure Mode | Behavior on DB Error / RPC Timeout (2.5s) / Malformed Response / Unapplied Migration | Behavior if `SUPABASE_SERVICE_ROLE_KEY` Unset |
|---|---|---|
| **`fail_closed`** | **Blocks request immediately** (`allowed: false`, `backend: "fail_closed"`). Never silently downgrades across instances. | **Production**: blocks (`fail_closed`) unless `RATE_LIMIT_ALLOW_MEMORY_FALLBACK=true` is explicitly set for single-instance hosting. **Non-production**: bounded in-memory limiter for local dev/tests. |
| **`fallback_memory`** | Degrades to **per-instance** bounded sliding-window memory limiter (`distributed: false`). Caps single-instance floods while keeping non-security features online. | Bounded per-instance memory limiter (`distributed: false`). |
| **`fail_open`** | Permits request (`allowed: true`, `backend: "fail_open"`). Reserved strictly for low-risk UX/read operations. | Permits request (`fail_open`). |

### What Happens If the Migration Is Not Applied Yet?
- **`fail_closed` user actions** (`settings_clear_data`, `settings_password_update`, `auth_password_recovery_update`, `settings_avatar_upload`) will **block** because `consume_user_rate_limit` returns PostgreSQL error `PGRST202`/`42883`. **Apply `20261130020000_phase4_rate_limiting.sql` before enabling production traffic to those flows.**
- **`fail_closed` server actions** (login, registration, password reset, resend verification, auth callback, Watch Together invite-code verification) will **block** when `SUPABASE_SERVICE_ROLE_KEY` is set (RPC missing → `fail_closed`) or in production when `SUPABASE_SERVICE_ROLE_KEY` is unset (unless `RATE_LIMIT_ALLOW_MEMORY_FALLBACK=true` is explicitly configured for single-instance hosting).
- **`fallback_memory` actions** degrade to process-local memory throttling (not shared across instances).
- **`fail_open` actions** permit traffic without blocking.

---

## 4. Complete Policy Inventory

### Authenticated User-Scoped Actions (`public.consume_user_rate_limit`)

| Action Key | Caller | Limit / Window | Failure Mode | Distributed (Post-Migration) |
|---|---|---|---|---|
| `auth_password_recovery_update` | `resetPasswordWithRecoveryAction` | 5 / 15 min | **`fail_closed`** | Yes (PG) |
| `settings_password_update` | `updatePasswordAction` | 5 / 15 min | **`fail_closed`** | Yes (PG) |
| `settings_avatar_upload` | `uploadAvatarAction` | 5 / 10 min | **`fail_closed`** | Yes (PG) |
| `settings_clear_data` | `clearAccountDataAction` | 3 / 15 min | **`fail_closed`** | Yes (PG) |
| `settings_profile_update` | `updateProfileSettingsAction` / `updateProfileVisibilityAction` | 10 / 5 min | `fallback_memory` | Yes (PG) |
| `settings_preferences_update` | `updateUserPreferencesAction` | 30 / 60 s | `fallback_memory` | Yes (PG) |
| `friends_search` | `searchUsersForFriendsAction` | 30 / 60 s | `fallback_memory` | Yes (PG) |
| `friends_request` | `sendFriendRequestAction` | 15 / 10 min | `fallback_memory` | Yes (PG) |
| `watch_room_create` | `createWatchRoomAction` | 6 / 10 min | `fallback_memory` | Yes (PG) |
| `watch_room_chat` | `sendWatchRoomChatAction` | 20 / 60 s | `fallback_memory` | Yes (PG) |
| `watch_room_invite` | `sendWatchRoomInvitationAction` | 15 / 10 min | `fallback_memory` | Yes (PG) |
| `community_discussion_create` | `createDiscussionAction` / `createCommunityPostAction` | 6 / 10 min | `fallback_memory` | Yes (PG) |
| `community_reply_create` | `createDiscussionReplyAction` / `createCommunityReplyAction` | 20 / 5 min | `fallback_memory` | Yes (PG) |
| `community_comment_create` | `createMediaCommentAction` | 20 / 5 min | `fallback_memory` | Yes (PG) |
| `community_review_upsert` | `upsertReviewAction` | 10 / 10 min | `fallback_memory` | Yes (PG) |
| `community_report_submit` | `submitContentReportAction` | 10 / 15 min | `fallback_memory` | Yes (PG) |
| `community_rating_submit` | `submitRatingAction` | 30 / 5 min | `fail_open` | Yes (PG) |
| `community_reaction_toggle` | `toggleReactionAction` | 60 / 60 s | `fail_open` | Yes (PG) |

### Server / IP / Pre-Auth Endpoints (`consume_server_rate_limit` & `peek_server_rate_limit`)

| Action Key | Endpoint / Action | Identifier | Limit / Window | Preferred Backend | Failure Mode | Distributed |
|---|---|---|---|---|---|---|
| `auth_login_ip` / `_email` | `loginUserAction` | Hashed IP + hashed email | 10 / 5m (IP), 6 / 5m (email) | `postgres` (`service_role`) | **`fail_closed`** | Yes (with service-role) |
| `auth_register_ip` | `registerUserAction` | Hashed IP | 5 / 15 min | `postgres` (`service_role`) | **`fail_closed`** | Yes (with service-role) |
| `auth_password_reset_ip` / `_email` | `requestPasswordResetAction` | Hashed IP + hashed email | 5 / 15m (IP), 3 / 15m (email) | `postgres` (`service_role`) | **`fail_closed`** | Yes (with service-role) |
| `auth_resend_verification_ip` / `_email` | `resendVerificationEmailAction` | Hashed IP + hashed email | 5 / 15m (IP), 3 / 15m (email) | `postgres` (`service_role`) | **`fail_closed`** | Yes (with service-role) |
| `auth_callback_ip` | `GET /auth/callback` & `/auth/confirm` | Hashed IP | 20 / 5 min | `postgres` (`service_role`) | **`fail_closed`** | Yes (with service-role) |
| `watch_room_code_fail` | `verifyWatchRoomAccessAction` | Hashed `(userId OR hashed IP) + roomId` | 5 failed / 5 min | `postgres` (`service_role`, peek + record) | **`fail_closed`** | Yes (with service-role) |
| `watch_room_code_actor` | `verifyWatchRoomAccessAction` | Hashed `(userId OR hashed IP)` across rooms | 15 failed / 15 min | `postgres` (`service_role`, peek + record) | **`fail_closed`** | Yes (with service-role) |
| `api_resolve` | `GET /api/anime-sdk/resolve` | Hashed IP | 20 / 60 s | `postgres` (`service_role`) | `fallback_memory` | Yes (with service-role) |
| `api_search` | `GET /api/anime-sdk/search` | Hashed IP | 30 / 60 s | `postgres` (`service_role`) | `fallback_memory` | Yes (with service-role) |
| `api_stream` | `GET /api/anime-sdk/stream` | Hashed IP | 40 / 60 s | `postgres` (`service_role`) | `fallback_memory` | Yes (with service-role) |
| `api_calendar_week` | `fetchCalendarWeekAction` | Hashed IP | 20 / 60 s | `postgres` (`service_role`) | `fallback_memory` | Yes (with service-role) |
| `api_providers` | `GET /api/anime-sdk/providers` | Hashed IP | 60 / 60 s | `postgres` (`service_role`) | `fail_open` | Yes (with service-role) |
| `api_discover_random` | `GET /discover/random` | Hashed IP | 30 / 60 s | `postgres` (`service_role`) | `fail_open` | Yes (with service-role) |
| `api_proxy` | `GET/HEAD /api/anime-sdk/proxy` | Hashed IP | 300 / 60 s | **`memory` (intentional)** | `fallback_memory` | **No (process-local)** |

---

## 5. Hashing, Secret Rotation & Privacy

- **`RATE_LIMIT_HASH_SECRET`**: Set a server-only random secret of **32+ characters** (`openssl rand -hex 32`). Never expose it to client code or `NEXT_PUBLIC_*`. If unset, falls back to `ANIMESDK_SIGN_SECRET`; if neither is set in production, emits a one-time warning and falls back to domain-separated SHA-256 (which is vulnerable to offline IPv4 reversal if database backups leak — always configure `RATE_LIMIT_HASH_SECRET` in production).
- **Secret Rotation**: Rotating `RATE_LIMIT_HASH_SECRET` requires no migration or dual-key logic. New requests hash to new bucket keys, and old buckets expire naturally within their window (≤ 15 minutes) and are purged automatically.
- **No Raw PII Storage**: Raw client IPs, emails, room IDs, and Watch Together invite codes are never stored in `public.rate_limit_buckets` and never logged in rate-limit error messages or warnings.

---

## 6. Storage Cleanup & Bounded Memory

- **PostgreSQL (`public.rate_limit_buckets`)**:
  - Indexed on `window_ends_at` (`idx_rate_limit_buckets_window_ends_at`).
  - `_internal_consume_rate_limit` opportunistically deletes up to 500 buckets expired > 15 minutes ago (~2% of calls).
  - `public.cleanup_expired_rate_limit_buckets(p_batch_size integer default 1000)` (`service_role` only) supports scheduled `pg_cron` or operational housekeeping.
- **In-Memory Fallback & `/api/anime-sdk/proxy` Store**:
  - Strictly bounded at `MAX_MEMORY_RATE_LIMIT_KEYS = 5000`.
  - Pass 1 evicts expired entries; Pass 2 evicts the oldest **non-exhausted** entry first, preventing 1-hit key-spray floods from evicting active throttled attackers.

---

## 7. Required Hosting Checklist & Safe Local Verification

### Production Hosting Checklist
1. Apply `supabase/migrations/20261130020000_phase4_rate_limiting.sql` to staging/production Supabase.
2. Set `TRUSTED_PROXY_PROVIDER` explicitly (`vercel`, `cloudflare`, `fly`, `nginx`, `xff`, or `none`) and `TRUST_PROXY_HOPS` if behind custom reverse proxies.
3. Set `RATE_LIMIT_HASH_SECRET` (`openssl rand -hex 32`).
4. Set server-only `SUPABASE_SERVICE_ROLE_KEY` for distributed IP/pre-auth rate limiting (or set `RATE_LIMIT_ALLOW_MEMORY_FALLBACK=true` **only** if intentionally deploying a single Node.js instance).
5. Add a free Cloudflare WAF Rate Limiting rule (or Vercel Firewall rule) on `/api/anime-sdk/proxy` for multi-instance edge throttling.

### Safe Local Verification (Zero Remote Supabase Traffic)
```bash
# Run unit + security + proxy-trust + failure-mode + SQL sync tests
node --test tests/phase4-rate-limiting-security.test.mjs

# Run playback proxy security & IP-extraction tests
node --test tests/phase1-playback-proxy-security.test.mjs

# Verify TypeScript and production build
npx tsc --noEmit
npm run build
```
