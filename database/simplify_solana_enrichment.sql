-- Tablolar daha önce geniş kolonlarla oluşturulduysa bir kez çalıştırın.
ALTER TABLE IF EXISTS public.solana_signal_enrichment
  DROP COLUMN IF EXISTS total_holder_amount,
  DROP COLUMN IF EXISTS top_holders,
  DROP COLUMN IF EXISTS mint_authority,
  DROP COLUMN IF EXISTS freeze_authority,
  DROP COLUMN IF EXISTS update_authority,
  DROP COLUMN IF EXISTS asset_metadata;

ALTER TABLE IF EXISTS public.solana_signal_snapshots
  DROP COLUMN IF EXISTS total_holder_amount,
  DROP COLUMN IF EXISTS top_holders,
  DROP COLUMN IF EXISTS mint_authority,
  DROP COLUMN IF EXISTS freeze_authority,
  DROP COLUMN IF EXISTS update_authority,
  DROP COLUMN IF EXISTS asset_metadata;
