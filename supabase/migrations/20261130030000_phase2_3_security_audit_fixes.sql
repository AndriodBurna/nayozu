-- ============================================================================
-- Phase 2 & Phase 3 Independent Security Audit Remediation
--
-- Remediates empirically confirmed PostgreSQL RLS, trigger, RPC, and timezone
-- vulnerabilities discovered during full-chain PGlite auditing:
--   1. Eliminates `timezone('utc', now())` session-TimeZone drift across active
--      restriction checks, private watch room invites, views, and triggers
--      (which bypassed active suspensions under negative-offset timezones such
--      as America/New_York and rejected valid Watch Room invitations).
--   2. Enforces active presence TTL (5-minute window matching 45s heartbeats /
--      3-minute app TTL) and cancelled/declined invitation revocation in
--      `can_access_private_watch_room`, blocks stale presence resurrection on
--      UPDATE, and invalidates prior public presence rows on public->private flip.
--   3. Blocks bidirectionally blocked users from inserting replies to a
--      blocker's comments or public Watch Together rooms, and blocks replies
--      to moderator-hidden comments.
--   4. Enforces moderator-vs-admin hierarchy across `anime_reviews`,
--      `discussions`, `discussion_replies`, and `anime_comments` UPDATE/DELETE
--      policies, and prevents non-staff authors from deleting moderator-hidden
--      content (preserving moderation audit evidence).
--   5. Replaces the user-settable GUC (`nayozu.internal_notification_sync`)
--      immutability bypass on `user_notifications` with an unforgeable
--      `SECURITY INVOKER` `current_user` check.
--   6. Adds strict `BEFORE UPDATE` immutability triggers to `user_restrictions`
--      and `content_reports` (blocking `revoked_by`/`resolver_id` forgery and
--      tampering with reporter/reason/target columns).
--   7. Prevents administrator self-demotion / self-deletion and `granted_by`
--      forgery on `user_roles`.
--   8. Replaces fragile substring matching in `get_profile_cards_by_ids` with
--      safe JSONB privacy parsing (`_internal_watch_room_privacy`).
--   9. Revokes excess `anon` EXECUTE grants on `is_admin`,
--      `is_user_actively_restricted`, and `is_blocked_between` (regressed in
--      Phase 3).
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. Safe internal helpers (no public/anon/authenticated grants)
-- ----------------------------------------------------------------------------

-- Fix timezone('utc', now()) drift in active restriction check -> use now()
create or replace function public._internal_is_actively_restricted(p_user_id uuid)
returns boolean
language sql
security definer
set search_path = public, pg_temp
stable
as $$
  select case
    when p_user_id is null then false
    else exists (
      select 1
      from public.user_restrictions r
      where r.user_id = p_user_id
        and r.status = 'active'
        and r.restriction_type <> 'warning'
        and (r.restricted_until is null or r.restricted_until > now())
    )
  end;
$$;

revoke all on function public._internal_is_actively_restricted(uuid) from public;
revoke all on function public._internal_is_actively_restricted(uuid) from anon;
revoke all on function public._internal_is_actively_restricted(uuid) from authenticated;

-- Safe JSONB parser for Watch Together room privacy (immune to whitespace / pretty-printing)
create or replace function public._internal_watch_room_privacy(p_body text)
returns text
language plpgsql
immutable
set search_path = public, pg_temp
as $$
declare
  v_json jsonb;
  v_privacy text;
begin
  if p_body is null or left(btrim(p_body), 1) <> '{' then
    return 'public';
  end if;
  begin
    v_json := p_body::jsonb;
  exception when others then
    return 'public';
  end;
  v_privacy := lower(coalesce(v_json ->> 'privacy', 'public'));
  if v_privacy = 'private' then
    return 'private';
  end if;
  return 'public';
end;
$$;

revoke all on function public._internal_watch_room_privacy(text) from public;
revoke all on function public._internal_watch_room_privacy(text) from anon;
revoke all on function public._internal_watch_room_privacy(text) from authenticated;

-- Internal hierarchy check: active admin can moderate anyone; active moderator cannot moderate admins
create or replace function public._internal_can_moderate_target_user(
  p_actor_id uuid,
  p_target_user_id uuid
)
returns boolean
language sql
security definer
set search_path = public, pg_temp
stable
as $$
  select case
    when p_actor_id is null then false
    when public._internal_is_actively_restricted(p_actor_id) then false
    when public._internal_has_role(p_actor_id, 'admin') then true
    when public._internal_has_role(p_actor_id, 'moderator') then
      not coalesce(public._internal_has_role(p_target_user_id, 'admin'), false)
    else false
  end;
$$;

revoke all on function public._internal_can_moderate_target_user(uuid, uuid) from public;
revoke all on function public._internal_can_moderate_target_user(uuid, uuid) from anon;
revoke all on function public._internal_can_moderate_target_user(uuid, uuid) from authenticated;

-- RLS wrapper using auth.uid() so callers cannot probe arbitrary actor/target pairs
create or replace function public.can_moderate_target_user(p_target_user_id uuid)
returns boolean
language sql
security definer
set search_path = public, pg_temp
stable
as $$
  select public._internal_can_moderate_target_user(auth.uid(), p_target_user_id);
$$;

revoke all on function public.can_moderate_target_user(uuid) from public;
revoke all on function public.can_moderate_target_user(uuid) from anon;
grant execute on function public.can_moderate_target_user(uuid) to authenticated;

-- ----------------------------------------------------------------------------
-- 2. Revoke excess `anon` EXECUTE grants regressed in Phase 3
--    (is_moderator_or_admin remains callable by anon for public SELECT RLS and
--    returns false immediately when auth.uid() is null)
-- ----------------------------------------------------------------------------
revoke execute on function public.is_admin(uuid) from anon;
revoke execute on function public.is_user_actively_restricted(uuid) from anon;
revoke execute on function public.is_blocked_between(uuid, uuid) from anon;

