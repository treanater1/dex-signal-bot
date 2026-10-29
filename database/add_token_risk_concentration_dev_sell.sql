-- solana_token_risk'e iki ölçüm ekler (yalnızca ölçüm, karar vermez):
--
-- 1) Havuzlar hariç sahip yoğunluğu: bonding curve / likidite havuzu gibi
--    program hesapları (off-curve) çıkarıldıktan sonra en büyük 1 ve 10 cüzdan.
-- 2) Dev'in ilk çıkışı: dev'in oluşturma anındaki token hesabından ilk
--    başarılı negatif bakiye değişimi (satış veya transfer).
--    dev_sell_status: sold | not_sold | no_initial_position | unknown_truncated

ALTER TABLE public.solana_token_risk
  ADD COLUMN IF NOT EXISTS top_holder_ex_pool_percent NUMERIC,
  ADD COLUMN IF NOT EXISTS top10_ex_pool_percent NUMERIC,
  ADD COLUMN IF NOT EXISTS dev_token_account TEXT,
  ADD COLUMN IF NOT EXISTS dev_sell_status TEXT,
  ADD COLUMN IF NOT EXISTS dev_first_sell_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS dev_first_sell_seconds_after_creation INTEGER,
  ADD COLUMN IF NOT EXISTS dev_first_sell_percent NUMERIC;
