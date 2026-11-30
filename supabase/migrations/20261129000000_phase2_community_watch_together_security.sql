-- ============================================================================
-- Migration: 20261129000000_phase2_community_watch_together_security.sql
-- Phase 2 Security Remediation:
-- 1. Harden Milestone 4, Stage 3/4 & role SECURITY DEFINER RPCs
--    (search_path = public, pg_temp, null-safe caller-binding authorization,
--    and least-privilege EXECUTE revocations).
-- 2. Enforce moderation-state immutability triggers on BEFORE INSERT OR UPDATE
--    for anime_reviews, discussions, discussion_replies, and anime_comments so
--    non-moderators cannot insert hidden/locked rows, unhide moderated items,
--    or tamper with moderator-controlled fields.
-- 3. Enforce watch_room namespace isolation and private Watch Together room RLS
--    on public.anime_comments (blocking direct PostgREST reads/writes/updates
--    on private rooms, private-room existence oracles, and cross-namespace
--    comment injection) with safe JSON parsing and zero-leak invite readiness
--    verification for pending private room invitations.
-- 4. Add private Watch Together Realtime channel RLS policies on realtime.messages.
-- ============================================================================

-- ============================================================================
-- 1. HARDEN SECURITY DEFINER FUNCTIONS & GRANTS
-- ============================================================================

-- 1a. is_moderator_or_admin(uuid):
-- Kept executable by anon/authenticated because public SELECT RLS policies call
-- is_moderator_or_admin(auth.uid()). Caller-binding inside the body blocks direct
-- RPC probing of arbitrary third-party user roles by anon or authenticated callers.
create or replace function public.is_moderator_or_admin(user_uuid uuid)
returns boolean
language plpgsql
security definer
set search_path = public, pg_temp
stable
as $$
declare
  caller_id uuid := auth.uid();
begin
  if user_uuid is null then
    return false;
  end if;

  if auth.role() = 'anon' then
    return false;
  end if;

  if auth.role() = 'authenticated'
     and (caller_id is null or user_uuid is distinct from caller_id) then
    return false;
  end if;

  return exists (
    select 1
    from public.user_roles
    where user_id = user_uuid
      and role in ('moderator', 'admin')
  );
end;
$$;

revoke all on function public.is_moderator_or_admin(uuid) from public;
grant execute on function public.is_moderator_or_admin(uuid) to anon, authenticated, service_role;

-- 1b. is_admin(uuid):
-- Used only by authenticated write policies on user_roles; revoke from PUBLIC and anon.
create or replace function public.is_admin(user_uuid uuid)
returns boolean
language plpgsql
security definer
set search_path = public, pg_temp
stable
as $$
declare
  caller_id uuid := auth.uid();
begin
  if user_uuid is null then
    return false;
  end if;

  if auth.role() = 'anon' then
    return false;
  end if;

  if auth.role() = 'authenticated'
     and (caller_id is null or user_uuid is distinct from caller_id) then
    return false;
  end if;

  return exists (
    select 1
    from public.user_roles
    where user_id = user_uuid
      and role = 'admin'
  );
end;
$$;

revoke all on function public.is_admin(uuid) from public, anon;
grant execute on function public.is_admin(uuid) to authenticated, service_role;

-- 1c. is_blocked_between(uuid, uuid):
-- Never used in anon SELECT RLS. Revoke from PUBLIC/anon and require authenticated
-- callers (except moderators/admins) to be one of the two queried users.
create or replace function public.is_blocked_between(user_a uuid, user_b uuid)
returns boolean
language plpgsql
security definer
set search_path = public, pg_temp
stable
as $$
declare
  caller_id uuid := auth.uid();
begin
  if user_a is null or user_b is null then
    return false;
  end if;

  if auth.role() = 'anon' then
    return false;
  end if;

  if auth.role() = 'authenticated'
     and (
       caller_id is null
       or (
         caller_id is distinct from user_a
         and caller_id is distinct from user_b
         and not public.is_moderator_or_admin(caller_id)
       )
     ) then
    return false;
  end if;

  return exists (
    select 1
    from public.user_blocks b
    where (b.blocker_id = user_a and b.blocked_id = user_b)
       or (b.blocker_id = user_b and b.blocked_id = user_a)
  );
end;
$$;

revoke all on function public.is_blocked_between(uuid, uuid) from public, anon;
grant execute on function public.is_blocked_between(uuid, uuid) to authenticated, service_role;

-- 1d. are_users_friends(uuid, uuid):
-- Add search_path = public, pg_temp and caller-binding to stop third-party friendship probing.
create or replace function public.are_users_friends(user_a uuid, user_b uuid)
returns boolean
language plpgsql
security definer
set search_path = public, pg_temp
stable
as $$
declare
  caller_id uuid := auth.uid();
begin
  if user_a is null or user_b is null or user_a = user_b then
    return false;
  end if;

  if auth.role() = 'anon' then
    return false;
  end if;

  if auth.role() = 'authenticated'
     and (
       caller_id is null
       or (
         caller_id is distinct from user_a
         and caller_id is distinct from user_b
         and not public.is_moderator_or_admin(caller_id)
       )
     ) then
    return false;
  end if;

  if public.is_blocked_between(user_a, user_b) then
    return false;
  end if;

  return exists (
    select 1
    from public.friendships f
    where f.pair_user_low = least(user_a, user_b)
      and f.pair_user_high = greatest(user_a, user_b)
      and f.status = 'accepted'
  );