-- ----------------------------------------------------------------------------
-- 3. Harden Private Watch Room access (TTL + explicit invite revocation + now())
--    and update `is_valid_host_watch_room_for_invite` / `get_private_watch_room_invite_status`
-- ----------------------------------------------------------------------------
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
  v_caller uuid := auth.uid();
  v_host_id uuid;
  v_is_hidden boolean;
  v_body text;
  v_privacy text;
begin
  if p_room_id is null or p_user_id is null then
    return false;
  end if;

  -- Restrict direct RPC calls to self unless caller is active staff or service_role
  if v_caller is not null
     and v_caller <> p_user_id
     and not public._internal_is_active_staff(v_caller) then
    return false;
  end if;

  -- Actively restricted non-staff users cannot access private rooms
  if public._internal_is_actively_restricted(p_user_id)
     and not public._internal_is_active_staff(p_user_id) then
    return false;
  end if;

  select ac.user_id, ac.is_hidden, ac.body
  into v_host_id, v_is_hidden, v_body
  from public.anime_comments ac
  where ac.id = p_room_id
    and ac.anime_id = 'watch_room'
    and ac.parent_comment_id is null;

  if v_host_id is null then
    return false;
  end if;

  -- Active moderators/admins can inspect rooms for moderation
  if public._internal_is_active_staff(p_user_id) then
    return true;
  end if;

  -- Host can always access their own room
  if v_host_id = p_user_id then
    return true;
  end if;

  -- Ended or hidden rooms are inaccessible to non-host users
  if v_is_hidden then
    return false;
  end if;

  -- Bidirectional block revokes all access immediately
  if public._internal_is_blocked_between(v_host_id, p_user_id) then
    return false;
  end if;

  v_privacy := public._internal_watch_room_privacy(v_body);
  if v_privacy <> 'private' then
    return true;
  end if;

  -- Accepted, unexpired invitation backed by an active accepted friendship
  if exists (
    select 1
    from public.watch_room_invitations inv
    where inv.room_id = p_room_id
      and inv.host_id = v_host_id
      and inv.invitee_id = p_user_id
      and inv.status = 'accepted'
      and inv.expires_at > now()
      and public._internal_are_users_friends(v_host_id, p_user_id)
  ) then
    return true;
  end if;

  -- If the host explicitly cancelled or the invitee declined an invitation to this room,
  -- do not allow stale presence records to grant access.
  if exists (
    select 1
    from public.watch_room_invitations inv
    where inv.room_id = p_room_id
      and inv.host_id = v_host_id
      and inv.invitee_id = p_user_id
      and inv.status in ('cancelled', 'declined')
  ) then
    return false;
  end if;

  -- Active participant presence record MUST be fresh (within 5-minute active window;
  -- connected clients send heartbeats every 45s and app TTL is 3 minutes).
  if exists (
    select 1
    from public.anime_comments child
    where child.anime_id = 'watch_room'
      and child.parent_comment_id = p_room_id
      and child.user_id = p_user_id
      and child.is_hidden = false
      and child.updated_at >= (now() - interval '5 minutes')
      and left(btrim(child.body), 1) = '{'
      and child.body like '%"watch_room_presence"%'
      and (child.body::jsonb ->> 'type') = 'watch_room_presence'
      and (child.body::jsonb ->> 'status') = 'active'
  ) then
    return true;
  end if;

  return false;
end;
$$;

revoke all on function public.can_access_private_watch_room(uuid, uuid) from public;
revoke all on function public.can_access_private_watch_room(uuid, uuid) from anon;
grant execute on function public.can_access_private_watch_room(uuid, uuid) to authenticated;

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
  v_now timestamptz := now();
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
       and not public._internal_is_active_staff(caller_id) then
      return;
    end if;
  end if;

  if v_inv.status not in ('pending', 'accepted')
     or v_inv.expires_at <= v_now
     or public._internal_is_blocked_between(v_inv.host_id, v_inv.invitee_id)
     or not public._internal_are_users_friends(v_inv.host_id, v_inv.invitee_id) then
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
      and left(btrim(c.body), 1) = '{'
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

  select greatest(v_latest_activity, coalesce(max(c.created_at), v_latest_activity))
    into v_latest_activity
    from public.anime_comments c
   where c.anime_id = 'watch_room'
     and c.parent_comment_id = v_room.id
     and c.is_hidden = false
     and left(btrim(c.body), 1) <> '{';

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

revoke all on function public.get_private_watch_room_invite_status(uuid) from public;
revoke all on function public.get_private_watch_room_invite_status(uuid) from anon;
grant execute on function public.get_private_watch_room_invite_status(uuid) to authenticated;

-- Also harden `can_select_anime_comment_row` to use `_internal_watch_room_privacy`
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
  v_caller uuid := auth.uid();
  v_parent_body text;
  v_parent_owner uuid;
  v_parent_hidden boolean;
  v_privacy text;
