-- ============================================================================
-- Migration: 20261204000000_super_admin_system.sql
--
-- Incremental, additive Super Admin, 4-Tier RBAC, Platform Settings & Safe
-- Owner Bootstrap Migration:
-- 1. Extends `public.user_roles` to support `('moderator', 'admin', 'super_admin')`
--    without creating duplicate RBAC tables.
-- 2. Updates internal & caller-scoped SECURITY DEFINER helpers
--    (`_internal_is_active_staff`, `_internal_is_admin_or_super`,
--    `_internal_is_super_admin`, `is_moderator_or_admin`, `is_admin`,
--    `is_super_admin`) so active `super_admin` inherits all staff/admin checks
--    and suspended staff immediately lose privileges.
-- 3. Hardens `public.user_roles` & `public.user_restrictions` RLS policies to
--    enforce the strict 4-tier hierarchy (preventing self-escalation, preventing
--    admins from promoting to admin/super_admin, and protecting super_admin).
-- 4. Extends `public.moderation_logs` to accept `actor_role = 'super_admin'`
--    with tamper-resistant append-only RLS (no client UPDATE/DELETE).
-- 5. Updates `public.public_profiles` staff check to include `'super_admin'`
--    while keeping all F-01 private profile protections intact.
-- 6. Creates `public.platform_settings` for site-wide configuration editable
--    strictly by active `super_admin` accounts.
-- 7. Creates a locked-down one-time `public.super_admin_bootstrap` table +
--    trigger for `manueldante692@gmail.com`:
--    - If a confirmed Supabase Auth account already exists for that email,
--      grants `super_admin` immediately and marks the bootstrap claimed.
--    - If no confirmed account exists yet, leaves status `'pending'` without
--      granting privileges to any unrelated user, and automatically claims once
--      that exact email is registered and confirmed.
-- 8. Adds authorized `public.admin_list_users` SECURITY DEFINER RPC for admin
--    user search (username, display name, email) restricted strictly to active
--    `admin` and `super_admin` callers.
-- ============================================================================

-- ============================================================================
-- 1. EXTEND public.user_roles CHECK CONSTRAINT FOR 'super_admin'
-- ============================================================================

alter table public.user_roles
  drop constraint if exists user_roles_role_check;

alter table public.user_roles
  add constraint user_roles_role_check
  check (role in ('moderator', 'admin', 'super_admin'));

-- ============================================================================
-- 2. ROLE HIERARCHY INTERNAL & CALLER-SCOPED SECURITY DEFINER HELPERS
-- ============================================================================

create or replace function public._internal_role_rank(p_user_id uuid)
returns integer
language sql
security definer
set search_path = public, pg_temp
stable
as $$
  select coalesce(
    max(
      case ur.role
        when 'super_admin' then 3
        when 'admin' then 2
        when 'moderator' then 1
        else 0
      end
    ),
    0
  )
  from public.user_roles ur
  where ur.user_id = p_user_id;
$$;

revoke all on function public._internal_role_rank(uuid) from public, anon, authenticated;
grant execute on function public._internal_role_rank(uuid) to service_role;

create or replace function public._internal_is_super_admin(p_user_id uuid)
returns boolean
language sql
security definer
set search_path = public, pg_temp
stable
as $$
  select case
    when p_user_id is null then false
    else (
      public._internal_has_role(p_user_id, 'super_admin')
      and not public._internal_is_actively_restricted(p_user_id)
    )
  end;
$$;

revoke all on function public._internal_is_super_admin(uuid) from public, anon, authenticated;
grant execute on function public._internal_is_super_admin(uuid) to service_role;

create or replace function public._internal_is_admin_or_super(p_user_id uuid)
returns boolean
language sql
security definer
set search_path = public, pg_temp
stable
as $$
  select case
    when p_user_id is null then false
    else (
      (public._internal_has_role(p_user_id, 'admin')
       or public._internal_has_role(p_user_id, 'super_admin'))
      and not public._internal_is_actively_restricted(p_user_id)
    )
  end;
$$;

