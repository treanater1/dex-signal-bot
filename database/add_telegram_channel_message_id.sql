-- Kanalın ilk sinyal mesaj kimliğini grup/chat mesaj kimliğinden ayrı saklar.
-- Supabase SQL Editor'da bir kez çalıştırın.
ALTER TABLE public.signals
ADD COLUMN IF NOT EXISTS telegram_channel_message_id BIGINT;
