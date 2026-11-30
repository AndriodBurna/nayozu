-- ============================================================================
-- Migration: 20261130000000_phase3_platform_security_and_indexes.sql
--
-- Phase 3 Platform Security Stabilization & Performance Indexes (Additive):
-- 1. Exclude actively suspended moderators/admins from `is_moderator_or_admin`
--    and `is_admin` so suspended staff immediately lose DB-level RLS privileges.
-- 2. Harden `SECURITY DEFINER` oracle functions (`is_blocked_between`,
--    `is_user_actively_restricted`, `is_moderator_or_admin`, `is_admin`,
--    `can_reply_to_discussion`, `can_react_to_target`, `handle_new_user`) with
--    `SET search_path = public, pg_temp` and strict caller scoping to eliminate
--    anonymous and third-party enumeration of blocks, bans, and staff roles.
-- 3. Harden `public.user_restrictions` RLS: prevent self-unban, prevent
--    moderators from suspending admins/moderators or revoking admin-issued
--    restrictions, enforce `created_by = auth.uid()`, and restrict DELETE to
--    active admins only.
-- 4. Harden `public.content_reports` INSERT & DELETE RLS: block suspended
--    reporters, prevent forged pre-resolved metadata on INSERT, and restrict
--    DELETE to active admins only.
-- 5. Harden `public.moderation_logs` INSERT RLS: prevent moderators from
--    spoofing `actor_role = 'admin'`.
-- 6. Revoke both `pending` AND `accepted` `watch_room_invitations` when a
--    friendship is deleted, and bound `expires_at` on invitation INSERT.
-- 7. Harden `storage.objects` policies on the `avatars` bucket to prevent
--    anonymous directory listing (`storage.list()`) of all user UUID folders
--    while preserving public CDN URL reads (`/storage/v1/object/public/avatars/...`).
-- 8. Add benchmarked partial indexes on `public.anime_comments` for Watch
--    Together lobby & presence lookups (16 kB each, 0 write overhead on
--    regular media comments).
-- ============================================================================

-- ============================================================================
-- 1. INTERNAL UNSCOPED ROLE / RESTRICTION HELPERS (NOT DIRECTLY CALLABLE BY CLIENTS)
-- ============================================================================

create or replace function public._internal_has_role(p_user_id uuid, p_role text)
returns boolean
language sql
security definer
set search_path = public, pg_temp
stable
as $$
  select case
    when p_user_id is null or p_role is null then false
    else exists (
      select 1
      from public.user_roles ur
      where ur.user_id = p_user_id
        and ur.role = p_role
    )
  end;
$$;

revoke all on function public._internal_has_role(uuid, text) from public, anon, authenticated;
grant execute on function public._internal_has_role(uuid, text) to service_role;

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
        and r.restriction_type in ('temporary_suspension', 'permanent_suspension')
        and (r.restricted_until is null or r.restricted_until > timezone('utc', now()))
    )
  end;
$$;

revoke all on function public._internal_is_actively_restricted(uuid) from public, anon, authenticated;
grant execute on function public._internal_is_actively_restricted(uuid) to service_role;

create or replace function public._internal_is_active_staff(p_user_id uuid)
returns boolean
language sql
security definer
set search_path = public, pg_temp
stable
as $$
  select case
    when p_user_id is null then false
    else (
      (public._internal_has_role(p_user_id, 'moderator')
       or public._internal_has_role(p_user_id, 'admin'))
      and not public._internal_is_actively_restricted(p_user_id)
    )
  end;
$$;

revoke all on function public._internal_is_active_staff(uuid) from public, anon, authenticated;
grant execute on function public._internal_is_active_staff(uuid) to service_role;

-- ============================================================================
-- 2. CALLER-SCOPED, SUSPENSION-AWARE SECURITY DEFINER FUNCTIONS
-- ============================================================================