revoke all on function public._internal_is_admin_or_super(uuid) from public, anon, authenticated;
grant execute on function public._internal_is_admin_or_super(uuid) to service_role;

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
       or public._internal_has_role(p_user_id, 'admin')
       or public._internal_has_role(p_user_id, 'super_admin'))
      and not public._internal_is_actively_restricted(p_user_id)
    )
  end;
$$;

revoke all on function public._internal_is_active_staff(uuid) from public, anon, authenticated;
grant execute on function public._internal_is_active_staff(uuid) to service_role;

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

  return public._internal_is_admin_or_super(user_uuid);
end;
$$;

revoke all on function public.is_admin(uuid) from public;
grant execute on function public.is_admin(uuid) to anon, authenticated, service_role;

create or replace function public.is_super_admin(user_uuid uuid)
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

  return public._internal_is_super_admin(user_uuid);
end;
$$;

revoke all on function public.is_super_admin(uuid) from public;
grant execute on function public.is_super_admin(uuid) to anon, authenticated, service_role;

-- ============================================================================
-- 3. HARDEN public.user_roles RLS (DENY SELF-ESCALATION & ENFORCE HIERARCHY)
-- ============================================================================

create or replace function public.can_manage_user_role(
  p_target_user_id uuid,
  p_role text
)
returns boolean
language plpgsql
security definer
set search_path = public, pg_temp
stable
as $$
declare
  v_caller uuid := auth.uid();
  v_caller_rank integer;
  v_target_rank integer;
begin
  if v_caller is null or p_target_user_id is null then
    return false;
  end if;

  -- Nobody can modify their own privileged role via client/RLS paths
  if p_target_user_id = v_caller then
    return false;
  end if;

  -- Suspended callers have zero role-management authority
  if public._internal_is_actively_restricted(v_caller) then
    return false;
  end if;

  v_caller_rank := public._internal_role_rank(v_caller);
  v_target_rank := public._internal_role_rank(p_target_user_id);

  -- Only admin (2) and super_admin (3) may manage roles
  if v_caller_rank < 2 then
    return false;
  end if;

  -- Super Admin rows can never be mutated or created through standard RLS writes
  if v_target_rank >= 3 or p_role = 'super_admin' then
    return false;
  end if;

  -- Admins (rank 2) can only manage moderator rows for non-admin accounts
  if v_caller_rank = 2 then
    return v_target_rank < 2 and p_role = 'moderator';
  end if;

  -- Super Admins (rank 3) can manage moderator and admin rows
  return p_role in ('moderator', 'admin');
end;
$$;

revoke all on function public.can_manage_user_role(uuid, text) from public, anon;
grant execute on function public.can_manage_user_role(uuid, text) to authenticated, service_role;

drop policy if exists "Only admins can insert role assignments" on public.user_roles;
create policy "Only admins can insert role assignments"
  on public.user_roles for insert
  to authenticated
  with check (
    public.can_manage_user_role(user_id, role)
    and granted_by = auth.uid()
  );

drop policy if exists "Only admins can update role assignments" on public.user_roles;
create policy "Only admins can update role assignments"
  on public.user_roles for update
  to authenticated
  using ( public.can_manage_user_role(user_id, role) )
  with check (
    public.can_manage_user_role(user_id, role)
    and granted_by = auth.uid()
  );

drop policy if exists "Only admins can delete role assignments" on public.user_roles;
create policy "Only admins can delete role assignments"
  on public.user_roles for delete
  to authenticated
  using ( public.can_manage_user_role(user_id, role) );

-- ============================================================================
-- 4. UPDATE public.user_restrictions HIERARCHY HELPERS FOR SUPER ADMIN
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
  v_caller_rank integer;
  v_target_rank integer;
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

  v_caller_rank := public._internal_role_rank(v_caller);
  v_target_rank := public._internal_role_rank(p_target_user_id);

  -- Never restrict super_admin, and caller must strictly outrank target
  if v_target_rank >= 3 or v_target_rank >= v_caller_rank then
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
  v_caller_rank integer;
  v_target_rank integer;
  v_issuer_rank integer;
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

  v_caller_rank := public._internal_role_rank(v_caller);
  v_target_rank := public._internal_role_rank(p_target_user_id);
  v_issuer_rank := case
    when p_created_by is null then 0
    else public._internal_role_rank(p_created_by)
  end;

  if v_target_rank >= 3 or v_target_rank >= v_caller_rank then
    return false;
  end if;

  if v_issuer_rank > v_caller_rank then
    return false;
  end if;

  return true;