begin
  -- Normal media/community comments (non-watch_room)
  if p_anime_id <> 'watch_room' then
    if not p_is_hidden then
      return true;
    end if;
    if v_caller is not null and (v_caller = p_owner_id or public._internal_is_active_staff(v_caller)) then
      return true;
    end if;
    return false;
  end if;

  -- Active staff can inspect watch_room records for moderation
  if v_caller is not null and public._internal_is_active_staff(v_caller) then
    return true;
  end if;

  -- Top-level watch_room record
  if p_parent_id is null then
    if v_caller is not null and v_caller = p_owner_id then
      return true;
    end if;
    if p_is_hidden then
      return false;
    end if;
    if v_caller is not null and public._internal_is_blocked_between(v_caller, p_owner_id) then
      return false;
    end if;
    v_privacy := public._internal_watch_room_privacy(p_body);
    if v_privacy = 'private' then
      if v_caller is null then
        return false;
      end if;
      return public.can_access_private_watch_room(p_row_id, v_caller);
    end if;
    return true;
  end if;

  -- Child watch_room record (presence or chat)
  select ac.body, ac.user_id, ac.is_hidden
  into v_parent_body, v_parent_owner, v_parent_hidden
  from public.anime_comments ac
  where ac.id = p_parent_id
    and ac.anime_id = 'watch_room'
    and ac.parent_comment_id is null;

  if v_parent_owner is null then
    return false;
  end if;

  if v_caller is not null and v_caller = v_parent_owner then
    return true;
  end if;

  if p_is_hidden or v_parent_hidden then
    return false;
  end if;

  if v_caller is not null and (
    public._internal_is_blocked_between(v_caller, v_parent_owner)
    or public._internal_is_blocked_between(v_caller, p_owner_id)
  ) then
    return false;
  end if;

  v_privacy := public._internal_watch_room_privacy(v_parent_body);
  if v_privacy = 'private' then
    if v_caller is null then
      return false;
    end if;
    return public.can_access_private_watch_room(p_parent_id, v_caller);
  end if;

  return true;
end;
$$;

revoke all on function public.can_select_anime_comment_row(uuid, uuid, uuid, text, text, boolean) from public;
grant execute on function public.can_select_anime_comment_row(uuid, uuid, uuid, text, text, boolean) to anon, authenticated;

-- ----------------------------------------------------------------------------
-- 4. Harden `enforce_anime_comments_namespace_and_moderation`:
--    - Blocks replies to hidden comments or bidirectionally blocked authors
--    - Blocks blocked users from inserting/updating in a host's public watch room
--    - Blocks stale-presence resurrection on UPDATE in private watch rooms
--    - Invalidates non-host presence rows when a watch room flips public -> private
--    - Enforces user_id immutability and moderator-vs-admin hierarchy
-- ----------------------------------------------------------------------------
create or replace function public.enforce_anime_comments_namespace_and_moderation()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_caller uuid := auth.uid();
  v_parent_anime_id text;
  v_parent_media_type text;
  v_parent_parent_id uuid;
  v_parent_owner uuid;
  v_parent_hidden boolean;
  v_parent_body text;
  v_parent_privacy text;
  v_is_staff boolean := false;
  v_is_leaving_presence boolean := false;
begin
  -- Allow trusted internal trigger cascades (e.g. privacy flip invalidating stale presence rows)
  -- and service-role / SQL migrations (no JWT sub). Direct client writes always have pg_trigger_depth() = 1.
  if v_caller is null or pg_trigger_depth() > 1 then
    return new;
  end if;

  v_is_staff := public._internal_is_active_staff(v_caller);

  if tg_op = 'INSERT' then
    -- Prevent cross-namespace parent linking, blocked replies, and replies to hidden parents
    if new.parent_comment_id is not null then
      select ac.anime_id, ac.media_type, ac.parent_comment_id, ac.user_id, ac.is_hidden, ac.body
      into v_parent_anime_id, v_parent_media_type, v_parent_parent_id, v_parent_owner, v_parent_hidden, v_parent_body
      from public.anime_comments ac
      where ac.id = new.parent_comment_id;

      if v_parent_anime_id is null then
        raise exception 'Parent comment or room does not exist.';
      end if;

      if v_parent_hidden and not v_is_staff then
        raise exception 'Cannot reply to hidden or ended content.';
      end if;

      if v_parent_anime_id = 'watch_room' or v_parent_media_type = 'watch_room' then
        if new.anime_id <> 'watch_room' then
          raise exception 'Cannot attach a media comment to a Watch Together room.';
        end if;
        if v_parent_parent_id is not null then
          raise exception 'Watch Together child records must reference a top-level room.';
        end if;

        -- Bidirectional block with room host blocks ALL watch room inserts (public or private)
        if v_caller <> v_parent_owner
           and not v_is_staff
           and public._internal_is_blocked_between(v_caller, v_parent_owner) then
          raise exception 'Cannot interact with this Watch Together room due to user block settings.';
        end if;

        v_parent_privacy := public._internal_watch_room_privacy(v_parent_body);
        if v_parent_privacy = 'private'
           and v_caller <> v_parent_owner
           and not v_is_staff
           and not public.can_access_private_watch_room(new.parent_comment_id, v_caller) then
          raise exception 'Not authorized to post or record presence in this private Watch Together room.';
        end if;
      else
        if new.anime_id = 'watch_room' or new.media_type = 'watch_room' then
          raise exception 'Cannot attach a watch_room record to a standard media comment.';
        end if;
        if v_parent_anime_id <> new.anime_id then
          raise exception 'Reply anime_id must match parent comment anime_id.';
        end if;
        if v_caller <> v_parent_owner
           and not v_is_staff
           and public._internal_is_blocked_between(v_caller, v_parent_owner) then
          raise exception 'Cannot reply to this user due to block settings.';
        end if;
      end if;
    end if;

    -- Non-staff users cannot insert pre-hidden rows
    if not v_is_staff and new.is_hidden = true then
      raise exception 'Only moderators or administrators can insert hidden comments.';
    end if;

    return new;
  end if;

  if tg_op = 'UPDATE' then
    -- Immutable identity and namespace columns
    if new.user_id is distinct from old.user_id then
      raise exception 'anime_comments.user_id is immutable.';
    end if;
    if new.anime_id is distinct from old.anime_id then
      raise exception 'anime_comments.anime_id is immutable.';
    end if;
    if new.parent_comment_id is distinct from old.parent_comment_id then
      raise exception 'anime_comments.parent_comment_id is immutable.';
    end if;

    -- Enforce moderator-vs-admin hierarchy when staff updates another user's row
    if v_caller <> old.user_id then
      if not public._internal_can_moderate_target_user(v_caller, old.user_id) then
        raise exception 'Insufficient moderation privileges for this content owner.';
      end if;
      return new;
    end if;

    -- Owner updating their own row (non-staff checks)
    if not v_is_staff then
      -- Determine if this is an explicit Watch Together presence "left" update
      if old.anime_id = 'watch_room'
         and old.parent_comment_id is not null
         and left(btrim(coalesce(new.body, '')), 1) = '{'
         and coalesce(new.body, '') like '%"watch_room_presence"%' then
        begin
          v_is_leaving_presence :=
            (new.body::jsonb ->> 'type') = 'watch_room_presence'
            and (new.body::jsonb ->> 'status') = 'left';
        exception when others then
          v_is_leaving_presence := false;
        end;
      end if;

      -- Prevent non-staff users from editing or unhiding moderator-hidden content
      if old.is_hidden = true then
        raise exception 'Hidden comments or rooms cannot be edited or unhidden by non-moderators.';
      end if;

      -- Non-staff users can only set is_hidden=true on their own top-level watch_room (ending a room)
      if new.is_hidden is distinct from old.is_hidden then
        if not (old.anime_id = 'watch_room' and old.parent_comment_id is null and new.is_hidden = true) then
          raise exception 'Only moderators or administrators can change moderation visibility.';
        end if;
      end if;

      -- Prevent stale-presence resurrection or blocked-user updates on watch_room child rows
      if old.anime_id = 'watch_room' and old.parent_comment_id is not null and not v_is_leaving_presence then
        select ac.user_id, ac.is_hidden, ac.body
        into v_parent_owner, v_parent_hidden, v_parent_body
        from public.anime_comments ac
        where ac.id = old.parent_comment_id
          and ac.anime_id = 'watch_room'
          and ac.parent_comment_id is null;

        if v_parent_owner is null or v_parent_hidden then
          raise exception 'Watch Together room is no longer active.';
        end if;

        if v_caller <> v_parent_owner then
          if public._internal_is_blocked_between(v_caller, v_parent_owner) then
            raise exception 'Cannot update content in this Watch Together room due to block settings.';
          end if;
          v_parent_privacy := public._internal_watch_room_privacy(v_parent_body);
          if v_parent_privacy = 'private'
             and not public.can_access_private_watch_room(old.parent_comment_id, v_caller) then
            raise exception 'Not authorized to update presence or chat in this private Watch Together room.';
          end if;
        end if;
      end if;
    end if;

    -- If a host flips a watch_room from public -> private, invalidate existing non-host presence rows
    -- that are not backed by an accepted unexpired friend invitation so prior public visitors cannot persist.
    if old.anime_id = 'watch_room'
       and old.parent_comment_id is null
       and public._internal_watch_room_privacy(old.body) <> 'private'
       and public._internal_watch_room_privacy(new.body) = 'private' then
      update public.anime_comments child
      set is_hidden = true,
          updated_at = now()
      where child.anime_id = 'watch_room'
        and child.parent_comment_id = old.id
        and child.user_id <> old.user_id
        and child.is_hidden = false
        and left(btrim(child.body), 1) = '{'
        and child.body like '%"watch_room_presence"%'
        and not exists (
          select 1
          from public.watch_room_invitations inv
          where inv.room_id = old.id
            and inv.host_id = old.user_id
            and inv.invitee_id = child.user_id
            and inv.status = 'accepted'
            and inv.expires_at > now()
            and public._internal_are_users_friends(old.user_id, child.user_id)
        );
    end if;

    return new;
  end if;

  return new;