end;
$$;

revoke all on function public.are_users_friends(uuid, uuid) from public, anon;
grant execute on function public.are_users_friends(uuid, uuid) to authenticated, service_role;

-- 1e. is_user_actively_restricted(uuid):
-- Revoke from PUBLIC/anon. For authenticated callers, allow checking self, moderators/admins,
-- or accepted friends (required by watch_room_invitations_insert_host RLS & friend activity feed),
-- blocking arbitrary suspension enumeration of strangers.
create or replace function public.is_user_actively_restricted(user_uuid uuid)
returns boolean
language plpgsql
security definer
set search_path = public, pg_temp
stable
as $$
declare
  caller_id uuid := auth.uid();
begin
  if user_uuid is null then
    return false;
  end if;

  if auth.role() = 'anon' then
    return false;
  end if;

  if auth.role() = 'authenticated'
     and (
       caller_id is null
       or (
         user_uuid is distinct from caller_id
         and not public.is_moderator_or_admin(caller_id)
         and not public.are_users_friends(caller_id, user_uuid)
       )
     ) then
    return false;
  end if;

  return exists (
    select 1
    from public.user_restrictions r
    where r.user_id = user_uuid
      and r.status = 'active'
      and r.restriction_type in ('temporary_suspension', 'permanent_suspension')
      and (r.restricted_until is null or r.restricted_until > timezone('utc', now()))
  );
end;
$$;

revoke all on function public.is_user_actively_restricted(uuid) from public, anon;
grant execute on function public.is_user_actively_restricted(uuid) to authenticated, service_role;

-- 1f. can_reply_to_discussion(uuid, uuid):
-- Used only by authenticated INSERT RLS on discussion_replies; revoke from PUBLIC/anon
-- and bind p_user_id to auth.uid().
create or replace function public.can_reply_to_discussion(
  p_user_id uuid,
  p_discussion_id uuid
)
returns boolean
language plpgsql
security definer
set search_path = public, pg_temp
stable
as $$
declare
  caller_id uuid := auth.uid();
begin
  if p_user_id is null or p_discussion_id is null then
    return false;
  end if;

  if auth.role() = 'anon' then
    return false;
  end if;

  if auth.role() = 'authenticated'
     and (caller_id is null or p_user_id is distinct from caller_id) then
    return false;
  end if;

  return exists (
    select 1
    from public.discussions d
    where d.id = p_discussion_id
      and not d.is_hidden
      and (not d.is_locked or public.is_moderator_or_admin(p_user_id))
      and not public.is_blocked_between(p_user_id, d.user_id)
  );
end;
$$;

revoke all on function public.can_reply_to_discussion(uuid, uuid) from public, anon;
grant execute on function public.can_reply_to_discussion(uuid, uuid) to authenticated, service_role;

-- 1g. can_react_to_target(uuid, text, uuid):
-- Used only by authenticated INSERT/UPDATE RLS on content_reactions; revoke from PUBLIC/anon
-- and bind p_user_id to auth.uid().
create or replace function public.can_react_to_target(
  p_user_id uuid,
  p_target_type text,
  p_target_id uuid
)
returns boolean
language plpgsql
security definer
set search_path = public, pg_temp
stable
as $$
declare
  caller_id uuid := auth.uid();
  v_owner_id uuid;
  v_hidden boolean;
begin
  if p_user_id is null or p_target_id is null then
    return false;
  end if;

  if auth.role() = 'anon' then
    return false;
  end if;

  if auth.role() = 'authenticated'
     and (caller_id is null or p_user_id is distinct from caller_id) then
    return false;
  end if;

  if p_target_type = 'review' then
    select user_id, is_hidden into v_owner_id, v_hidden
    from public.anime_reviews
    where id = p_target_id;
  elsif p_target_type = 'discussion' then
    select user_id, is_hidden into v_owner_id, v_hidden
    from public.discussions
    where id = p_target_id;
  elsif p_target_type = 'discussion_reply' then
    select user_id, is_hidden into v_owner_id, v_hidden
    from public.discussion_replies
    where id = p_target_id;
  elsif p_target_type = 'comment' then
    select user_id, is_hidden into v_owner_id, v_hidden
    from public.anime_comments
    where id = p_target_id
      and anime_id <> 'watch_room';
  else
    return false;
  end if;

  if v_owner_id is null or coalesce(v_hidden, false) = true then
    return false;
  end if;

  if public.is_blocked_between(p_user_id, v_owner_id) then
    return false;
  end if;

  return true;
end;
$$;

revoke all on function public.can_react_to_target(uuid, text, uuid) from public, anon;
grant execute on function public.can_react_to_target(uuid, text, uuid) to authenticated, service_role;

-- 1h. Harden is_valid_host_watch_room_for_invite(uuid, uuid) with caller-binding
-- Allows room host, moderators/admins, service_role, or an unblocked invitee who holds
-- an active pending/accepted invitation for that room/host pair. Blocks arbitrary room probing.
create or replace function public.is_valid_host_watch_room_for_invite(
  p_room_id uuid,
  p_host_id uuid
)
returns boolean
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  caller_id uuid := auth.uid();
  v_body text;
  v_status text;