end;
$$;

revoke all on function public.can_update_user_restriction(uuid, uuid) from public, anon;
grant execute on function public.can_update_user_restriction(uuid, uuid) to authenticated, service_role;

-- ============================================================================
-- 5. EXTEND public.moderation_logs FOR 'super_admin' (APPEND-ONLY AUDIT LOG)
-- ============================================================================

alter table public.moderation_logs
  drop constraint if exists moderation_logs_actor_role_check;

alter table public.moderation_logs
  add constraint moderation_logs_actor_role_check
  check (actor_role in ('moderator', 'admin', 'super_admin'));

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
      or (actor_role = 'super_admin' and public.is_super_admin(auth.uid()))
    )
  );

-- Explicitly ensure audit logs cannot be updated or deleted by clients
revoke update, delete on table public.moderation_logs from anon, authenticated;

-- ============================================================================
-- 6. UPDATE public.public_profiles VIEW STAFF CHECK TO INCLUDE 'super_admin'
-- ============================================================================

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
  or (auth.uid() is not null and auth.uid() = p.id)
  or (
    auth.uid() is not null
    and exists (
      select 1 from public.user_roles r
      where r.user_id = auth.uid() and r.role in ('moderator', 'admin', 'super_admin')
    )
    and not exists (
      select 1 from public.user_restrictions ur
      where ur.user_id = auth.uid()
        and ur.status = 'active'
        and ur.restriction_type in ('temporary_suspension', 'permanent_suspension')
        and (ur.restricted_until is null or ur.restricted_until > timezone('utc', now()))
    )
  )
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

-- ============================================================================
-- 7. GLOBAL PLATFORM SETTINGS TABLE (SUPER ADMIN WRITE, ADMIN READ)
-- ============================================================================

create table if not exists public.platform_settings (
  key text primary key check (key ~ '^[a-z0-9_]{2,64}$'),
  value jsonb not null,
  description text,
  updated_by uuid references auth.users(id) on delete set null,
  updated_at timestamptz not null default timezone('utc', now())
);

alter table public.platform_settings enable row level security;

revoke all on table public.platform_settings from public, anon;
grant select, insert, update on table public.platform_settings to authenticated;

drop policy if exists "Admins can view platform settings" on public.platform_settings;
create policy "Admins can view platform settings"
  on public.platform_settings for select
  to authenticated
  using ( public.is_admin(auth.uid()) );

drop policy if exists "Only Super Admins can insert platform settings" on public.platform_settings;
create policy "Only Super Admins can insert platform settings"
  on public.platform_settings for insert
  to authenticated
  with check (
    public.is_super_admin(auth.uid())
    and updated_by = auth.uid()
  );

drop policy if exists "Only Super Admins can update platform settings" on public.platform_settings;
create policy "Only Super Admins can update platform settings"
  on public.platform_settings for update
  to authenticated
  using ( public.is_super_admin(auth.uid()) )
  with check (
    public.is_super_admin(auth.uid())
    and updated_by = auth.uid()
  );

insert into public.platform_settings (key, value, description)
values
  ('maintenance_mode', 'false'::jsonb, 'Display maintenance notice for non-staff visitors.'),
  ('registration_enabled', 'true'::jsonb, 'Allow new user account registrations.'),
  ('community_posting_enabled', 'true'::jsonb, 'Allow members to create discussions, reviews, and comments.'),
  ('watch_together_enabled', 'true'::jsonb, 'Enable Watch Together rooms and invitations.'),
  ('announcement_banner', '""'::jsonb, 'Optional site-wide announcement banner message.'),
  ('default_new_user_visibility', '"public"'::jsonb, 'Default profile visibility for newly registered users.')
