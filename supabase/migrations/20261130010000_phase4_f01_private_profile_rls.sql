-- ============================================================================
-- Migration: 20261130010000_phase4_f01_private_profile_rls.sql
--
-- Remediation for Security Finding F-01 (Private Profile Data Exposure):
-- Previously, `public.profiles` had `"Profiles are viewable by everyone"`
-- (`FOR SELECT USING (true)`), permitting anonymous and authenticated callers
-- to directly query `/rest/v1/profiles` and read private profiles' `bio`,
-- `created_at`, `updated_at`, and privacy preference flags
-- (`share_activity_with_friends`, `share_library_activity_with_friends`,
-- `notify_watch_together_invites`).
--
-- This additive migration enforces profile privacy at the PostgreSQL/PostgREST
-- boundary:
-- 1. Revokes direct `SELECT` on `public.profiles` from `anon` and narrows
--    `public.profiles` `SELECT` RLS strictly to:
--      - profile owner (`auth.uid() = id`)
--      - active staff (`public.is_moderator_or_admin(auth.uid())`)
--      - non-restricted accepted non-blocked friends
-- 2. Adds a `BEFORE UPDATE` immutability trigger on `public.profiles` so
--    owners cannot mutate `id` or `created_at`.
-- 3. Creates a restricted view `public.public_profiles` exposing ONLY safe
--    public-profile columns (`id, username, display_name, avatar_url,
--    profile_visibility, bio, created_at`) and ONLY for non-blocked public
--    profiles, the caller's own profile, active staff, or accepted non-blocked
--    friends — never listing or enumerating stranger private profiles and
--    never exposing `updated_at` or `share_*`/`notify_*` privacy toggles.
-- 4. Provides narrow, caller-scoped `SECURITY DEFINER` RPCs (`search_path =
--    public, pg_temp`) for legitimate application access paths:
--      - `public.get_profile_by_username(text)` for `/u/[username]`
--      - `public.get_profile_cards_by_ids(uuid[])` for author/participant cards
--      - `public.search_discoverable_profiles(text, integer)` for Search People
--      - `public.is_username_taken(text)` for signup/settings uniqueness checks
--      - `public.can_interact_with_profile(uuid)` for friend-request/report checks
-- ============================================================================

-- ============================================================================
-- 1. INTERNAL UNSCOPED RELATIONSHIP HELPERS (NOT DIRECTLY CALLABLE BY CLIENTS)
-- ============================================================================

create or replace function public._internal_is_blocked_between(
  p_user_a uuid,
  p_user_b uuid
)
returns boolean
language sql
security definer
set search_path = public, pg_temp
stable
as $$
  select case
    when p_user_a is null or p_user_b is null then false
    else exists (
      select 1
      from public.user_blocks b
      where (b.blocker_id = p_user_a and b.blocked_id = p_user_b)
         or (b.blocker_id = p_user_b and b.blocked_id = p_user_a)
    )
  end;
$$;

revoke all on function public._internal_is_blocked_between(uuid, uuid) from public, anon, authenticated;
grant execute on function public._internal_is_blocked_between(uuid, uuid) to service_role;

create or replace function public._internal_are_users_friends(
  p_user_a uuid,
  p_user_b uuid
)
returns boolean
language sql
security definer
set search_path = public, pg_temp
stable
as $$
  select case
    when p_user_a is null or p_user_b is null or p_user_a = p_user_b then false
    else exists (
      select 1
      from public.friendships f
      where f.pair_user_low = least(p_user_a, p_user_b)
        and f.pair_user_high = greatest(p_user_a, p_user_b)
        and f.status = 'accepted'
    )
  end;
$$;

revoke all on function public._internal_are_users_friends(uuid, uuid) from public, anon, authenticated;
grant execute on function public._internal_are_users_friends(uuid, uuid) to service_role;

-- ============================================================================
-- 2. LOCK DOWN BASE TABLE public.profiles (STRICT RLS + IMMUTABILITY TRIGGER)
-- ============================================================================

-- Anonymous clients must never directly SELECT from public.profiles
revoke select on table public.profiles from anon;

drop policy if exists "Profiles are viewable by everyone" on public.profiles;
drop policy if exists "Profiles are viewable by owner, accepted friends, or active staff" on public.profiles;

create policy "Profiles are viewable by owner, accepted friends, or active staff"
  on public.profiles for select
  to authenticated
  using (
    auth.uid() = id
    or public.is_moderator_or_admin(auth.uid())
    or (
      not public.is_user_actively_restricted(auth.uid())
      and public.are_users_friends(auth.uid(), id)
      and not public.is_blocked_between(auth.uid(), id)
    )
  );