end;
$$;

revoke all on function public.enforce_anime_comments_namespace_and_moderation() from public;
revoke all on function public.enforce_anime_comments_namespace_and_moderation() from anon;
revoke all on function public.enforce_anime_comments_namespace_and_moderation() from authenticated;

-- ----------------------------------------------------------------------------
-- 5. Enforce Moderator-vs-Admin Hierarchy & Preserve Moderated Evidence on
--    anime_reviews, discussions, discussion_replies, anime_comments
-- ----------------------------------------------------------------------------

-- Also lock user_id immutability & moderator-vs-admin check in review/discussion/reply triggers
create or replace function public.enforce_anime_reviews_moderation_integrity()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_caller uuid := auth.uid();
  v_is_staff boolean := false;
begin
  if v_caller is null then
    return new;
  end if;

  if new.user_id is distinct from old.user_id then
    raise exception 'anime_reviews.user_id is immutable.';
  end if;

  if v_caller <> old.user_id then
    if not public._internal_can_moderate_target_user(v_caller, old.user_id) then
      raise exception 'Insufficient moderation privileges for this review owner.';
    end if;
    return new;
  end if;

  v_is_staff := public._internal_is_active_staff(v_caller);
  if not v_is_staff then
    if old.is_hidden = true then
      raise exception 'Hidden reviews cannot be edited or republished by non-moderators.';
    end if;
    if new.is_hidden is distinct from old.is_hidden then
      raise exception 'Only moderators or administrators can modify review moderation status.';
    end if;
  end if;

  return new;
end;
$$;

revoke all on function public.enforce_anime_reviews_moderation_integrity() from public;
revoke all on function public.enforce_anime_reviews_moderation_integrity() from anon;
revoke all on function public.enforce_anime_reviews_moderation_integrity() from authenticated;

create or replace function public.enforce_discussions_moderation_integrity()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_caller uuid := auth.uid();
  v_is_staff boolean := false;
begin
  if v_caller is null then
    return new;
  end if;

  if new.user_id is distinct from old.user_id then
    raise exception 'discussions.user_id is immutable.';
  end if;

  if v_caller <> old.user_id then
    if not public._internal_can_moderate_target_user(v_caller, old.user_id) then
      raise exception 'Insufficient moderation privileges for this discussion owner.';
    end if;
    return new;
  end if;

  v_is_staff := public._internal_is_active_staff(v_caller);
  if not v_is_staff then
    if old.is_hidden = true then
      raise exception 'Hidden discussions cannot be edited by non-moderators.';
    end if;
    if old.is_locked = true then
      raise exception 'Locked discussions cannot be edited by non-moderators.';
    end if;
    if new.is_hidden is distinct from old.is_hidden or new.is_locked is distinct from old.is_locked then
      raise exception 'Only moderators or administrators can modify discussion moderation flags.';
    end if;
  end if;

  return new;