on conflict (key) do nothing;

-- ============================================================================
-- 8. AUTHORIZED ADMIN USER DIRECTORY RPC (ADMINS & SUPER ADMINS ONLY)
-- ============================================================================

create or replace function public.admin_list_users(
  p_search text default '',
  p_limit integer default 100
)
returns table (
  id uuid,
  username text,
  display_name text,
  avatar_url text,
  profile_visibility text,
  email text,
  created_at timestamptz,
  last_sign_in_at timestamptz,
  role text,
  active_restriction_id uuid,
  active_restriction_type text,
  active_restriction_until timestamptz
)
language plpgsql
security definer
set search_path = public, auth, pg_temp
stable
as $$
declare
  v_caller uuid := auth.uid();
  v_clean_search text := coalesce(trim(p_search), '');
  v_safe_limit integer := least(greatest(coalesce(p_limit, 100), 1), 250);
begin
  if v_caller is null or not public._internal_is_admin_or_super(v_caller) then
    raise exception 'Administrator privileges are required.' using errcode = '42501';
  end if;

  return query
  select
    p.id,
    p.username,
    p.display_name,
    p.avatar_url,
    p.profile_visibility,
    u.email::text,
    p.created_at,
    u.last_sign_in_at,
    coalesce(
      (
        select ur.role
        from public.user_roles ur
        where ur.user_id = p.id
        order by case ur.role
          when 'super_admin' then 3
          when 'admin' then 2
          when 'moderator' then 1
          else 0
        end desc
        limit 1
      ),
      'user'
    ) as role,
    r.id as active_restriction_id,
    r.restriction_type as active_restriction_type,
    r.restricted_until as active_restriction_until
  from public.profiles p
  left join auth.users u on u.id = p.id
  left join lateral (
    select ur2.id, ur2.restriction_type, ur2.restricted_until
    from public.user_restrictions ur2
    where ur2.user_id = p.id
      and ur2.status = 'active'
      and ur2.restriction_type in ('temporary_suspension', 'permanent_suspension')
      and (ur2.restricted_until is null or ur2.restricted_until > timezone('utc', now()))
    order by ur2.created_at desc
    limit 1
  ) r on true
  where
    v_clean_search = ''
    or p.username ilike ('%' || v_clean_search || '%')
    or coalesce(p.display_name, '') ilike ('%' || v_clean_search || '%')
    or coalesce(u.email::text, '') ilike ('%' || v_clean_search || '%')
  order by p.created_at desc
  limit v_safe_limit;
end;
$$;

revoke all on function public.admin_list_users(text, integer) from public, anon;
grant execute on function public.admin_list_users(text, integer) to authenticated, service_role;

-- ============================================================================
-- 9. SAFE PENDING SUPER ADMIN OWNER BOOTSTRAP (manueldante692@gmail.com)
-- ============================================================================
-- Locked down: NO client read or write access. Only migration / trigger / service_role.

create table if not exists public.super_admin_bootstrap (
  email text primary key check (email = lower(trim(email))),
  status text not null default 'pending' check (status in ('pending', 'claimed')),
  claimed_user_id uuid references auth.users(id) on delete set null,
  claimed_at timestamptz,
  created_at timestamptz not null default timezone('utc', now())
);

alter table public.super_admin_bootstrap enable row level security;
revoke all on table public.super_admin_bootstrap from public, anon, authenticated;

insert into public.super_admin_bootstrap (email, status)
values ('manueldante692@gmail.com', 'pending')
on conflict (email) do nothing;

-- Immediate safe grant ONLY if the exact confirmed Supabase Auth account already exists
do $$
declare
  v_owner_id uuid;