-- Prevent profile owners from mutating immutable identity/audit columns on UPDATE
create or replace function public.enforce_profile_update_immutability()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  if coalesce(auth.role(), '') in ('anon', 'authenticated') then
    if new.id is distinct from old.id then
      raise exception 'Profile id cannot be modified.' using errcode = '42501';
    end if;
    if new.created_at is distinct from old.created_at then
      raise exception 'Profile created_at cannot be modified.' using errcode = '42501';
    end if;
  end if;
  return new;
end;
$$;

revoke all on function public.enforce_profile_update_immutability() from public, anon, authenticated;
grant execute on function public.enforce_profile_update_immutability() to service_role;

drop trigger if exists trg_enforce_profile_update_immutability on public.profiles;
create trigger trg_enforce_profile_update_immutability
  before update on public.profiles
  for each row execute function public.enforce_profile_update_immutability();

-- ============================================================================
-- 3. RESTRICTED PUBLIC PROFILE VIEW (SAFE COLUMNS, NO PRIVATE ENUMERATION)
-- ============================================================================
-- Intentionally runs with view-owner privileges (not security_invoker) so
-- anonymous and authenticated callers can query ONLY non-blocked public
-- profiles (plus own profile / active staff / accepted non-blocked friends)
-- without exposing `updated_at` or `share_*`/`notify_*` privacy toggles and
-- without exposing private stranger profiles.

create or replace view public.public_profiles as
select
  p.id,
  p.username,
  p.display_name,
  p.avatar_url,
  p.profile_visibility,
  p.bio,
  p.created_at
from public.profiles p
where
  -- 1. Public profiles (excluding bidirectional blocks & suspended authenticated viewers)
  (
    p.profile_visibility = 'public'
    and (
      auth.uid() is null
      or (
        not exists (
          select 1 from public.user_blocks ub
          where (ub.blocker_id = auth.uid() and ub.blocked_id = p.id)
             or (ub.blocker_id = p.id and ub.blocked_id = auth.uid())
        )
        and not exists (
          select 1 from public.user_restrictions ur
          where ur.user_id = auth.uid()
            and ur.status = 'active'
            and ur.restriction_type in ('temporary_suspension', 'permanent_suspension')
            and (ur.restricted_until is null or ur.restricted_until > timezone('utc', now()))
        )
      )
    )
  )
  -- 2. Own profile
  or (auth.uid() is not null and auth.uid() = p.id)
  -- 3. Active staff (moderator/admin who is not actively suspended)
  or (
    auth.uid() is not null
    and exists (
      select 1 from public.user_roles r
      where r.user_id = auth.uid() and r.role in ('moderator', 'admin')
    )
    and not exists (
      select 1 from public.user_restrictions ur
      where ur.user_id = auth.uid()
        and ur.status = 'active'
        and ur.restriction_type in ('temporary_suspension', 'permanent_suspension')
        and (ur.restricted_until is null or ur.restricted_until > timezone('utc', now()))
    )
  )
  -- 4. Accepted non-blocked friend (for non-suspended callers)
  or (
    auth.uid() is not null
    and not exists (
      select 1 from public.user_restrictions ur
      where ur.user_id = auth.uid()
        and ur.status = 'active'
        and ur.restriction_type in ('temporary_suspension', 'permanent_suspension')
        and (ur.restricted_until is null or ur.restricted_until > timezone('utc', now()))
    )
    and not exists (
      select 1 from public.user_blocks ub
      where (ub.blocker_id = auth.uid() and ub.blocked_id = p.id)
         or (ub.blocker_id = p.id and ub.blocked_id = auth.uid())
    )
    and exists (
      select 1 from public.friendships f
      where f.pair_user_low = least(auth.uid(), p.id)
        and f.pair_user_high = greatest(auth.uid(), p.id)
        and f.status = 'accepted'
    )
  );

revoke all on public.public_profiles from public, anon, authenticated;
grant select on public.public_profiles to anon, authenticated, service_role;

-- ============================================================================
-- 4. CALLER-SCOPED RPC: EXACT USERNAME PROFILE LOOKUP (/u/[username])
-- ============================================================================

create or replace function public.get_profile_by_username(p_username text)
returns table (
  id uuid,
  username text,
  display_name text,
  avatar_url text,
  profile_visibility text,
  bio text,
  created_at timestamptz
)
language plpgsql
security definer
set search_path = public, pg_temp
stable
as $$
declare
  v_clean text := lower(trim(coalesce(p_username, '')));
  v_caller uuid := auth.uid();
  v_is_staff boolean := false;
  v_caller_restricted boolean := false;
