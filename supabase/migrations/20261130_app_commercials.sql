-- 2026-11-30 — Client value per app (Director, 29 Nov 2026 20:5x IST).
-- Value-based pricing: what the client's problem costs them, what we charge,
-- and whether the client is worth it for JICATE. One row per application.
--
-- ADD-ONLY: one new table, one new function, new policies on the new table.
-- Nothing existing is altered or dropped. Safe to run twice.
--
-- Access: ONLY the signed-in user whose email is director@jkkn.ac.in may read
-- or write (Director, 20:56 IST). Not other super admins, not org owners or
-- admins, not app viewers. The email is matched against auth.users through
-- auth.uid(), never a hardcoded user id. Its code twin is
-- CLIENT_VALUE_OWNER_EMAIL in lib/client-value/access.ts; a test fails if the
-- two differ, so change both together.
-- No DELETE policy: a row goes only when its application is deleted (cascade).

CREATE TABLE IF NOT EXISTS public.app_commercials (
  application_id               uuid PRIMARY KEY REFERENCES public.applications(id) ON DELETE CASCADE,
  client_name                  text CHECK (char_length(client_name) <= 200),
  -- the problem
  hours_per_week               numeric(10, 2) CHECK (hours_per_week >= 0 AND hours_per_week <= 168),
  cost_per_hour_inr            numeric(16, 2) CHECK (cost_per_hour_inr >= 0),
  lost_orders_per_year_inr     numeric(16, 2) CHECK (lost_orders_per_year_inr >= 0),
  problem_source               text CHECK (char_length(problem_source) <= 500),
  -- the price
  setup_fee_inr                numeric(16, 2) CHECK (setup_fee_inr >= 0),
  monthly_fee_inr              numeric(16, 2) CHECK (monthly_fee_inr >= 0),
  price_option                 text CHECK (price_option IN ('smaller', 'fuller')),
  start_date                   date,
  -- looking after them, and results
  support_hours_per_month      numeric(10, 2) CHECK (support_hours_per_month >= 0 AND support_hours_per_month <= 744),
  hours_saved_per_week         numeric(10, 2) CHECK (hours_saved_per_week >= 0 AND hours_saved_per_week <= 168),
  min_fee_per_support_hour_inr numeric(16, 2) CHECK (min_fee_per_support_hour_inr >= 0),
  created_at                   timestamptz NOT NULL DEFAULT now(),
  updated_at                   timestamptz NOT NULL DEFAULT now(),
  updated_by                   uuid
);

COMMENT ON TABLE public.app_commercials IS
  'Client value per app: problem cost, price, support load inputs. Director only (fn_is_client_value_owner).';

-- True only for the signed-in user whose confirmed email is the owner email.
CREATE OR REPLACE FUNCTION public.fn_is_client_value_owner()
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, auth AS $$
  SELECT EXISTS (
    SELECT 1
      FROM auth.users u
     WHERE u.id = auth.uid()
       AND lower(u.email) = 'director@jkkn.ac.in'
       AND u.email_confirmed_at IS NOT NULL
  );
$$;

REVOKE ALL ON FUNCTION public.fn_is_client_value_owner() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.fn_is_client_value_owner() TO authenticated, service_role;

ALTER TABLE public.app_commercials ENABLE ROW LEVEL SECURITY;

-- Supabase gives anon/authenticated ALL on new public tables by default; take it
-- back so DELETE and TRUNCATE (which RLS does not cover) are not even granted.
REVOKE ALL ON TABLE public.app_commercials FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON TABLE public.app_commercials TO authenticated;
GRANT ALL ON TABLE public.app_commercials TO service_role;

DROP POLICY IF EXISTS app_commercials_owner_select ON public.app_commercials;
CREATE POLICY app_commercials_owner_select ON public.app_commercials
  FOR SELECT TO authenticated
  USING (public.fn_is_client_value_owner());

DROP POLICY IF EXISTS app_commercials_owner_insert ON public.app_commercials;
CREATE POLICY app_commercials_owner_insert ON public.app_commercials
  FOR INSERT TO authenticated
  WITH CHECK (public.fn_is_client_value_owner());

DROP POLICY IF EXISTS app_commercials_owner_update ON public.app_commercials;
CREATE POLICY app_commercials_owner_update ON public.app_commercials
  FOR UPDATE TO authenticated
  USING (public.fn_is_client_value_owner())
  WITH CHECK (public.fn_is_client_value_owner());
