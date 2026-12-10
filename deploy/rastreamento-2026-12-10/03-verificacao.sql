-- ════════════════════════════════════════════════════════════════════════════
-- Rastreamento próprio — VERIFICAÇÃO (só leitura; rode depois do 02-aplicar.sql)
-- ════════════════════════════════════════════════════════════════════════════
-- Esperado: todas as linhas "ok". "agendamentos" fica "atenção" só se o pg_cron
-- estiver desligado (rode então o 04-agendamentos.sql). As duas últimas linhas
-- são informativas: mostram se o Traccar continua mandando posições.

WITH
tabelas(t) AS (VALUES
  ('frota_rastreadores'), ('frota_rastreamento_sessoes'), ('frota_posicoes'), ('frota_rastreamento_estado'),
  ('frota_rastreamento_eventos'), ('frota_rastreamento_alertas'), ('frota_veiculo_beacons'),
  ('frota_beacon_avistamentos'), ('frota_app_tokens_avistamento'), ('frota_hodometro_conferencias')
),
funcoes(f) AS (VALUES
  ('frota_app_enviar_posicoes'), ('frota_processar_posicoes'), ('frota_processar_pendentes'),
  ('frota_app_config_rastreamento'), ('frota_resolver_alerta_rastreamento'), ('frota_app_registrar_avistamentos'),
  ('frota_app_beacons_frota'), ('frota_app_token_avistamentos'), ('frota_app_avistamentos_por_token'),
  ('frota_conferir_hodometro'), ('frota_km_rastreado'), ('frota_gateway_registrar_posicoes')
),
st AS (
  SELECT t,
         to_regclass('public.' || t) IS NOT NULL AS existe,
         COALESCE((SELECT c.relrowsecurity FROM pg_class c WHERE c.oid = to_regclass('public.' || t)), false) AS rls
  FROM tabelas
),
cron AS (
  SELECT CASE WHEN to_regclass('cron.job') IS NULL THEN NULL
    ELSE (xpath('/row/n/text()', query_to_xml(
      $q$SELECT string_agg(jobname || ' (' || schedule || ')', ', ' ORDER BY jobname) AS n FROM cron.job
         WHERE jobname IN ('frota_processar_pendentes', 'frota_conferir_hodometro')$q$, false, true, '')))[1]::text
  END AS jobs
),
checks(ordem, item, ok, detalhe) AS (
  SELECT 1, 'tabelas novas (' || (SELECT count(*) FROM tabelas) || ')',
         (SELECT bool_and(existe) FROM st),
         COALESCE((SELECT 'faltam: ' || string_agg(t, ', ') FROM st WHERE NOT existe), 'todas criadas')
  UNION ALL
  SELECT 2, 'RLS ligado nas tabelas novas',
         (SELECT bool_and(rls) FROM st WHERE existe),
         COALESCE((SELECT 'sem RLS: ' || string_agg(t, ', ') FROM st WHERE existe AND NOT rls), 'todas com RLS')
  UNION ALL
  SELECT 3, 'funções novas (' || (SELECT count(*) FROM funcoes) || ')',
         (SELECT count(*) FROM funcoes WHERE EXISTS (
            SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
            WHERE n.nspname = 'public' AND p.proname = f)) = (SELECT count(*) FROM funcoes),
         COALESCE((SELECT 'faltam: ' || string_agg(f, ', ') FROM funcoes WHERE NOT EXISTS (
            SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
            WHERE n.nspname = 'public' AND p.proname = f)), 'todas criadas')
  UNION ALL
  SELECT 4, 'view de leituras de hodômetro',
         to_regclass('public.frota_leituras_hodometro') IS NOT NULL,
         'frota_leituras_hodometro'
  UNION ALL
  SELECT 5, 'colunas novas em fleet_config',
         (SELECT count(*) FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'fleet_config'
            AND column_name IN ('rastreamento_exigir_qr', 'rastreamento_km_painel', 'rastreamento_km_tolerancia_km',
                                'rastreamento_km_tolerancia_pct', 'rastreamento_conferir_km_desde')) = 5,
         'exigir QR, KM do painel, tolerâncias, conferir desde'
  UNION ALL
  SELECT 6, 'histórico de migrations',
         to_regclass('supabase_migrations.schema_migrations') IS NULL
         OR (xpath('/row/n/text()', query_to_xml(
              $q$SELECT count(*) AS n FROM supabase_migrations.schema_migrations
                 WHERE version IN ('20261210000001','20261210000002','20261210000003','20261210000004')$q$, false, true, '')))[1]::text = '4',
         CASE WHEN to_regclass('supabase_migrations.schema_migrations') IS NULL THEN 'sem tabela de histórico' ELSE '4 versões registradas' END
  UNION ALL
  SELECT 7, 'agendamentos',
         (SELECT jobs FROM cron) LIKE '%frota_conferir_hodometro%' AND (SELECT jobs FROM cron) LIKE '%frota_processar_pendentes%',
         COALESCE((SELECT jobs FROM cron), 'pg_cron desligado: rode 04-agendamentos.sql')
  UNION ALL
  SELECT 8, 'bucket da foto do painel',
         to_regclass('storage.buckets') IS NULL
         OR (xpath('/row/n/text()', query_to_xml($q$SELECT count(*) AS n FROM storage.buckets WHERE id = 'rastreamento-km'$q$, false, true, '')))[1]::text = '1',
         'rastreamento-km (privado)'
  UNION ALL
  SELECT 9, 'informativo: posições em frota_posicoes (última hora)',
         true,
         (SELECT count(*) || ' posições; última recebida ' || COALESCE(to_char(max(recebido_em) AT TIME ZONE 'America/Sao_Paulo', 'DD/MM HH24:MI'), 'nenhuma ainda')
          FROM public.frota_posicoes WHERE recebido_em > now() - interval '1 hour')
  UNION ALL
  SELECT 10, 'informativo: Traccar (sms_rastreador_estado, última hora)',
         true,
         (SELECT count(*) || ' veículos com amostra na última hora'
          FROM public.sms_rastreador_estado WHERE atualizado_em > now() - interval '1 hour')
)
SELECT ordem, item,
       CASE WHEN ok THEN 'ok' WHEN ordem = 7 THEN 'atenção' ELSE 'PROBLEMA' END AS situacao,
       detalhe
FROM checks
ORDER BY ordem;