create or replace function public.is_user_actively_restricted(user_uuid uuid)
returns boolean
language plpgsql
security definer
set search_path = public, pg_temp
stable
as $$
declare
  v_role text := coalesce(auth.role(), '');
  v_caller uuid := auth.uid();
begin
  if user_uuid is null then
    return false;
  end if;

  -- Prevent anonymous and arbitrary stranger enumeration of user bans via PostgREST RPC.
  -- Allow self-checks, active staff, and accepted friends (used in invitation INSERT RLS).
  if v_role in ('anon', 'authenticated') then
    if v_caller is null then
      return false;
    end if;
    if v_caller <> user_uuid
       and not public._internal_is_active_staff(v_caller)
       and not exists (
         select 1
         from public.friendships f
         where f.pair_user_low = least(v_caller, user_uuid)
           and f.pair_user_high = greatest(v_caller, user_uuid)
           and f.status = 'accepted'
       ) then
      return false;
    end if;
  end if;

  return public._internal_is_actively_restricted(user_uuid);
end;
$$;

-- Note: anon retains EXECUTE solely if any public SELECT RLS evaluates it,
-- but function fails closed (`return false`) whenever auth.uid() is null.
revoke all on function public.is_user_actively_restricted(uuid) from public;
grant execute on function public.is_user_actively_restricted(uuid) to anon, authenticated, service_role;

create or replace function public.is_moderator_or_admin(user_uuid uuid)
returns boolean
language plpgsql
security definer
set search_path = public, pg_temp
stable
as $$
declare
  v_role text := coalesce(auth.role(), '');
  v_caller uuid := auth.uid();
begin
  if user_uuid is null then
    return false;
  end if;

  -- Prevent anonymous and normal-user enumeration of staff accounts via PostgREST RPC.
  if v_role in ('anon', 'authenticated') then
    if v_caller is null then
      return false;
    end if;
    if v_caller <> user_uuid and not public._internal_is_active_staff(v_caller) then
      return false;
    end if;
  end if;

  return public._internal_is_active_staff(user_uuid);
end;
$$;

-- anon retains EXECUTE because public SELECT RLS on reviews/discussions/comments
-- evaluates `is_moderator_or_admin(auth.uid())` when hidden rows exist; auth.uid() is NULL
-- for anon so it immediately returns false without leaking anything.
revoke all on function public.is_moderator_or_admin(uuid) from public;
grant execute on function public.is_moderator_or_admin(uuid) to anon, authenticated, service_role;

create or replace function public.is_admin(user_uuid uuid)
returns boolean
language plpgsql
security definer
set search_path = public, pg_temp
stable
as $$
declare
  v_role text := coalesce(auth.role(), '');
  v_caller uuid := auth.uid();
begin
  if user_uuid is null then
    return false;
  end if;

  if v_role in ('anon', 'authenticated') then
    if v_caller is null then
      return false;
    end if;
    if v_caller <> user_uuid and not public._internal_is_active_staff(v_caller) then
      return false;
    end if;
  end if;

  return public._internal_has_role(user_uuid, 'admin')
    and not public._internal_is_actively_restricted(user_uuid);
end;
$$;

revoke all on function public.is_admin(uuid) from public;
grant execute on function public.is_admin(uuid) to anon, authenticated, service_role;

create or replace function public.is_blocked_between(user_a uuid, user_b uuid)
returns boolean
language plpgsql
security definer
set search_path = public, pg_temp
stable
as $$
declare
  v_role text := coalesce(auth.role(), '');
  v_caller uuid := auth.uid();
begin
  if user_a is null or user_b is null then
    return false;
  end if;

  -- Prevent anonymous and third-party scraping of the private user_blocks graph.
  if v_role in ('anon', 'authenticated') then
    if v_caller is null then
      return false;
    end if;
    if v_caller <> user_a
       and v_caller <> user_b
       and not public._internal_is_active_staff(v_caller) then
      return false;
    end if;
  end if;

  return exists (
    select 1
    from public.user_blocks b
    where (b.blocker_id = user_a and b.blocked_id = user_b)
       or (b.blocker_id = user_b and b.blocked_id = user_a)
  );
