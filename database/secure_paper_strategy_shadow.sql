-- Supabase SQL Editor'da bir kez çalıştırın.
-- A/B/Jev ham değerlendirme ve karar verileri yalnızca backend service role
-- tarafından okunur/yazılır. Frontend doğrudan bu tablolara erişemez.

ALTER TABLE public.paper_strategy_evaluations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.paper_strategy_decisions ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "paper_strategy_evaluations_service_role" ON public.paper_strategy_evaluations;
CREATE POLICY "paper_strategy_evaluations_service_role"
  ON public.paper_strategy_evaluations
  FOR ALL
  TO service_role
  USING (true)
  WITH CHECK (true);

DROP POLICY IF EXISTS "paper_strategy_decisions_service_role" ON public.paper_strategy_decisions;
CREATE POLICY "paper_strategy_decisions_service_role"
  ON public.paper_strategy_decisions
  FOR ALL
  TO service_role
  USING (true)
  WITH CHECK (true);

-- comparison_live zaten security_invoker ile tanımlı. Alttaki iki tablo RLS
-- altında olduğundan, frontend için ileride yalnızca seçilmiş alanları dönen
-- ayrı bir public view veya server endpoint açılmalıdır.
