// Gera deploy/rastreamento-2026-12-10/02-aplicar.sql a partir das migrations
// 20261210000001..4 (concatenadas, em uma transação, com registro no histórico
// e os agendamentos). Rode de novo se alguma migration mudar:
//   node scripts/gerar-deploy-rastreamento.mjs
import { readFile, writeFile } from 'node:fs/promises'

const MIGRATIONS = [
  '20261210000001_rastreamento_proprio_posicoes',
  '20261210000002_rastreamento_atribuicao_veiculo',
  '20261210000003_rastreamento_jornadas_concorrentes_avistamentos',
  '20261210000004_rastreamento_beacon_segundo_plano_hodometro',
]
const raiz = new URL('../', import.meta.url)
const destino = new URL('deploy/rastreamento-2026-12-10/02-aplicar.sql', raiz)

const partes = []
partes.push(`-- ════════════════════════════════════════════════════════════════════════════
-- Rastreamento próprio — APLICAR (gerado por scripts/gerar-deploy-rastreamento.mjs)
-- ════════════════════════════════════════════════════════════════════════════
-- Rode este arquivo INTEIRO de uma vez no SQL Editor do Supabase Studio, depois
-- do backup e do 01-pre-checagem.sql. Tudo roda numa transação: se qualquer
-- parte falhar, nada fica aplicado. Pode rodar de novo sem problema.
--
-- Conteúdo: ${MIGRATIONS.join(', ')};
-- registro no histórico (supabase_migrations.schema_migrations); agendamentos
-- pg_cron (se o pg_cron estiver ligado — senão, veja 04-agendamentos.sql).

BEGIN;

-- Pré-requisitos: o que estas migrations alteram precisa existir.
DO $pre$
DECLARE
  v_falta text[] := ARRAY[]::text[];
  v_obj text;
BEGIN
  FOREACH v_obj IN ARRAY ARRAY[
    'public.vehicles', 'public.employees', 'public.fleet_config', 'public.sms_zonas_velocidade',
    'public.sms_zona_eventos', 'public.sms_rastreador_estado', 'public.sms_checkpoint_passagens',
    'public.vehicle_fuel_logs', 'public.inspection_checklists', 'public.heavy_vehicle_inspections',
    'public.maintenance_records'] LOOP
    IF to_regclass(v_obj) IS NULL THEN v_falta := v_falta || v_obj; END IF;
  END LOOP;
  FOREACH v_obj IN ARRAY ARRAY[
    'public.can_access_vehicle_record(uuid)', 'public.fn_set_updated_at()',
    'public.sms_zona_do_ponto(uuid,double precision,double precision,timestamptz)'] LOOP
    IF to_regprocedure(v_obj) IS NULL THEN v_falta := v_falta || v_obj; END IF;
  END LOOP;
  FOREACH v_obj IN ARRAY ARRAY[
    'employees.nome', 'employees.user_id', 'employees.acesso_app_motorista', 'vehicles.placa', 'vehicles.responsavel_id',
    'vehicle_fuel_logs.km_no_abastecimento', 'vehicle_fuel_logs.data_abastecimento', 'vehicle_fuel_logs.created_at',
    'inspection_checklists.km_atual', 'inspection_checklists.data_inspecao',
    'heavy_vehicle_inspections.km_atual', 'heavy_vehicle_inspections.data_inspecao',
    'maintenance_records.quilometragem', 'maintenance_records.data_realizada'] LOOP
    IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public'
                   AND table_name = split_part(v_obj, '.', 1) AND column_name = split_part(v_obj, '.', 2)) THEN
      v_falta := v_falta || v_obj;
    END IF;
  END LOOP;
  IF array_length(v_falta, 1) > 0 THEN
    RAISE EXCEPTION 'Faltam pré-requisitos no banco: %. Nada foi aplicado.', array_to_string(v_falta, ', ');
  END IF;
END $pre$;
`)

for (const m of MIGRATIONS) {
  const sql = await readFile(new URL(`supabase/migrations/${m}.sql`, raiz), 'utf8')
  if (/^\s*(BEGIN|COMMIT|ROLLBACK)\s*;/im.test(sql) || /CONCURRENTLY/i.test(sql)) {
    throw new Error(`${m} tem comando que não roda dentro de transação`)
  }
  partes.push(`\n-- ┌──────────────────────────────────────────────────────────────────────────\n-- │ ${m}\n-- └──────────────────────────────────────────────────────────────────────────\n\n${sql.trim()}\n`)
}

partes.push(`
-- ┌──────────────────────────────────────────────────────────────────────────
-- │ Histórico de migrations (para o "supabase migration list" ficar coerente)
-- └──────────────────────────────────────────────────────────────────────────

DO $hist$
DECLARE
  v_mig text;
  v_com_nome boolean;
BEGIN
  IF to_regclass('supabase_migrations.schema_migrations') IS NULL THEN
    RAISE NOTICE 'supabase_migrations.schema_migrations não existe: histórico não registrado.';
    RETURN;
  END IF;
  SELECT EXISTS (SELECT 1 FROM information_schema.columns
                 WHERE table_schema = 'supabase_migrations' AND table_name = 'schema_migrations' AND column_name = 'name')
  INTO v_com_nome;
  FOREACH v_mig IN ARRAY ARRAY[${MIGRATIONS.map((m) => `'${m}'`).join(', ')}] LOOP
    IF NOT EXISTS (SELECT 1 FROM supabase_migrations.schema_migrations WHERE version = split_part(v_mig, '_', 1)) THEN
      IF v_com_nome THEN
        EXECUTE 'INSERT INTO supabase_migrations.schema_migrations (version, name) VALUES ($1, $2)'
          USING split_part(v_mig, '_', 1), substr(v_mig, length(split_part(v_mig, '_', 1)) + 2);
      ELSE
        EXECUTE 'INSERT INTO supabase_migrations.schema_migrations (version) VALUES ($1)'
          USING split_part(v_mig, '_', 1);
      END IF;
    END IF;
  END LOOP;
END $hist$;

-- ┌──────────────────────────────────────────────────────────────────────────
-- │ Agendamentos (pg_cron). Só os dois do rastreamento; os outros não mudam.
-- └──────────────────────────────────────────────────────────────────────────

DO $cron$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_cron') THEN
    RAISE NOTICE 'pg_cron não está ligado: rode depois o 04-agendamentos.sql.';
    RETURN;
  END IF;
  -- Trechos não confirmados que passaram do prazo (a cada 15 min).
  BEGIN EXECUTE 'SELECT cron.unschedule($1)' USING 'frota_processar_pendentes'; EXCEPTION WHEN OTHERS THEN NULL; END;
  BEGIN EXECUTE 'SELECT cron.unschedule($1)' USING 'frota-processar-pendentes'; EXCEPTION WHEN OTHERS THEN NULL; END;
  EXECUTE 'SELECT cron.schedule($1, $2, $3)'
    USING 'frota_processar_pendentes', '*/15 * * * *', 'SELECT public.frota_processar_pendentes()';
  -- Conferência de hodômetro (de hora em hora).
  BEGIN EXECUTE 'SELECT cron.unschedule($1)' USING 'frota_conferir_hodometro'; EXCEPTION WHEN OTHERS THEN NULL; END;
  EXECUTE 'SELECT cron.schedule($1, $2, $3)'
    USING 'frota_conferir_hodometro', '17 * * * *', 'SELECT public.frota_conferir_hodometro()';
END $cron$;

COMMIT;
`)

await writeFile(destino, partes.join(''), 'utf8')
console.log(`gerado ${destino.pathname}`)