end;
$$;

revoke all on function public.is_blocked_between(uuid, uuid) from public;
grant execute on function public.is_blocked_between(uuid, uuid) to anon, authenticated, service_role;

-- Harden search_path and caller-binding on discussion/reaction helper functions
create or replace function public.can_reply_to_discussion(p_user_id uuid, p_discussion_id uuid)
returns boolean
language plpgsql
security definer
set search_path = public, pg_temp
stable
as $$
declare
  v_role text := coalesce(auth.role(), '');
  v_caller uuid := auth.uid();
begin
  if p_user_id is null or p_discussion_id is null then
    return false;
  end if;

  if v_role in ('anon', 'authenticated') then
    if v_caller is null or v_caller <> p_user_id then
      return false;
    end if;
  end if;

  return exists (
    select 1
    from public.discussions d
    where d.id = p_discussion_id
      and not d.is_hidden
      and (not d.is_locked or public._internal_is_active_staff(p_user_id))
      and not exists (
        select 1
        from public.user_blocks b
        where (b.blocker_id = p_user_id and b.blocked_id = d.user_id)
           or (b.blocker_id = d.user_id and b.blocked_id = p_user_id)
      )
  );
end;
$$;

revoke all on function public.can_reply_to_discussion(uuid, uuid) from public, anon;
grant execute on function public.can_reply_to_discussion(uuid, uuid) to authenticated, service_role;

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
  v_role text := coalesce(auth.role(), '');
  v_caller uuid := auth.uid();
  v_owner_id uuid;
  v_hidden boolean;
  v_anime_id text;
begin
  if p_user_id is null or p_target_id is null then
    return false;
  end if;

  if v_role in ('anon', 'authenticated') then
    if v_caller is null or v_caller <> p_user_id then
      return false;
    end if;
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
    select user_id, is_hidden, anime_id into v_owner_id, v_hidden, v_anime_id
    from public.anime_comments
    where id = p_target_id;
    -- Never allow probing private watch_room records through reactions
    if v_anime_id = 'watch_room' then
      return false;
    end if;
  else
    return false;
  end if;

  if v_owner_id is null or coalesce(v_hidden, false) = true then
    return false;
  end if;

  if exists (
    select 1
    from public.user_blocks b
    where (b.blocker_id = p_user_id and b.blocked_id = v_owner_id)
       or (b.blocker_id = v_owner_id and b.blocked_id = p_user_id)
  ) then
    return false;
  end if;

  return true;
end;
$$;

revoke all on function public.can_react_to_target(uuid, text, uuid) from public, anon;
grant execute on function public.can_react_to_target(uuid, text, uuid) to authenticated, service_role;

-- Normalize search_path on handle_new_user trigger function
alter function public.handle_new_user() set search_path = public, pg_temp;

-- ============================================================================
-- 3. HARDEN public.user_restrictions RLS (NO SELF-UNBAN, ROLE HIERARCHY)
-- ============================================================================

create or replace function public.can_issue_user_restriction(
  p_target_user_id uuid,
  p_created_by uuid
)
returns boolean
language plpgsql
security definer
set search_path = public, pg_temp
stable
as $$
declare
  v_caller uuid := auth.uid();
begin
  if v_caller is null or p_target_user_id is null then
    return false;
  end if;
  if p_created_by is distinct from v_caller or p_target_user_id = v_caller then
    return false;
  end if;
  if not public._internal_is_active_staff(v_caller) then
    return false;
  end if;
  if public._internal_has_role(p_target_user_id, 'admin') then
    return false;
  end if;
  if public._internal_has_role(p_target_user_id, 'moderator')
     and not (public._internal_has_role(v_caller, 'admin')
              and not public._internal_is_actively_restricted(v_caller)) then
    return false;
  end if;
  return true;
