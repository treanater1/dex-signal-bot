-- Adaptive v2 kalibrasyon metadatası ve dashboard için yalnızca gerçek-zamanlı
-- skorları değerlendiren görünüm.
ALTER TABLE public.signals
  ADD COLUMN IF NOT EXISTS adaptive_model_version TEXT,
  ADD COLUMN IF NOT EXISTS adaptive_model_trained_through_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS adaptive_score_target TEXT;

-- Geçmişte sonradan üretilmiş skorları yeni canlı model skorlarından ayırır.
UPDATE public.signals
SET adaptive_model_version = CASE
  WHEN adaptive_score_backfilled THEN 'legacy-backfill'
  ELSE 'legacy-live'
END
WHERE adaptive_score IS NOT NULL
  AND adaptive_model_version IS NULL;

CREATE OR REPLACE VIEW public.adaptive_score_evaluation_live
WITH (security_invoker = true) AS
SELECT
  id,
  chain_id,
  detected_at,
  score AS whizper_score,
  adaptive_score,
  adaptive_model_version,
  adaptive_model_trained_through_at,
  adaptive_score_target,
  max_change_percent,
  CASE
    WHEN max_change_percent >= 50 THEN true
    WHEN max_change_percent IS NOT NULL THEN false
    ELSE NULL
  END AS win_50
FROM public.signals
WHERE adaptive_score IS NOT NULL
  AND adaptive_score_backfilled = false
  AND adaptive_model_version = 'adaptive-v2-chain-win50'
  AND detected_at <= NOW() - INTERVAL '24 hours';
