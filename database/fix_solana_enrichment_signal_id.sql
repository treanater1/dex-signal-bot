-- create_solana_signal_enrichment.sql daha önce UUID signal_id ile çalıştırıldıysa
-- bunu bir kez çalıştırın. Bu tablolar boş olduğu için eski UUID kolonu güvenle
-- kaldırılıp signals.id ile uyumlu BIGINT olarak yeniden oluşturulur.
ALTER TABLE IF EXISTS public.solana_signal_enrichment
  DROP COLUMN IF EXISTS signal_id;

ALTER TABLE IF EXISTS public.solana_signal_enrichment
  ADD COLUMN signal_id BIGINT NOT NULL;

ALTER TABLE IF EXISTS public.solana_signal_enrichment
  ADD CONSTRAINT solana_signal_enrichment_signal_id_key UNIQUE (signal_id);

ALTER TABLE IF EXISTS public.solana_signal_snapshots
  DROP COLUMN IF EXISTS signal_id;

ALTER TABLE IF EXISTS public.solana_signal_snapshots
  ADD COLUMN signal_id BIGINT NOT NULL;

ALTER TABLE IF EXISTS public.solana_signal_snapshots
  ADD CONSTRAINT solana_signal_snapshots_signal_id_snapshot_type_key
  UNIQUE (signal_id, snapshot_type);
