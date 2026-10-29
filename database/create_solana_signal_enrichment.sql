-- Supabase SQL Editor'da bir kez çalıştırın.
-- Helius'tan alınan Solana token ve holder özetlerini signals tablosundan
-- ayrı tutar; dashboard bu tabloyu doğrudan okuyabilir.
CREATE TABLE IF NOT EXISTS public.solana_signal_enrichment (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  signal_id BIGINT NOT NULL UNIQUE,
  chain_id TEXT NOT NULL DEFAULT 'solana',
  token_address TEXT NOT NULL,
  token_symbol TEXT,
  checked_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

  holder_count INTEGER,
  top_holder_percent NUMERIC,
  top_5_holder_percent NUMERIC,
  top_10_holder_percent NUMERIC,

  provider TEXT NOT NULL DEFAULT 'helius',
  status TEXT NOT NULL DEFAULT 'SUCCESS',
  error_message TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS solana_signal_enrichment_token_idx
  ON public.solana_signal_enrichment (token_address, checked_at DESC);

CREATE INDEX IF NOT EXISTS solana_signal_enrichment_status_idx
  ON public.solana_signal_enrichment (status, checked_at DESC);

CREATE TABLE IF NOT EXISTS public.solana_signal_snapshots (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  signal_id BIGINT NOT NULL,
  chain_id TEXT NOT NULL DEFAULT 'solana',
  token_address TEXT NOT NULL,
  token_symbol TEXT,
  snapshot_type TEXT NOT NULL,
  snapshot_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  holder_count INTEGER,
  top_holder_percent NUMERIC,
  top_5_holder_percent NUMERIC,
  top_10_holder_percent NUMERIC,
  provider TEXT NOT NULL DEFAULT 'helius',
  status TEXT NOT NULL DEFAULT 'SUCCESS',
  error_message TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (signal_id, snapshot_type)
);

CREATE INDEX IF NOT EXISTS solana_signal_snapshots_signal_idx
  ON public.solana_signal_snapshots (signal_id, snapshot_at DESC);

CREATE INDEX IF NOT EXISTS solana_signal_snapshots_token_idx
  ON public.solana_signal_snapshots (token_address, snapshot_at DESC);

ALTER TABLE public.solana_signal_enrichment ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "solana enrichment select public"
  ON public.solana_signal_enrichment;
CREATE POLICY "solana enrichment select public"
  ON public.solana_signal_enrichment
  FOR SELECT TO public
  USING (true);

DROP POLICY IF EXISTS "solana enrichment insert public"
  ON public.solana_signal_enrichment;
CREATE POLICY "solana enrichment insert public"
  ON public.solana_signal_enrichment
  FOR INSERT TO public
  WITH CHECK (true);

DROP POLICY IF EXISTS "solana enrichment update public"
  ON public.solana_signal_enrichment;
CREATE POLICY "solana enrichment update public"
  ON public.solana_signal_enrichment
  FOR UPDATE TO public
  USING (true)
  WITH CHECK (true);

ALTER TABLE public.solana_signal_snapshots ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "solana snapshots select public"
  ON public.solana_signal_snapshots;
CREATE POLICY "solana snapshots select public"
  ON public.solana_signal_snapshots
  FOR SELECT TO public
  USING (true);

DROP POLICY IF EXISTS "solana snapshots insert public"
  ON public.solana_signal_snapshots;
CREATE POLICY "solana snapshots insert public"
  ON public.solana_signal_snapshots
  FOR INSERT TO public
  WITH CHECK (true);

DROP POLICY IF EXISTS "solana snapshots update public"
  ON public.solana_signal_snapshots;
CREATE POLICY "solana snapshots update public"
  ON public.solana_signal_snapshots
  FOR UPDATE TO public
  USING (true)
  WITH CHECK (true);