end;
$$;

revoke all on function public.can_issue_user_restriction(uuid, uuid) from public, anon;
grant execute on function public.can_issue_user_restriction(uuid, uuid) to authenticated, service_role;

create or replace function public.can_update_user_restriction(
  p_target_user_id uuid,
  p_created_by uuid
)
returns boolean
language plpgsql
security definer
set search_path = public, pg_temp
stable
as $$
declare
  v_caller uuid := auth.uid();
  v_caller_is_admin boolean;
begin
  if v_caller is null or p_target_user_id is null then
    return false;
  end if;
  if p_target_user_id = v_caller then
    return false;
  end if;
  if not public._internal_is_active_staff(v_caller) then
    return false;
  end if;

  v_caller_is_admin := public._internal_has_role(v_caller, 'admin')
    and not public._internal_is_actively_restricted(v_caller);
  if v_caller_is_admin then
    return true;
  end if;

  if public._internal_has_role(p_target_user_id, 'admin')
     or public._internal_has_role(p_target_user_id, 'moderator') then
    return false;
  end if;
  if p_created_by is not null and public._internal_has_role(p_created_by, 'admin') then
    return false;
  end if;

  return true;
end;
$$;

revoke all on function public.can_update_user_restriction(uuid, uuid) from public, anon;
grant execute on function public.can_update_user_restriction(uuid, uuid) to authenticated, service_role;

drop policy if exists "Only moderators and admins can insert restrictions" on public.user_restrictions;
create policy "Only moderators and admins can insert restrictions"
  on public.user_restrictions for insert
  to authenticated
  with check (
    public.can_issue_user_restriction(user_id, created_by)
  );

drop policy if exists "Only moderators and admins can update restrictions" on public.user_restrictions;
create policy "Only moderators and admins can update restrictions"
  on public.user_restrictions for update
  to authenticated
  using (
    public.can_update_user_restriction(user_id, created_by)
  )
  with check (
    public.can_update_user_restriction(user_id, created_by)
  );

drop policy if exists "Only moderators and admins can delete restrictions" on public.user_restrictions;
drop policy if exists "Only admins can delete restrictions" on public.user_restrictions;
create policy "Only admins can delete restrictions"
  on public.user_restrictions for delete
  to authenticated
  using (
    public.is_admin(auth.uid())
    and user_id <> auth.uid()
  );

-- ============================================================================
-- 4. HARDEN public.content_reports RLS
-- ============================================================================

drop policy if exists "Users can insert their own reports" on public.content_reports;
create policy "Users can insert their own reports"
  on public.content_reports for insert
  to authenticated
  with check (
    auth.uid() = reporter_id
    and not public.is_user_actively_restricted(auth.uid())
    and status = 'pending'
    and resolver_id is null
    and resolved_at is null
    and resolution_notes is null
  );

drop policy if exists "Moderators and admins can delete reports" on public.content_reports;
drop policy if exists "Only admins can delete reports" on public.content_reports;
create policy "Only admins can delete reports"
  on public.content_reports for delete
  to authenticated
  using ( public.is_admin(auth.uid()) );

-- ============================================================================
-- 5. HARDEN public.moderation_logs actor_role INTEGRITY
-- ============================================================================

drop policy if exists "Moderators and admins can insert moderation logs" on public.moderation_logs;
create policy "Moderators and admins can insert moderation logs"
  on public.moderation_logs for insert
  to authenticated
  with check (
    auth.uid() = actor_id
    and public.is_moderator_or_admin(auth.uid())
    and (
      actor_role = 'moderator'
      or (actor_role = 'admin' and public.is_admin(auth.uid()))
    )
  );

-- ============================================================================
-- 6. WATCH TOGETHER INVITATIONS: REVOKE ACCEPTED INVITES ON UNFRIEND & BOUND EXPIRY
-- ============================================================================