end;
$$;

revoke all on function public.enforce_discussions_moderation_integrity() from public;
revoke all on function public.enforce_discussions_moderation_integrity() from anon;
revoke all on function public.enforce_discussions_moderation_integrity() from authenticated;

create or replace function public.enforce_discussion_replies_moderation_integrity()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_caller uuid := auth.uid();
  v_is_staff boolean := false;
begin
  if v_caller is null then
    return new;
  end if;

  if new.user_id is distinct from old.user_id then
    raise exception 'discussion_replies.user_id is immutable.';
  end if;

  if v_caller <> old.user_id then
    if not public._internal_can_moderate_target_user(v_caller, old.user_id) then
      raise exception 'Insufficient moderation privileges for this reply owner.';
    end if;
    return new;
  end if;

  v_is_staff := public._internal_is_active_staff(v_caller);
  if not v_is_staff then
    if old.is_hidden = true then
      raise exception 'Hidden replies cannot be edited by non-moderators.';
    end if;
    if new.is_hidden is distinct from old.is_hidden then
      raise exception 'Only moderators or administrators can modify reply moderation visibility.';
    end if;
  end if;

  return new;
end;
$$;

revoke all on function public.enforce_discussion_replies_moderation_integrity() from public;
revoke all on function public.enforce_discussion_replies_moderation_integrity() from anon;
revoke all on function public.enforce_discussion_replies_moderation_integrity() from authenticated;

-- Update UPDATE & DELETE RLS policies on anime_reviews, discussions, discussion_replies, anime_comments
drop policy if exists "Users and moderators can update reviews" on public.anime_reviews;
create policy "Users and moderators can update reviews"
  on public.anime_reviews for update
  to authenticated
  using (
    (auth.uid() = user_id and not public.is_user_actively_restricted(auth.uid()))
    or public.can_moderate_target_user(user_id)
  )
  with check (
    (auth.uid() = user_id and not public.is_user_actively_restricted(auth.uid()))
    or public.can_moderate_target_user(user_id)
  );

drop policy if exists "Users and moderators can delete reviews" on public.anime_reviews;
create policy "Users and moderators can delete reviews"
  on public.anime_reviews for delete
  to authenticated
  using (
    (auth.uid() = user_id and not is_hidden)
    or public.can_moderate_target_user(user_id)
  );

drop policy if exists "Users and moderators can update discussions" on public.discussions;
create policy "Users and moderators can update discussions"
  on public.discussions for update
  to authenticated
  using (
    (auth.uid() = user_id and not public.is_user_actively_restricted(auth.uid()))
    or public.can_moderate_target_user(user_id)
  )
  with check (
    (auth.uid() = user_id and not public.is_user_actively_restricted(auth.uid()))
    or public.can_moderate_target_user(user_id)
  );

drop policy if exists "Users and moderators can delete discussions" on public.discussions;
create policy "Users and moderators can delete discussions"
  on public.discussions for delete
  to authenticated
  using (
    (auth.uid() = user_id and not is_hidden)
    or public.can_moderate_target_user(user_id)
  );

drop policy if exists "Users and moderators can update discussion replies" on public.discussion_replies;
create policy "Users and moderators can update discussion replies"
  on public.discussion_replies for update
  to authenticated
  using (
    (auth.uid() = user_id and not public.is_user_actively_restricted(auth.uid()))
    or public.can_moderate_target_user(user_id)
  )
  with check (
    (auth.uid() = user_id and not public.is_user_actively_restricted(auth.uid()))
    or public.can_moderate_target_user(user_id)
  );

drop policy if exists "Users and moderators can delete discussion replies" on public.discussion_replies;
create policy "Users and moderators can delete discussion replies"
  on public.discussion_replies for delete
  to authenticated
  using (
    (auth.uid() = user_id and not is_hidden)
    or public.can_moderate_target_user(user_id)
  );

drop policy if exists "Users and moderators can update comments" on public.anime_comments;
create policy "Users and moderators can update comments"
  on public.anime_comments for update
  to authenticated
  using (
    (auth.uid() = user_id and not public.is_user_actively_restricted(auth.uid()))
    or public.can_moderate_target_user(user_id)
  )
  with check (
    (auth.uid() = user_id and not public.is_user_actively_restricted(auth.uid()))
    or public.can_moderate_target_user(user_id)
  );

drop policy if exists "Users and moderators can delete comments" on public.anime_comments;
create policy "Users and moderators can delete comments"
  on public.anime_comments for delete
  to authenticated
  using (
    (auth.uid() = user_id and not is_hidden)
    or public.can_moderate_target_user(user_id)
  );

-- ----------------------------------------------------------------------------
-- 6. Replace spoofable GUC bypass in `enforce_user_notification_update_immutability`
--    Uses SECURITY INVOKER so `current_user` is unforgeably `'authenticated'`
--    or `'anon'` for direct PostgREST updates, and `'postgres'`/`'service_role'`
--    when invoked by SECURITY DEFINER triggers/RPCs or service_role.
-- ----------------------------------------------------------------------------
create or replace function public.enforce_user_notification_update_immutability()
returns trigger
language plpgsql
security invoker
set search_path = public, pg_temp
as $$
begin
  -- Allow trusted server-side SECURITY DEFINER functions/triggers and service_role
  -- to synchronize canonical notification fields. Unprivileged roles (`authenticated`,
  -- `anon`) cannot assume another current_user via set_config().
  if current_user not in ('authenticated', 'anon') then
    new.updated_at := now();
    return new;
  end if;

  if new.id is distinct from old.id
     or new.user_id is distinct from old.user_id
     or new.actor_id is distinct from old.actor_id
     or new.notification_type is distinct from old.notification_type
     or new.dedupe_key is distinct from old.dedupe_key
     or new.title is distinct from old.title
     or new.body is distinct from old.body
     or new.link_url is distinct from old.link_url
     or new.created_at is distinct from old.created_at then
    raise exception 'Only is_read may be updated on user_notifications.';
  end if;

  new.updated_at := now();
  return new;