begin
  if p_room_id is null or p_host_id is null then
    return false;
  end if;

  if auth.role() = 'anon' then
    return false;
  end if;

  if auth.role() = 'authenticated' then
    if caller_id is null then
      return false;
    end if;

    if caller_id is distinct from p_host_id
       and not public.is_moderator_or_admin(caller_id) then
      if public.is_blocked_between(p_host_id, caller_id) then
        return false;
      end if;

      if not exists (
        select 1
        from public.watch_room_invitations inv
        where inv.room_id = p_room_id
          and inv.host_id = p_host_id
          and inv.invitee_id = caller_id
          and inv.status in ('pending', 'accepted')
          and inv.expires_at > timezone('utc', now())
      ) then
        return false;
      end if;
    end if;
  end if;

  select c.body
    into v_body
    from public.anime_comments c
   where c.id = p_room_id
     and c.user_id = p_host_id
     and c.anime_id = 'watch_room'
     and c.parent_comment_id is null
     and c.is_hidden = false
   limit 1;

  if v_body is null then
    return false;
  end if;

  begin
    v_status := (v_body::jsonb ->> 'status');
  exception when others then
    return false;
  end;

  if v_status = 'ended' then
    return false;
  end if;

  return true;
end;
$$;

revoke all on function public.is_valid_host_watch_room_for_invite(uuid, uuid) from public, anon;
grant execute on function public.is_valid_host_watch_room_for_invite(uuid, uuid) to authenticated, service_role;

-- 1i. Lock down handle_new_user() and normalize search_path on Stage 1/3 SECURITY DEFINER helpers
do $$
begin
  if exists (
    select 1
    from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public'
      and p.proname = 'handle_new_user'
      and pg_get_function_identity_arguments(p.oid) = ''
  ) then
    execute 'alter function public.handle_new_user() set search_path = public, pg_temp';
    execute 'revoke all on function public.handle_new_user() from public, anon, authenticated';
    execute 'grant execute on function public.handle_new_user() to service_role';
  end if;

  if exists (
    select 1
    from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public'
      and p.proname = 'get_bidirectional_blocked_user_ids'
      and pg_get_function_identity_arguments(p.oid) = ''
  ) then
    execute 'alter function public.get_bidirectional_blocked_user_ids() set search_path = public, pg_temp';
  end if;

  if exists (
    select 1
    from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public'
      and p.proname = 'enforce_friendship_update_immutability'
      and pg_get_function_identity_arguments(p.oid) = ''
  ) then
    execute 'alter function public.enforce_friendship_update_immutability() set search_path = public, pg_temp';
  end if;

  if exists (
    select 1
    from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public'
      and p.proname = 'enforce_user_notification_update_immutability'
      and pg_get_function_identity_arguments(p.oid) = ''
  ) then
    execute 'alter function public.enforce_user_notification_update_immutability() set search_path = public, pg_temp';
  end if;
end
$$;

-- ============================================================================
-- 2. MODERATION INTEGRITY TRIGGERS (REVIEWS, DISCUSSIONS, DISCUSSION REPLIES)
-- ============================================================================

create or replace function public.enforce_anime_reviews_moderation_integrity()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  caller_id uuid := auth.uid();
  is_non_mod boolean :=
    auth.role() in ('anon', 'authenticated')
    and (caller_id is null or not public.is_moderator_or_admin(caller_id));
begin
  if is_non_mod then
    if tg_op = 'INSERT' then
      if coalesce(new.is_hidden, false) = true then
        raise exception 'Only moderators can create hidden reviews.';
      end if;
    elsif tg_op = 'UPDATE' then
      if old.is_hidden = true then
        raise exception 'Hidden reviews cannot be edited or republished by non-moderators.';
      end if;

      if new.is_hidden is distinct from old.is_hidden then
        raise exception 'Only moderators can change review visibility.';
      end if;

      if new.user_id <> old.user_id
         or new.anime_id <> old.anime_id
         or new.created_at <> old.created_at then
        raise exception 'Review ownership and metadata fields are immutable.';
      end if;
    end if;
  end if;

  return new;
end;
$$;

revoke all on function public.enforce_anime_reviews_moderation_integrity() from public, anon, authenticated;
grant execute on function public.enforce_anime_reviews_moderation_integrity() to service_role;

drop trigger if exists trg_anime_reviews_moderation_integrity on public.anime_reviews;
create trigger trg_anime_reviews_moderation_integrity
  before insert or update on public.anime_reviews
  for each row execute function public.enforce_anime_reviews_moderation_integrity();

create or replace function public.enforce_discussions_moderation_integrity()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  caller_id uuid := auth.uid();
  is_non_mod boolean :=
    auth.role() in ('anon', 'authenticated')
    and (caller_id is null or not public.is_moderator_or_admin(caller_id));
