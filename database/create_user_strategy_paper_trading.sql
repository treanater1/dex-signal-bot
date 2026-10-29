-- Kullanıcıların Whizper sinyalleri üzerinde kendi filtreleriyle paper trade
-- çalıştırabilmesi için bir kez Supabase SQL Editor'da çalıştırın.
-- Token-gate / cüzdan doğrulaması bu yapının üstüne ayrıca eklenecektir.

CREATE TABLE IF NOT EXISTS public.user_strategies (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  chain_id TEXT,
  filters JSONB NOT NULL DEFAULT '{}'::jsonb,
  paper_trade_amount_usd NUMERIC NOT NULL DEFAULT 5 CHECK (paper_trade_amount_usd > 0),
  exit_strategy TEXT NOT NULL DEFAULT 'LADDER_B'
    CHECK (exit_strategy IN ('BASELINE_A', 'LADDER_B')),
  stop_loss_percent NUMERIC NOT NULL DEFAULT -60
    CHECK (stop_loss_percent < 0 AND stop_loss_percent >= -100),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS user_strategies_active_idx
  ON public.user_strategies (is_active, chain_id);
CREATE INDEX IF NOT EXISTS user_strategies_user_idx
  ON public.user_strategies (user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS public.user_paper_positions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  strategy_id UUID NOT NULL REFERENCES public.user_strategies(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  signal_id BIGINT NOT NULL REFERENCES public.signals(id) ON DELETE CASCADE,
  chain_id TEXT NOT NULL,
  token_address TEXT NOT NULL,
  token_symbol TEXT,
  entry_market_cap NUMERIC NOT NULL,
  entry_usd_amount NUMERIC NOT NULL,
  current_market_cap NUMERIC,
  current_change_percent NUMERIC NOT NULL DEFAULT 0,
  max_market_cap NUMERIC,
  max_change_percent NUMERIC NOT NULL DEFAULT 0,
  exit_strategy TEXT NOT NULL CHECK (exit_strategy IN ('BASELINE_A', 'LADDER_B')),
  stop_loss_percent NUMERIC NOT NULL,
  remaining_percent NUMERIC NOT NULL DEFAULT 100,
  realized_sell_usd NUMERIC NOT NULL DEFAULT 0,
  ladder_sold_2x BOOLEAN NOT NULL DEFAULT FALSE,
  ladder_sold_3x BOOLEAN NOT NULL DEFAULT FALSE,
  ladder_sold_4x BOOLEAN NOT NULL DEFAULT FALSE,
  pnl_usd NUMERIC,
  pnl_percent NUMERIC,
  exit_market_cap NUMERIC,
  exit_change_percent NUMERIC,
  exit_usd_amount NUMERIC,
  exit_reason TEXT,
  status TEXT NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN', 'CLOSED')),
  opened_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_market_activity_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  closed_at TIMESTAMPTZ,
  UNIQUE (strategy_id, signal_id)
);

CREATE INDEX IF NOT EXISTS user_paper_positions_open_idx
  ON public.user_paper_positions (status, chain_id);
CREATE INDEX IF NOT EXISTS user_paper_positions_user_idx
  ON public.user_paper_positions (user_id, opened_at DESC);

CREATE TABLE IF NOT EXISTS public.user_paper_trade_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  position_id UUID NOT NULL REFERENCES public.user_paper_positions(id) ON DELETE CASCADE,
  strategy_id UUID NOT NULL REFERENCES public.user_strategies(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  event_type TEXT NOT NULL CHECK (event_type IN ('BUY', 'SELL')),
  action_reason TEXT,
  token_symbol TEXT,
  chain_id TEXT NOT NULL,
  token_address TEXT NOT NULL,
  market_cap NUMERIC,
  change_percent NUMERIC,
  amount_usd NUMERIC NOT NULL,
  remaining_percent NUMERIC,
  realized_pnl_usd NUMERIC,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS user_paper_trade_events_user_idx
  ON public.user_paper_trade_events (user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS user_paper_trade_events_position_idx
  ON public.user_paper_trade_events (position_id, created_at ASC);

-- Bu migration'dan önce açılmış kullanıcı pozisyonları için en azından giriş
-- olayını geçmişe dönük görünür kıl. Eski kademeli satışlar yeniden üretilmez.
INSERT INTO public.user_paper_trade_events (
  position_id, strategy_id, user_id, event_type, action_reason, token_symbol,
  chain_id, token_address, market_cap, change_percent, amount_usd,
  remaining_percent, realized_pnl_usd, created_at
)
SELECT
  p.id, p.strategy_id, p.user_id, 'BUY', 'STRATEGY_SIGNAL_MATCH', p.token_symbol,
  p.chain_id, p.token_address, p.entry_market_cap, 0, p.entry_usd_amount,
  100, 0, p.opened_at
FROM public.user_paper_positions AS p
WHERE NOT EXISTS (
  SELECT 1 FROM public.user_paper_trade_events AS e WHERE e.position_id = p.id
);

ALTER TABLE public.user_strategies ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.user_paper_positions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.user_paper_trade_events ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "users_manage_own_strategies" ON public.user_strategies;
CREATE POLICY "users_manage_own_strategies"
  ON public.user_strategies FOR ALL TO authenticated
  USING (auth.uid() = user_id)
  WITH CHECK (auth.uid() = user_id);

DROP POLICY IF EXISTS "users_read_own_paper_positions" ON public.user_paper_positions;
CREATE POLICY "users_read_own_paper_positions"
  ON public.user_paper_positions FOR SELECT TO authenticated
  USING (auth.uid() = user_id);

DROP POLICY IF EXISTS "users_read_own_paper_trade_events" ON public.user_paper_trade_events;
CREATE POLICY "users_read_own_paper_trade_events"
  ON public.user_paper_trade_events FOR SELECT TO authenticated
  USING (auth.uid() = user_id);