end;
$$;

revoke all on function public.enforce_user_notification_update_immutability() from public;
revoke all on function public.enforce_user_notification_update_immutability() from anon;
revoke all on function public.enforce_user_notification_update_immutability() from authenticated;

-- ----------------------------------------------------------------------------
-- 7. Add BEFORE UPDATE immutability triggers on `user_restrictions` and `content_reports`
--    (Prevents moderators from forging `revoked_by`/`resolver_id` or tampering
--    with immutable audit fields.)
-- ----------------------------------------------------------------------------
create or replace function public.enforce_user_restrictions_update_immutability()
returns trigger
language plpgsql
security invoker
set search_path = public, pg_temp
as $$
declare
  v_caller uuid := auth.uid();
begin
  if current_user not in ('authenticated', 'anon') or v_caller is null then
    return new;
  end if;

  if new.id is distinct from old.id
     or new.user_id is distinct from old.user_id
     or new.restriction_type is distinct from old.restriction_type
     or new.reason is distinct from old.reason
     or new.restricted_until is distinct from old.restricted_until
     or new.created_at is distinct from old.created_at
     or new.created_by is distinct from old.created_by then
    raise exception 'Core user_restrictions audit fields are immutable.';
  end if;

  if old.status = 'revoked' and new.status <> 'revoked' then
    raise exception 'Revoked restrictions cannot be reactivated.';
  end if;

  if new.status = 'revoked' then
    if new.revoked_by is distinct from v_caller then
      raise exception 'revoked_by must match the authenticated actor.';
    end if;
    new.revoked_at := coalesce(new.revoked_at, now());
  else
    if new.revoked_by is distinct from old.revoked_by
       or new.revoked_at is distinct from old.revoked_at then
      raise exception 'revoked_by and revoked_at can only be set when revoking a restriction.';
    end if;
  end if;

  return new;
end;
$$;

revoke all on function public.enforce_user_restrictions_update_immutability() from public;
revoke all on function public.enforce_user_restrictions_update_immutability() from anon;
revoke all on function public.enforce_user_restrictions_update_immutability() from authenticated;

drop trigger if exists trg_user_restrictions_update_immutability on public.user_restrictions;
create trigger trg_user_restrictions_update_immutability
  before update on public.user_restrictions
  for each row
  execute function public.enforce_user_restrictions_update_immutability();

create or replace function public.enforce_content_reports_update_immutability()
returns trigger
language plpgsql
security invoker
set search_path = public, pg_temp
as $$
declare
  v_caller uuid := auth.uid();
begin
  if current_user not in ('authenticated', 'anon') or v_caller is null then
    return new;
  end if;

  if new.id is distinct from old.id
     or new.reporter_id is distinct from old.reporter_id
     or new.content_type is distinct from old.content_type
     or new.content_id is distinct from old.content_id
     or new.category is distinct from old.category
     or new.reason is distinct from old.reason
     or new.explanation is distinct from old.explanation
     or new.created_at is distinct from old.created_at then
    raise exception 'Submitted content_reports fields are immutable.';
  end if;

  if new.status in ('reviewing', 'resolved', 'dismissed') then
    if new.resolver_id is distinct from v_caller then
      raise exception 'resolver_id must match the authenticated moderator or administrator.';
    end if;
  elsif new.status = 'pending' then
    if new.resolver_id is not null or new.resolved_at is not null then
      raise exception 'Pending reports cannot carry resolver_id or resolved_at.';
    end if;
  end if;

  return new;
end;
$$;

revoke all on function public.enforce_content_reports_update_immutability() from public;
revoke all on function public.enforce_content_reports_update_immutability() from anon;
revoke all on function public.enforce_content_reports_update_immutability() from authenticated;

drop trigger if exists trg_content_reports_update_immutability on public.content_reports;
create trigger trg_content_reports_update_immutability
  before update on public.content_reports
  for each row
  execute function public.enforce_content_reports_update_immutability();

-- ----------------------------------------------------------------------------
-- 8. Prevent Admin Self-Lockout & `granted_by` Spoofing on `public.user_roles`
-- ----------------------------------------------------------------------------
drop policy if exists "Only admins can insert role assignments" on public.user_roles;
create policy "Only admins can insert role assignments"
  on public.user_roles for insert
  to authenticated
  with check (
    public.is_admin(auth.uid())
    and (granted_by is null or granted_by = auth.uid())
  );

drop policy if exists "Only admins can update role assignments" on public.user_roles;
create policy "Only admins can update role assignments"
  on public.user_roles for update
  to authenticated
  using (
    public.is_admin(auth.uid())
    and not (user_id = auth.uid() and role = 'admin')
  )
  with check (
    public.is_admin(auth.uid())
    and (granted_by is null or granted_by = auth.uid())
    and not (user_id = auth.uid() and role <> 'admin')
  );

drop policy if exists "Only admins can delete role assignments" on public.user_roles;
create policy "Only admins can delete role assignments"
  on public.user_roles for delete
  to authenticated
  using (
    public.is_admin(auth.uid())
    and not (user_id = auth.uid() and role = 'admin')
  );

-- ----------------------------------------------------------------------------
-- 9. Fix remaining `timezone('utc', now())` comparisons & JSONB privacy parse
-- ----------------------------------------------------------------------------