begin
  if is_non_mod then
    if tg_op = 'INSERT' then
      if coalesce(new.is_hidden, false) = true or coalesce(new.is_locked, false) = true then
        raise exception 'Only moderators can set discussion moderation flags.';
      end if;
    elsif tg_op = 'UPDATE' then
      if old.is_hidden = true then
        raise exception 'Hidden discussions cannot be edited by non-moderators.';
      end if;

      if old.is_locked = true then
        raise exception 'Locked discussions cannot be edited by non-moderators.';
      end if;

      if new.is_hidden is distinct from old.is_hidden
         or new.is_locked is distinct from old.is_locked then
        raise exception 'Only moderators can modify discussion moderation flags.';
      end if;

      if new.user_id <> old.user_id or new.created_at <> old.created_at then
        raise exception 'Discussion ownership fields are immutable.';
      end if;
    end if;
  end if;

  return new;
end;
$$;

revoke all on function public.enforce_discussions_moderation_integrity() from public, anon, authenticated;
grant execute on function public.enforce_discussions_moderation_integrity() to service_role;

drop trigger if exists trg_discussions_moderation_integrity on public.discussions;
create trigger trg_discussions_moderation_integrity
  before insert or update on public.discussions
  for each row execute function public.enforce_discussions_moderation_integrity();

create or replace function public.enforce_discussion_replies_moderation_integrity()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  caller_id uuid := auth.uid();
  is_non_mod boolean :=
    auth.role() in ('anon', 'authenticated')
    and (caller_id is null or not public.is_moderator_or_admin(caller_id));
begin
  if is_non_mod then
    if tg_op = 'INSERT' then
      if coalesce(new.is_hidden, false) = true then
        raise exception 'Only moderators can create hidden discussion replies.';
      end if;
    elsif tg_op = 'UPDATE' then
      if old.is_hidden = true then
        raise exception 'Hidden discussion replies cannot be edited by non-moderators.';
      end if;

      if new.is_hidden is distinct from old.is_hidden then
        raise exception 'Only moderators can change reply visibility.';
      end if;

      if new.user_id <> old.user_id
         or new.discussion_id <> old.discussion_id
         or new.created_at <> old.created_at then
        raise exception 'Discussion reply ownership fields are immutable.';
      end if;
    end if;
  end if;

  return new;
end;
$$;

revoke all on function public.enforce_discussion_replies_moderation_integrity() from public, anon, authenticated;
grant execute on function public.enforce_discussion_replies_moderation_integrity() to service_role;

drop trigger if exists trg_discussion_replies_moderation_integrity on public.discussion_replies;
create trigger trg_discussion_replies_moderation_integrity
  before insert or update on public.discussion_replies
  for each row execute function public.enforce_discussion_replies_moderation_integrity();

-- ============================================================================
-- 3. ANIME_COMMENTS NAMESPACE ISOLATION & PRIVATE WATCH ROOM RLS PROTECTION
-- ============================================================================

-- Backfill any existing watch_room rows that used the default media_type ('anime')
update public.anime_comments
   set media_type = 'watch_room'
 where anime_id = 'watch_room'
   and media_type <> 'watch_room';

-- Symmetric backfill for any malformed historical rows with media_type = 'watch_room' outside watch_room
update public.anime_comments
   set media_type = case
     when anime_id = 'community' then 'community'
     when anime_id like 'manga:%' then 'manga'
     else 'anime'
   end
 where media_type = 'watch_room'
   and anime_id <> 'watch_room';

alter table public.anime_comments
  drop constraint if exists anime_comments_watch_room_namespace_check;
alter table public.anime_comments
  add constraint anime_comments_watch_room_namespace_check
  check ((anime_id = 'watch_room') = (media_type = 'watch_room'));

-- Helper: Check if a given authenticated user is authorized to access a private Watch Together room.
-- Uses exception-safe JSON parsing so malformed chat messages starting with '{' never cause 22P02 errors.
create or replace function public.can_access_private_watch_room(
  p_room_id uuid,
  p_user_id uuid
)
returns boolean
language plpgsql
security definer
set search_path = public, pg_temp
stable
as $$
declare
  caller_id uuid := auth.uid();
  v_host_id uuid;
  v_hidden boolean;
  v_room_body text;
  v_room_json jsonb;
  v_privacy text;
  v_status text;
  v_child_body text;
  v_child_json jsonb;