begin
  if v_clean = '' or char_length(v_clean) > 60 then
    return;
  end if;

  if v_caller is not null then
    v_is_staff := public._internal_is_active_staff(v_caller);
    v_caller_restricted := public._internal_is_actively_restricted(v_caller);
  end if;

  return query
  select
    p.id,
    p.username,
    p.display_name,
    p.avatar_url,
    p.profile_visibility,
    case
      when (v_caller is not null and v_caller = p.id)
        or v_is_staff
        or (
          not v_caller_restricted
          and not public._internal_is_blocked_between(v_caller, p.id)
          and (
            p.profile_visibility = 'public'
            or (v_caller is not null and public._internal_are_users_friends(v_caller, p.id))
          )
        )
      then p.bio
      else null
    end as bio,
    case
      when (v_caller is not null and v_caller = p.id)
        or v_is_staff
        or (
          not v_caller_restricted
          and not public._internal_is_blocked_between(v_caller, p.id)
          and (
            p.profile_visibility = 'public'
            or (v_caller is not null and public._internal_are_users_friends(v_caller, p.id))
          )
        )
      then p.created_at
      else null
    end as created_at
  from public.profiles p
  where lower(p.username) = v_clean
  limit 1;
end;
$$;

revoke all on function public.get_profile_by_username(text) from public;
grant execute on function public.get_profile_by_username(text) to anon, authenticated, service_role;

-- ============================================================================
-- 5. CALLER-SCOPED RPC: MINIMAL IDENTITY CARDS FOR PUBLIC CONTENT & INTERACTIONS
-- ============================================================================
-- Never returns bio, created_at, updated_at, or privacy preference flags.
-- Anti-enumeration guard: private profiles with no public contributions and no
-- existing relationship with the caller return 0 rows even if probed by UUID.

create or replace function public.get_profile_cards_by_ids(p_user_ids uuid[])
returns table (
  id uuid,
  username text,
  display_name text,
  avatar_url text,
  profile_visibility text
)
language plpgsql
security definer
set search_path = public, pg_temp
stable
as $$
declare
  v_caller uuid := auth.uid();
  v_is_staff boolean := false;
  v_limited_ids uuid[];
begin
  if p_user_ids is null or coalesce(array_length(p_user_ids, 1), 0) = 0 then
    return;
  end if;

  select array_agg(distinct u)
    into v_limited_ids
  from (
    select unnest(p_user_ids) as u
    limit 200
  ) sub
  where u is not null;

  if v_limited_ids is null or coalesce(array_length(v_limited_ids, 1), 0) = 0 then
    return;
  end if;

  if v_caller is not null then
    v_is_staff := public._internal_is_active_staff(v_caller);
  end if;

  return query
  select
    p.id,
    p.username,
    p.display_name,
    p.avatar_url,
    p.profile_visibility
  from public.profiles p
  where p.id = any(v_limited_ids)
    and (
      -- Self or active staff
      (v_caller is not null and v_caller = p.id)
      or v_is_staff
      -- Caller's own blocked users list (allows blocker to view & unblock them in Settings)
      or (
        v_caller is not null
        and exists (
          select 1
          from public.user_blocks ub
          where ub.blocker_id = v_caller
            and ub.blocked_id = p.id
        )
      )
      -- Non-blocked legitimate visibility
      or (
        (v_caller is null or not public._internal_is_blocked_between(v_caller, p.id))
        and (
          p.profile_visibility = 'public'
          -- Existing pending/accepted friendship with caller
          or (
            v_caller is not null
            and exists (
              select 1
              from public.friendships f
              where f.pair_user_low = least(v_caller, p.id)
                and f.pair_user_high = greatest(v_caller, p.id)
            )
          )
          -- Actor of a notification delivered to caller
          or (
            v_caller is not null
            and exists (
              select 1
              from public.user_notifications n
              where n.user_id = v_caller
                and n.actor_id = p.id
            )
          )
          -- Participant in a Watch Together invitation with caller
          or (
            v_caller is not null
            and exists (
              select 1
              from public.watch_room_invitations wri
              where (wri.host_id = v_caller and wri.invitee_id = p.id)
                 or (wri.invitee_id = v_caller and wri.host_id = p.id)
            )
          )
          -- Author of visible public community contributions (attribution)
          or exists (
            select 1 from public.anime_reviews ar
            where ar.user_id = p.id and not ar.is_hidden
          )
          or exists (
            select 1 from public.discussions d
            where d.user_id = p.id and not d.is_hidden
          )
          or exists (
            select 1 from public.discussion_replies dr
            where dr.user_id = p.id and not dr.is_hidden
          )
          or exists (
            select 1 from public.anime_comments ac
            where ac.user_id = p.id
              and not ac.is_hidden
              and (
                ac.anime_id <> 'watch_room'
                or (
                  ac.parent_comment_id is null
                  and coalesce(ac.body, '') not like '%"privacy":"private"%'
                )
              )
          )
        )
      )
    );
