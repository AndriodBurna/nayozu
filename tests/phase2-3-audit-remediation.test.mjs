import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { registerHooks } from "node:module";
import { pathToFileURL } from "node:url";

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith("@/")) {
      const target = path.resolve(process.cwd(), `${specifier.slice(2)}.ts`);
      return nextResolve(pathToFileURL(target).href, context);
    }
    return nextResolve(specifier, context);
  },
});

const { deleteMediaCommentCore } = await import(
  "../lib/community/securityGuards.ts"
);

const ROOT = process.cwd();
const readFile = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");

test("1. deleteMediaCommentCore prevents non-staff authors from deleting moderator-hidden comments while allowing staff", async () => {
  const deleted = [];
  const rows = [
    {
      id: "11111111-1111-4111-8111-111111111111",
      user_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      anime_id: "52991",
      media_type: "anime",
      is_hidden: true,
    },
    {
      id: "22222222-2222-4222-8222-222222222222",
      user_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      anime_id: "52991",
      media_type: "anime",
      is_hidden: false,
    },
  ];

  const mockSupabase = {
    from: () => {
      let mode = "select";
      let targetId = null;
      const b = {
        select: () => b,
        delete: () => {
          mode = "delete";
          return b;
        },
        eq: (_col, val) => {
          targetId = val;
          if (mode === "delete") {
            deleted.push(targetId);
            return Promise.resolve({ error: null });
          }
          return b;
        },
        maybeSingle: async () => ({
          data: rows.find((r) => r.id === targetId) ?? null,
          error: null,
        }),
      };
      return b;
    },
  };

  const authorDeleteHidden = await deleteMediaCommentCore({
    supabase: mockSupabase,
    userId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    role: "user",
    commentId: "11111111-1111-4111-8111-111111111111",
  });
  assert.equal(authorDeleteHidden.success, false);
  assert.match(authorDeleteHidden.error || "", /Hidden comments cannot be deleted/i);
  assert.equal(deleted.length, 0);

  const authorDeleteVisible = await deleteMediaCommentCore({
    supabase: mockSupabase,
    userId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    role: "user",
    commentId: "22222222-2222-4222-8222-222222222222",
  });
  assert.equal(authorDeleteVisible.success, true);
  assert.equal(deleted.length, 1);

  const modDeleteHidden = await deleteMediaCommentCore({
    supabase: mockSupabase,
    userId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
    role: "moderator",
    commentId: "11111111-1111-4111-8111-111111111111",
  });
  assert.equal(modDeleteHidden.success, true);
  assert.equal(deleted.length, 2);
});

test("2. Phase 2/3 Audit Remediation SQL migration enforces all database-level fixes", () => {
  const sql = readFile(
    "supabase/migrations/20261130030000_phase2_3_security_audit_fixes.sql"
  );

  // 1. Timezone drift fix: uses now() rather than timezone('utc', now()) in executable SQL
  const nonCommentSql = sql
    .split(/\r?\n/)
    .filter((line) => !line.trim().startsWith("--"))
    .join("\n");
  assert.ok(!nonCommentSql.includes("timezone('utc', now())"), "Audit fix migration must not use timezone('utc', now()) in executable SQL");
  assert.ok(nonCommentSql.includes("r.restricted_until > now()"));
  assert.ok(nonCommentSql.includes("and expires_at > now()"));

  // 2. Private watch room stale presence TTL + revoked invite check + privacy flip invalidation
  assert.ok(sql.includes("child.updated_at >= (now() - interval '5 minutes')"));
  assert.ok(sql.includes("inv.status in ('cancelled', 'declined')"));
  assert.ok(sql.includes("_internal_watch_room_privacy"));

  // 3. Moderation hierarchy & hidden evidence preservation
  assert.ok(sql.includes("create or replace function public._internal_can_moderate_target_user"));
  assert.ok(sql.includes("create or replace function public.can_moderate_target_user"));
  assert.ok(sql.includes("(auth.uid() = user_id and not is_hidden)"));

  // 4. Unforgeable notification immutability (SECURITY INVOKER current_user check, no spoofable GUC)
  assert.ok(sql.includes("security invoker"));
  assert.ok(sql.includes("if current_user not in ('authenticated', 'anon') then"));
  assert.ok(!sql.includes("current_setting('nayozu.internal_notification_sync'"));

  // 5. user_restrictions & content_reports immutability triggers
  assert.ok(sql.includes("trg_user_restrictions_update_immutability"));
  assert.ok(sql.includes("trg_content_reports_update_immutability"));
  assert.ok(sql.includes("revoked_by must match the authenticated actor"));
  assert.ok(sql.includes("resolver_id must match the authenticated moderator or administrator"));

  // 6. user_roles self-lockout & granted_by check
  assert.ok(sql.includes("and not (user_id = auth.uid() and role = 'admin')"));
  assert.ok(sql.includes("and (granted_by is null or granted_by = auth.uid())"));

  // 7. Excess anon EXECUTE revocations
  assert.ok(sql.includes("revoke execute on function public.is_admin(uuid) from anon;"));
  assert.ok(sql.includes("revoke execute on function public.is_user_actively_restricted(uuid) from anon;"));
  assert.ok(sql.includes("revoke execute on function public.is_blocked_between(uuid, uuid) from anon;"));
});

test("3. Application callers enforce staff hierarchy, presence TTL, watch_room reaction isolation, and query-safe redirects", () => {
  const communitySrc = readFile("lib/actions/communityActions.ts");
  assert.ok(communitySrc.includes("async function resolveEffectiveStaffAuthority("));
  assert.ok(communitySrc.includes("Moderators cannot modify or delete administrator content."));
  assert.ok(communitySrc.includes("Hidden reviews cannot be deleted."));
  assert.ok(communitySrc.includes("Hidden discussions cannot be deleted."));
  assert.ok(communitySrc.includes("Hidden replies cannot be deleted."));
  assert.ok(communitySrc.includes("Watch Together room records do not support content reactions."));

  const wtSrc = readFile("app/watch-together/actions.ts");
  assert.ok(wtSrc.includes("PARTICIPANT_ACTIVE_TTL_MS"));
  assert.ok(wtSrc.includes("nowMs - lastSeenMs <= PARTICIPANT_ACTIVE_TTL_MS"));
  assert.ok(wtSrc.includes('inv?.status === "cancelled" || inv?.status === "declined"'));

  const proxySrc = readFile("lib/supabase/proxy.ts");
  assert.ok(proxySrc.includes("new URL(nextParam, request.nextUrl.origin)"));
});