begin
  if p_room_id is null or p_user_id is null then
    return false;
  end if;

  if auth.role() = 'anon' then
    return false;
  end if;

  if auth.role() = 'authenticated'
     and (caller_id is null or p_user_id is distinct from caller_id) then
    return false;
  end if;

  select c.user_id, c.is_hidden, c.body
    into v_host_id, v_hidden, v_room_body
    from public.anime_comments c
   where c.id = p_room_id
     and c.anime_id = 'watch_room'
     and c.parent_comment_id is null
   limit 1;

  if v_host_id is null or coalesce(v_hidden, false) = true then
    return false;
  end if;

  begin
    v_room_json := v_room_body::jsonb;
    v_privacy := v_room_json ->> 'privacy';
    v_status := v_room_json ->> 'status';
  exception when others then
    v_privacy := 'private';
    v_status := null;
  end;

  if coalesce(v_privacy, 'public') <> 'private' or v_status = 'ended' then
    return false;
  end if;

  if v_host_id = p_user_id or public.is_moderator_or_admin(p_user_id) then
    return true;
  end if;

  if public.is_blocked_between(v_host_id, p_user_id) then
    return false;
  end if;

  -- Authorized via accepted, unexpired Watch Together invitation from an accepted friend
  if public.are_users_friends(v_host_id, p_user_id)
     and exists (
       select 1
       from public.watch_room_invitations inv
       where inv.room_id = p_room_id
         and inv.host_id = v_host_id
         and inv.invitee_id = p_user_id
         and inv.status = 'accepted'
         and inv.expires_at > timezone('utc', now())
     ) then
    return true;
  end if;

  -- Authorized via existing active presence record in this room (safe JSON parse per row)
  for v_child_body in
    select child.body
    from public.anime_comments child
    where child.anime_id = 'watch_room'
      and child.parent_comment_id = p_room_id
      and child.user_id = p_user_id
      and child.is_hidden = false
      and child.body like '{%'
  loop
    begin
      v_child_json := v_child_body::jsonb;
      if (v_child_json ->> 'type') = 'watch_room_presence'
         and (v_child_json ->> 'status') = 'active' then
        return true;
      end if;
    exception when others then
      continue;
    end;
  end loop;

  return false;
end;
$$;

revoke all on function public.can_access_private_watch_room(uuid, uuid) from public, anon;
grant execute on function public.can_access_private_watch_room(uuid, uuid) to authenticated, service_role;

-- Helper: Zero-leak room readiness & capacity check for a pending/accepted Watch Together invitation.
-- Allows an invited friend to view live room status and pre-check capacity BEFORE accepting a private
-- invitation without exposing private roomTitle, description, accessCodeHash, participants, or chat.
create or replace function public.get_private_watch_room_invite_status(
  p_invitation_id uuid
)
returns table (
  is_room_active boolean,
  is_stale boolean,
  is_full boolean,
  participant_count integer,
  max_participants integer
)
language plpgsql
security definer
set search_path = public, pg_temp
stable
as $$
declare
  caller_id uuid := auth.uid();
  v_inv record;
  v_room record;
  v_room_json jsonb;
  v_room_status text;
  v_max_participants integer := 8;
  v_host_present boolean := true;
  v_now timestamptz := timezone('utc', now());
  v_host_last_signal timestamptz;
  v_latest_activity timestamptz;
  v_active_user_ids uuid[] := array[]::uuid[];
  v_left_user_ids uuid[] := array[]::uuid[];
  v_seen_presence_user_ids uuid[] := array[]::uuid[];
  v_guest_keys text[] := array[]::text[];
  v_child record;
  v_child_json jsonb;
  v_seen_at timestamptz;
  v_snap jsonb;
  v_snap_uid uuid;
  v_snap_key text;
  v_count integer := 0;
  v_is_stale boolean := false;
