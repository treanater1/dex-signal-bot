-- Paper pozisyonlarının uzun süre hareketsiz kalmasını kapatmak için bir kez çalıştırın.

ALTER TABLE public.paper_positions
  ADD COLUMN IF NOT EXISTS last_market_activity_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

UPDATE public.paper_positions
SET last_market_activity_at = COALESCE(last_market_activity_at, opened_at, NOW())
WHERE last_market_activity_at IS NULL;

ALTER TABLE public.user_paper_positions
  ADD COLUMN IF NOT EXISTS last_market_activity_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

UPDATE public.user_paper_positions
SET last_market_activity_at = COALESCE(last_market_activity_at, opened_at, NOW())
WHERE last_market_activity_at IS NULL;