drop policy if exists "watch_room_invitations_insert_host" on public.watch_room_invitations;
create policy "watch_room_invitations_insert_host"
  on public.watch_room_invitations
  for insert
  to authenticated
  with check (
    auth.uid() = host_id
    and host_id <> invitee_id
    and status = 'pending'
    and expires_at > timezone('utc', now())
    and expires_at <= timezone('utc', now()) + interval '24 hours'
    and not public.is_user_actively_restricted(auth.uid())
    and not public.is_user_actively_restricted(invitee_id)
    and not public.is_blocked_between(host_id, invitee_id)
    and public.are_users_friends(host_id, invitee_id)
    and public.is_valid_host_watch_room_for_invite(room_id, host_id)
  );

create or replace function public.cleanup_accepted_watch_invites_on_unfriend()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  delete from public.watch_room_invitations
   where status in ('pending', 'accepted')
     and (
       (host_id = old.requester_id and invitee_id = old.addressee_id)
       or (host_id = old.addressee_id and invitee_id = old.requester_id)
     );
  return old;
end;
$$;

revoke all on function public.cleanup_accepted_watch_invites_on_unfriend() from public, anon, authenticated;
grant execute on function public.cleanup_accepted_watch_invites_on_unfriend() to service_role;

drop trigger if exists trg_cleanup_watch_invites_on_unfriend on public.friendships;
create trigger trg_cleanup_watch_invites_on_unfriend
  after delete on public.friendships
  for each row execute function public.cleanup_accepted_watch_invites_on_unfriend();

-- ============================================================================
-- 7. STORAGE AVATARS BUCKET: PREVENT ANONYMOUS LISTING OF USER UUID FOLDERS
-- ============================================================================
-- Note: `avatars` has `public = true`, so direct CDN reads via
-- `/storage/v1/object/public/avatars/<uid>/<file>` work without a broad SELECT
-- policy on `storage.objects`. Narrowing SELECT to owner-only prevents
-- anonymous `storage.from('avatars').list()` enumeration of all user UUIDs.

drop policy if exists "Avatar images are publicly accessible" on storage.objects;
drop policy if exists "Users can list their own avatar folder" on storage.objects;
create policy "Users can list their own avatar folder"
  on storage.objects for select
  to authenticated
  using (
    bucket_id = 'avatars'
    and (storage.foldername(name))[1] = auth.uid()::text
  );

drop policy if exists "Users can upload their own avatar" on storage.objects;
create policy "Users can upload their own avatar"
  on storage.objects for insert
  to authenticated
  with check (
    bucket_id = 'avatars'
    and (storage.foldername(name))[1] = auth.uid()::text
    and not public.is_user_actively_restricted(auth.uid())
  );

drop policy if exists "Users can update their own avatar" on storage.objects;
create policy "Users can update their own avatar"
  on storage.objects for update
  to authenticated
  using (
    bucket_id = 'avatars'
    and (storage.foldername(name))[1] = auth.uid()::text
    and not public.is_user_actively_restricted(auth.uid())
  )
  with check (
    bucket_id = 'avatars'
    and (storage.foldername(name))[1] = auth.uid()::text
    and not public.is_user_actively_restricted(auth.uid())
  );

-- ============================================================================
-- 8. PHASE G: BENCHMARKED PARTIAL INDEXES FOR WATCH TOGETHER PERFORMANCE
-- ============================================================================

create index if not exists idx_anime_comments_watch_room_top_active
  on public.anime_comments (created_at desc)
  where anime_id = 'watch_room'
    and parent_comment_id is null
    and is_hidden = false;

create index if not exists idx_anime_comments_watch_room_presence_lookup
  on public.anime_comments (parent_comment_id, user_id)
  where anime_id = 'watch_room'
    and parent_comment_id is not null
    and is_hidden = false
    and body like '{%';