begin
  if p_invitation_id is null then
    return;
  end if;

  if auth.role() = 'anon' then
    return;
  end if;

  select inv.id, inv.room_id, inv.host_id, inv.invitee_id, inv.status, inv.expires_at
    into v_inv
    from public.watch_room_invitations inv
   where inv.id = p_invitation_id
   limit 1;

  if not found then
    return;
  end if;

  if auth.role() = 'authenticated' then
    if caller_id is null then
      return;
    end if;

    if caller_id is distinct from v_inv.invitee_id
       and caller_id is distinct from v_inv.host_id
       and not public.is_moderator_or_admin(caller_id) then
      return;
    end if;
  end if;

  if v_inv.status not in ('pending', 'accepted')
     or v_inv.expires_at <= v_now
     or public.is_blocked_between(v_inv.host_id, v_inv.invitee_id)
     or not public.are_users_friends(v_inv.host_id, v_inv.invitee_id) then
    return;
  end if;

  select c.id, c.user_id, c.body, c.is_hidden, c.created_at, c.updated_at
    into v_room
    from public.anime_comments c
   where c.id = v_inv.room_id
     and c.user_id = v_inv.host_id
     and c.anime_id = 'watch_room'
     and c.parent_comment_id is null
   limit 1;

  if not found or coalesce(v_room.is_hidden, false) = true then
    return query select false, false, false, 0, 8;
    return;
  end if;

  begin
    v_room_json := v_room.body::jsonb;
  exception when others then
    return query select false, false, false, 0, 8;
    return;
  end;

  v_room_status := v_room_json ->> 'status';
  if v_room_status = 'ended' then
    return query select false, false, false, 0, 8;
    return;
  end if;

  begin
    v_max_participants := least(greatest(coalesce((v_room_json ->> 'maxParticipants')::integer, 8), 2), 25);
  exception when others then
    v_max_participants := 8;
  end;

  if (v_room_json ? 'hostPresent') and (v_room_json ->> 'hostPresent') = 'false' then
    v_host_present := false;
  end if;

  v_host_last_signal := greatest(v_room.created_at, coalesce(v_room.updated_at, v_room.created_at));
  begin
    if nullif(v_room_json ->> 'timerUpdatedAt', '') is not null then
      v_host_last_signal := greatest(v_host_last_signal, (v_room_json ->> 'timerUpdatedAt')::timestamptz);
    end if;
  exception when others then
    null;
  end;
  begin
    if nullif(v_room_json ->> 'lastHeartbeatAt', '') is not null then
      v_host_last_signal := greatest(v_host_last_signal, (v_room_json ->> 'lastHeartbeatAt')::timestamptz);
    end if;
  exception when others then
    null;
  end;

  v_latest_activity := v_host_last_signal;

  -- Evaluate latest valid presence row per user (ignoring non-presence JSON or chat starting with '{')
  for v_child in
    select
      c.user_id,
      c.body,
      c.is_hidden,
      c.created_at,
      c.updated_at
    from public.anime_comments c
    where c.anime_id = 'watch_room'
      and c.parent_comment_id = v_room.id
      and c.body like '{%'
    order by c.user_id, greatest(coalesce(c.updated_at, c.created_at), c.created_at) desc
  loop
    if v_child.user_id = any(v_seen_presence_user_ids) then
      continue;
    end if;

    begin
      v_child_json := v_child.body::jsonb;
    exception when others then
      continue;
    end;

    if (v_child_json ->> 'type') <> 'watch_room_presence' then
      continue;
    end if;

    v_seen_presence_user_ids := array_append(v_seen_presence_user_ids, v_child.user_id);

    v_seen_at := greatest(v_child.created_at, coalesce(v_child.updated_at, v_child.created_at));
    begin
      if nullif(v_child_json ->> 'lastSeenAt', '') is not null then
        v_seen_at := greatest(v_seen_at, (v_child_json ->> 'lastSeenAt')::timestamptz);
      end if;
    exception when others then
      null;
    end;

    if coalesce(v_child.is_hidden, false) = true or (v_child_json ->> 'status') = 'left' then
      v_left_user_ids := array_append(v_left_user_ids, v_child.user_id);
    elsif (v_child_json ->> 'status') = 'active' and v_seen_at >= (v_now - interval '3 minutes') then
      v_latest_activity := greatest(v_latest_activity, v_seen_at);
      if not (v_child.user_id = any(v_active_user_ids)) then
        v_active_user_ids := array_append(v_active_user_ids, v_child.user_id);
      end if;
    end if;
  end loop;

  -- Include latest non-hidden chat message timestamp in activity calculation
  select greatest(v_latest_activity, coalesce(max(c.created_at), v_latest_activity))
    into v_latest_activity
    from public.anime_comments c
   where c.anime_id = 'watch_room'
     and c.parent_comment_id = v_room.id
     and c.is_hidden = false
     and c.body not like '{%';

  -- Merge active host-synced snapshot entries within 3-minute TTL
  if jsonb_typeof(v_room_json -> 'activeParticipants') = 'array' then
    for v_snap in
      select value from jsonb_array_elements(v_room_json -> 'activeParticipants')
    loop
      begin
        v_seen_at := (v_snap ->> 'lastSeenAt')::timestamptz;
      exception when others then
        continue;
      end;

      if v_seen_at is null or v_seen_at < (v_now - interval '3 minutes') then
        continue;
      end if;

      v_latest_activity := greatest(v_latest_activity, v_seen_at);

      if nullif(v_snap ->> 'userId', '') is not null then
        begin
          v_snap_uid := (v_snap ->> 'userId')::uuid;
        exception when others then
          v_snap_uid := null;
        end;
        if v_snap_uid is not null
           and not (v_snap_uid = any(v_left_user_ids))
           and not (v_snap_uid = any(v_active_user_ids)) then
          v_active_user_ids := array_append(v_active_user_ids, v_snap_uid);
        end if;
      else
        v_snap_key := coalesce(nullif(v_snap ->> 'key', ''), '');
        if v_snap_key <> '' and not (v_snap_key = any(v_guest_keys)) then
          v_guest_keys := array_append(v_guest_keys, v_snap_key);
        end if;
      end if;
    end loop;
  end if;

  -- Include host if recently active and not explicitly left
  if v_host_present
     and v_host_last_signal >= (v_now - interval '2 hours')
     and not (v_room.user_id = any(v_left_user_ids))
     and not (v_room.user_id = any(v_active_user_ids)) then
    v_active_user_ids := array_append(v_active_user_ids, v_room.user_id);
  end if;

  v_is_stale :=
    v_latest_activity < (v_now - interval '2 hours')
    or v_host_last_signal < (v_now - interval '6 hours');

  v_count := least(
    coalesce(array_length(v_active_user_ids, 1), 0) + coalesce(array_length(v_guest_keys, 1), 0),
    v_max_participants
  );

  return query select
    (not v_is_stale),
    v_is_stale,
    ((v_count >= v_max_participants) and not (v_inv.invitee_id = any(v_active_user_ids))),
    v_count,
    v_max_participants;
end;
$$;

revoke all on function public.get_private_watch_room_invite_status(uuid) from public, anon;
grant execute on function public.get_private_watch_room_invite_status(uuid) to authenticated, service_role;

