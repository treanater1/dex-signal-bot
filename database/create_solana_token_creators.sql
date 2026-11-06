-- Solana tokenlarının creator cüzdanı (yalnızca ölçüm, karar vermez).
-- Creator = oluşturma işleminin ücretini ödeyen cüzdan; launch botu da olabilir.
-- source: 'risk' (solana_token_risk'ten kopya) | 'backfill' (geriye dönük Helius).
-- creation_found FALSE ise oluşturma işlemi bulunamamıştır.

CREATE TABLE IF NOT EXISTS public.solana_token_creators (
  token_address TEXT PRIMARY KEY,
  creator_wallet TEXT,
  creation_found BOOLEAN NOT NULL DEFAULT FALSE,
  creation_signature TEXT,
  creation_slot BIGINT,
  creation_block_time TIMESTAMPTZ,
  source TEXT NOT NULL,
  checked_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS solana_token_creators_wallet_idx
  ON public.solana_token_creators (creator_wallet);

ALTER TABLE public.solana_token_creators ENABLE ROW LEVEL SECURITY;

-- Dashboard okuyabilsin; yazma yalnızca backend secret anahtarıyla (RLS bypass).
DROP POLICY IF EXISTS "solana token creators select public"
  ON public.solana_token_creators;
CREATE POLICY "solana token creators select public"
  ON public.solana_token_creators
  FOR SELECT
  TO anon, authenticated
  USING (true);

INSERT INTO public.solana_token_creators
  (token_address, creator_wallet, creation_found, creation_signature, creation_slot, creation_block_time, source, checked_at)
SELECT DISTINCT ON (token_address)
  token_address, creator_wallet, TRUE, creation_signature, creation_slot, creation_block_time, 'risk', checked_at
FROM public.solana_token_risk
WHERE chain_id = 'solana' AND creator_wallet IS NOT NULL
ORDER BY token_address, checked_at DESC
ON CONFLICT (token_address) DO NOTHING;
