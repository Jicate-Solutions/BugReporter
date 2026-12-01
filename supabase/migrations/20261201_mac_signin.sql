-- 20261201_mac_signin.sql
-- Which Claude account the Director's Mac was signed in to at its latest usage
-- push, for the "computers now" line of the accounts card on AI Routines.
--
-- Nothing stored so far can say this: the Mac reports usage for every account
-- it has a reading of (so reported_by and ai_account_readings do not single one
-- out), and the subscription details it sends for the signed-in account only
-- are written just when they are empty or differ, with no time.
--
-- One row per Mac feed (runner, e.g. "macusage-mac"):
--   label    the account it was signed in to; NULL = one the Tower does not have
--   seen_at  when that push arrived (server clock)
-- No person, address, program, tab or file is stored.
--
-- label has no foreign key on purpose: nothing on ai_accounts changes.
-- No row-level policies: only the server (service role) reads or writes this,
-- like ai_account_readings. The page and the feed work before this is applied:
-- the card then says the Mac is not counted yet.
--
-- Additive only. Nothing existing is altered or dropped. Safe to run twice.

CREATE TABLE IF NOT EXISTS public.ai_mac_signin (
  runner   text PRIMARY KEY,
  label    text CHECK (label IS NULL OR label ~ '^[a-z0-9][a-z0-9-]{0,30}$'),
  seen_at  timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.ai_mac_signin ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.ai_mac_signin FROM anon, authenticated;
GRANT ALL ON public.ai_mac_signin TO service_role;

COMMENT ON TABLE public.ai_mac_signin IS
  'The Claude account a Mac usage feed was signed in to at its latest push (label NULL = an account not in ai_accounts). Written by /api/internal/ai-engine/usage-reading. Server (service role) only.';