-- 9a. `watch_room_invitations` INSERT RLS policy -> use `now()`
drop policy if exists "watch_room_invitations_insert_host" on public.watch_room_invitations;
create policy "watch_room_invitations_insert_host"
  on public.watch_room_invitations for insert
  to authenticated
  with check (
    auth.uid() = host_id
    and host_id <> invitee_id
    and status = 'pending'
    and expires_at > now()
    and expires_at <= (now() + interval '24 hours')
    and not public.is_user_actively_restricted(auth.uid())
    and not public.is_user_actively_restricted(invitee_id)
    and not public.is_blocked_between(host_id, invitee_id)
    and public.are_users_friends(host_id, invitee_id)
    and public.is_valid_host_watch_room_for_invite(room_id, host_id)
  );

-- 9b. `enforce_watch_room_invitation_immutability` -> use `now()`
create or replace function public.enforce_watch_room_invitation_immutability()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  caller_id uuid := auth.uid();
begin
  if new.id is distinct from old.id
     or new.room_id is distinct from old.room_id
     or new.host_id is distinct from old.host_id
     or new.invitee_id is distinct from old.invitee_id
     or new.room_title_snapshot is distinct from old.room_title_snapshot
     or new.anime_external_id is distinct from old.anime_external_id
     or new.anime_slug is distinct from old.anime_slug
     or new.anime_title is distinct from old.anime_title
     or new.anime_cover is distinct from old.anime_cover
     or new.episode_number is distinct from old.episode_number
     or new.room_privacy is distinct from old.room_privacy
     or new.created_at is distinct from old.created_at
     or new.expires_at is distinct from old.expires_at then
    raise exception 'Watch room invitation metadata and identity fields are immutable.';
  end if;

  if old.status <> 'pending' then
    raise exception 'Completed watch room invitations cannot change status.';
  end if;

  if caller_id is not null then
    if caller_id = old.host_id then
      if new.status not in ('cancelled', 'expired') then
        raise exception 'Host can only cancel or expire a pending invitation.';
      end if;
    elsif caller_id = old.invitee_id then
      if new.status not in ('accepted', 'declined', 'expired') then
        raise exception 'Invitee can only accept, decline, or expire a pending invitation.';
      end if;
      if new.status = 'accepted' then
        if old.expires_at <= now() then
          raise exception 'Cannot accept an expired Watch Together invitation.';
        end if;
        if public._internal_is_blocked_between(old.host_id, old.invitee_id) then
          raise exception 'Cannot accept an invitation when a user block exists.';
        end if;
        if not public._internal_are_users_friends(old.host_id, old.invitee_id) then
          raise exception 'Only accepted friends can accept a Watch Together invitation.';
        end if;
      end if;
    else
      raise exception 'Unauthorized watch room invitation update.';
    end if;
  end if;

  if new.status in ('accepted', 'declined', 'cancelled', 'expired') then
    new.responded_at := coalesce(new.responded_at, now());
  end if;

  new.updated_at := now();
  return new;
end;
$$;

revoke all on function public.enforce_watch_room_invitation_immutability() from public;
revoke all on function public.enforce_watch_room_invitation_immutability() from anon;
revoke all on function public.enforce_watch_room_invitation_immutability() from authenticated;

-- 9c. `enforce_friendship_update_immutability` -> use `now()`
create or replace function public.enforce_friendship_update_immutability()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  if new.id is distinct from old.id
     or new.requester_id is distinct from old.requester_id
     or new.addressee_id is distinct from old.addressee_id
     or new.pair_user_low is distinct from old.pair_user_low
     or new.pair_user_high is distinct from old.pair_user_high
     or new.created_at is distinct from old.created_at then
    raise exception 'Friendship identity fields are immutable.';
  end if;

  if old.status = 'accepted' and new.status <> 'accepted' then
    raise exception 'Accepted friendship status cannot be reverted.';
  end if;

  if old.status = 'pending' and new.status <> 'accepted' then
    raise exception 'Pending friendship can only transition to accepted.';
  end if;

  new.updated_at := now();
  if old.status = 'pending' and new.status = 'accepted' then
    new.responded_at := coalesce(new.responded_at, now());
  end if;

  return new;
end;
$$;

revoke all on function public.enforce_friendship_update_immutability() from public;
revoke all on function public.enforce_friendship_update_immutability() from anon;
revoke all on function public.enforce_friendship_update_immutability() from authenticated;

-- 9d. `public.public_profiles` view -> preserve exact F-01 column order/semantics & use `now()`
create or replace view public.public_profiles
with (security_barrier = true)
as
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
            and (ur.restricted_until is null or ur.restricted_until > now())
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
        and (ur.restricted_until is null or ur.restricted_until > now())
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
        and (ur.restricted_until is null or ur.restricted_until > now())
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

-- 9e. `public.get_profile_cards_by_ids` -> use `_internal_watch_room_privacy` instead of LIKE substring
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
  v_ids uuid[];
begin
  if p_user_ids is null or coalesce(array_length(p_user_ids, 1), 0) = 0 then
    return;
  end if;

  select array_agg(distinct u)
  into v_ids
  from unnest(p_user_ids[1:200]) as u
  where u is not null;

  if v_ids is null or coalesce(array_length(v_ids, 1), 0) = 0 then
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
  where p.id = any(v_ids)
    and (
      p.profile_visibility = 'public'
      or (v_caller is not null and p.id = v_caller)
      or v_is_staff
      or (
        v_caller is not null
        and exists (
          select 1
          from public.friendships f
          where (f.requester_id = v_caller and f.addressee_id = p.id)
             or (f.requester_id = p.id and f.addressee_id = v_caller)
        )
      )
      or (
        v_caller is not null
        and exists (
          select 1
          from public.user_blocks ub
          where ub.blocker_id = v_caller
            and ub.blocked_id = p.id
        )
      )
      or (
        v_caller is not null
        and exists (
          select 1
          from public.watch_room_invitations inv
          where (inv.host_id = v_caller and inv.invitee_id = p.id)
             or (inv.invitee_id = v_caller and inv.host_id = p.id)
        )
      )
      or (
        not (v_caller is not null and public._internal_is_blocked_between(v_caller, p.id))
        and (
          exists (
            select 1
            from public.anime_reviews ar
            where ar.user_id = p.id
              and ar.is_hidden = false
          )
          or exists (
            select 1
            from public.discussions d
            where d.user_id = p.id
              and d.is_hidden = false
          )
          or exists (
            select 1
            from public.discussion_replies dr
            where dr.user_id = p.id
              and dr.is_hidden = false
          )
          or exists (
            select 1
            from public.anime_comments ac
            where ac.user_id = p.id
              and ac.is_hidden = false
              and (
                ac.anime_id <> 'watch_room'
                or (
                  ac.parent_comment_id is null
                  and public._internal_watch_room_privacy(ac.body) <> 'private'
                )
              )
          )
        )
      )
    );
