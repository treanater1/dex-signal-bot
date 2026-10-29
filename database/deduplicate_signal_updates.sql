-- Supabase SQL Editor'da bir kez çalıştırın.
-- Aynı signal + milestone için yinelenen eski satırlardan yalnızca en eskisini korur.
WITH ranked_updates AS (
  SELECT
    id,
    ROW_NUMBER() OVER (
      PARTITION BY signal_id, update_type
      ORDER BY created_at ASC, id ASC
    ) AS row_number
  FROM public.signal_updates
)
DELETE FROM public.signal_updates
WHERE id IN (
  SELECT id
  FROM ranked_updates
  WHERE row_number > 1
);

-- Birden fazla bot süreci çalışsa dahi aynı eşiğin tekrar yazılmasını engeller.
CREATE UNIQUE INDEX IF NOT EXISTS signal_updates_signal_milestone_unique
ON public.signal_updates (signal_id, update_type);
