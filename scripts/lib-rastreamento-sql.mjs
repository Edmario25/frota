// Esquema mínimo simulado + migrations reais do rastreamento, para os testes SQL.
import { readFile } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'

export const id = (n) => `00000000-0000-0000-0000-${String(n).padStart(12, '0')}`
const mig = (f) => readFile(new URL(`../supabase/migrations/${f}`, import.meta.url), 'utf8')

// base: só o esquema anterior (sem as migrations do rastreamento), para testar o pacote de deploy.
export async function prepararBanco({ atribuicao = false, base = false } = {}) {
  const { PGlite } = await import(pathToFileURL(process.env.PGLITE_PATH).href)
  const db = new PGlite()
  const q = async (sql, args = []) => (await db.query(sql, args)).rows
  const one = async (sql, args = []) => (await q(sql, args))[0]
  const OBRA = id(1), MOTORISTA = id(10), OUTRO = id(11), U_MOT = id(20), U_OUTRO = id(21)
  const VEIC = id(30), VEIC2 = id(31), VEIC3 = id(32)

  await db.exec(`
  CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
  CREATE SCHEMA auth; CREATE TABLE auth.users(id uuid PRIMARY KEY);
  INSERT INTO auth.users VALUES ('${U_MOT}'), ('${U_OUTRO}');
  CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT NULLIF(current_setting('test.uid', true), '')::uuid $$;
  GRANT USAGE ON SCHEMA auth TO authenticated, service_role;
  GRANT EXECUTE ON FUNCTION auth.uid() TO authenticated, service_role;

  CREATE TABLE obras(id uuid PRIMARY KEY, nome text);
  CREATE TABLE employees(id uuid PRIMARY KEY, nome text, user_id uuid, acesso_app_motorista boolean DEFAULT false);
  CREATE TABLE employee_dados_rh(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), employee_id uuid NOT NULL REFERENCES employees(id), cnh_vencimento date);
  CREATE TABLE vehicles(id uuid PRIMARY KEY, placa text, responsavel_id uuid, quilometragem_atual integer DEFAULT 0,
    horimetro_atual numeric(10,1) DEFAULT 0, traccar_device_id integer, updated_at timestamptz);
  CREATE TABLE fleet_config(id integer PRIMARY KEY DEFAULT 1, updated_at timestamptz);
  INSERT INTO fleet_config(id) VALUES (1);
  GRANT SELECT ON fleet_config TO authenticated;
  INSERT INTO obras VALUES ('${OBRA}', 'Parque Eólico');
  INSERT INTO employees VALUES ('${MOTORISTA}', 'Motorista', '${U_MOT}', true), ('${OUTRO}', 'Outro', '${U_OUTRO}', true);
  INSERT INTO vehicles VALUES ('${VEIC}', 'AAA1A11', '${MOTORISTA}', 1000, 0, NULL),
                              ('${VEIC2}', 'BBB2B22', '${OUTRO}', 5000, 100, NULL),
                              ('${VEIC3}', 'CCC3C33', NULL, 200, 0, 77);

  CREATE TABLE sms_checkpoints(id uuid PRIMARY KEY, obra_id uuid, tolerancia_kmh integer);
  CREATE TABLE sms_checkpoint_passagens(
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(), checkpoint_id uuid NOT NULL, vehicle_id uuid, motorista_id uuid,
    velocidade_kmh numeric, limite_no_momento integer, sentido text,
    origem text CHECK (origem IN ('dispositivo','manual')), detectado_em timestamptz);
  CREATE TABLE sms_infracoes_velocidade(
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(), passagem_id uuid UNIQUE, checkpoint_id uuid NOT NULL, obra_id uuid,
    vehicle_id uuid, motorista_id uuid, velocidade_kmh numeric, limite_kmh numeric, excesso_kmh numeric,
    excesso_percentual numeric, gravidade text);

  CREATE FUNCTION is_gestor_contrato() RETURNS boolean LANGUAGE sql AS $$ SELECT false $$;
  CREATE FUNCTION is_tecnico_sms() RETURNS boolean LANGUAGE sql AS $$ SELECT false $$;
  CREATE FUNCTION get_my_obra_ids() RETURNS SETOF uuid LANGUAGE sql AS $$ SELECT NULL::uuid WHERE false $$;
  CREATE FUNCTION sms_velocidade_pode_gerir(uuid) RETURNS boolean LANGUAGE sql AS $$ SELECT current_setting('test.admin', true) = 'on' $$;
  CREATE FUNCTION access_is_admin() RETURNS boolean LANGUAGE sql AS $$ SELECT current_setting('test.admin', true) = 'on' $$;
  CREATE FUNCTION has_permission(text, text DEFAULT NULL, uuid DEFAULT NULL) RETURNS boolean LANGUAGE sql AS $$ SELECT false $$;
  -- Gestor vê qualquer veículo; motorista, só o próprio.
  CREATE FUNCTION can_access_vehicle_record(uuid) RETURNS boolean LANGUAGE sql SECURITY DEFINER AS $$
    SELECT current_setting('test.admin', true) = 'on'
        OR EXISTS (SELECT 1 FROM vehicles v JOIN employees e ON e.id = v.responsavel_id
                   WHERE v.id = $1 AND e.user_id = auth.uid()) $$;
  CREATE FUNCTION fn_set_updated_at() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN NEW.updated_at := now(); RETURN NEW; END $$;
  GRANT SELECT ON employees, vehicles TO authenticated;
  -- Fontes de hodômetro (conferência, migration 0004).
  CREATE TABLE vehicle_fuel_logs(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), vehicle_id uuid,
    data_abastecimento date NOT NULL DEFAULT CURRENT_DATE, km_no_abastecimento numeric(10,1), created_at timestamptz DEFAULT now());
  CREATE TABLE inspection_checklists(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), vehicle_id uuid,
    data_inspecao timestamptz NOT NULL DEFAULT now(), km_atual integer);
  CREATE TABLE heavy_vehicle_inspections(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), vehicle_id uuid,
    data_inspecao timestamptz NOT NULL DEFAULT now(), km_atual integer);
  CREATE TABLE maintenance_records(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), vehicle_id uuid,
    data_realizada date, quilometragem integer);
  `)

  await db.exec(await mig('20261025000001_velocidade_zonas_rastreador.sql'))
  await db.exec(await mig('20261025000002_velocidade_ingestao_rastreador.sql'))
  await db.exec(`CREATE TRIGGER trg_infracao AFTER INSERT ON sms_checkpoint_passagens
    FOR EACH ROW EXECUTE FUNCTION sms_fn_gerar_infracao_velocidade();`)
  if (base) return { db, q, one, OBRA, MOTORISTA, OUTRO, U_MOT, U_OUTRO, VEIC, VEIC2, VEIC3 }
  await db.exec(await mig('20261210000001_rastreamento_proprio_posicoes.sql'))
  // Idempotente: rodar duas vezes não pode quebrar.
  await db.exec(await mig('20261210000001_rastreamento_proprio_posicoes.sql'))
  if (atribuicao) {
    await db.exec(await mig('20261210000002_rastreamento_atribuicao_veiculo.sql'))
    await db.exec(await mig('20261210000002_rastreamento_atribuicao_veiculo.sql'))
    await db.exec(await mig('20261210000003_rastreamento_jornadas_concorrentes_avistamentos.sql'))
    await db.exec(await mig('20261210000003_rastreamento_jornadas_concorrentes_avistamentos.sql'))
    await db.exec(await mig('20261210000004_rastreamento_beacon_segundo_plano_hodometro.sql'))
    await db.exec(await mig('20261210000004_rastreamento_beacon_segundo_plano_hodometro.sql'))
  }


  return { db, q, one, OBRA, MOTORISTA, OUTRO, U_MOT, U_OUTRO, VEIC, VEIC2, VEIC3 }
}