end;
$$;

revoke all on function public.get_profile_cards_by_ids(uuid[]) from public;
grant execute on function public.get_profile_cards_by_ids(uuid[]) to anon, authenticated;

-- 9f. `is_valid_host_watch_room_for_invite` -> use `now()`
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
       and not public._internal_is_active_staff(caller_id) then
      if public._internal_is_blocked_between(p_host_id, caller_id) then
        return false;
      end if;

      if not exists (
        select 1
        from public.watch_room_invitations inv
        where inv.room_id = p_room_id
          and inv.host_id = p_host_id
          and inv.invitee_id = caller_id
          and inv.status in ('pending', 'accepted')
          and inv.expires_at > now()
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

  return coalesce(v_status, 'live') <> 'ended';
end;
$$;

revoke all on function public.is_valid_host_watch_room_for_invite(uuid, uuid) from public;
revoke all on function public.is_valid_host_watch_room_for_invite(uuid, uuid) from anon;
grant execute on function public.is_valid_host_watch_room_for_invite(uuid, uuid) to authenticated;

-- 9g. `create_verified_friend_notification` -> use `now()` and rely on SECURITY DEFINER current_user
create or replace function public.create_verified_friend_notification(
  target_user_id uuid,
  notif_type text
)
returns boolean
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  caller_id uuid := auth.uid();
  actor_label text;
  relationship_event_at timestamptz;
  computed_dedupe text;
  computed_title text;
  computed_body text;
  computed_link text;
begin
  if caller_id is null or target_user_id is null or caller_id = target_user_id then
    raise exception 'Invalid notification actor or recipient.';
  end if;

  if public._internal_is_actively_restricted(caller_id) then
    raise exception 'Restricted users cannot create notifications.';
  end if;

  if public._internal_is_blocked_between(caller_id, target_user_id) then
    raise exception 'Blocked users cannot create notifications.';
  end if;

  if notif_type = 'friend_request_received' then
    select f.created_at
      into relationship_event_at
      from public.friendships f
     where f.requester_id = caller_id
       and f.addressee_id = target_user_id
       and f.status = 'pending'
     limit 1;

    if relationship_event_at is null then
      raise exception 'Cannot create friend_request_received notification without an active pending friend request.';
    end if;

    select coalesce(nullif(trim(p.display_name), ''), p.username, 'A member')
      into actor_label
      from public.profiles p
     where p.id = caller_id;
    actor_label := coalesce(actor_label, 'A member');

    computed_dedupe := 'friend_request_received:' || caller_id::text || ':' || target_user_id::text;
    computed_title := left(actor_label || ' sent you a friend request', 200);
    computed_body := 'Review and accept or decline this request in your Friends tab.';
    computed_link := '/profile?tab=friends&subtab=incoming';

  elsif notif_type = 'friend_request_accepted' then
    select coalesce(f.responded_at, f.updated_at, f.created_at)
      into relationship_event_at
      from public.friendships f
     where f.requester_id = target_user_id
       and f.addressee_id = caller_id
       and f.status = 'accepted'
     limit 1;

    if relationship_event_at is null then
      raise exception 'Cannot create friend_request_accepted notification without an accepted friendship.';
    end if;

    select coalesce(nullif(trim(p.display_name), ''), p.username, 'A member')
      into actor_label
      from public.profiles p
     where p.id = caller_id;
    actor_label := coalesce(actor_label, 'A member');

    computed_dedupe := 'friend_request_accepted:' || caller_id::text || ':' || target_user_id::text;
    computed_title := left(actor_label || ' accepted your friend request', 200);
    computed_body := 'You are now connected as friends on Nayozu.';
    computed_link := '/profile?tab=friends&subtab=friends';
  else
    raise exception 'Unsupported notification type.';
  end if;

  insert into public.user_notifications (
    user_id,
    actor_id,
    notification_type,
    dedupe_key,
    title,
    body,
    link_url,
    is_read,
    created_at,
    updated_at
  ) values (
    target_user_id,
    caller_id,
    notif_type,
    computed_dedupe,
    computed_title,
    computed_body,
    computed_link,
    false,
    greatest(now(), relationship_event_at),
    now()
  )
  on conflict (user_id, dedupe_key) do update
    set title = excluded.title,
        body = excluded.body,
        link_url = excluded.link_url,
        is_read = case
          when public.user_notifications.created_at < relationship_event_at then false
          else public.user_notifications.is_read
        end,
        created_at = case
          when public.user_notifications.created_at < relationship_event_at then greatest(now(), relationship_event_at)
          else public.user_notifications.created_at
        end,
        updated_at = case
          when public.user_notifications.created_at < relationship_event_at then now()
          else public.user_notifications.updated_at
        end;

  return true;
end;
$$;

revoke all on function public.create_verified_friend_notification(uuid, text) from public;
revoke all on function public.create_verified_friend_notification(uuid, text) from anon;
grant execute on function public.create_verified_friend_notification(uuid, text) to authenticated;
