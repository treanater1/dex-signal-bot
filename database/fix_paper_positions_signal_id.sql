-- paper_positions daha önce UUID signal_id ile oluşturulduysa bir kez çalıştırın.
-- signals.id BIGINT olduğu için paper position kaydı aynı tipi kullanmalıdır.
-- Tablo boş değilse önce mevcut satırların signal_id değerlerini yedekleyin.
ALTER TABLE public.paper_positions
  DROP COLUMN IF EXISTS signal_id;

ALTER TABLE public.paper_positions
  ADD COLUMN signal_id BIGINT NOT NULL;

ALTER TABLE public.paper_positions
  ADD CONSTRAINT paper_positions_signal_id_key UNIQUE (signal_id);
