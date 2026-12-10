-- ════════════════════════════════════════════════════════════════════════════
-- Rastreamento próprio — PRÉ-CHECAGEM (só leitura; não muda nada)
-- ════════════════════════════════════════════════════════════════════════════
-- Rode no SQL Editor do Supabase Studio. Resultado esperado: todas as linhas com
-- "ok", exceto talvez "pg_cron" (ver 00-LEIA-ME.md). Se aparecer "PARE", não
-- rode o 02-aplicar.sql e mande o resultado.

WITH
hist AS (
  SELECT CASE WHEN to_regclass('supabase_migrations.schema_migrations') IS NULL THEN NULL
    ELSE (xpath('/row/n/text()', query_to_xml(
      $q$SELECT string_agg(version, ',' ORDER BY version) AS n FROM supabase_migrations.schema_migrations
         WHERE version IN ('20261210000001','20261210000002','20261210000003','20261210000004')$q$, false, true, '')))[1]::text
  END AS aplicadas,
  CASE WHEN to_regclass('supabase_migrations.schema_migrations') IS NULL THEN NULL
    ELSE (xpath('/row/n/text()', query_to_xml(
      $q$SELECT max(version) AS n FROM supabase_migrations.schema_migrations WHERE version < '20261210000001'$q$, false, true, '')))[1]::text
  END AS ultima_anterior
),
-- Colunas usadas pelas migrations: uma linha por coluna (6 = motorista/veículo,
-- 7 = fontes de hodômetro). obrigatoria = false: falta não impede (só avisa).
colunas(ordem, tabela, coluna, obrigatoria, uso) AS (VALUES
  (6, 'employees', 'nome', true, 'nome do motorista nos alertas e no trajeto'),
  (6, 'employees', 'user_id', true, 'liga o login do app ao funcionário'),
  (6, 'employees', 'acesso_app_motorista', true, 'quem pode usar o App Motorista'),
  (6, 'vehicles', 'placa', true, 'placa nos alertas'),
  (6, 'vehicles', 'responsavel_id', true, 'veículo atribuído ao motorista'),
  (6, 'employee_dados_rh', 'cnh_vencimento', false, 'CNH vencida barra a jornada (sem ela, não barra)'),
  (7, 'vehicle_fuel_logs', 'km_no_abastecimento', true, 'hodômetro do abastecimento'),
  (7, 'vehicle_fuel_logs', 'data_abastecimento', true, 'data do abastecimento'),
  (7, 'vehicle_fuel_logs', 'created_at', true, 'hora do lançamento do abastecimento'),
  (7, 'inspection_checklists', 'km_atual', true, 'hodômetro do checklist'),
  (7, 'inspection_checklists', 'data_inspecao', true, 'data do checklist'),
  (7, 'heavy_vehicle_inspections', 'km_atual', true, 'hodômetro da inspeção'),
  (7, 'heavy_vehicle_inspections', 'data_inspecao', true, 'data da inspeção'),
  (7, 'maintenance_records', 'quilometragem', true, 'hodômetro da manutenção'),
  (7, 'maintenance_records', 'data_realizada', true, 'data da manutenção')
),
checks(ordem, item, ok, detalhe) AS (
  SELECT 1, 'migrations 20261210000001..4 ainda não aplicadas',
         (SELECT aplicadas IS NULL FROM hist),
         COALESCE('já registradas: ' || (SELECT aplicadas FROM hist), 'nenhuma registrada')
  UNION ALL
  SELECT 2, 'última migration anterior no histórico',
         true,
         COALESCE((SELECT ultima_anterior FROM hist), 'sem tabela de histórico (normal se as migrations sempre foram pelo SQL Editor)')
  UNION ALL
  SELECT 3, 'tabelas novas ainda não existem',
         to_regclass('public.frota_posicoes') IS NULL AND to_regclass('public.frota_rastreamento_sessoes') IS NULL,
         concat_ws(', ',
           CASE WHEN to_regclass('public.frota_posicoes') IS NOT NULL THEN 'frota_posicoes já existe' END,
           CASE WHEN to_regclass('public.frota_rastreamento_sessoes') IS NOT NULL THEN 'frota_rastreamento_sessoes já existe' END)
  UNION ALL
  SELECT 4, 'tabelas que as migrations usam',
         to_regclass('public.vehicles') IS NOT NULL AND to_regclass('public.employees') IS NOT NULL
         AND to_regclass('public.fleet_config') IS NOT NULL AND to_regclass('public.sms_zonas_velocidade') IS NOT NULL
         AND to_regclass('public.sms_zona_eventos') IS NOT NULL AND to_regclass('public.sms_rastreador_estado') IS NOT NULL
         AND to_regclass('public.sms_checkpoint_passagens') IS NOT NULL,
         'vehicles, employees, fleet_config, sms_zonas_velocidade, sms_zona_eventos, sms_rastreador_estado, sms_checkpoint_passagens'
  UNION ALL
  SELECT 5, 'fontes de hodômetro',
         to_regclass('public.vehicle_fuel_logs') IS NOT NULL AND to_regclass('public.inspection_checklists') IS NOT NULL
         AND to_regclass('public.heavy_vehicle_inspections') IS NOT NULL AND to_regclass('public.maintenance_records') IS NOT NULL,
         'vehicle_fuel_logs, inspection_checklists, heavy_vehicle_inspections, maintenance_records'
  UNION ALL
  SELECT c.ordem, 'coluna ' || c.tabela || '.' || c.coluna,
         EXISTS (SELECT 1 FROM information_schema.columns i
                 WHERE i.table_schema = 'public' AND i.table_name = c.tabela AND i.column_name = c.coluna),
         CASE WHEN EXISTS (SELECT 1 FROM information_schema.columns i
                           WHERE i.table_schema = 'public' AND i.table_name = c.tabela AND i.column_name = c.coluna)
              THEN c.uso
              WHEN c.obrigatoria THEN 'FALTA — ' || c.uso
              ELSE 'falta, mas não impede — ' || c.uso END
  FROM colunas c
  UNION ALL
  SELECT 8, 'funções que as migrations usam',
         to_regprocedure('public.can_access_vehicle_record(uuid)') IS NOT NULL
         AND to_regprocedure('public.fn_set_updated_at()') IS NOT NULL
         AND to_regprocedure('public.sms_zona_do_ponto(uuid,double precision,double precision,timestamptz)') IS NOT NULL
         AND to_regprocedure('public.sms_registrar_amostra_rastreador(integer,double precision,double precision,numeric,timestamptz,integer,numeric,boolean)') IS NOT NULL
         AND to_regprocedure('public.sms_fechar_evento_velocidade(uuid)') IS NOT NULL,
         'can_access_vehicle_record, fn_set_updated_at, sms_zona_do_ponto, sms_registrar_amostra_rastreador, sms_fechar_evento_velocidade'
  UNION ALL
  SELECT 9, 'Storage (foto do painel)',
         to_regclass('storage.buckets') IS NOT NULL AND to_regprocedure('storage.foldername(text)') IS NOT NULL,
         'storage.buckets e storage.foldername'
  UNION ALL
  SELECT 10, 'sha256 e gen_random_uuid (Postgres 13+)',
         current_setting('server_version_num')::int >= 130000,
         'Postgres ' || current_setting('server_version')
  UNION ALL
  SELECT 11, 'pg_cron',
         EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_cron'),
         CASE WHEN EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_cron') THEN 'ligado: o 02 já cria os agendamentos'
              WHEN EXISTS (SELECT 1 FROM pg_available_extensions WHERE name = 'pg_cron') THEN 'disponível mas desligado: rode o 04-agendamentos.sql depois do 02'
              ELSE 'não disponível: os agendamentos precisam ser feitos de outro jeito (ver LEIA-ME)' END
)
SELECT ordem, item,
       CASE WHEN ok THEN 'ok'
            WHEN ordem = 11 OR item = 'coluna employee_dados_rh.cnh_vencimento' THEN 'atenção'
            ELSE 'PARE' END AS situacao,
       detalhe
FROM checks
ORDER BY ordem, item;