end;
$$;

revoke all on function public.get_profile_cards_by_ids(uuid[]) from public;
grant execute on function public.get_profile_cards_by_ids(uuid[]) to anon, authenticated, service_role;

-- ============================================================================
-- 6. CALLER-SCOPED RPC: PRIVACY-SAFE SEARCH PEOPLE (AUTHENTICATED ONLY)
-- ============================================================================

create or replace function public.search_discoverable_profiles(
  p_query text,
  p_limit integer default 20
)
returns table (
  id uuid,
  username text,
  display_name text,
  avatar_url text,
  bio text,
  profile_visibility text,
  created_at timestamptz
)
language plpgsql
security definer
set search_path = public, pg_temp
stable
as $$
declare
  v_caller uuid := auth.uid();
  v_clean text;
  v_escaped text;
  v_pattern text;
  v_limit integer := least(greatest(coalesce(p_limit, 20), 1), 30);
begin
  if v_caller is null then
    return;
  end if;

  if public._internal_is_actively_restricted(v_caller) then
    return;
  end if;

  v_clean := lower(trim(regexp_replace(coalesce(p_query, ''), '^@+', '')));
  if v_clean = '' or char_length(v_clean) > 64 then
    return;
  end if;

  v_escaped := replace(replace(replace(v_clean, '\', '\\'), '%', '\%'), '_', '\_');
  v_pattern := '%' || v_escaped || '%';

  return query
  select
    p.id,
    p.username,
    p.display_name,
    p.avatar_url,
    case when p.profile_visibility = 'public' then p.bio else null end as bio,
    p.profile_visibility,
    case when p.profile_visibility = 'public' then p.created_at else null end as created_at
  from public.profiles p
  where p.id <> v_caller
    and not public._internal_is_blocked_between(v_caller, p.id)
    and not public._internal_is_actively_restricted(p.id)
    and (
      (
        p.profile_visibility = 'public'
        and (
          lower(coalesce(p.username, '')) like v_pattern escape '\'
          or lower(coalesce(p.display_name, '')) like v_pattern escape '\'
        )
      )
      or (
        p.profile_visibility = 'private'
        and lower(coalesce(p.username, '')) like v_pattern escape '\'
        and exists (
          select 1
          from public.friendships f
          where f.pair_user_low = least(v_caller, p.id)
            and f.pair_user_high = greatest(v_caller, p.id)
            and f.status in ('pending', 'accepted')
        )
      )
    )
  order by
    case when lower(coalesce(p.username, '')) = v_clean then 0 else 1 end,
    case when lower(coalesce(p.username, '')) like (v_escaped || '%') escape '\' then 0 else 1 end,
    lower(coalesce(p.username, '')) asc
  limit v_limit;
end;
$$;

revoke all on function public.search_discoverable_profiles(text, integer) from public, anon;
grant execute on function public.search_discoverable_profiles(text, integer) to authenticated, service_role;

-- ============================================================================
-- 7. CALLER-SCOPED RPC: USERNAME AVAILABILITY & PROFILE INTERACTION CHECKS
-- ============================================================================

create or replace function public.is_username_taken(p_username text)
returns boolean
language plpgsql
security definer
set search_path = public, pg_temp
stable
as $$
declare
  v_clean text := lower(trim(coalesce(p_username, '')));
  v_caller uuid := auth.uid();
begin
  if v_clean = '' or char_length(v_clean) > 60 then
    return false;
  end if;

  return exists (
    select 1
    from public.profiles p
    where lower(p.username) = v_clean
      and (v_caller is null or p.id <> v_caller)
  );
end;
$$;

revoke all on function public.is_username_taken(text) from public;
grant execute on function public.is_username_taken(text) to anon, authenticated, service_role;

create or replace function public.can_interact_with_profile(p_target_user_id uuid)
returns boolean
language plpgsql
security definer
set search_path = public, pg_temp
stable
as $$
declare
  v_caller uuid := auth.uid();
begin
  if v_caller is null or p_target_user_id is null or v_caller = p_target_user_id then
    return false;
  end if;

  if public._internal_is_actively_restricted(v_caller) then
    return false;
  end if;

  if public._internal_is_blocked_between(v_caller, p_target_user_id) then
    return false;
  end if;

  return exists (
    select 1
    from public.profiles p
    where p.id = p_target_user_id
  );
end;
$$;

revoke all on function public.can_interact_with_profile(uuid) from public, anon;
grant execute on function public.can_interact_with_profile(uuid) to authenticated, service_role;
