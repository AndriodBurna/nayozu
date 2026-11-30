-- ============================================================================
-- Migration: 20261130020000_phase4_rate_limiting.sql
--
-- Distributed Atomic Rate Limiting & Abuse Protection (PostgreSQL / Supabase):
-- 1. Creates locked-down `public.rate_limit_buckets` table (RLS enabled, all
--    direct privileges revoked from `public`, `anon`, and `authenticated`).
-- 2. Implements atomic single-statement counter upsert (`_internal_consume_rate_limit`)
--    using PostgreSQL row-level locking on `bucket_key` to prevent race-condition
--    bypasses across concurrent requests and multiple server instances.
-- 3. Exposes caller-scoped `public.consume_user_rate_limit(p_action text)` for
--    authenticated server actions: derives subject strictly from `auth.uid()`,
--    enforces an immutable server-side action allowlist and fixed limits/windows,
--    and prevents users from reading, resetting, or consuming another user's quota.
-- 4. Exposes `service_role`-only `public.consume_server_rate_limit(...)`,
--    `public.peek_server_rate_limit(...)`, and
--    `public.cleanup_expired_rate_limit_buckets(...)` for server-side IP/email
--    rate limiting (hashed subjects, never raw PII) with zero client access.
-- ============================================================================

-- ============================================================================
-- 1. LOCKED-DOWN RATE-LIMIT BUCKET STORAGE
-- ============================================================================

create table if not exists public.rate_limit_buckets (
  bucket_key text primary key,
  namespace text not null,
  hit_count integer not null default 1 check (hit_count >= 0),
  window_started_at timestamptz not null default now(),
  window_ends_at timestamptz not null,
  updated_at timestamptz not null default now()
);

create index if not exists idx_rate_limit_buckets_window_ends_at
  on public.rate_limit_buckets (window_ends_at);

alter table public.rate_limit_buckets enable row level security;

-- Strictly deny all direct table access from public, anon, and authenticated roles.
revoke all on table public.rate_limit_buckets from public, anon, authenticated;
grant select, insert, update, delete on table public.rate_limit_buckets to service_role;

-- ============================================================================
-- 2. INTERNAL ATOMIC COUNTER ENGINE (NOT CALLABLE BY CLIENTS)
-- ============================================================================

create or replace function public._internal_consume_rate_limit(
  p_bucket_key text,
  p_namespace text,
  p_limit integer,
  p_window_seconds integer
)
returns table (
  allowed boolean,
  remaining integer,
  retry_after_seconds integer,
  current_count integer,
  reset_at timestamptz
)
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_now timestamptz := now();
  v_hit_count integer;
  v_window_ends_at timestamptz;
begin
  if p_bucket_key is null or char_length(p_bucket_key) < 3 or char_length(p_bucket_key) > 200 then
    raise exception 'Invalid rate-limit bucket key.' using errcode = '22023';
  end if;
  if p_namespace is null or p_namespace !~ '^[a-z0-9_:-]{2,48}$' then
    raise exception 'Invalid rate-limit namespace.' using errcode = '22023';
  end if;
  if p_limit is null or p_limit < 1 or p_limit > 10000 then
    raise exception 'Invalid rate-limit threshold.' using errcode = '22023';
  end if;
  if p_window_seconds is null or p_window_seconds < 1 or p_window_seconds > 86400 then
    raise exception 'Invalid rate-limit window.' using errcode = '22023';
  end if;

  -- Opportunistic bounded cleanup (~2% of calls) so expired buckets never grow unbounded
  if (extract(milliseconds from v_now)::integer % 50) = 0 then
    delete from public.rate_limit_buckets
    where ctid in (
      select ctid
      from public.rate_limit_buckets
      where window_ends_at < (v_now - interval '15 minutes')
      limit 500
    );
  end if;

  -- Atomic upsert serialized by the primary key unique constraint on bucket_key.
  -- Caps hit_count at p_limit + 1 to distinguish allowed (<= p_limit) from blocked (> p_limit)
  -- while preventing integer overflow under sustained flood attacks.
  insert into public.rate_limit_buckets as b (
    bucket_key,
    namespace,
    hit_count,
    window_started_at,
    window_ends_at,
    updated_at
  )
  values (
    p_bucket_key,
    p_namespace,
    1,
    v_now,
    v_now + make_interval(secs => p_window_seconds),
    v_now
  )
  on conflict (bucket_key) do update
  set
    hit_count = case
      when b.window_ends_at <= v_now then 1
      else least(b.hit_count + 1, p_limit + 1)
    end,
    window_started_at = case
      when b.window_ends_at <= v_now then v_now
      else b.window_started_at
    end,
    window_ends_at = case
      when b.window_ends_at <= v_now then v_now + make_interval(secs => p_window_seconds)
      else b.window_ends_at
    end,
    updated_at = v_now
  returning b.hit_count, b.window_ends_at
    into v_hit_count, v_window_ends_at;

  return query
  select
    (v_hit_count <= p_limit) as allowed,
    greatest(0, p_limit - v_hit_count) as remaining,
    case
      when v_hit_count <= p_limit then 0
      else greatest(1, ceil(extract(epoch from (v_window_ends_at - v_now)))::integer)
    end as retry_after_seconds,
    v_hit_count as current_count,
    v_window_ends_at as reset_at;
