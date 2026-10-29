-- Supabase SQL Editor'da bir kez çalıştırın.
-- Node'a son 25 saatin tamamını göndermek yerine yalnızca zamanı gelmiş,
-- henüz outcome'u bulunmayan satırları döndürür.

CREATE INDEX IF NOT EXISTS signals_outcome_due_idx
  ON public.signals (detected_at)
  WHERE outcome_tracking_disabled IS NOT TRUE;

CREATE OR REPLACE FUNCTION public.get_due_outcome_candidates(
  p_now TIMESTAMPTZ DEFAULT NOW(),
  p_capture_grace_seconds INTEGER DEFAULT 180
)
RETURNS TABLE (
  signal_id BIGINT,
  chain_id TEXT,
  token_address TEXT,
  timeframe TEXT,
  is_missed BOOLEAN
)
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = public
AS $$
  WITH timeframes(label, duration) AS (
    VALUES
      ('5m'::TEXT,  INTERVAL '5 minutes'),
      ('15m'::TEXT, INTERVAL '15 minutes'),
      ('30m'::TEXT, INTERVAL '30 minutes'),
      ('1h'::TEXT,  INTERVAL '1 hour'),
      ('3h'::TEXT,  INTERVAL '3 hours'),
      ('6h'::TEXT,  INTERVAL '6 hours'),
      ('12h'::TEXT, INTERVAL '12 hours'),
      ('24h'::TEXT, INTERVAL '24 hours')
  )
  SELECT
    s.id AS signal_id,
    s.chain_id,
    s.token_address,
    t.label AS timeframe,
    p_now > s.detected_at + t.duration
      + make_interval(secs => p_capture_grace_seconds) AS is_missed
  FROM public.signals s
  CROSS JOIN timeframes t
  LEFT JOIN public.signal_outcomes o
    ON o.signal_id = s.id
    AND o.timeframe = t.label
  WHERE s.detected_at >= p_now - INTERVAL '25 hours'
    AND s.detected_at <= p_now - t.duration
    AND s.outcome_tracking_disabled IS NOT TRUE
    AND o.signal_id IS NULL;
$$;