-- Row-level SELECT visibility helper for public.anime_comments.
-- Keeps public comments and public Watch Together rooms readable by anon/authenticated,
-- while blocking direct PostgREST access to private Watch Together rooms, private chat,
-- presence records, and accessCodeHash for unauthorized users.
-- Short-circuits author-owned rows (caller_id = p_owner_id) BEFORE querying the table so:
--   1. INSERT ... RETURNING id (PostgREST .insert().select()) works under PostgreSQL MVCC
--      even when the newly inserted row is not yet visible to STABLE subqueries; and
--   2. Direct RPC callers passing p_owner_id = auth.uid() receive an unconditional true
--      without touching the DB, eliminating private-room existence oracles (0 bits leaked).
-- For all non-owner watch_room reads, verifies authoritative stored privacy by PK.
create or replace function public.can_select_anime_comment_row(
  p_row_id uuid,
  p_parent_id uuid,
  p_owner_id uuid,
  p_anime_id text,
  p_body text,
  p_is_hidden boolean
)
returns boolean
language plpgsql
security definer
set search_path = public, pg_temp
stable
as $$
declare
  caller_id uuid := auth.uid();
  v_row_parent_id uuid;
  v_row_owner_id uuid;
  v_row_body text;
  v_row_hidden boolean;
  v_privacy text;
  v_parent_body text;
  v_parent_owner uuid;
begin
  if coalesce(p_is_hidden, false) = true then
    return caller_id is not null
      and (caller_id = p_owner_id or public.is_moderator_or_admin(caller_id));
  end if;

  -- Fast path for regular media comments (no extra lookup; reveals no private state)
  if p_anime_id is distinct from 'watch_room' then
    return true;
  end if;

  -- Author can always read their own non-hidden watch_room row (also required for
  -- INSERT ... RETURNING under PostgreSQL MVCC and prevents p_owner_id oracle probing).
  if caller_id is not null and caller_id = p_owner_id then
    return true;
  end if;

  -- Non-owner read of a watch_room row: verify authoritative stored row by p_row_id
  if p_row_id is null then
    return false;
  end if;

  select c.parent_comment_id, c.user_id, c.body, c.is_hidden
    into v_row_parent_id, v_row_owner_id, v_row_body, v_row_hidden
    from public.anime_comments c
   where c.id = p_row_id
     and c.anime_id = 'watch_room'
   limit 1;

  if v_row_owner_id is null then
    return false;
  end if;

  if coalesce(v_row_hidden, false) = true then
    return caller_id is not null
      and (caller_id = v_row_owner_id or public.is_moderator_or_admin(caller_id));
  end if;

  -- Top-level Watch Together room row
  if v_row_parent_id is null then
    begin
      v_privacy := (v_row_body::jsonb ->> 'privacy');
    exception when others then
      v_privacy := 'private';
    end;

    if coalesce(v_privacy, 'public') <> 'private' then
      return true;
    end if;

    return caller_id is not null and (
      caller_id = v_row_owner_id
      or public.is_moderator_or_admin(caller_id)
      or public.can_access_private_watch_room(p_row_id, caller_id)
    );
  end if;

  -- Watch Together child row (room chat or presence record): inherit parent room privacy
  select c.body, c.user_id
    into v_parent_body, v_parent_owner
    from public.anime_comments c
   where c.id = v_row_parent_id
     and c.anime_id = 'watch_room'
     and c.parent_comment_id is null
   limit 1;

  if v_parent_body is null then
    return false;
  end if;

  begin
    v_privacy := (v_parent_body::jsonb ->> 'privacy');
  exception when others then
    v_privacy := 'private';
  end;

  if coalesce(v_privacy, 'public') <> 'private' then
    return true;
  end if;

  return caller_id is not null and (
    caller_id = v_row_owner_id
    or caller_id = v_parent_owner
    or public.is_moderator_or_admin(caller_id)
    or public.can_access_private_watch_room(v_row_parent_id, caller_id)
  );
end;
$$;

revoke all on function public.can_select_anime_comment_row(uuid, uuid, uuid, text, text, boolean) from public;
grant execute on function public.can_select_anime_comment_row(uuid, uuid, uuid, text, text, boolean) to anon, authenticated, service_role;

drop policy if exists "Users can view visible comments" on public.anime_comments;
drop policy if exists "Users can view their own comments (even if hidden)" on public.anime_comments;
drop policy if exists "Comments are viewable when visible or by author/moderator" on public.anime_comments;
create policy "Comments are viewable when visible or by author/moderator"
  on public.anime_comments for select
  using (
    public.can_select_anime_comment_row(
      id,
      parent_comment_id,
      user_id,
      anime_id,
      body,
      is_hidden
    )
  );

-- Enforce namespace isolation, private watch room write/update protection, and moderation integrity on anime_comments
create or replace function public.enforce_anime_comments_namespace_and_moderation()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  caller_id uuid := auth.uid();
  is_non_mod boolean :=
    auth.role() in ('anon', 'authenticated')
    and (caller_id is null or not public.is_moderator_or_admin(caller_id));
  v_parent_anime_id text;
  v_parent_media_type text;
  v_parent_owner uuid;
  v_parent_parent_id uuid;
  v_parent_body text;
  v_parent_hidden boolean;
  v_parent_privacy text;