end;
$$;

revoke all on function public._internal_consume_rate_limit(text, text, integer, integer)
  from public, anon, authenticated;
grant execute on function public._internal_consume_rate_limit(text, text, integer, integer)
  to service_role;

-- ============================================================================
-- 3. CALLER-SCOPED AUTHENTICATED USER RATE-LIMIT RPC
-- ============================================================================
-- Derives subject strictly from auth.uid() and enforces an immutable server-side
-- policy table so authenticated clients can NEVER pass arbitrary keys, affect
-- another user, alter limits/windows, or bloat storage with random action names.

create or replace function public.consume_user_rate_limit(p_action text)
returns table (
  allowed boolean,
  remaining integer,
  retry_after_seconds integer,
  current_count integer,
  reset_at timestamptz
)
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_caller uuid := auth.uid();
  v_action text := lower(trim(coalesce(p_action, '')));
  v_limit integer;
  v_window_seconds integer;
begin
  if v_caller is null then
    raise exception 'Authentication required for user rate limiting.' using errcode = '42501';
  end if;

  case v_action
    when 'auth_password_recovery_update' then v_limit := 5;  v_window_seconds := 900;
    when 'settings_profile_update'       then v_limit := 10; v_window_seconds := 300;
    when 'settings_preferences_update'   then v_limit := 30; v_window_seconds := 60;
    when 'settings_password_update'      then v_limit := 5;  v_window_seconds := 900;
    when 'settings_avatar_upload'        then v_limit := 5;  v_window_seconds := 600;
    when 'settings_clear_data'           then v_limit := 3;  v_window_seconds := 900;
    when 'friends_search'                then v_limit := 30; v_window_seconds := 60;
    when 'friends_request'               then v_limit := 15; v_window_seconds := 600;
    when 'watch_room_create'             then v_limit := 6;  v_window_seconds := 600;
    when 'watch_room_chat'               then v_limit := 20; v_window_seconds := 60;
    when 'watch_room_invite'             then v_limit := 15; v_window_seconds := 600;
    when 'community_discussion_create'   then v_limit := 6;  v_window_seconds := 600;
    when 'community_reply_create'        then v_limit := 20; v_window_seconds := 300;
    when 'community_comment_create'      then v_limit := 20; v_window_seconds := 300;
    when 'community_review_upsert'       then v_limit := 10; v_window_seconds := 600;
    when 'community_rating_submit'       then v_limit := 30; v_window_seconds := 300;
    when 'community_report_submit'       then v_limit := 10; v_window_seconds := 900;
    when 'community_reaction_toggle'     then v_limit := 60; v_window_seconds := 60;
    else
      raise exception 'Unknown rate-limit action: %', v_action using errcode = '22023';
  end case;

  return query
  select *
  from public._internal_consume_rate_limit(
    'u:' || v_action || ':' || v_caller::text,
    v_action,
    v_limit,
    v_window_seconds
  );
end;
$$;

revoke all on function public.consume_user_rate_limit(text) from public, anon;
grant execute on function public.consume_user_rate_limit(text) to authenticated, service_role;

-- ============================================================================
-- 4. SERVER-ONLY IP / PRE-AUTH RATE-LIMIT RPCs (SERVICE_ROLE ONLY)
-- ============================================================================
-- Strictly revoked from public, anon, and authenticated so clients can NEVER
-- probe, spoof, exhaust, or manipulate IP/email rate-limit buckets.

