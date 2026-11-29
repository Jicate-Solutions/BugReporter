-- 20261130_hide_internal_notes_from_reporters.sql
-- Internal notes on a bug (bug_report_messages.is_internal = true) are for the
-- team only. Until now the database itself did not enforce that: the SELECT
-- policy "view_messages_by_bug_access" (20250106_super_admin_and_app_members.sql)
-- lets the person who filed a bug (reporter_user_id = auth.uid()) read EVERY
-- message on it, internal ones included. The dashboard and the portal filter
-- internal notes out in code, but a reporter querying Supabase directly with
-- their own session could read them, including the Box 2 bug fixer's notes.
--
-- The fix, add-only: one new helper function and one new RESTRICTIVE policy.
-- Nothing existing is altered or dropped. A restrictive policy is ANDed with
-- the permissive ones already there ("view_messages_by_bug_access" and
-- "participants_view_messages"), so a row is visible only when an existing
-- policy allows it AND this one does:
--
--   not internal                        -> unchanged, whoever could see it still can
--   internal, and the viewer is team    -> unchanged
--   internal, and the viewer is not     -> hidden
--
-- Team = a super admin, a member of the bug's organization (any role), or a
-- maintainer or developer of the bug's application. An application "viewer"
-- who is not an organization member no longer sees internal notes.
-- The service role (every server route, the bug fixer, the portal server)
-- bypasses RLS and is not affected.
--
-- Safe to run twice. Undo: DROP POLICY bug_messages_internal_team_only ON
-- public.bug_report_messages; DROP FUNCTION public.fn_bug_internal_note_access(uuid);

-- ── 1. who counts as team for one bug ────────────────────────────────────────
-- SECURITY DEFINER so its lookups do not run under the caller's own RLS on
-- bug_reports / organization_members / application_members (no recursion, no
-- dependence on what those policies happen to allow).
CREATE OR REPLACE FUNCTION public.fn_bug_internal_note_access(p_bug_report_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT auth.uid() IS NOT NULL AND (
    EXISTS (SELECT 1 FROM public.super_admins s WHERE s.user_id = auth.uid())
    OR EXISTS (
      SELECT 1
        FROM public.bug_reports br
        JOIN public.organization_members om
          ON om.organization_id = br.organization_id
       WHERE br.id = p_bug_report_id
         AND om.user_id = auth.uid()
    )
    OR EXISTS (
      SELECT 1
        FROM public.bug_reports br
        JOIN public.application_members am
          ON am.application_id = br.application_id
       WHERE br.id = p_bug_report_id
         AND am.user_id = auth.uid()
         AND am.role IN ('maintainer', 'developer')
    )
  );
$$;

COMMENT ON FUNCTION public.fn_bug_internal_note_access(uuid) IS
  'True when the signed-in user is team for this bug (super admin, org member, app maintainer/developer): may read its internal notes.';

REVOKE ALL ON FUNCTION public.fn_bug_internal_note_access(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.fn_bug_internal_note_access(uuid) TO anon, authenticated, service_role;

-- ── 2. internal notes: team only ─────────────────────────────────────────────
DROP POLICY IF EXISTS bug_messages_internal_team_only ON public.bug_report_messages;
CREATE POLICY bug_messages_internal_team_only
  ON public.bug_report_messages
  AS RESTRICTIVE
  FOR SELECT
  TO public
  USING (
    is_internal IS NOT TRUE
    OR public.fn_bug_internal_note_access(bug_report_id)
  );
