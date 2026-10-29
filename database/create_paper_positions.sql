-- Supabase SQL Editor'da bir kez çalıştırın.
CREATE TABLE IF NOT EXISTS public.paper_positions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  signal_id BIGINT NOT NULL UNIQUE,
  chain_id TEXT NOT NULL,
  token_address TEXT NOT NULL,
  token_symbol TEXT,
  entry_market_cap NUMERIC NOT NULL,
  entry_usd_amount NUMERIC NOT NULL DEFAULT 5,
  current_market_cap NUMERIC,
  current_change_percent NUMERIC NOT NULL DEFAULT 0,
  max_market_cap NUMERIC,
  max_change_percent NUMERIC NOT NULL DEFAULT 0,
  exit_market_cap NUMERIC,
  exit_change_percent NUMERIC,
  exit_usd_amount NUMERIC,
  pnl_usd NUMERIC,
  pnl_percent NUMERIC,
  exit_strategy TEXT NOT NULL DEFAULT 'LADDER_B'
    CHECK (exit_strategy IN ('BASELINE_A', 'LADDER_B')),
  remaining_percent NUMERIC NOT NULL DEFAULT 100,
  realized_sell_usd NUMERIC NOT NULL DEFAULT 0,
  ladder_sold_2x BOOLEAN NOT NULL DEFAULT FALSE,
  ladder_sold_3x BOOLEAN NOT NULL DEFAULT FALSE,
  ladder_sold_4x BOOLEAN NOT NULL DEFAULT FALSE,
  initial_capital_recovered BOOLEAN NOT NULL DEFAULT FALSE,
  jev_last_action TEXT,
  jev_last_confidence NUMERIC,
  jev_last_decision_at TIMESTAMPTZ,
  jev_trailing_drawdown_percent NUMERIC,
  status TEXT NOT NULL DEFAULT 'OPEN',
  exit_reason TEXT,
  opened_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_market_activity_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  closed_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS paper_positions_open_by_chain
ON public.paper_positions (chain_id, status);
