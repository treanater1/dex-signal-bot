-- Supabase SQL Editor'da bir kez çalıştırın.
-- Mevcut paper_positions kayıtlarını korur ve Jev'in paper-exit kararlarını saklar.
ALTER TABLE public.paper_positions
  ADD COLUMN IF NOT EXISTS remaining_percent NUMERIC NOT NULL DEFAULT 100,
  ADD COLUMN IF NOT EXISTS realized_sell_usd NUMERIC NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS initial_capital_recovered BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS jev_last_action TEXT,
  ADD COLUMN IF NOT EXISTS jev_last_confidence NUMERIC,
  ADD COLUMN IF NOT EXISTS jev_last_decision_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS jev_trailing_drawdown_percent NUMERIC;
