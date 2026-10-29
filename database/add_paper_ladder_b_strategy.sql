-- Supabase SQL Editor'da botu yeniden başlatmadan önce bir kez çalıştırın.
-- Eski paper işlemlerini A stratejisinde bırakır; yeni işlemler LADDER_B olur.

ALTER TABLE public.paper_positions
  ADD COLUMN IF NOT EXISTS exit_strategy TEXT,
  ADD COLUMN IF NOT EXISTS ladder_sold_2x BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS ladder_sold_3x BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS ladder_sold_4x BOOLEAN NOT NULL DEFAULT FALSE;

UPDATE public.paper_positions
SET exit_strategy = 'BASELINE_A'
WHERE exit_strategy IS NULL;

ALTER TABLE public.paper_positions
  ALTER COLUMN exit_strategy SET DEFAULT 'LADDER_B',
  ALTER COLUMN exit_strategy SET NOT NULL;

ALTER TABLE public.paper_positions
  DROP CONSTRAINT IF EXISTS paper_positions_exit_strategy_check;

ALTER TABLE public.paper_positions
  ADD CONSTRAINT paper_positions_exit_strategy_check
  CHECK (exit_strategy IN ('BASELINE_A', 'LADDER_B'));