create or replace function public.consume_server_rate_limit(
  p_namespace text,
  p_subject_hash text,
  p_limit integer,
  p_window_seconds integer
)
returns table (
  allowed boolean,
  remaining integer,
  retry_after_seconds integer,
  current_count integer,
  reset_at timestamptz
)
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_ns text := lower(trim(coalesce(p_namespace, '')));
  v_subj text := lower(trim(coalesce(p_subject_hash, '')));
begin
  if v_subj = '' or char_length(v_subj) > 128 or v_subj !~ '^[a-z0-9_.:-]+$' then
    raise exception 'Invalid rate-limit subject identifier.' using errcode = '22023';
  end if;

  return query
  select *
  from public._internal_consume_rate_limit(
    's:' || v_ns || ':' || v_subj,
    v_ns,
    p_limit,
    p_window_seconds
  );
end;
$$;

revoke all on function public.consume_server_rate_limit(text, text, integer, integer)
  from public, anon, authenticated;
grant execute on function public.consume_server_rate_limit(text, text, integer, integer)
  to service_role;

-- Non-mutating lockout check (used before expensive password/scrypt verification
-- for failed-attempt-only rate limits such as private Watch Together invite codes).
create or replace function public.peek_server_rate_limit(
  p_namespace text,
  p_subject_hash text,
  p_limit integer
)
returns table (
  allowed boolean,
  remaining integer,
  retry_after_seconds integer,
  current_count integer,
  reset_at timestamptz
)
language plpgsql
security definer
set search_path = public, pg_temp
stable
as $$
declare
  v_now timestamptz := now();
  v_ns text := lower(trim(coalesce(p_namespace, '')));
  v_subj text := lower(trim(coalesce(p_subject_hash, '')));
  v_key text;
  v_row record;
begin
  if v_ns !~ '^[a-z0-9_:-]{2,48}$' then
    raise exception 'Invalid rate-limit namespace.' using errcode = '22023';
  end if;
  if v_subj = '' or char_length(v_subj) > 128 or v_subj !~ '^[a-z0-9_.:-]+$' then
    raise exception 'Invalid rate-limit subject identifier.' using errcode = '22023';
  end if;
  if p_limit is null or p_limit < 1 or p_limit > 10000 then
    raise exception 'Invalid rate-limit threshold.' using errcode = '22023';
  end if;

  v_key := 's:' || v_ns || ':' || v_subj;

  select b.hit_count, b.window_ends_at
    into v_row
  from public.rate_limit_buckets b
  where b.bucket_key = v_key;

  if not found or v_row.window_ends_at <= v_now then
    return query select true, p_limit, 0, 0, null::timestamptz;
    return;
  end if;

  return query
  select
    (v_row.hit_count < p_limit) as allowed,
    greatest(0, p_limit - v_row.hit_count) as remaining,
    case
      when v_row.hit_count < p_limit then 0
      else greatest(1, ceil(extract(epoch from (v_row.window_ends_at - v_now)))::integer)
    end as retry_after_seconds,
    v_row.hit_count as current_count,
    v_row.window_ends_at as reset_at;
end;
$$;

revoke all on function public.peek_server_rate_limit(text, text, integer)
  from public, anon, authenticated;
grant execute on function public.peek_server_rate_limit(text, text, integer)
  to service_role;

-- Explicit batched cleanup helper for scheduled maintenance / operational housekeeping.
create or replace function public.cleanup_expired_rate_limit_buckets(
  p_batch_size integer default 1000
)
returns integer
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_deleted integer := 0;
  v_limit integer := least(greatest(coalesce(p_batch_size, 1000), 1), 10000);
begin
  with expired as (
    select ctid
    from public.rate_limit_buckets
    where window_ends_at < now()
    order by window_ends_at asc
    limit v_limit
  )
  delete from public.rate_limit_buckets b
  using expired e
  where b.ctid = e.ctid;

  get diagnostics v_deleted = row_count;
  return v_deleted;
end;
$$;

revoke all on function public.cleanup_expired_rate_limit_buckets(integer)
  from public, anon, authenticated;
grant execute on function public.cleanup_expired_rate_limit_buckets(integer)
  to service_role;