begin
  select u.id
    into v_owner_id
  from auth.users u
  where lower(trim(u.email)) = 'manueldante692@gmail.com'
    and u.email_confirmed_at is not null
  order by u.created_at asc
  limit 1;

  if v_owner_id is not null then
    -- Ensure profile row exists before logging audit entry
    insert into public.profiles (id, username, display_name)
    values (
      v_owner_id,
      coalesce(
        nullif(trim((select raw_user_meta_data->>'username' from auth.users where id = v_owner_id)), ''),
        'user_' || substr(v_owner_id::text, 1, 8)
      ),
      coalesce(
        nullif(trim((select raw_user_meta_data->>'display_name' from auth.users where id = v_owner_id)), ''),
        'Super Admin'
      )
    )
    on conflict (id) do nothing;

    insert into public.user_roles (user_id, role, granted_by)
    values (v_owner_id, 'super_admin', v_owner_id)
    on conflict (user_id, role) do nothing;

    delete from public.user_roles
    where user_id = v_owner_id
      and role <> 'super_admin';

    update public.super_admin_bootstrap
    set status = 'claimed',
        claimed_user_id = v_owner_id,
        claimed_at = timezone('utc', now())
    where email = 'manueldante692@gmail.com'
      and status = 'pending';

    insert into public.moderation_logs (
      actor_id, actor_role, action_type, target_type, target_id, target_user_id, reason, metadata
    )
    values (
      v_owner_id,
      'super_admin',
      'bootstrap_super_admin',
      'user',
      v_owner_id::text,
      v_owner_id,
      'Initial designated owner account bootstrapped to super_admin via migration',
      jsonb_build_object('source', 'migration_bootstrap')
    );
  end if;
end
$$;

-- One-time automatic bootstrap trigger if the designated owner registers and confirms later
create or replace function public.claim_pending_super_admin_bootstrap()
returns trigger
language plpgsql
security definer
set search_path = public, auth, pg_temp
as $$
declare
  v_email text;
  v_has_super_admin boolean;
begin
  if new.email is null or new.email_confirmed_at is null then
    return new;
  end if;

  v_email := lower(trim(new.email));

  -- Only claim if an explicit pending bootstrap entry exists for this exact confirmed email
  if not exists (
    select 1
    from public.super_admin_bootstrap b
    where b.email = v_email
      and b.status = 'pending'
  ) then
    return new;
  end if;

  -- Safety guard: never auto-promote if a super_admin already exists
  select exists (
    select 1 from public.user_roles where role = 'super_admin'
  ) into v_has_super_admin;

  if v_has_super_admin then
    return new;
  end if;

  insert into public.profiles (id, username, display_name)
  values (
    new.id,
    coalesce(
      nullif(trim(new.raw_user_meta_data->>'username'), ''),
      'user_' || substr(new.id::text, 1, 8)
    ),
    coalesce(
      nullif(trim(new.raw_user_meta_data->>'display_name'), ''),
      'Super Admin'
    )
  )
  on conflict (id) do nothing;

  insert into public.user_roles (user_id, role, granted_by)
  values (new.id, 'super_admin', new.id)
  on conflict (user_id, role) do nothing;

  delete from public.user_roles
  where user_id = new.id
    and role <> 'super_admin';

  update public.super_admin_bootstrap
  set status = 'claimed',
      claimed_user_id = new.id,
      claimed_at = timezone('utc', now())
  where email = v_email
    and status = 'pending';

  insert into public.moderation_logs (
    actor_id, actor_role, action_type, target_type, target_id, target_user_id, reason, metadata
  )
  values (
    new.id,
    'super_admin',
    'bootstrap_super_admin',
    'user',
    new.id::text,
    new.id,
    'Pending designated owner bootstrap claimed upon email confirmation',
    jsonb_build_object('source', 'pending_bootstrap_trigger')
  );

  return new;
end;
$$;

revoke all on function public.claim_pending_super_admin_bootstrap() from public, anon, authenticated;
grant execute on function public.claim_pending_super_admin_bootstrap() to service_role;

drop trigger if exists trg_claim_pending_super_admin_bootstrap on auth.users;
create trigger trg_claim_pending_super_admin_bootstrap
  after insert or update of email_confirmed_at on auth.users
  for each row
  execute function public.claim_pending_super_admin_bootstrap();
