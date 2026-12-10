-- ════════════════════════════════════════════════════════════════════════════
-- Rastreamento próprio — AGENDAMENTOS (só se o pg_cron estava desligado)
-- ════════════════════════════════════════════════════════════════════════════
-- O 02-aplicar.sql já cria os agendamentos quando o pg_cron está ligado. Use este
-- arquivo só se a pré-checagem mostrou "pg_cron disponível mas desligado".
-- Não mexe nos outros agendamentos.

CREATE EXTENSION IF NOT EXISTS pg_cron;

DO $cron$
BEGIN
  BEGIN PERFORM cron.unschedule('frota_processar_pendentes'); EXCEPTION WHEN OTHERS THEN NULL; END;
  BEGIN PERFORM cron.unschedule('frota-processar-pendentes'); EXCEPTION WHEN OTHERS THEN NULL; END;
  BEGIN PERFORM cron.unschedule('frota_conferir_hodometro'); EXCEPTION WHEN OTHERS THEN NULL; END;
END $cron$;

-- Trechos não confirmados que passaram do prazo (a cada 15 min).
SELECT cron.schedule('frota_processar_pendentes', '*/15 * * * *', 'SELECT public.frota_processar_pendentes()');
-- Conferência de hodômetro (de hora em hora, no minuto 17).
SELECT cron.schedule('frota_conferir_hodometro', '17 * * * *', 'SELECT public.frota_conferir_hodometro()');

SELECT jobname, schedule, command FROM cron.job
WHERE jobname IN ('frota_processar_pendentes', 'frota_conferir_hodometro');