begin
  -- Block non-moderators from inserting pre-hidden comments or rooms
  if tg_op = 'INSERT' and is_non_mod then
    if coalesce(new.is_hidden, false) = true then
      raise exception 'Only moderators can create hidden comments or rooms.';
    end if;
  end if;

  -- Validate parent/child namespace match and private room authorization on INSERT and UPDATE
  if new.parent_comment_id is not null then
    select c.anime_id, c.media_type, c.user_id, c.parent_comment_id, c.body, c.is_hidden
      into v_parent_anime_id, v_parent_media_type, v_parent_owner, v_parent_parent_id, v_parent_body, v_parent_hidden
      from public.anime_comments c
     where c.id = new.parent_comment_id
     limit 1;

    if v_parent_anime_id is null then
      raise exception 'Referenced parent comment or room does not exist.';
    end if;

    if v_parent_anime_id <> new.anime_id or v_parent_media_type <> new.media_type then
      raise exception 'Parent and child records must share the same media namespace.';
    end if;

    if new.anime_id = 'watch_room' and v_parent_parent_id is not null then
      raise exception 'Watch Together messages and presence must reference a top-level room.';
    end if;

    -- Prevent unauthorized direct inserts OR updates (e.g., forging presence back to active) into private Watch Together rooms
    if new.anime_id = 'watch_room' and is_non_mod then
      if coalesce(v_parent_hidden, false) = true
         and (tg_op = 'INSERT' or caller_id is distinct from v_parent_owner) then
        raise exception 'Cannot write to a hidden or ended Watch Together room.';
      end if;

      begin
        v_parent_privacy := (v_parent_body::jsonb ->> 'privacy');
      exception when others then
        v_parent_privacy := 'private';
      end;

      if coalesce(v_parent_privacy, 'public') = 'private'
         and caller_id is distinct from v_parent_owner
         and (
           caller_id is null
           or not public.can_access_private_watch_room(new.parent_comment_id, caller_id)
         ) then
        raise exception 'Not authorized to post or write presence in this private Watch Together room.';
      end if;
    end if;
  end if;

  if tg_op = 'UPDATE' and is_non_mod then
    if new.user_id <> old.user_id
       or new.anime_id <> old.anime_id
       or new.media_type <> old.media_type
       or new.parent_comment_id is distinct from old.parent_comment_id
       or new.created_at <> old.created_at then
      raise exception 'Comment ownership and namespace fields are immutable.';
    end if;

    -- Non-moderators may never edit or un-hide any already-hidden row
    if coalesce(old.is_hidden, false) = true then
      raise exception 'Hidden comments or rooms cannot be edited or unhidden by non-moderators.';
    end if;

    -- Only top-level Watch Together room hosts may transition their own active room from visible to hidden (ending/cleaning up a room)
    if new.is_hidden is distinct from old.is_hidden then
      if not (old.anime_id = 'watch_room' and old.parent_comment_id is null and new.is_hidden = true) then
        raise exception 'Only moderators can change comment visibility.';
      end if;
    end if;
  end if;

  return new;
end;
$$;

revoke all on function public.enforce_anime_comments_namespace_and_moderation() from public, anon, authenticated;
grant execute on function public.enforce_anime_comments_namespace_and_moderation() to service_role;

drop trigger if exists trg_anime_comments_namespace_and_moderation on public.anime_comments;
create trigger trg_anime_comments_namespace_and_moderation
  before insert or update on public.anime_comments
  for each row execute function public.enforce_anime_comments_namespace_and_moderation();

-- ============================================================================
-- 4. PRIVATE WATCH TOGETHER REALTIME CHANNEL AUTHORIZATION (`realtime.messages`)
-- ============================================================================

create or replace function public.can_access_private_watch_room_realtime_topic(topic_text text)
returns boolean
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  caller_id uuid := auth.uid();
  room_part text;
  room_uid uuid;
begin
  if caller_id is null or topic_text is null or auth.role() = 'anon' then
    return false;
  end if;

  if topic_text !~ '^nayozu:watch-room-private:[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$' then
    return false;
  end if;

  room_part := split_part(topic_text, ':', 3);
  room_uid := room_part::uuid;

  if public.is_user_actively_restricted(caller_id) then
    return false;
  end if;

  return public.can_access_private_watch_room(room_uid, caller_id);
end;
$$;

revoke all on function public.can_access_private_watch_room_realtime_topic(text) from public, anon;
grant execute on function public.can_access_private_watch_room_realtime_topic(text) to authenticated, service_role;

do $$
begin
  if exists (
    select 1
    from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'realtime'
      and c.relname = 'messages'
  ) then
    execute 'drop policy if exists "realtime_messages_select_watch_room_private" on realtime.messages';
    execute $pol$
      create policy "realtime_messages_select_watch_room_private"
        on realtime.messages
        for select
        to authenticated
        using (
          realtime.topic() like 'nayozu:watch-room-private:%'
          and public.can_access_private_watch_room_realtime_topic(realtime.topic())
        )
    $pol$;

    execute 'drop policy if exists "realtime_messages_insert_watch_room_private" on realtime.messages';
    execute $pol$
      create policy "realtime_messages_insert_watch_room_private"
        on realtime.messages
        for insert
        to authenticated
        with check (
          realtime.topic() like 'nayozu:watch-room-private:%'
          and public.can_access_private_watch_room_realtime_topic(realtime.topic())
        )
    $pol$;
  end if;
end
$$;
