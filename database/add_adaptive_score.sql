-- Supabase SQL Editor'da bir kez çalıştırın.
-- Yeni sinyallerdeki anlık Adaptive Score ve geçmiş kayıtlar için backfill bilgisi.
ALTER TABLE public.signals
ADD COLUMN IF NOT EXISTS adaptive_score NUMERIC;

ALTER TABLE public.signals
ADD COLUMN IF NOT EXISTS adaptive_score_calculated_at TIMESTAMPTZ;

ALTER TABLE public.signals
ADD COLUMN IF NOT EXISTS adaptive_score_backfilled BOOLEAN NOT NULL DEFAULT FALSE;
