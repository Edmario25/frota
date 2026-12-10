-- ════════════════════════════════════════════════════════════════════════════
-- Rastreamento próprio — APLICAR (gerado por scripts/gerar-deploy-rastreamento.mjs)
-- ════════════════════════════════════════════════════════════════════════════
-- Rode este arquivo INTEIRO de uma vez no SQL Editor do Supabase Studio, depois
-- do backup e do 01-pre-checagem.sql. Tudo roda numa transação: se qualquer
-- parte falhar, nada fica aplicado. Pode rodar de novo sem problema.
--
-- Conteúdo: 20261210000001_rastreamento_proprio_posicoes, 20261210000002_rastreamento_atribuicao_veiculo, 20261210000003_rastreamento_jornadas_concorrentes_avistamentos, 20261210000004_rastreamento_beacon_segundo_plano_hodometro;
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

-- ┌──────────────────────────────────────────────────────────────────────────
-- │ 20261210000001_rastreamento_proprio_posicoes
-- └──────────────────────────────────────────────────────────────────────────

-- ============================================================================
-- Rastreamento próprio — Fase 1: posições como fonte única
--
-- Até aqui toda posição vinha do Traccar. A partir desta migration o sistema
-- guarda as posições na própria base, venham elas de:
--   · app        — celular do motorista (App Motorista), inclusive coletadas
--                  sem sinal de operadora e enviadas em lote horas depois;
--   · gt06       — rastreador físico GT06/J16, pelo gateway próprio (Fase 2);
--   · teltonika  — rastreador físico Teltonika Codec 8/8E (Fase 2);
--   · traccar_legado — cópia das posições do Traccar durante a transição
--                  (Fase 3). Só registro: km e velocidade dessas posições
--                  continuam pelo caminho antigo, para não contar duas vezes.
--
-- Decisões:
--   · `ponto_uid` UNIQUE é a deduplicação. O app gera um UUID por ponto no
--     aparelho; o gateway usa protocolo:imei:epoch_ms. Reenviar o mesmo lote
--     (rede caiu antes da resposta) não duplica nada.
--   · O app nunca grava direto na tabela: entra pela RPC
--     `frota_app_enviar_posicoes`, que valida motorista ↔ veículo.
--   · Zonas de velocidade e KM são processados por veículo, em ordem de
--     `device_time` (hora do GPS, não da chegada). Lote atrasado em ordem é
--     processado normalmente; ponto mais antigo que o último já processado é
--     guardado e aparece no mapa, mas não entra em km/velocidade
--     (`processamento = 'fora_de_ordem'`).
--   · O motor de zonas (sms_registrar_amostra_rastreador) passa a ter um
--     núcleo por veículo, `sms_registrar_amostra_veiculo`, usado pelas duas
--     fontes. O comportamento para o Traccar é idêntico.
--
-- Rodar inteiro, de uma vez, no SQL editor. Idempotente.
-- ============================================================================

-- ─── 1. DISPOSITIVOS (rastreadores físicos) ─────────────────────────────────
-- IMEI → veículo. O gateway cadastra sozinho o IMEI desconhecido (sem veículo)
-- para que o gestor só precise vinculá-lo na tela de Configurações.

CREATE TABLE IF NOT EXISTS public.frota_rastreadores (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  imei               text NOT NULL UNIQUE CHECK (imei ~ '^[0-9]{8,20}$'),
  protocolo          text NOT NULL CHECK (protocolo IN ('gt06', 'teltonika')),
  vehicle_id         uuid REFERENCES public.vehicles(id) ON DELETE SET NULL,
  apelido            text,
  modelo             text,
  chip_numero        text,
  ativo              boolean NOT NULL DEFAULT true,
  ultimo_contato_em  timestamptz,
  ultima_posicao_em  timestamptz,
  ultimo_ip          text,
  created_by         uuid REFERENCES auth.users(id),
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now()
);

-- Um veículo, no máximo um rastreador físico ativo: senão as duas séries se
-- misturam na conta de km.
CREATE UNIQUE INDEX IF NOT EXISTS idx_frota_rastreadores_veiculo_ativo
  ON public.frota_rastreadores(vehicle_id) WHERE ativo AND vehicle_id IS NOT NULL;

-- ─── 2. SESSÕES DE RASTREAMENTO (jornada do app) ────────────────────────────
-- O id nasce no celular: a jornada pode começar sem sinal e só ser conhecida
-- pelo servidor no primeiro envio.

CREATE TABLE IF NOT EXISTS public.frota_rastreamento_sessoes (
  id                       uuid PRIMARY KEY,
  vehicle_id               uuid NOT NULL REFERENCES public.vehicles(id) ON DELETE CASCADE,
  employee_id              uuid NOT NULL REFERENCES public.employees(id) ON DELETE CASCADE,
  user_id                  uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  origem                   text NOT NULL DEFAULT 'app' CHECK (origem IN ('app')),
  iniciada_em              timestamptz NOT NULL,
  encerrada_em             timestamptz,
  pontos_recebidos         integer NOT NULL DEFAULT 0,
  pontos_atrasados         integer NOT NULL DEFAULT 0,
  primeiro_ponto_em        timestamptz,
  ultimo_ponto_em          timestamptz,
  ultima_sincronizacao_em  timestamptz,
  dispositivo              jsonb,
  created_at               timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT frota_sessao_periodo CHECK (encerrada_em IS NULL OR encerrada_em >= iniciada_em)
);

CREATE INDEX IF NOT EXISTS idx_frota_sessoes_veiculo   ON public.frota_rastreamento_sessoes(vehicle_id, iniciada_em DESC);
CREATE INDEX IF NOT EXISTS idx_frota_sessoes_motorista ON public.frota_rastreamento_sessoes(employee_id, iniciada_em DESC);

-- ─── 3. POSIÇÕES ────────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS public.frota_posicoes (
  id              bigserial PRIMARY KEY,
  ponto_uid       text NOT NULL UNIQUE,
  origem          text NOT NULL CHECK (origem IN ('app', 'gt06', 'teltonika', 'traccar_legado')),
  vehicle_id      uuid NOT NULL REFERENCES public.vehicles(id) ON DELETE CASCADE,
  employee_id     uuid REFERENCES public.employees(id) ON DELETE SET NULL,
  sessao_id       uuid REFERENCES public.frota_rastreamento_sessoes(id) ON DELETE SET NULL,
  rastreador_id   uuid REFERENCES public.frota_rastreadores(id) ON DELETE SET NULL,
  latitude        double precision NOT NULL CHECK (latitude  BETWEEN -90  AND 90),
  longitude       double precision NOT NULL CHECK (longitude BETWEEN -180 AND 180),
  velocidade_kmh  numeric(6,1) CHECK (velocidade_kmh IS NULL OR velocidade_kmh BETWEEN 0 AND 400),
  rumo            numeric(5,1) CHECK (rumo IS NULL OR rumo BETWEEN 0 AND 360),
  precisao_m      numeric(8,1) CHECK (precisao_m IS NULL OR precisao_m >= 0),
  altitude_m      numeric(8,1),
  satelites       integer,
  hdop            numeric(5,1),
  ignicao         boolean,
  odometro_m      bigint,
  device_time     timestamptz NOT NULL,           -- hora do GPS no aparelho
  recebido_em     timestamptz NOT NULL DEFAULT now(),
  -- Coletado sem rede: chegou mais de 2 min depois de medido.
  atrasado        boolean GENERATED ALWAYS AS (recebido_em - device_time > interval '2 minutes') STORED,
  processado_em   timestamptz,
  processamento   text,                           -- decisão do motor de zonas / 'fora_de_ordem' / 'legado'
  atributos       jsonb
);

CREATE INDEX IF NOT EXISTS idx_frota_posicoes_veiculo_tempo ON public.frota_posicoes(vehicle_id, device_time DESC);
CREATE INDEX IF NOT EXISTS idx_frota_posicoes_sessao        ON public.frota_posicoes(sessao_id, device_time) WHERE sessao_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_frota_posicoes_pendentes     ON public.frota_posicoes(vehicle_id, device_time) WHERE processado_em IS NULL;

-- ─── 4. ESTADO DO PROCESSAMENTO POR VEÍCULO ────────────────────────────────
-- Última posição usada na conta de km e o que ainda não virou km/hora inteira.

CREATE TABLE IF NOT EXISTS public.frota_rastreamento_estado (
  vehicle_id               uuid PRIMARY KEY REFERENCES public.vehicles(id) ON DELETE CASCADE,
  ultimo_device_time       timestamptz,
  ultima_latitude          double precision,
  ultima_longitude         double precision,
  ultima_ignicao           boolean,
  metros_pendentes         numeric NOT NULL DEFAULT 0,
  segundos_motor_pendentes numeric NOT NULL DEFAULT 0,
  km_somados_total         numeric NOT NULL DEFAULT 0,
  pontos_processados       bigint  NOT NULL DEFAULT 0,
  pontos_fora_de_ordem     bigint  NOT NULL DEFAULT 0,
  atualizado_em            timestamptz NOT NULL DEFAULT now()
);

-- ─── 5. MOTOR DE ZONAS: NÚCLEO POR VEÍCULO ──────────────────────────────────
-- Mesmo corpo de sms_registrar_amostra_rastreador, a partir do vehicle_id.

CREATE OR REPLACE FUNCTION public.sms_registrar_amostra_veiculo(
  p_vehicle_id     uuid,
  p_latitude       double precision,
  p_longitude      double precision,
  p_velocidade_kmh numeric,
  p_fix_em         timestamptz,
  p_satelites      integer DEFAULT NULL,
  p_hdop           numeric DEFAULT NULL,
  p_valida         boolean DEFAULT true
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  k_parado_kmh   constant numeric := 5;
  k_sat_minimo   constant integer := 5;
  k_hdop_maximo  constant numeric := 5;
  k_gap_segundos constant integer := 120;

  v_vehicle_id uuid := p_vehicle_id;
  v_estado     public.sms_rastreador_estado%ROWTYPE;
  v_zona_id    uuid;
  v_zona       public.sms_zonas_velocidade%ROWTYPE;
  v_evento     public.sms_zona_eventos%ROWTYPE;
  v_teto       numeric;
  v_amostra    jsonb;
  v_passagem   uuid;
BEGIN
  IF v_vehicle_id IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'decisao', 'veiculo_nao_vinculado');
  END IF;

  INSERT INTO public.sms_rastreador_estado (vehicle_id) VALUES (v_vehicle_id)
  ON CONFLICT (vehicle_id) DO NOTHING;

  SELECT * INTO v_estado FROM public.sms_rastreador_estado WHERE vehicle_id = v_vehicle_id FOR UPDATE;

  IF v_estado.ultimo_fix_em IS NOT NULL AND p_fix_em <= v_estado.ultimo_fix_em THEN
    RETURN jsonb_build_object('ok', true, 'decisao', 'ja_processada');
  END IF;

  UPDATE public.sms_rastreador_estado
  SET ultimo_fix_em = p_fix_em, amostras_vistas = amostras_vistas + 1, atualizado_em = now()
  WHERE vehicle_id = v_vehicle_id;

  IF p_valida IS FALSE
     OR (p_satelites IS NOT NULL AND p_satelites < k_sat_minimo)
     OR (p_hdop IS NOT NULL AND p_hdop > k_hdop_maximo) THEN
    RETURN jsonb_build_object('ok', true, 'decisao', 'descartada_qualidade',
      'satelites', p_satelites, 'hdop', p_hdop);
  END IF;

  SELECT * INTO v_evento FROM public.sms_zona_eventos
  WHERE vehicle_id = v_vehicle_id AND fechado_em IS NULL FOR UPDATE;

  IF p_velocidade_kmh < k_parado_kmh THEN
    IF v_evento.id IS NOT NULL THEN v_passagem := public.sms_fechar_evento_velocidade(v_evento.id); END IF;
    RETURN jsonb_build_object('ok', true, 'decisao', 'parado', 'passagem_id', v_passagem);
  END IF;

  v_zona_id := public.sms_zona_do_ponto(NULL::uuid, p_latitude, p_longitude, p_fix_em);

  UPDATE public.sms_rastreador_estado SET ultima_zona_id = v_zona_id WHERE vehicle_id = v_vehicle_id;

  IF v_zona_id IS NULL THEN
    IF v_evento.id IS NOT NULL THEN v_passagem := public.sms_fechar_evento_velocidade(v_evento.id); END IF;
    RETURN jsonb_build_object('ok', true, 'decisao', 'fora_de_zona', 'passagem_id', v_passagem);
  END IF;

  SELECT * INTO v_zona FROM public.sms_zonas_velocidade WHERE id = v_zona_id;
  v_teto := v_zona.limite_velocidade_kmh + v_zona.tolerancia_kmh;

  IF p_velocidade_kmh <= v_teto THEN
    IF v_evento.id IS NOT NULL THEN v_passagem := public.sms_fechar_evento_velocidade(v_evento.id); END IF;
    RETURN jsonb_build_object('ok', true, 'decisao', 'dentro_do_limite',
      'zona_id', v_zona_id, 'teto_kmh', v_teto, 'passagem_id', v_passagem);
  END IF;

  IF v_evento.id IS NOT NULL
     AND (v_evento.zona_id <> v_zona_id
          OR EXTRACT(EPOCH FROM (p_fix_em - v_evento.ultima_amostra_em)) > k_gap_segundos) THEN
    v_passagem := public.sms_fechar_evento_velocidade(v_evento.id);
    v_evento := NULL;
  END IF;

  v_amostra := jsonb_build_object(
    'lat', round(p_latitude::numeric, 6), 'lng', round(p_longitude::numeric, 6),
    'kmh', round(p_velocidade_kmh, 1), 't', p_fix_em,
    'sat', p_satelites, 'hdop', p_hdop
  );

  IF v_evento.id IS NULL THEN
    INSERT INTO public.sms_zona_eventos (
      zona_id, vehicle_id, obra_id, iniciado_em, ultima_amostra_em,
      amostras_acima, velocidade_max, velocidade_max_em, limite_no_momento, amostras
    ) VALUES (
      v_zona_id, v_vehicle_id, v_zona.obra_id, p_fix_em, p_fix_em,
      1, p_velocidade_kmh, p_fix_em, v_zona.limite_velocidade_kmh, jsonb_build_array(v_amostra)
    )
    RETURNING * INTO v_evento;
  ELSE
    UPDATE public.sms_zona_eventos
    SET ultima_amostra_em = p_fix_em,
        amostras_acima    = amostras_acima + 1,
        velocidade_max    = GREATEST(velocidade_max, p_velocidade_kmh),
        velocidade_max_em = CASE WHEN p_velocidade_kmh > velocidade_max THEN p_fix_em ELSE velocidade_max_em END,
        amostras          = CASE WHEN jsonb_array_length(amostras) < 60
                                 THEN amostras || v_amostra ELSE amostras END
    WHERE id = v_evento.id
    RETURNING * INTO v_evento;
  END IF;

  RETURN jsonb_build_object(
    'ok', true, 'decisao', 'acima_do_teto',
    'zona_id', v_zona_id, 'zona', v_zona.nome, 'modo', v_zona.modo_operacao,
    'evento_id', v_evento.id, 'amostras_acima', v_evento.amostras_acima,
    'velocidade_max_kmh', v_evento.velocidade_max, 'teto_kmh', v_teto
  );
END $$;

-- O caminho do Traccar vira só a tradução device_id → veículo.
CREATE OR REPLACE FUNCTION public.sms_registrar_amostra_rastreador(
  p_device_id   integer,
  p_latitude    double precision,
  p_longitude   double precision,
  p_velocidade_kmh numeric,
  p_fix_em      timestamptz,
  p_satelites   integer DEFAULT NULL,
  p_hdop        numeric DEFAULT NULL,
  p_valida      boolean DEFAULT true
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_vehicle_id uuid;
BEGIN
  SELECT id INTO v_vehicle_id FROM public.vehicles WHERE traccar_device_id = p_device_id;
  IF v_vehicle_id IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'decisao', 'veiculo_nao_vinculado', 'device_id', p_device_id);
  END IF;
  RETURN public.sms_registrar_amostra_veiculo(
    v_vehicle_id, p_latitude, p_longitude, p_velocidade_kmh, p_fix_em, p_satelites, p_hdop, p_valida);
END $$;

-- Quem responde pela passagem: o motorista da jornada do app que cobria o
-- instante da medição; sem jornada, o responsável pelo veículo (regra antiga).
CREATE OR REPLACE FUNCTION public.sms_fechar_evento_velocidade(p_evento_id uuid)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_evento      public.sms_zona_eventos%ROWTYPE;
  v_zona        public.sms_zonas_velocidade%ROWTYPE;
  v_duracao     numeric;
  v_motorista   uuid;
  v_momento     timestamptz;
  v_passagem_id uuid;
BEGIN
  SELECT * INTO v_evento FROM public.sms_zona_eventos
  WHERE id = p_evento_id AND fechado_em IS NULL
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  SELECT * INTO v_zona FROM public.sms_zonas_velocidade WHERE id = v_evento.zona_id;

  v_duracao := EXTRACT(EPOCH FROM (v_evento.ultima_amostra_em - v_evento.iniciado_em));

  IF v_evento.amostras_acima < v_zona.amostras_minimas
     OR v_duracao < v_zona.duracao_minima_seg THEN
    UPDATE public.sms_zona_eventos
    SET fechado_em = now(),
        descartado_motivo = format(
          'Sequência curta: %s amostra(s) em %s s; a zona exige %s e %s s.',
          v_evento.amostras_acima, round(v_duracao), v_zona.amostras_minimas, v_zona.duracao_minima_seg)
    WHERE id = p_evento_id;
    RETURN NULL;
  END IF;

  v_momento := COALESCE(v_evento.velocidade_max_em, v_evento.ultima_amostra_em);

  SELECT s.employee_id INTO v_motorista
  FROM public.frota_rastreamento_sessoes s
  WHERE s.vehicle_id = v_evento.vehicle_id
    AND s.iniciada_em <= v_momento
    AND (s.encerrada_em IS NULL OR s.encerrada_em >= v_momento)
  ORDER BY s.iniciada_em DESC
  LIMIT 1;

  IF v_motorista IS NULL THEN
    SELECT responsavel_id INTO v_motorista FROM public.vehicles WHERE id = v_evento.vehicle_id;
  END IF;

  INSERT INTO public.sms_checkpoint_passagens (
    zona_id, vehicle_id, motorista_id, velocidade_kmh, limite_no_momento,
    sentido, origem, detectado_em, amostras
  ) VALUES (
    v_evento.zona_id, v_evento.vehicle_id, v_motorista,
    v_evento.velocidade_max, v_evento.limite_no_momento,
    'indefinido', 'rastreador', v_momento, v_evento.amostras
  )
  RETURNING id INTO v_passagem_id;

  UPDATE public.sms_zona_eventos
  SET fechado_em = now(), passagem_id = v_passagem_id
  WHERE id = p_evento_id;

  RETURN v_passagem_id;
END $$;

-- ─── 6. PROCESSAMENTO: ZONAS + KM + HORÍMETRO ───────────────────────────────
-- Consome as posições pendentes do veículo em ordem de device_time.

CREATE OR REPLACE FUNCTION public.frota_processar_posicoes(p_vehicle_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  k_precisao_zona_m  constant numeric := 30;    -- acima disso a velocidade não conta para zona
  k_precisao_km_m    constant numeric := 50;    -- acima disso o ponto não entra no km
  k_vel_max_kmh      constant numeric := 200;   -- salto implícito acima disso é erro de GPS
  k_parado_kmh       constant numeric := 3;
  k_deriva_m         constant numeric := 20;    -- deriva de GPS parado não é km
  k_gap_motor_seg    constant numeric := 600;   -- silêncio que não vira hora de motor
  k_salto_km         constant numeric := 5000;

  v_estado   public.frota_rastreamento_estado%ROWTYPE;
  r          record;
  v_d        double precision;
  v_dt       double precision;
  v_vel      numeric;
  v_valida   boolean;
  v_res      jsonb;
  v_decisao  text;
  v_n        integer := 0;
  v_fora     integer := 0;
  v_km       numeric;
  v_horas    numeric;
  v_km_aplicado numeric := 0;
  v_h_aplicada  numeric := 0;
BEGIN
  INSERT INTO public.frota_rastreamento_estado (vehicle_id) VALUES (p_vehicle_id)
  ON CONFLICT (vehicle_id) DO NOTHING;

  SELECT * INTO v_estado FROM public.frota_rastreamento_estado
  WHERE vehicle_id = p_vehicle_id FOR UPDATE;

  FOR r IN
    SELECT * FROM public.frota_posicoes
    WHERE vehicle_id = p_vehicle_id AND processado_em IS NULL
    ORDER BY device_time, id
    FOR UPDATE
  LOOP
    -- Legado do Traccar: km e velocidade já seguem pelo caminho antigo.
    IF r.origem = 'traccar_legado' THEN
      UPDATE public.frota_posicoes SET processado_em = now(), processamento = 'legado' WHERE id = r.id;
      CONTINUE;
    END IF;

    IF v_estado.ultimo_device_time IS NOT NULL AND r.device_time <= v_estado.ultimo_device_time THEN
      UPDATE public.frota_posicoes SET processado_em = now(), processamento = 'fora_de_ordem' WHERE id = r.id;
      v_fora := v_fora + 1;
      CONTINUE;
    END IF;

    v_d  := NULL;
    v_dt := NULL;
    IF v_estado.ultima_latitude IS NOT NULL THEN
      v_d  := public.sms_distancia_metros(v_estado.ultima_latitude, v_estado.ultima_longitude, r.latitude, r.longitude);
      v_dt := EXTRACT(EPOCH FROM (r.device_time - v_estado.ultimo_device_time));
    END IF;

    -- Velocidade: a do GPS; sem ela, a implícita pelo deslocamento.
    v_vel := r.velocidade_kmh;
    IF v_vel IS NULL AND v_dt IS NOT NULL AND v_dt > 0 AND v_dt <= 120 THEN
      v_vel := round((v_d / v_dt * 3.6)::numeric, 1);
    END IF;

    v_valida := (r.precisao_m IS NULL OR r.precisao_m <= k_precisao_zona_m) AND v_vel IS NOT NULL;

    v_res := public.sms_registrar_amostra_veiculo(
      p_vehicle_id, r.latitude, r.longitude, COALESCE(v_vel, 0), r.device_time,
      r.satelites, r.hdop, v_valida);
    v_decisao := v_res->>'decisao';

    -- KM: soma o trecho desde o último ponto bom.
    IF r.precisao_m IS NULL OR r.precisao_m <= k_precisao_km_m THEN
      IF v_d IS NOT NULL AND v_dt > 0
         AND (v_d / v_dt * 3.6) <= k_vel_max_kmh
         AND NOT (COALESCE(v_vel, 0) < k_parado_kmh AND v_d < k_deriva_m) THEN
        v_estado.metros_pendentes := v_estado.metros_pendentes + v_d;
      END IF;

      -- Hora de motor: só rastreador que informa ignição.
      IF r.ignicao IS TRUE AND v_estado.ultima_ignicao IS TRUE
         AND v_dt IS NOT NULL AND v_dt > 0 AND v_dt <= k_gap_motor_seg THEN
        v_estado.segundos_motor_pendentes := v_estado.segundos_motor_pendentes + v_dt;
      END IF;

      v_estado.ultima_latitude  := r.latitude;
      v_estado.ultima_longitude := r.longitude;
      v_estado.ultimo_device_time := r.device_time;
      v_estado.ultima_ignicao := r.ignicao;
    ELSE
      -- Ponto ruim avança o relógio (ordem), mas não a posição de referência.
      v_decisao := COALESCE(v_decisao, '') || '+sem_km';
      IF v_estado.ultima_latitude IS NULL THEN
        v_estado.ultimo_device_time := r.device_time;
      ELSE
        v_estado.ultimo_device_time := GREATEST(v_estado.ultimo_device_time, r.device_time);
      END IF;
    END IF;

    UPDATE public.frota_posicoes SET processado_em = now(), processamento = v_decisao WHERE id = r.id;
    v_n := v_n + 1;
  END LOOP;

  -- Converte o acumulado em km / horas inteiros; a sobra fica para a próxima.
  v_km := floor(v_estado.metros_pendentes / 1000);
  IF v_km > 0 THEN
    IF v_km <= k_salto_km THEN
      UPDATE public.vehicles
      SET quilometragem_atual = COALESCE(quilometragem_atual, 0) + v_km, updated_at = now()
      WHERE id = p_vehicle_id;
      v_km_aplicado := v_km;
    END IF;
    v_estado.metros_pendentes := v_estado.metros_pendentes - v_km * 1000;
  END IF;

  v_horas := floor(v_estado.segundos_motor_pendentes / 360) / 10;   -- passos de 0,1 h
  IF v_horas > 0 THEN
    UPDATE public.vehicles
    SET horimetro_atual = round(COALESCE(horimetro_atual, 0) + v_horas, 1), updated_at = now()
    WHERE id = p_vehicle_id;
    v_h_aplicada := v_horas;
    v_estado.segundos_motor_pendentes := v_estado.segundos_motor_pendentes - v_horas * 3600;
  END IF;

  UPDATE public.frota_rastreamento_estado
  SET ultimo_device_time       = v_estado.ultimo_device_time,
      ultima_latitude          = v_estado.ultima_latitude,
      ultima_longitude         = v_estado.ultima_longitude,
      ultima_ignicao           = v_estado.ultima_ignicao,
      metros_pendentes         = v_estado.metros_pendentes,
      segundos_motor_pendentes = v_estado.segundos_motor_pendentes,
      km_somados_total         = km_somados_total + v_km_aplicado,
      pontos_processados       = pontos_processados + v_n,
      pontos_fora_de_ordem     = pontos_fora_de_ordem + v_fora,
      atualizado_em            = now()
  WHERE vehicle_id = p_vehicle_id;

  RETURN jsonb_build_object(
    'processados', v_n, 'fora_de_ordem', v_fora,
    'km_somados', v_km_aplicado, 'horas_somadas', v_h_aplicada);
END $$;

-- Conversão tolerante: horário malformado vira NULL em vez de derrubar o lote.
CREATE OR REPLACE FUNCTION public.frota_try_timestamptz(p text)
RETURNS timestamptz LANGUAGE plpgsql STABLE AS $$
BEGIN
  RETURN NULLIF(p, '')::timestamptz;
EXCEPTION WHEN others THEN
  RETURN NULL;
END $$;

-- ─── 7. ENTRADA DO APP: LOTE DE POSIÇÕES ────────────────────────────────────
-- p_sessao = {id, vehicle_id, iniciada_em, encerrada_em?, dispositivo?}
-- p_pontos = [{uid, t, lat, lon, kmh?, rumo?, precisao?, alt?}, ...] (até 500)
-- Devolve os uids aceitos, duplicados e descartados: o app apaga da fila os
-- três grupos (descartado nunca vai passar a valer reenviando).

CREATE OR REPLACE FUNCTION public.frota_app_enviar_posicoes(
  p_sessao jsonb,
  p_pontos jsonb DEFAULT '[]'::jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  k_lote_max        constant integer := 500;
  k_precisao_max_m  constant numeric := 100;
  k_idade_max       constant interval := interval '30 days';
  k_folga           constant interval := interval '10 minutes';

  v_uid        uuid := auth.uid();
  v_emp        uuid;
  v_sessao_id  uuid;
  v_vehicle    uuid;
  v_sessao     public.frota_rastreamento_sessoes%ROWTYPE;
  v_encerrada  timestamptz;
  v_item       jsonb;
  v_ponto_uid  text;
  v_t          timestamptz;
  v_lat        double precision;
  v_lon        double precision;
  v_prec       numeric;
  v_id         bigint;
  v_motivo     text;
  v_aceitos    text[] := ARRAY[]::text[];
  v_dup        text[] := ARRAY[]::text[];
  v_desc       jsonb  := '[]'::jsonb;
  v_atrasados  integer := 0;
  v_min_t      timestamptz;
  v_max_t      timestamptz;
  v_proc       jsonb;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Sessão expirada: entre novamente no app.' USING ERRCODE = '28000';
  END IF;

  SELECT e.id INTO v_emp FROM public.employees e
  WHERE e.user_id = v_uid AND e.acesso_app_motorista IS TRUE
  LIMIT 1;
  IF v_emp IS NULL THEN
    RAISE EXCEPTION 'Usuário sem acesso ao App Motorista.' USING ERRCODE = '42501';
  END IF;

  IF p_sessao IS NULL OR jsonb_typeof(p_sessao) <> 'object' THEN
    RAISE EXCEPTION 'Sessão de rastreamento inválida.' USING ERRCODE = '22023';
  END IF;
  IF p_pontos IS NULL THEN p_pontos := '[]'::jsonb; END IF;
  IF jsonb_typeof(p_pontos) <> 'array' THEN
    RAISE EXCEPTION 'p_pontos deve ser um array.' USING ERRCODE = '22023';
  END IF;
  IF jsonb_array_length(p_pontos) > k_lote_max THEN
    RAISE EXCEPTION 'Lote acima de % pontos.', k_lote_max USING ERRCODE = '22023';
  END IF;

  v_sessao_id := (p_sessao->>'id')::uuid;
  v_vehicle   := (p_sessao->>'vehicle_id')::uuid;
  v_encerrada := NULLIF(p_sessao->>'encerrada_em', '')::timestamptz;

  SELECT * INTO v_sessao FROM public.frota_rastreamento_sessoes WHERE id = v_sessao_id FOR UPDATE;

  IF NOT FOUND THEN
    -- Vínculo conferido na abertura da jornada. Depois disso a jornada vale
    -- mesmo que o veículo troque de responsável enquanto o celular está sem
    -- sinal: os pontos são da jornada, não do cadastro atual.
    IF NOT EXISTS (SELECT 1 FROM public.vehicles v WHERE v.id = v_vehicle AND v.responsavel_id = v_emp) THEN
      RAISE EXCEPTION 'Este veículo não está vinculado a você.' USING ERRCODE = '42501';
    END IF;

    INSERT INTO public.frota_rastreamento_sessoes (
      id, vehicle_id, employee_id, user_id, origem, iniciada_em, encerrada_em, dispositivo
    ) VALUES (
      v_sessao_id, v_vehicle, v_emp, v_uid, 'app',
      LEAST(COALESCE(NULLIF(p_sessao->>'iniciada_em', '')::timestamptz, now()), now()),
      v_encerrada,
      CASE WHEN jsonb_typeof(p_sessao->'dispositivo') = 'object' THEN p_sessao->'dispositivo' END
    )
    RETURNING * INTO v_sessao;
  ELSE
    IF v_sessao.employee_id <> v_emp THEN
      RAISE EXCEPTION 'Jornada de outro motorista.' USING ERRCODE = '42501';
    END IF;
    IF v_encerrada IS NOT NULL AND v_sessao.encerrada_em IS NULL THEN
      UPDATE public.frota_rastreamento_sessoes
      SET encerrada_em = GREATEST(v_encerrada, iniciada_em)
      WHERE id = v_sessao_id
      RETURNING * INTO v_sessao;
    END IF;
  END IF;

  FOR v_item IN
    SELECT value FROM jsonb_array_elements(p_pontos)
    ORDER BY public.frota_try_timestamptz(value->>'t') NULLS LAST
  LOOP
    v_ponto_uid := NULLIF(trim(v_item->>'uid'), '');
    v_motivo := NULL;
    v_t := NULL; v_lat := NULL; v_lon := NULL; v_prec := NULL;

    BEGIN
      v_t    := (v_item->>'t')::timestamptz;
      v_lat  := (v_item->>'lat')::double precision;
      v_lon  := (v_item->>'lon')::double precision;
      v_prec := NULLIF(v_item->>'precisao', '')::numeric;
    EXCEPTION WHEN others THEN
      v_motivo := 'formato_invalido';
    END;

    IF v_ponto_uid IS NULL OR length(v_ponto_uid) > 64 THEN
      v_motivo := 'uid_invalido';
    ELSIF v_motivo IS NOT NULL THEN
      NULL;
    ELSIF v_t IS NULL OR v_lat IS NULL OR v_lon IS NULL
       OR v_lat NOT BETWEEN -90 AND 90 OR v_lon NOT BETWEEN -180 AND 180
       OR (v_lat = 0 AND v_lon = 0) THEN
      v_motivo := 'coordenada_invalida';
    ELSIF v_prec IS NOT NULL AND v_prec > k_precisao_max_m THEN
      v_motivo := 'precisao_ruim';
    ELSIF v_t > now() + k_folga THEN
      v_motivo := 'horario_no_futuro';
    ELSIF v_t < now() - k_idade_max THEN
      v_motivo := 'antigo_demais';
    ELSIF v_t < v_sessao.iniciada_em - k_folga
       OR (v_sessao.encerrada_em IS NOT NULL AND v_t > v_sessao.encerrada_em + k_folga) THEN
      v_motivo := 'fora_da_jornada';
    END IF;

    IF v_motivo IS NOT NULL THEN
      v_desc := v_desc || jsonb_build_object('uid', v_ponto_uid, 'motivo', v_motivo);
      CONTINUE;
    END IF;

    v_id := NULL;
    INSERT INTO public.frota_posicoes (
      ponto_uid, origem, vehicle_id, employee_id, sessao_id,
      latitude, longitude, velocidade_kmh, rumo, precisao_m, altitude_m, device_time
    ) VALUES (
      v_ponto_uid, 'app', v_sessao.vehicle_id, v_emp, v_sessao.id,
      v_lat, v_lon,
      CASE WHEN (v_item->>'kmh') ~ '^[0-9.]+$' THEN LEAST((v_item->>'kmh')::numeric, 400) END,
      CASE WHEN (v_item->>'rumo') ~ '^[0-9.]+$' AND (v_item->>'rumo')::numeric <= 360 THEN (v_item->>'rumo')::numeric END,
      v_prec,
      CASE WHEN (v_item->>'alt') ~ '^-?[0-9.]+$' THEN (v_item->>'alt')::numeric END,
      v_t
    )
    ON CONFLICT (ponto_uid) DO NOTHING
    RETURNING id INTO v_id;

    IF v_id IS NULL THEN
      v_dup := v_dup || v_ponto_uid;
    ELSE
      v_aceitos := v_aceitos || v_ponto_uid;
      IF now() - v_t > interval '2 minutes' THEN v_atrasados := v_atrasados + 1; END IF;
      v_min_t := LEAST(COALESCE(v_min_t, v_t), v_t);
      v_max_t := GREATEST(COALESCE(v_max_t, v_t), v_t);
    END IF;
  END LOOP;

  UPDATE public.frota_rastreamento_sessoes
  SET pontos_recebidos        = pontos_recebidos + COALESCE(array_length(v_aceitos, 1), 0),
      pontos_atrasados        = pontos_atrasados + v_atrasados,
      primeiro_ponto_em       = LEAST(COALESCE(primeiro_ponto_em, v_min_t), v_min_t),
      ultimo_ponto_em         = GREATEST(COALESCE(ultimo_ponto_em, v_max_t), v_max_t),
      ultima_sincronizacao_em = now()
  WHERE id = v_sessao.id;

  IF COALESCE(array_length(v_aceitos, 1), 0) > 0 THEN
    v_proc := public.frota_processar_posicoes(v_sessao.vehicle_id);
  END IF;

  RETURN jsonb_build_object(
    'ok', true,
    'sessao_id', v_sessao.id,
    'aceitos', to_jsonb(v_aceitos),
    'duplicados', to_jsonb(v_dup),
    'descartados', v_desc,
    'processamento', v_proc,
    'servidor_em', now()
  );
END $$;

-- ─── 8. ENTRADA DO GATEWAY (rastreador físico) ──────────────────────────────
-- Chamada pelo serviço services/tracker-gateway com service role.
-- p_pontos = [{t, lat, lon, kmh?, rumo?, alt?, sat?, hdop?, valida?, ignicao?, odometro_m?, atributos?}]

CREATE OR REPLACE FUNCTION public.frota_gateway_registrar_posicoes(
  p_imei      text,
  p_protocolo text,
  p_pontos    jsonb,
  p_ip        text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_disp     public.frota_rastreadores%ROWTYPE;
  v_item     jsonb;
  v_t        timestamptz;
  v_id       bigint;
  v_novos    integer := 0;
  v_dup      integer := 0;
  v_desc     integer := 0;
  v_max_t    timestamptz;
  v_proc     jsonb;
BEGIN
  IF p_protocolo NOT IN ('gt06', 'teltonika') THEN
    RAISE EXCEPTION 'Protocolo desconhecido: %', p_protocolo USING ERRCODE = '22023';
  END IF;
  IF p_pontos IS NULL OR jsonb_typeof(p_pontos) <> 'array' THEN
    p_pontos := '[]'::jsonb;
  END IF;

  INSERT INTO public.frota_rastreadores (imei, protocolo, ultimo_contato_em, ultimo_ip)
  VALUES (p_imei, p_protocolo, now(), p_ip)
  ON CONFLICT (imei) DO UPDATE
    SET ultimo_contato_em = now(), ultimo_ip = COALESCE(EXCLUDED.ultimo_ip, frota_rastreadores.ultimo_ip)
  RETURNING * INTO v_disp;

  IF v_disp.vehicle_id IS NULL OR NOT v_disp.ativo THEN
    -- Sem veículo: o gateway confirma o recebimento ao aparelho (senão ele
    -- reenvia para sempre), mas a posição não tem a quem pertencer.
    RETURN jsonb_build_object('ok', true, 'vinculado', false, 'rastreador_id', v_disp.id,
      'recebidos', jsonb_array_length(p_pontos));
  END IF;

  FOR v_item IN SELECT value FROM jsonb_array_elements(p_pontos) LOOP
    BEGIN
      v_t := (v_item->>'t')::timestamptz;
    EXCEPTION WHEN others THEN v_t := NULL;
    END;

    IF v_t IS NULL OR v_t > now() + interval '10 minutes'
       OR COALESCE((v_item->>'valida')::boolean, true) IS FALSE
       OR (v_item->>'lat') IS NULL OR (v_item->>'lon') IS NULL
       OR ((v_item->>'lat')::double precision = 0 AND (v_item->>'lon')::double precision = 0) THEN
      v_desc := v_desc + 1;
      CONTINUE;
    END IF;

    v_id := NULL;
    INSERT INTO public.frota_posicoes (
      ponto_uid, origem, vehicle_id, rastreador_id,
      latitude, longitude, velocidade_kmh, rumo, altitude_m, satelites, hdop,
      ignicao, odometro_m, device_time, atributos
    ) VALUES (
      p_protocolo || ':' || p_imei || ':' || (extract(epoch FROM v_t) * 1000)::bigint,
      p_protocolo, v_disp.vehicle_id, v_disp.id,
      (v_item->>'lat')::double precision, (v_item->>'lon')::double precision,
      LEAST(NULLIF(v_item->>'kmh', '')::numeric, 400),
      NULLIF(v_item->>'rumo', '')::numeric,
      NULLIF(v_item->>'alt', '')::numeric,
      NULLIF(v_item->>'sat', '')::integer,
      NULLIF(v_item->>'hdop', '')::numeric,
      NULLIF(v_item->>'ignicao', '')::boolean,
      NULLIF(v_item->>'odometro_m', '')::bigint,
      v_t,
      CASE WHEN jsonb_typeof(v_item->'atributos') = 'object' THEN v_item->'atributos' END
    )
    ON CONFLICT (ponto_uid) DO NOTHING
    RETURNING id INTO v_id;

    IF v_id IS NULL THEN v_dup := v_dup + 1;
    ELSE
      v_novos := v_novos + 1;
      v_max_t := GREATEST(COALESCE(v_max_t, v_t), v_t);
    END IF;
  END LOOP;

  IF v_novos > 0 THEN
    UPDATE public.frota_rastreadores
    SET ultima_posicao_em = GREATEST(COALESCE(ultima_posicao_em, v_max_t), v_max_t)
    WHERE id = v_disp.id;
    v_proc := public.frota_processar_posicoes(v_disp.vehicle_id);
  END IF;

  RETURN jsonb_build_object('ok', true, 'vinculado', true, 'rastreador_id', v_disp.id,
    'vehicle_id', v_disp.vehicle_id, 'novos', v_novos, 'duplicados', v_dup,
    'descartados', v_desc, 'processamento', v_proc);
END $$;

-- ─── 9. CÓPIA DO TRACCAR (transição) ────────────────────────────────────────
-- Mesmo formato de amostra de sms_registrar_amostras_rastreador. Só registra.

CREATE OR REPLACE FUNCTION public.frota_legado_registrar_posicoes(
  p_device_id integer,
  p_amostras  jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_vehicle uuid;
  v_n       integer := 0;
BEGIN
  SELECT id INTO v_vehicle FROM public.vehicles WHERE traccar_device_id = p_device_id;
  IF v_vehicle IS NULL OR p_amostras IS NULL OR jsonb_typeof(p_amostras) <> 'array' THEN
    RETURN jsonb_build_object('ok', false, 'motivo', 'veiculo_nao_vinculado');
  END IF;

  WITH ins AS (
    INSERT INTO public.frota_posicoes (
      ponto_uid, origem, vehicle_id, latitude, longitude, velocidade_kmh,
      satelites, hdop, device_time, processado_em, processamento
    )
    SELECT
      'traccar:' || p_device_id || ':' || (extract(epoch FROM (a->>'t')::timestamptz) * 1000)::bigint,
      'traccar_legado', v_vehicle,
      (a->>'lat')::double precision, (a->>'lng')::double precision,
      LEAST(NULLIF(a->>'kmh', '')::numeric, 400),
      NULLIF(a->>'sat', '')::integer, NULLIF(a->>'hdop', '')::numeric,
      (a->>'t')::timestamptz, now(), 'legado'
    FROM jsonb_array_elements(p_amostras) a
    WHERE a->>'t' IS NOT NULL AND a->>'lat' IS NOT NULL AND a->>'lng' IS NOT NULL
    ON CONFLICT (ponto_uid) DO NOTHING
    RETURNING 1
  )
  SELECT count(*) INTO v_n FROM ins;

  RETURN jsonb_build_object('ok', true, 'vehicle_id', v_vehicle, 'novos', v_n);
END $$;

-- ─── 10. RETENÇÃO ───────────────────────────────────────────────────────────

CREATE OR REPLACE FUNCTION public.frota_limpar_posicoes(p_dias integer DEFAULT 180)
RETURNS bigint
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE v_n bigint;
BEGIN
  DELETE FROM public.frota_posicoes
  WHERE device_time < now() - make_interval(days => GREATEST(p_dias, 30))
    AND processado_em IS NOT NULL;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  RETURN v_n;
END $$;

-- ─── 11. PERMISSÕES ─────────────────────────────────────────────────────────
-- Leitura acompanha a visibilidade do veículo; o motorista vê as próprias.
-- Escrita de posições só pelas RPCs.

ALTER TABLE public.frota_rastreadores         ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.frota_rastreamento_sessoes ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.frota_posicoes             ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.frota_rastreamento_estado  ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS frota_posicoes_select ON public.frota_posicoes;
CREATE POLICY frota_posicoes_select ON public.frota_posicoes FOR SELECT TO authenticated
  USING (public.can_access_vehicle_record(vehicle_id)
         OR employee_id IN (SELECT e.id FROM public.employees e WHERE e.user_id = auth.uid()));

DROP POLICY IF EXISTS frota_sessoes_select ON public.frota_rastreamento_sessoes;
CREATE POLICY frota_sessoes_select ON public.frota_rastreamento_sessoes FOR SELECT TO authenticated
  USING (public.can_access_vehicle_record(vehicle_id)
         OR employee_id IN (SELECT e.id FROM public.employees e WHERE e.user_id = auth.uid()));

DROP POLICY IF EXISTS frota_estado_select ON public.frota_rastreamento_estado;
CREATE POLICY frota_estado_select ON public.frota_rastreamento_estado FOR SELECT TO authenticated
  USING (public.can_access_vehicle_record(vehicle_id));

DROP POLICY IF EXISTS frota_rastreadores_select ON public.frota_rastreadores;
CREATE POLICY frota_rastreadores_select ON public.frota_rastreadores FOR SELECT TO authenticated
  USING (public.access_is_admin() OR public.has_permission('frota.editar')
         OR (vehicle_id IS NOT NULL AND public.can_access_vehicle_record(vehicle_id)));

DROP POLICY IF EXISTS frota_rastreadores_write ON public.frota_rastreadores;
CREATE POLICY frota_rastreadores_write ON public.frota_rastreadores FOR ALL TO authenticated
  USING (public.access_is_admin() OR public.has_permission('frota.editar'))
  WITH CHECK (public.access_is_admin() OR public.has_permission('frota.editar'));

REVOKE ALL ON public.frota_posicoes, public.frota_rastreamento_sessoes,
              public.frota_rastreamento_estado, public.frota_rastreadores FROM anon;
GRANT SELECT ON public.frota_posicoes             TO authenticated;
GRANT SELECT ON public.frota_rastreamento_sessoes TO authenticated;
GRANT SELECT ON public.frota_rastreamento_estado  TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.frota_rastreadores TO authenticated;

-- App: só a RPC de lote.
REVOKE ALL ON FUNCTION public.frota_app_enviar_posicoes(jsonb, jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.frota_app_enviar_posicoes(jsonb, jsonb) TO authenticated;

-- Internas / service role (gateway, edge functions, agendamento).
REVOKE ALL ON FUNCTION public.frota_processar_posicoes(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.frota_gateway_registrar_posicoes(text, text, jsonb, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.frota_legado_registrar_posicoes(integer, jsonb) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.frota_limpar_posicoes(integer) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.sms_registrar_amostra_veiculo(uuid, double precision, double precision, numeric, timestamptz, integer, numeric, boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.frota_processar_posicoes(uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.frota_gateway_registrar_posicoes(text, text, jsonb, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.frota_legado_registrar_posicoes(integer, jsonb) TO service_role;
GRANT EXECUTE ON FUNCTION public.frota_limpar_posicoes(integer) TO service_role;
GRANT EXECUTE ON FUNCTION public.sms_registrar_amostra_veiculo(uuid, double precision, double precision, numeric, timestamptz, integer, numeric, boolean) TO service_role;

-- ─── 12. GATILHOS E AUDITORIA ───────────────────────────────────────────────

DROP TRIGGER IF EXISTS trg_frota_rastreadores_updated_at ON public.frota_rastreadores;
CREATE TRIGGER trg_frota_rastreadores_updated_at
  BEFORE UPDATE ON public.frota_rastreadores
  FOR EACH ROW EXECUTE FUNCTION public.fn_set_updated_at();

DO $$ BEGIN
  IF to_regprocedure('public.auditoria_capturar_alteracao()') IS NOT NULL THEN
    EXECUTE 'DROP TRIGGER IF EXISTS trg_auditoria_sistema ON public.frota_rastreadores';
    EXECUTE 'CREATE TRIGGER trg_auditoria_sistema AFTER INSERT OR UPDATE OR DELETE ON public.frota_rastreadores FOR EACH ROW EXECUTE FUNCTION public.auditoria_capturar_alteracao()';
  END IF;
END $$;

-- ─── 13. DOCUMENTAÇÃO ───────────────────────────────────────────────────────

COMMENT ON TABLE  public.frota_posicoes IS 'Fonte única de posições: app do motorista, rastreadores físicos pelo gateway próprio e cópia do Traccar na transição.';
COMMENT ON COLUMN public.frota_posicoes.ponto_uid IS 'Chave de deduplicação: UUID gerado no celular, ou protocolo:imei:epoch_ms no gateway.';
COMMENT ON COLUMN public.frota_posicoes.atrasado IS 'Chegou mais de 2 min depois de medido — em geral coletado sem sinal e enviado ao voltar a rede.';
COMMENT ON COLUMN public.frota_posicoes.processamento IS 'Decisão do motor de zonas para o ponto; fora_de_ordem = chegou mais antigo que o último já processado e não entrou em km/velocidade.';
COMMENT ON TABLE  public.frota_rastreamento_sessoes IS 'Jornada de rastreamento do app: começa e termina no celular, com id gerado no aparelho.';
COMMENT ON TABLE  public.frota_rastreadores IS 'Rastreadores físicos (IMEI) ligados ao gateway próprio. IMEI desconhecido é cadastrado sem veículo no primeiro contato.';
COMMENT ON FUNCTION public.frota_app_enviar_posicoes(jsonb, jsonb) IS 'Lote de até 500 posições do App Motorista. Idempotente por uid; devolve aceitos, duplicados e descartados.';
COMMENT ON FUNCTION public.frota_processar_posicoes(uuid) IS 'Passa as posições pendentes do veículo pelo motor de zonas e soma km/horímetro, em ordem de device_time.';

-- ┌──────────────────────────────────────────────────────────────────────────
-- │ 20261210000002_rastreamento_atribuicao_veiculo
-- └──────────────────────────────────────────────────────────────────────────

-- ============================================================================
-- Rastreamento próprio — vínculo celular ↔ veículo (carona, estacionado, beacon)
--
-- Problema: o motorista estaciona, pega carona com o celular no bolso e o app
-- continuaria gravando o trajeto como se fosse do veículo.
--
-- Solução: cada posição do app tem uma ATRIBUIÇÃO:
--   · confirmada      — o celular está no veículo (dirigindo confirmado, beacon
--                       do veículo no alcance, ou rastreador físico);
--   · nao_confirmada  — o celular voltou a se mover depois de estacionado e o
--                       motorista ainda não respondeu "Você está dirigindo?";
--   · pessoal         — carona / a pé / outro veículo: é do motorista, não do
--                       veículo.
-- Só 'confirmada' entra em KM, zonas de velocidade e infrações.
--
-- O processamento continua em ordem de device_time por veículo. Um ponto
-- 'nao_confirmada' SEGURA a fila daquele veículo até ser resolvido (resposta do
-- motorista, beacon ou gestor) — assim a confirmação retroativa entra na ordem
-- certa no KM e nas zonas. Se ninguém resolver em `rastreamento_prazo_confirmacao_h`
-- (padrão 24 h após a chegada), o trecho expira fora do veículo e a fila anda.
--
-- Rodar inteiro, depois de 20261210000001. Idempotente.
-- ============================================================================

-- ─── 1. PARÂMETROS (Configurações → Rastreadores) ───────────────────────────

ALTER TABLE public.fleet_config
  ADD COLUMN IF NOT EXISTS rastreamento_exigir_qr          boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS rastreamento_parada_min         integer NOT NULL DEFAULT 5,
  ADD COLUMN IF NOT EXISTS rastreamento_resposta_min       integer NOT NULL DEFAULT 10,
  ADD COLUMN IF NOT EXISTS rastreamento_raio_carona_m      integer NOT NULL DEFAULT 300,
  ADD COLUMN IF NOT EXISTS rastreamento_encerrar_parado_h  numeric(4,1) NOT NULL DEFAULT 4,
  ADD COLUMN IF NOT EXISTS rastreamento_fim_turno          time,
  ADD COLUMN IF NOT EXISTS rastreamento_prazo_confirmacao_h integer NOT NULL DEFAULT 24,
  -- KM do painel ao iniciar/encerrar: 'nao', 'opcional' ou 'obrigatorio'.
  ADD COLUMN IF NOT EXISTS rastreamento_km_painel         text NOT NULL DEFAULT 'obrigatorio',
  -- Conferência de hodômetro: alerta se o hodômetro andou mais que as jornadas
  -- além de max(tolerância km, tolerância % do trecho).
  ADD COLUMN IF NOT EXISTS rastreamento_km_tolerancia_km  numeric(6,1) NOT NULL DEFAULT 5,
  ADD COLUMN IF NOT EXISTS rastreamento_km_tolerancia_pct numeric(5,1) NOT NULL DEFAULT 10,
  -- Só confere trechos depois desta data (evita alertas do passado sem rastreamento).
  ADD COLUMN IF NOT EXISTS rastreamento_conferir_km_desde timestamptz DEFAULT now();

DO $$ BEGIN
  ALTER TABLE public.fleet_config ADD CONSTRAINT fleet_config_rastreamento_faixas CHECK (
    rastreamento_parada_min BETWEEN 1 AND 60
    AND rastreamento_resposta_min BETWEEN 1 AND 120
    AND rastreamento_raio_carona_m BETWEEN 100 AND 5000
    AND rastreamento_encerrar_parado_h BETWEEN 0.5 AND 24
    AND rastreamento_prazo_confirmacao_h BETWEEN 1 AND 168);
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  ALTER TABLE public.fleet_config ADD CONSTRAINT fleet_config_rastreamento_km CHECK (
    rastreamento_km_painel IN ('nao', 'opcional', 'obrigatorio')
    AND rastreamento_km_tolerancia_km BETWEEN 0 AND 1000
    AND rastreamento_km_tolerancia_pct BETWEEN 0 AND 100);
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

COMMENT ON COLUMN public.fleet_config.rastreamento_exigir_qr IS 'true: a jornada do app só começa lendo o QR do veículo. false: o veículo atribuído ao motorista serve de atalho.';
COMMENT ON COLUMN public.fleet_config.rastreamento_parada_min IS 'Minutos sem sair de 50 m para o app considerar o veículo estacionado.';
COMMENT ON COLUMN public.fleet_config.rastreamento_resposta_min IS 'Minutos para o motorista responder "Você está dirigindo?" antes de virar alerta ao gestor.';
COMMENT ON COLUMN public.fleet_config.rastreamento_raio_carona_m IS 'Sem resposta e mais longe que isto do ponto de estacionamento = carona presumida.';
COMMENT ON COLUMN public.fleet_config.rastreamento_encerrar_parado_h IS 'Horas estacionado para a jornada encerrar sozinha.';
COMMENT ON COLUMN public.fleet_config.rastreamento_fim_turno IS 'Hora (local) em que toda jornada aberta encerra sozinha. Vazio = sem horário.';
COMMENT ON COLUMN public.fleet_config.rastreamento_prazo_confirmacao_h IS 'Horas para resolver trecho não confirmado; depois ele expira fora do veículo.';

-- ─── 2. ATRIBUIÇÃO DAS POSIÇÕES ─────────────────────────────────────────────

ALTER TABLE public.frota_posicoes
  ADD COLUMN IF NOT EXISTS atribuicao text NOT NULL DEFAULT 'confirmada';

DO $$ BEGIN
  ALTER TABLE public.frota_posicoes ADD CONSTRAINT frota_posicoes_atribuicao_check
    CHECK (atribuicao IN ('confirmada', 'nao_confirmada', 'pessoal'));
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

CREATE INDEX IF NOT EXISTS idx_frota_posicoes_nao_confirmadas
  ON public.frota_posicoes(sessao_id, device_time)
  WHERE atribuicao = 'nao_confirmada' AND processado_em IS NULL;

COMMENT ON COLUMN public.frota_posicoes.atribuicao IS 'confirmada = do veículo (entra em KM/velocidade); nao_confirmada = aguardando resposta, segura a fila do veículo; pessoal = carona/a pé, só do motorista.';

ALTER TABLE public.frota_rastreamento_sessoes
  ADD COLUMN IF NOT EXISTS checkin_metodo      text NOT NULL DEFAULT 'atribuido',
  ADD COLUMN IF NOT EXISTS encerramento_motivo text,
  -- KM do painel informado pelo motorista (conferência de hodômetro, migration 0004).
  ADD COLUMN IF NOT EXISTS km_inicio           numeric(10,1),
  ADD COLUMN IF NOT EXISTS km_fim              numeric(10,1),
  ADD COLUMN IF NOT EXISTS km_inicio_foto      text,
  ADD COLUMN IF NOT EXISTS km_fim_foto         text;

DO $$ BEGIN
  ALTER TABLE public.frota_rastreamento_sessoes ADD CONSTRAINT frota_sessoes_checkin_check
    CHECK (checkin_metodo IN ('atribuido', 'qr', 'beacon'));
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

-- ─── 3. BEACON BLUETOOTH POR VEÍCULO ────────────────────────────────────────
-- Com beacon cadastrado e ativo, o app confirma pontos só com o beacon no
-- alcance e trata ausência como estacionado/carona, sem perguntar.

CREATE TABLE IF NOT EXISTS public.frota_veiculo_beacons (
  vehicle_id   uuid PRIMARY KEY REFERENCES public.vehicles(id) ON DELETE CASCADE,
  tipo         text NOT NULL CHECK (tipo IN ('ibeacon', 'eddystone', 'mac')),
  uuid         text CHECK (uuid IS NULL OR uuid ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'),
  major        integer CHECK (major IS NULL OR major BETWEEN 0 AND 65535),
  minor        integer CHECK (minor IS NULL OR minor BETWEEN 0 AND 65535),
  namespace_id text CHECK (namespace_id IS NULL OR namespace_id ~* '^[0-9a-f]{20}$'),
  instance_id  text CHECK (instance_id IS NULL OR instance_id ~* '^[0-9a-f]{12}$'),
  mac          text CHECK (mac IS NULL OR mac ~* '^([0-9a-f]{2}:){5}[0-9a-f]{2}$'),
  descricao    text,
  ativo        boolean NOT NULL DEFAULT true,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT frota_beacon_identificacao CHECK (
    (tipo = 'ibeacon'   AND uuid IS NOT NULL)
    OR (tipo = 'eddystone' AND namespace_id IS NOT NULL AND instance_id IS NOT NULL)
    OR (tipo = 'mac'       AND mac IS NOT NULL))
);

-- ─── 4. EVENTOS DA JORNADA ──────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS public.frota_rastreamento_eventos (
  id           bigserial PRIMARY KEY,
  evento_uid   text NOT NULL UNIQUE,
  sessao_id    uuid NOT NULL REFERENCES public.frota_rastreamento_sessoes(id) ON DELETE CASCADE,
  vehicle_id   uuid NOT NULL REFERENCES public.vehicles(id) ON DELETE CASCADE,
  employee_id  uuid REFERENCES public.employees(id) ON DELETE SET NULL,
  tipo         text NOT NULL CHECK (tipo IN (
                 'estacionado', 'movimento', 'confirmado', 'confirmado_beacon', 'negado',
                 'carona_presumida', 'sem_resposta', 'beacon_perdido', 'beacon_sem_sinal',
                 'encerramento_automatico', 'retomada_manual')),
  ocorrido_em  timestamptz NOT NULL,
  latitude     double precision,
  longitude    double precision,
  de           timestamptz,
  ate          timestamptz,
  detalhes     jsonb,
  recebido_em  timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_frota_eventos_veiculo ON public.frota_rastreamento_eventos(vehicle_id, ocorrido_em DESC);
CREATE INDEX IF NOT EXISTS idx_frota_eventos_sessao  ON public.frota_rastreamento_eventos(sessao_id, ocorrido_em);

-- ─── 5. ALERTAS AO GESTOR ───────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS public.frota_rastreamento_alertas (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tipo          text NOT NULL CHECK (tipo IN ('sem_resposta', 'carona_presumida', 'beacon_sem_sinal',
                                              'jornada_substituida', 'em_uso_sem_jornada', 'km_sem_jornada')),
  vehicle_id    uuid NOT NULL REFERENCES public.vehicles(id) ON DELETE CASCADE,
  employee_id   uuid REFERENCES public.employees(id) ON DELETE SET NULL,
  sessao_id     uuid REFERENCES public.frota_rastreamento_sessoes(id) ON DELETE CASCADE,
  evento_id     bigint REFERENCES public.frota_rastreamento_eventos(id) ON DELETE SET NULL,
  mensagem      text NOT NULL,
  de            timestamptz,
  ate           timestamptz,
  criado_em     timestamptz NOT NULL DEFAULT now(),
  resolvido_em  timestamptz,
  resolvido_por uuid REFERENCES auth.users(id),
  resolucao     text CHECK (resolucao IS NULL OR resolucao IN ('confirmada', 'pessoal', 'ciente', 'motorista_respondeu'))
);

CREATE INDEX IF NOT EXISTS idx_frota_alertas_abertos ON public.frota_rastreamento_alertas(vehicle_id, criado_em DESC)
  WHERE resolvido_em IS NULL;

-- ─── 6. PROCESSAMENTO: SÓ O CONFIRMADO ENTRA ────────────────────────────────

CREATE OR REPLACE FUNCTION public.frota_processar_posicoes(p_vehicle_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  k_precisao_zona_m  constant numeric := 30;
  k_precisao_km_m    constant numeric := 50;
  k_vel_max_kmh      constant numeric := 200;
  k_parado_kmh       constant numeric := 3;
  k_deriva_m         constant numeric := 20;
  k_gap_motor_seg    constant numeric := 600;
  k_salto_km         constant numeric := 5000;

  v_prazo    interval;
  v_estado   public.frota_rastreamento_estado%ROWTYPE;
  r          record;
  v_d        double precision;
  v_dt       double precision;
  v_vel      numeric;
  v_valida   boolean;
  v_res      jsonb;
  v_decisao  text;
  v_n        integer := 0;
  v_fora     integer := 0;
  v_pessoal  integer := 0;
  v_expirados integer := 0;
  v_retido   boolean := false;
  v_km       numeric;
  v_horas    numeric;
  v_km_aplicado numeric := 0;
  v_h_aplicada  numeric := 0;
BEGIN
  SELECT make_interval(hours => COALESCE(
           (SELECT rastreamento_prazo_confirmacao_h FROM public.fleet_config WHERE id = 1), 24))
  INTO v_prazo;

  INSERT INTO public.frota_rastreamento_estado (vehicle_id) VALUES (p_vehicle_id)
  ON CONFLICT (vehicle_id) DO NOTHING;

  SELECT * INTO v_estado FROM public.frota_rastreamento_estado
  WHERE vehicle_id = p_vehicle_id FOR UPDATE;

  FOR r IN
    SELECT * FROM public.frota_posicoes
    WHERE vehicle_id = p_vehicle_id AND processado_em IS NULL
    ORDER BY device_time, id
    FOR UPDATE
  LOOP
    IF r.origem = 'traccar_legado' THEN
      UPDATE public.frota_posicoes SET processado_em = now(), processamento = 'legado' WHERE id = r.id;
      CONTINUE;
    END IF;

    -- Carona / a pé: do motorista, não do veículo. Não mexe na posição de
    -- referência — o veículo continua onde foi estacionado.
    IF r.atribuicao = 'pessoal' THEN
      UPDATE public.frota_posicoes SET processado_em = now(), processamento = 'pessoal' WHERE id = r.id;
      v_pessoal := v_pessoal + 1;
      CONTINUE;
    END IF;

    -- Aguardando resposta: segura a fila do veículo (a confirmação retroativa
    -- precisa entrar na ordem). Depois do prazo, expira fora do veículo.
    IF r.atribuicao = 'nao_confirmada' THEN
      IF r.recebido_em < now() - v_prazo THEN
        UPDATE public.frota_posicoes SET processado_em = now(), processamento = 'nao_confirmada_expirada' WHERE id = r.id;
        v_expirados := v_expirados + 1;
        CONTINUE;
      END IF;
      v_retido := true;
      EXIT;
    END IF;

    IF v_estado.ultimo_device_time IS NOT NULL AND r.device_time <= v_estado.ultimo_device_time THEN
      UPDATE public.frota_posicoes SET processado_em = now(), processamento = 'fora_de_ordem' WHERE id = r.id;
      v_fora := v_fora + 1;
      CONTINUE;
    END IF;

    v_d  := NULL;
    v_dt := NULL;
    IF v_estado.ultima_latitude IS NOT NULL THEN
      v_d  := public.sms_distancia_metros(v_estado.ultima_latitude, v_estado.ultima_longitude, r.latitude, r.longitude);
      v_dt := EXTRACT(EPOCH FROM (r.device_time - v_estado.ultimo_device_time));
    END IF;

    v_vel := r.velocidade_kmh;
    IF v_vel IS NULL AND v_dt IS NOT NULL AND v_dt > 0 AND v_dt <= 120 THEN
      v_vel := round((v_d / v_dt * 3.6)::numeric, 1);
    END IF;

    v_valida := (r.precisao_m IS NULL OR r.precisao_m <= k_precisao_zona_m) AND v_vel IS NOT NULL;

    v_res := public.sms_registrar_amostra_veiculo(
      p_vehicle_id, r.latitude, r.longitude, COALESCE(v_vel, 0), r.device_time,
      r.satelites, r.hdop, v_valida);
    v_decisao := v_res->>'decisao';

    IF r.precisao_m IS NULL OR r.precisao_m <= k_precisao_km_m THEN
      IF v_d IS NOT NULL AND v_dt > 0
         AND (v_d / v_dt * 3.6) <= k_vel_max_kmh
         AND NOT (COALESCE(v_vel, 0) < k_parado_kmh AND v_d < k_deriva_m) THEN
        v_estado.metros_pendentes := v_estado.metros_pendentes + v_d;
      END IF;

      IF r.ignicao IS TRUE AND v_estado.ultima_ignicao IS TRUE
         AND v_dt IS NOT NULL AND v_dt > 0 AND v_dt <= k_gap_motor_seg THEN
        v_estado.segundos_motor_pendentes := v_estado.segundos_motor_pendentes + v_dt;
      END IF;

      v_estado.ultima_latitude  := r.latitude;
      v_estado.ultima_longitude := r.longitude;
      v_estado.ultimo_device_time := r.device_time;
      v_estado.ultima_ignicao := r.ignicao;
    ELSE
      v_decisao := COALESCE(v_decisao, '') || '+sem_km';
      IF v_estado.ultima_latitude IS NULL THEN
        v_estado.ultimo_device_time := r.device_time;
      ELSE
        v_estado.ultimo_device_time := GREATEST(v_estado.ultimo_device_time, r.device_time);
      END IF;
    END IF;

    UPDATE public.frota_posicoes SET processado_em = now(), processamento = v_decisao WHERE id = r.id;
    v_n := v_n + 1;
  END LOOP;

  v_km := floor(v_estado.metros_pendentes / 1000);
  IF v_km > 0 THEN
    IF v_km <= k_salto_km THEN
      UPDATE public.vehicles
      SET quilometragem_atual = COALESCE(quilometragem_atual, 0) + v_km, updated_at = now()
      WHERE id = p_vehicle_id;
      v_km_aplicado := v_km;
    END IF;
    v_estado.metros_pendentes := v_estado.metros_pendentes - v_km * 1000;
  END IF;

  v_horas := floor(v_estado.segundos_motor_pendentes / 360) / 10;
  IF v_horas > 0 THEN
    UPDATE public.vehicles
    SET horimetro_atual = round(COALESCE(horimetro_atual, 0) + v_horas, 1), updated_at = now()
    WHERE id = p_vehicle_id;
    v_h_aplicada := v_horas;
    v_estado.segundos_motor_pendentes := v_estado.segundos_motor_pendentes - v_horas * 3600;
  END IF;

  UPDATE public.frota_rastreamento_estado
  SET ultimo_device_time       = v_estado.ultimo_device_time,
      ultima_latitude          = v_estado.ultima_latitude,
      ultima_longitude         = v_estado.ultima_longitude,
      ultima_ignicao           = v_estado.ultima_ignicao,
      metros_pendentes         = v_estado.metros_pendentes,
      segundos_motor_pendentes = v_estado.segundos_motor_pendentes,
      km_somados_total         = km_somados_total + v_km_aplicado,
      pontos_processados       = pontos_processados + v_n,
      pontos_fora_de_ordem     = pontos_fora_de_ordem + v_fora,
      atualizado_em            = now()
  WHERE vehicle_id = p_vehicle_id;

  RETURN jsonb_build_object(
    'processados', v_n, 'fora_de_ordem', v_fora, 'pessoais', v_pessoal,
    'expirados', v_expirados, 'retido_aguardando_confirmacao', v_retido,
    'km_somados', v_km_aplicado, 'horas_somadas', v_h_aplicada);
END $$;

-- Para agendar (pg_cron, a cada 15 min): faz expirar trechos não resolvidos e
-- libera a fila de veículos que ninguém mais enviou ponto.
CREATE OR REPLACE FUNCTION public.frota_processar_pendentes()
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE v record; v_n integer := 0;
BEGIN
  FOR v IN SELECT DISTINCT vehicle_id FROM public.frota_posicoes WHERE processado_em IS NULL LOOP
    PERFORM public.frota_processar_posicoes(v.vehicle_id);
    v_n := v_n + 1;
  END LOOP;
  RETURN v_n;
END $$;

-- ─── 7. RESOLVER UM TRECHO ──────────────────────────────────────────────────
-- Muda nao_confirmada → confirmada/pessoal num intervalo da jornada. Só mexe
-- em ponto ainda não processado (o que já entrou no KM não volta).

CREATE OR REPLACE FUNCTION public.frota_aplicar_atribuicao(
  p_sessao_id uuid, p_de timestamptz, p_ate timestamptz, p_atribuicao text
) RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE v_n integer;
BEGIN
  IF p_atribuicao NOT IN ('confirmada', 'pessoal') THEN
    RAISE EXCEPTION 'Atribuição inválida: %', p_atribuicao USING ERRCODE = '22023';
  END IF;
  UPDATE public.frota_posicoes
  SET atribuicao = p_atribuicao
  WHERE sessao_id = p_sessao_id
    AND atribuicao = 'nao_confirmada'
    AND processado_em IS NULL
    AND (p_de  IS NULL OR device_time >= p_de)
    AND (p_ate IS NULL OR device_time <= p_ate);
  GET DIAGNOSTICS v_n = ROW_COUNT;
  RETURN v_n;
END $$;

-- ─── 8. ENTRADA DO APP: PONTOS + EVENTOS ────────────────────────────────────
-- Assinatura nova (3º parâmetro): a antiga sai para o PostgREST não ficar com
-- duas funções candidatas.

DROP FUNCTION IF EXISTS public.frota_app_enviar_posicoes(jsonb, jsonb);

CREATE OR REPLACE FUNCTION public.frota_app_enviar_posicoes(
  p_sessao  jsonb,
  p_pontos  jsonb DEFAULT '[]'::jsonb,
  p_eventos jsonb DEFAULT '[]'::jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  k_lote_max        constant integer := 500;
  k_eventos_max     constant integer := 200;
  k_precisao_max_m  constant numeric := 100;
  k_idade_max       constant interval := interval '30 days';
  k_folga           constant interval := interval '10 minutes';

  v_uid        uuid := auth.uid();
  v_emp        uuid;
  v_sessao_id  uuid;
  v_vehicle    uuid;
  v_checkin    text;
  v_exigir_qr  boolean;
  v_sessao     public.frota_rastreamento_sessoes%ROWTYPE;
  v_encerrada  timestamptz;
  v_item       jsonb;
  v_ponto_uid  text;
  v_t          timestamptz;
  v_lat        double precision;
  v_lon        double precision;
  v_prec       numeric;
  v_atrib      text;
  v_id         bigint;
  v_motivo     text;
  v_aceitos    text[] := ARRAY[]::text[];
  v_dup        text[] := ARRAY[]::text[];
  v_desc       jsonb  := '[]'::jsonb;
  v_atrasados  integer := 0;
  v_min_t      timestamptz;
  v_max_t      timestamptz;
  v_ev_ok      text[] := ARRAY[]::text[];
  v_ev_desc    jsonb  := '[]'::jsonb;
  v_ev_tipo    text;
  v_ev_de      timestamptz;
  v_ev_ate     timestamptz;
  v_ev_id      bigint;
  v_mudou      integer := 0;
  v_placa      text;
  v_proc       jsonb;
  v_cnh        date;
  v_fim_motivo text;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Sessão expirada: entre novamente no app.' USING ERRCODE = '28000';
  END IF;

  SELECT e.id INTO v_emp FROM public.employees e
  WHERE e.user_id = v_uid AND e.acesso_app_motorista IS TRUE
  LIMIT 1;
  IF v_emp IS NULL THEN
    RAISE EXCEPTION 'Usuário sem acesso ao App Motorista.' USING ERRCODE = '42501';
  END IF;

  IF p_sessao IS NULL OR jsonb_typeof(p_sessao) <> 'object' THEN
    RAISE EXCEPTION 'Sessão de rastreamento inválida.' USING ERRCODE = '22023';
  END IF;
  IF p_pontos IS NULL THEN p_pontos := '[]'::jsonb; END IF;
  IF p_eventos IS NULL THEN p_eventos := '[]'::jsonb; END IF;
  IF jsonb_typeof(p_pontos) <> 'array' OR jsonb_typeof(p_eventos) <> 'array' THEN
    RAISE EXCEPTION 'p_pontos e p_eventos devem ser arrays.' USING ERRCODE = '22023';
  END IF;
  IF jsonb_array_length(p_pontos) > k_lote_max THEN
    RAISE EXCEPTION 'Lote acima de % pontos.', k_lote_max USING ERRCODE = '22023';
  END IF;
  IF jsonb_array_length(p_eventos) > k_eventos_max THEN
    RAISE EXCEPTION 'Lote acima de % eventos.', k_eventos_max USING ERRCODE = '22023';
  END IF;

  v_sessao_id := (p_sessao->>'id')::uuid;
  v_vehicle   := (p_sessao->>'vehicle_id')::uuid;
  v_encerrada := NULLIF(p_sessao->>'encerrada_em', '')::timestamptz;
  v_checkin   := COALESCE(NULLIF(p_sessao->>'checkin', ''), 'atribuido');

  SELECT * INTO v_sessao FROM public.frota_rastreamento_sessoes WHERE id = v_sessao_id FOR UPDATE;

  IF NOT FOUND THEN
    SELECT COALESCE(rastreamento_exigir_qr, false) INTO v_exigir_qr FROM public.fleet_config WHERE id = 1;

    -- CNH vencida não inicia jornada (sem data cadastrada, não bloqueia).
    -- (vencimento da CNH fica no cadastro de RH, employee_dados_rh; sem a tabela, não bloqueia)
    IF to_regclass('public.employee_dados_rh') IS NOT NULL THEN
      EXECUTE 'SELECT max(r.cnh_vencimento) FROM public.employee_dados_rh r WHERE r.employee_id = $1'
        INTO v_cnh USING v_emp;
    END IF;
    IF v_cnh IS NOT NULL AND v_cnh < current_date THEN
      RAISE EXCEPTION 'Sua CNH venceu em %. Procure o gestor da frota para atualizar.', to_char(v_cnh, 'DD/MM/YYYY')
        USING ERRCODE = '42501';
    END IF;

    IF v_checkin IN ('qr', 'beacon') THEN
      -- QR lido no veículo ou beacon do veículo ao alcance: vale para qualquer
      -- veículo da frota (carro de pool, empréstimo entre colaboradores).
      IF NOT EXISTS (SELECT 1 FROM public.vehicles v WHERE v.id = v_vehicle) THEN
        RAISE EXCEPTION 'Veículo do QR não encontrado.' USING ERRCODE = '42501';
      END IF;
    ELSIF v_checkin = 'atribuido' THEN
      IF COALESCE(v_exigir_qr, false) THEN
        RAISE EXCEPTION 'A empresa exige ler o QR do veículo para iniciar a jornada.' USING ERRCODE = '42501';
      END IF;
      IF NOT EXISTS (SELECT 1 FROM public.vehicles v WHERE v.id = v_vehicle AND v.responsavel_id = v_emp) THEN
        RAISE EXCEPTION 'Este veículo não está vinculado a você.' USING ERRCODE = '42501';
      END IF;
    ELSE
      RAISE EXCEPTION 'Forma de check-in inválida.' USING ERRCODE = '22023';
    END IF;

    INSERT INTO public.frota_rastreamento_sessoes (
      id, vehicle_id, employee_id, user_id, origem, iniciada_em, encerrada_em, dispositivo, checkin_metodo
    ) VALUES (
      v_sessao_id, v_vehicle, v_emp, v_uid, 'app',
      LEAST(COALESCE(NULLIF(p_sessao->>'iniciada_em', '')::timestamptz, now()), now()),
      v_encerrada,
      CASE WHEN jsonb_typeof(p_sessao->'dispositivo') = 'object' THEN p_sessao->'dispositivo' END,
      v_checkin
    )
    RETURNING * INTO v_sessao;
  ELSE
    IF v_sessao.employee_id <> v_emp THEN
      RAISE EXCEPTION 'Jornada de outro motorista.' USING ERRCODE = '42501';
    END IF;
    IF v_encerrada IS NOT NULL AND v_sessao.encerrada_em IS NULL THEN
      UPDATE public.frota_rastreamento_sessoes
      SET encerrada_em = GREATEST(v_encerrada, iniciada_em),
          encerramento_motivo = COALESCE(NULLIF(p_sessao->>'encerramento_motivo', ''), encerramento_motivo)
      WHERE id = v_sessao_id
      RETURNING * INTO v_sessao;
    END IF;
  END IF;

  -- ── KM do painel (primeiro valor recebido vale; foto chega depois, quando subir) ──
  IF COALESCE(p_sessao->>'km_inicio', p_sessao->>'km_fim', p_sessao->>'km_inicio_foto', p_sessao->>'km_fim_foto') IS NOT NULL THEN
    UPDATE public.frota_rastreamento_sessoes s
    SET km_inicio = COALESCE(s.km_inicio, CASE WHEN p_sessao->>'km_inicio' ~ '^[0-9]{1,7}(\.[0-9])?$' THEN (p_sessao->>'km_inicio')::numeric END),
        km_fim    = COALESCE(s.km_fim,    CASE WHEN p_sessao->>'km_fim'    ~ '^[0-9]{1,7}(\.[0-9])?$' THEN (p_sessao->>'km_fim')::numeric END),
        km_inicio_foto = COALESCE(s.km_inicio_foto, CASE WHEN p_sessao->>'km_inicio_foto' ~ '^[A-Za-z0-9/_.-]{1,200}$' THEN p_sessao->>'km_inicio_foto' END),
        km_fim_foto    = COALESCE(s.km_fim_foto,    CASE WHEN p_sessao->>'km_fim_foto'    ~ '^[A-Za-z0-9/_.-]{1,200}$' THEN p_sessao->>'km_fim_foto' END)
    WHERE s.id = v_sessao_id
    RETURNING * INTO v_sessao;
  END IF;

  -- ── Pontos ──
  FOR v_item IN
    SELECT value FROM jsonb_array_elements(p_pontos)
    ORDER BY public.frota_try_timestamptz(value->>'t') NULLS LAST
  LOOP
    v_ponto_uid := NULLIF(trim(v_item->>'uid'), '');
    v_motivo := NULL;
    v_t := NULL; v_lat := NULL; v_lon := NULL; v_prec := NULL;
    v_atrib := COALESCE(NULLIF(v_item->>'atribuicao', ''), 'confirmada');

    BEGIN
      v_t    := (v_item->>'t')::timestamptz;
      v_lat  := (v_item->>'lat')::double precision;
      v_lon  := (v_item->>'lon')::double precision;
      v_prec := NULLIF(v_item->>'precisao', '')::numeric;
    EXCEPTION WHEN others THEN
      v_motivo := 'formato_invalido';
    END;

    IF v_ponto_uid IS NULL OR length(v_ponto_uid) > 64 THEN
      v_motivo := 'uid_invalido';
    ELSIF v_motivo IS NOT NULL THEN
      NULL;
    ELSIF v_atrib NOT IN ('confirmada', 'nao_confirmada', 'pessoal') THEN
      v_motivo := 'atribuicao_invalida';
    ELSIF v_t IS NULL OR v_lat IS NULL OR v_lon IS NULL
       OR v_lat NOT BETWEEN -90 AND 90 OR v_lon NOT BETWEEN -180 AND 180
       OR (v_lat = 0 AND v_lon = 0) THEN
      v_motivo := 'coordenada_invalida';
    ELSIF v_prec IS NOT NULL AND v_prec > k_precisao_max_m THEN
      v_motivo := 'precisao_ruim';
    ELSIF v_t > now() + k_folga THEN
      v_motivo := 'horario_no_futuro';
    ELSIF v_t < now() - k_idade_max THEN
      v_motivo := 'antigo_demais';
    ELSIF v_t < v_sessao.iniciada_em - k_folga
       OR (v_sessao.encerrada_em IS NOT NULL AND v_t > v_sessao.encerrada_em + k_folga) THEN
      v_motivo := 'fora_da_jornada';
    END IF;

    IF v_motivo IS NOT NULL THEN
      v_desc := v_desc || jsonb_build_object('uid', v_ponto_uid, 'motivo', v_motivo);
      CONTINUE;
    END IF;

    v_id := NULL;
    INSERT INTO public.frota_posicoes (
      ponto_uid, origem, vehicle_id, employee_id, sessao_id,
      latitude, longitude, velocidade_kmh, rumo, precisao_m, altitude_m, device_time, atribuicao
    ) VALUES (
      v_ponto_uid, 'app', v_sessao.vehicle_id, v_emp, v_sessao.id,
      v_lat, v_lon,
      CASE WHEN (v_item->>'kmh') ~ '^[0-9.]+$' THEN LEAST((v_item->>'kmh')::numeric, 400) END,
      CASE WHEN (v_item->>'rumo') ~ '^[0-9.]+$' AND (v_item->>'rumo')::numeric <= 360 THEN (v_item->>'rumo')::numeric END,
      v_prec,
      CASE WHEN (v_item->>'alt') ~ '^-?[0-9.]+$' THEN (v_item->>'alt')::numeric END,
      v_t, v_atrib
    )
    ON CONFLICT (ponto_uid) DO NOTHING
    RETURNING id INTO v_id;

    IF v_id IS NULL THEN
      v_dup := v_dup || v_ponto_uid;
    ELSE
      v_aceitos := v_aceitos || v_ponto_uid;
      IF now() - v_t > interval '2 minutes' THEN v_atrasados := v_atrasados + 1; END IF;
      v_min_t := LEAST(COALESCE(v_min_t, v_t), v_t);
      v_max_t := GREATEST(COALESCE(v_max_t, v_t), v_t);
    END IF;
  END LOOP;

  -- ── Eventos (depois dos pontos: a resolução alcança o que acabou de chegar) ──
  SELECT placa INTO v_placa FROM public.vehicles WHERE id = v_sessao.vehicle_id;

  FOR v_item IN
    SELECT value FROM jsonb_array_elements(p_eventos)
    ORDER BY public.frota_try_timestamptz(value->>'t') NULLS LAST
  LOOP
    v_ponto_uid := NULLIF(trim(v_item->>'uid'), '');
    v_ev_tipo   := v_item->>'tipo';
    v_t         := public.frota_try_timestamptz(v_item->>'t');
    v_ev_de     := public.frota_try_timestamptz(v_item->>'de');
    v_ev_ate    := public.frota_try_timestamptz(v_item->>'ate');

    IF v_ponto_uid IS NULL OR length(v_ponto_uid) > 64 OR v_t IS NULL
       OR v_ev_tipo NOT IN ('estacionado', 'movimento', 'confirmado', 'confirmado_beacon', 'negado',
                            'carona_presumida', 'sem_resposta', 'beacon_perdido', 'beacon_sem_sinal',
                            'encerramento_automatico', 'retomada_manual') THEN
      v_ev_desc := v_ev_desc || jsonb_build_object('uid', v_ponto_uid, 'motivo', 'evento_invalido');
      CONTINUE;
    END IF;

    v_ev_id := NULL;
    INSERT INTO public.frota_rastreamento_eventos (
      evento_uid, sessao_id, vehicle_id, employee_id, tipo, ocorrido_em,
      latitude, longitude, de, ate, detalhes
    ) VALUES (
      v_ponto_uid, v_sessao.id, v_sessao.vehicle_id, v_emp, v_ev_tipo, v_t,
      CASE WHEN (v_item->>'lat') ~ '^-?[0-9.]+$' THEN (v_item->>'lat')::double precision END,
      CASE WHEN (v_item->>'lon') ~ '^-?[0-9.]+$' THEN (v_item->>'lon')::double precision END,
      v_ev_de, v_ev_ate,
      CASE WHEN jsonb_typeof(v_item->'detalhes') = 'object' THEN v_item->'detalhes' END
    )
    ON CONFLICT (evento_uid) DO NOTHING
    RETURNING id INTO v_ev_id;

    v_ev_ok := v_ev_ok || v_ponto_uid;
    IF v_ev_id IS NULL THEN CONTINUE; END IF;   -- reenvio: já aplicado

    IF v_ev_tipo IN ('confirmado', 'confirmado_beacon', 'retomada_manual') THEN
      v_mudou := v_mudou + public.frota_aplicar_atribuicao(v_sessao.id, v_ev_de, COALESCE(v_ev_ate, v_t), 'confirmada');
    ELSIF v_ev_tipo IN ('negado', 'carona_presumida', 'beacon_perdido') THEN
      v_mudou := v_mudou + public.frota_aplicar_atribuicao(v_sessao.id, v_ev_de, COALESCE(v_ev_ate, v_t), 'pessoal');
    END IF;

    -- Motorista respondeu: alerta de "sem resposta" da jornada se resolve sozinho.
    IF v_ev_tipo IN ('confirmado', 'negado', 'confirmado_beacon') THEN
      UPDATE public.frota_rastreamento_alertas
      SET resolvido_em = now(), resolucao = 'motorista_respondeu'
      WHERE sessao_id = v_sessao.id AND tipo = 'sem_resposta' AND resolvido_em IS NULL;
    END IF;

    IF v_ev_tipo IN ('sem_resposta', 'carona_presumida', 'beacon_sem_sinal') THEN
      INSERT INTO public.frota_rastreamento_alertas (tipo, vehicle_id, employee_id, sessao_id, evento_id, mensagem, de, ate)
      VALUES (
        v_ev_tipo, v_sessao.vehicle_id, v_emp, v_sessao.id, v_ev_id,
        CASE v_ev_tipo
          WHEN 'sem_resposta' THEN format('Veículo %s: o celular do motorista se moveu depois de estacionado e ele não confirmou se estava dirigindo. Trecho fora do KM até alguém confirmar.', v_placa)
          WHEN 'carona_presumida' THEN format('Veículo %s: sem resposta e o celular se afastou do ponto de estacionamento. Tratado como carona (fora do veículo).', v_placa)
          ELSE format('Veículo %s: o beacon Bluetooth não é detectado há muito tempo (bateria ou descolado?). O app voltou a perguntar ao motorista.', v_placa)
        END,
        v_ev_de, v_ev_ate
      );
    END IF;

    IF v_ev_tipo = 'encerramento_automatico' THEN
      UPDATE public.frota_rastreamento_sessoes
      SET encerramento_motivo = COALESCE(v_item->'detalhes'->>'motivo', 'automatico')
      WHERE id = v_sessao.id;
    END IF;
  END LOOP;

  UPDATE public.frota_rastreamento_sessoes
  SET pontos_recebidos        = pontos_recebidos + COALESCE(array_length(v_aceitos, 1), 0),
      pontos_atrasados        = pontos_atrasados + v_atrasados,
      primeiro_ponto_em       = LEAST(COALESCE(primeiro_ponto_em, v_min_t), v_min_t),
      ultimo_ponto_em         = GREATEST(COALESCE(ultimo_ponto_em, v_max_t), v_max_t),
      ultima_sincronizacao_em = now()
  WHERE id = v_sessao.id;

  IF COALESCE(array_length(v_aceitos, 1), 0) > 0 OR v_mudou > 0 THEN
    v_proc := public.frota_processar_posicoes(v_sessao.vehicle_id);
  END IF;

  -- Outro motorista abriu jornada neste veículo depois desta: o app encerra a sua.
  SELECT encerramento_motivo INTO v_fim_motivo FROM public.frota_rastreamento_sessoes WHERE id = v_sessao.id;

  RETURN jsonb_build_object(
    'ok', true,
    'sessao_id', v_sessao.id,
    'sessao_substituida', COALESCE(v_fim_motivo = 'substituida', false),
    'aceitos', to_jsonb(v_aceitos),
    'duplicados', to_jsonb(v_dup),
    'descartados', v_desc,
    'eventos_aceitos', to_jsonb(v_ev_ok),
    'eventos_descartados', v_ev_desc,
    'reatribuidos', v_mudou,
    'processamento', v_proc,
    'servidor_em', now()
  );
END $$;

-- ─── 9. CONFIGURAÇÃO DA JORNADA PARA O APP ──────────────────────────────────
-- Parâmetros + veículo (placa) + beacon. Serve para o check-in por QR (o app só
-- tem o id do QR) e para o app guardar a regra e funcionar offline.

CREATE OR REPLACE FUNCTION public.frota_app_config_rastreamento(p_vehicle_id uuid DEFAULT NULL)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_emp  uuid;
  v_cfg  public.fleet_config%ROWTYPE;
  v_veic jsonb;
  v_bcn  jsonb;
BEGIN
  SELECT e.id INTO v_emp FROM public.employees e
  WHERE e.user_id = auth.uid() AND e.acesso_app_motorista IS TRUE LIMIT 1;
  IF v_emp IS NULL THEN
    RAISE EXCEPTION 'Usuário sem acesso ao App Motorista.' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO v_cfg FROM public.fleet_config WHERE id = 1;

  IF p_vehicle_id IS NOT NULL THEN
    -- km_referencia: maior KM conhecido (cadastro ou jornadas), para o app
    -- avisar se o motorista digitar um KM menor.
    SELECT jsonb_build_object('id', v.id, 'placa', v.placa, 'responsavel', v.responsavel_id = v_emp,
             'km_referencia', GREATEST(
               NULLIF(to_jsonb(v)->>'quilometragem_atual', '')::numeric,
               (SELECT max(GREATEST(s.km_inicio, s.km_fim)) FROM public.frota_rastreamento_sessoes s
                 WHERE s.vehicle_id = v.id)))
    INTO v_veic FROM public.vehicles v WHERE v.id = p_vehicle_id;
    IF v_veic IS NULL THEN
      RAISE EXCEPTION 'Veículo não encontrado.' USING ERRCODE = 'P0002';
    END IF;

    SELECT jsonb_build_object('tipo', b.tipo, 'uuid', lower(b.uuid), 'major', b.major, 'minor', b.minor,
                              'namespace_id', lower(b.namespace_id), 'instance_id', lower(b.instance_id),
                              'mac', upper(b.mac))
    INTO v_bcn FROM public.frota_veiculo_beacons b
    WHERE b.vehicle_id = p_vehicle_id AND b.ativo;
  END IF;

  RETURN jsonb_build_object(
    'exigir_qr',          COALESCE(v_cfg.rastreamento_exigir_qr, false),
    'parada_min',         COALESCE(v_cfg.rastreamento_parada_min, 5),
    'resposta_min',       COALESCE(v_cfg.rastreamento_resposta_min, 10),
    'raio_carona_m',      COALESCE(v_cfg.rastreamento_raio_carona_m, 300),
    'encerrar_parado_h',  COALESCE(v_cfg.rastreamento_encerrar_parado_h, 4),
    'fim_turno',          to_char(v_cfg.rastreamento_fim_turno, 'HH24:MI'),
    'km_painel',          COALESCE(v_cfg.rastreamento_km_painel, 'obrigatorio'),
    'veiculo',            v_veic,
    'beacon',             v_bcn
  );
END $$;

-- ─── 10. GESTOR RESOLVE O ALERTA ────────────────────────────────────────────

CREATE OR REPLACE FUNCTION public.frota_resolver_alerta_rastreamento(p_alerta_id uuid, p_resolucao text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_a public.frota_rastreamento_alertas%ROWTYPE;
  v_n integer := 0;
  v_proc jsonb;
BEGIN
  IF p_resolucao NOT IN ('confirmada', 'pessoal', 'ciente') THEN
    RAISE EXCEPTION 'Resolução inválida.' USING ERRCODE = '22023';
  END IF;

  SELECT * INTO v_a FROM public.frota_rastreamento_alertas WHERE id = p_alerta_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Alerta não encontrado.' USING ERRCODE = 'P0002';
  END IF;
  IF NOT (public.access_is_admin() OR public.has_permission('frota.editar'))
     OR NOT public.can_access_vehicle_record(v_a.vehicle_id) THEN
    RAISE EXCEPTION 'Sem permissão para resolver alertas deste veículo.' USING ERRCODE = '42501';
  END IF;
  IF v_a.resolvido_em IS NOT NULL THEN
    RETURN jsonb_build_object('ok', true, 'ja_resolvido', true);
  END IF;

  IF p_resolucao IN ('confirmada', 'pessoal') AND v_a.sessao_id IS NOT NULL THEN
    v_n := public.frota_aplicar_atribuicao(v_a.sessao_id, v_a.de, v_a.ate, p_resolucao);
    v_proc := public.frota_processar_posicoes(v_a.vehicle_id);
  END IF;

  UPDATE public.frota_rastreamento_alertas
  SET resolvido_em = now(), resolvido_por = auth.uid(), resolucao = p_resolucao
  WHERE id = p_alerta_id;

  RETURN jsonb_build_object('ok', true, 'pontos_alterados', v_n, 'processamento', v_proc);
END $$;

-- ─── 11. PERMISSÕES ─────────────────────────────────────────────────────────

ALTER TABLE public.frota_veiculo_beacons      ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.frota_rastreamento_eventos ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.frota_rastreamento_alertas ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS frota_beacons_select ON public.frota_veiculo_beacons;
CREATE POLICY frota_beacons_select ON public.frota_veiculo_beacons FOR SELECT TO authenticated
  USING (public.access_is_admin() OR public.has_permission('frota.editar') OR public.can_access_vehicle_record(vehicle_id));

DROP POLICY IF EXISTS frota_beacons_write ON public.frota_veiculo_beacons;
CREATE POLICY frota_beacons_write ON public.frota_veiculo_beacons FOR ALL TO authenticated
  USING (public.access_is_admin() OR public.has_permission('frota.editar'))
  WITH CHECK (public.access_is_admin() OR public.has_permission('frota.editar'));

DROP POLICY IF EXISTS frota_eventos_select ON public.frota_rastreamento_eventos;
CREATE POLICY frota_eventos_select ON public.frota_rastreamento_eventos FOR SELECT TO authenticated
  USING (public.can_access_vehicle_record(vehicle_id)
         OR employee_id IN (SELECT e.id FROM public.employees e WHERE e.user_id = auth.uid()));

DROP POLICY IF EXISTS frota_alertas_select ON public.frota_rastreamento_alertas;
CREATE POLICY frota_alertas_select ON public.frota_rastreamento_alertas FOR SELECT TO authenticated
  USING (public.can_access_vehicle_record(vehicle_id));

REVOKE ALL ON public.frota_veiculo_beacons, public.frota_rastreamento_eventos, public.frota_rastreamento_alertas FROM anon;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.frota_veiculo_beacons TO authenticated;
GRANT SELECT ON public.frota_rastreamento_eventos TO authenticated;
GRANT SELECT ON public.frota_rastreamento_alertas TO authenticated;

REVOKE ALL ON FUNCTION public.frota_app_enviar_posicoes(jsonb, jsonb, jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.frota_app_enviar_posicoes(jsonb, jsonb, jsonb) TO authenticated;
REVOKE ALL ON FUNCTION public.frota_app_config_rastreamento(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.frota_app_config_rastreamento(uuid) TO authenticated;
REVOKE ALL ON FUNCTION public.frota_resolver_alerta_rastreamento(uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.frota_resolver_alerta_rastreamento(uuid, text) TO authenticated;

REVOKE ALL ON FUNCTION public.frota_aplicar_atribuicao(uuid, timestamptz, timestamptz, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.frota_processar_pendentes() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.frota_aplicar_atribuicao(uuid, timestamptz, timestamptz, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.frota_processar_pendentes() TO service_role;

DROP TRIGGER IF EXISTS trg_frota_beacons_updated_at ON public.frota_veiculo_beacons;
CREATE TRIGGER trg_frota_beacons_updated_at
  BEFORE UPDATE ON public.frota_veiculo_beacons
  FOR EACH ROW EXECUTE FUNCTION public.fn_set_updated_at();

DO $$ BEGIN
  IF to_regprocedure('public.auditoria_capturar_alteracao()') IS NOT NULL THEN
    EXECUTE 'DROP TRIGGER IF EXISTS trg_auditoria_sistema ON public.frota_veiculo_beacons';
    EXECUTE 'CREATE TRIGGER trg_auditoria_sistema AFTER INSERT OR UPDATE OR DELETE ON public.frota_veiculo_beacons FOR EACH ROW EXECUTE FUNCTION public.auditoria_capturar_alteracao()';
  END IF;
END $$;

COMMENT ON TABLE public.frota_veiculo_beacons IS 'Beacon Bluetooth colado no veículo. Com beacon ativo, o app só atribui pontos ao veículo com o beacon no alcance.';
COMMENT ON TABLE public.frota_rastreamento_eventos IS 'Estacionamento, retomada, respostas do motorista, beacon e encerramento automático da jornada do app.';
COMMENT ON TABLE public.frota_rastreamento_alertas IS 'Trechos que o motorista não confirmou, carona presumida e beacon sem sinal — para o gestor resolver.';

-- ┌──────────────────────────────────────────────────────────────────────────
-- │ 20261210000003_rastreamento_jornadas_concorrentes_avistamentos
-- └──────────────────────────────────────────────────────────────────────────

-- Rastreamento próprio — Fase 5: veículo emprestado, jornadas concorrentes e
-- veículo andando sem jornada.
--
-- 1. Duas jornadas abertas no mesmo veículo (A tinha a jornada; B pegou o
--    veículo e leu o QR): a MAIS NOVA vale. A anterior é encerrada no início
--    da nova (motivo 'substituida'), os pontos dela depois disso ficam fora do
--    veículo ('pessoal') e o gestor recebe o alerta 'jornada_substituida'.
--    Também vale quando a mais antiga chega depois (celular estava offline).
-- 2. Avistamento de beacon sem jornada: o celular de um motorista sem jornada
--    aberta detecta o beacon de um veículo andando → alerta
--    'em_uso_sem_jornada' ao gestor (no máximo 1 a cada 2 h por veículo).
-- 3. Lista de beacons da frota para o app reconhecer qualquer veículo.
--
-- Depende de 20261210000002. Idempotente.

-- ─── 1. JORNADAS CONCORRENTES ────────────────────────────────────────────────

CREATE OR REPLACE FUNCTION public.frota_encerrar_por_substituicao(
  p_sessao_id uuid, p_em timestamptz, p_nova_id uuid
) RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_ant  public.frota_rastreamento_sessoes%ROWTYPE;
  v_nova public.frota_rastreamento_sessoes%ROWTYPE;
  v_placa text;
  v_nome_ant text;
  v_nome_nova text;
BEGIN
  UPDATE public.frota_rastreamento_sessoes
  SET encerrada_em = GREATEST(p_em, iniciada_em), encerramento_motivo = 'substituida'
  WHERE id = p_sessao_id
  RETURNING * INTO v_ant;
  IF NOT FOUND THEN RETURN; END IF;

  -- Pontos da jornada antiga depois da troca não são do veículo.
  UPDATE public.frota_posicoes
  SET atribuicao = 'pessoal'
  WHERE sessao_id = p_sessao_id AND device_time > v_ant.encerrada_em AND processado_em IS NULL;

  SELECT * INTO v_nova FROM public.frota_rastreamento_sessoes WHERE id = p_nova_id;
  -- O mesmo motorista reabrindo a jornada (app reinstalado) não é caso para o gestor.
  IF v_nova.employee_id IS NOT DISTINCT FROM v_ant.employee_id THEN RETURN; END IF;

  SELECT placa INTO v_placa FROM public.vehicles WHERE id = v_ant.vehicle_id;
  SELECT nome INTO v_nome_ant FROM public.employees WHERE id = v_ant.employee_id;
  SELECT nome INTO v_nome_nova FROM public.employees WHERE id = v_nova.employee_id;

  INSERT INTO public.frota_rastreamento_alertas (tipo, vehicle_id, employee_id, sessao_id, mensagem, de, ate)
  VALUES (
    'jornada_substituida', v_ant.vehicle_id, v_ant.employee_id, v_ant.id,
    format('Veículo %s: %s iniciou jornada às %s com a jornada de %s ainda aberta. A jornada de %s foi encerrada nesse horário.',
           v_placa, COALESCE(v_nome_nova, 'outro motorista'),
           to_char(v_nova.iniciada_em AT TIME ZONE 'America/Sao_Paulo', 'DD/MM HH24:MI'),
           COALESCE(v_nome_ant, 'outro motorista'), COALESCE(v_nome_ant, 'outro motorista')),
    v_ant.encerrada_em, NULL
  );
END $$;

CREATE OR REPLACE FUNCTION public.frota_fn_sessao_substituir()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_s  record;
  v_pos record;
BEGIN
  IF NEW.origem IS DISTINCT FROM 'app' THEN RETURN NULL; END IF;

  -- Anteriores ainda abertas quando esta começou: encerram no início desta.
  FOR v_s IN
    SELECT s.id FROM public.frota_rastreamento_sessoes s
    WHERE s.vehicle_id = NEW.vehicle_id AND s.id <> NEW.id AND s.origem = 'app'
      AND s.iniciada_em < NEW.iniciada_em
      AND (s.encerrada_em IS NULL OR s.encerrada_em > NEW.iniciada_em)
    ORDER BY s.iniciada_em
    FOR UPDATE
  LOOP
    PERFORM public.frota_encerrar_por_substituicao(v_s.id, NEW.iniciada_em, NEW.id);
  END LOOP;

  -- Esta chegou atrasada (celular offline) e já há jornada mais nova no
  -- veículo durante ela: esta encerra onde a mais nova começou.
  SELECT s.id, s.iniciada_em INTO v_pos FROM public.frota_rastreamento_sessoes s
  WHERE s.vehicle_id = NEW.vehicle_id AND s.id <> NEW.id AND s.origem = 'app'
    AND s.iniciada_em > NEW.iniciada_em
    AND (NEW.encerrada_em IS NULL OR NEW.encerrada_em > s.iniciada_em)
  ORDER BY s.iniciada_em
  LIMIT 1;
  IF FOUND THEN
    PERFORM public.frota_encerrar_por_substituicao(NEW.id, v_pos.iniciada_em, v_pos.id);
  END IF;
  RETURN NULL;
END $$;

DROP TRIGGER IF EXISTS trg_frota_sessao_substituir ON public.frota_rastreamento_sessoes;
CREATE TRIGGER trg_frota_sessao_substituir
  AFTER INSERT ON public.frota_rastreamento_sessoes
  FOR EACH ROW EXECUTE FUNCTION public.frota_fn_sessao_substituir();

-- Ponto que chega (offline) de uma jornada já substituída, medido depois da
-- troca: gravado, mas fora do veículo.
CREATE OR REPLACE FUNCTION public.frota_fn_posicao_sessao_substituida()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  IF NEW.sessao_id IS NOT NULL AND NEW.atribuicao IS DISTINCT FROM 'pessoal' AND EXISTS (
       SELECT 1 FROM public.frota_rastreamento_sessoes s
       WHERE s.id = NEW.sessao_id AND s.encerramento_motivo = 'substituida' AND NEW.device_time > s.encerrada_em) THEN
    NEW.atribuicao := 'pessoal';
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS trg_frota_posicao_sessao_substituida ON public.frota_posicoes;
CREATE TRIGGER trg_frota_posicao_sessao_substituida
  BEFORE INSERT ON public.frota_posicoes
  FOR EACH ROW EXECUTE FUNCTION public.frota_fn_posicao_sessao_substituida();

-- ─── 2. AVISTAMENTO DE BEACON SEM JORNADA ───────────────────────────────────

CREATE TABLE IF NOT EXISTS public.frota_beacon_avistamentos (
  id           bigserial PRIMARY KEY,
  avistamento_uid text NOT NULL UNIQUE,
  vehicle_id   uuid NOT NULL REFERENCES public.vehicles(id) ON DELETE CASCADE,
  employee_id  uuid REFERENCES public.employees(id) ON DELETE SET NULL,
  visto_em     timestamptz NOT NULL,
  latitude     double precision,
  longitude    double precision,
  velocidade_kmh numeric(6,1),
  rssi         integer,
  alerta_id    uuid REFERENCES public.frota_rastreamento_alertas(id) ON DELETE SET NULL,
  recebido_em  timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_frota_avistamentos_veiculo ON public.frota_beacon_avistamentos(vehicle_id, visto_em DESC);

COMMENT ON TABLE public.frota_beacon_avistamentos IS
  'Celular de motorista SEM jornada aberta que detectou o beacon de um veículo. Andando e sem jornada no veículo = alerta "em uso sem jornada".';

-- Núcleo (sem conferência de usuário): usado pelo app logado e pelo envio do
-- celular com o app fechado (token do aparelho, migration 0004).
CREATE OR REPLACE FUNCTION public.frota_registrar_avistamentos_de(p_emp uuid, p_avistamentos jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  k_kmh_veiculo constant numeric := 15;
  v_emp  uuid := p_emp;
  v_nome text;
  v_item jsonb;
  v_av   text;
  v_veic uuid;
  v_t    timestamptz;
  v_kmh  numeric;
  v_id   bigint;
  v_alerta uuid;
  v_placa text;
  v_ok   text[] := ARRAY[]::text[];
  v_desc jsonb  := '[]'::jsonb;
  v_alertas integer := 0;
BEGIN
  SELECT e.nome INTO v_nome FROM public.employees e WHERE e.id = v_emp;
  IF p_avistamentos IS NULL OR jsonb_typeof(p_avistamentos) <> 'array' OR jsonb_array_length(p_avistamentos) > 200 THEN
    RAISE EXCEPTION 'Envie até 200 avistamentos em um array.' USING ERRCODE = '22023';
  END IF;

  FOR v_item IN SELECT value FROM jsonb_array_elements(p_avistamentos) LOOP
    v_av := NULLIF(trim(v_item->>'uid'), '');
    v_t  := public.frota_try_timestamptz(v_item->>'t');
    BEGIN
      v_veic := (v_item->>'vehicle_id')::uuid;
    EXCEPTION WHEN others THEN v_veic := NULL;
    END;
    IF v_av IS NULL OR length(v_av) > 64 OR v_t IS NULL OR v_t > now() + interval '5 minutes'
       OR v_veic IS NULL OR NOT EXISTS (SELECT 1 FROM public.vehicles WHERE id = v_veic) THEN
      v_desc := v_desc || jsonb_build_object('uid', v_av, 'motivo', 'invalido');
      CONTINUE;
    END IF;
    v_kmh := CASE WHEN (v_item->>'kmh') ~ '^[0-9.]+$' THEN LEAST((v_item->>'kmh')::numeric, 400) END;

    v_id := NULL;
    INSERT INTO public.frota_beacon_avistamentos (
      avistamento_uid, vehicle_id, employee_id, visto_em, latitude, longitude, velocidade_kmh, rssi
    ) VALUES (
      v_av, v_veic, v_emp, v_t,
      CASE WHEN (v_item->>'lat') ~ '^-?[0-9.]+$' THEN (v_item->>'lat')::double precision END,
      CASE WHEN (v_item->>'lon') ~ '^-?[0-9.]+$' THEN (v_item->>'lon')::double precision END,
      v_kmh,
      CASE WHEN (v_item->>'rssi') ~ '^-?[0-9]+$' THEN (v_item->>'rssi')::integer END
    )
    ON CONFLICT (avistamento_uid) DO NOTHING
    RETURNING id INTO v_id;
    v_ok := v_ok || v_av;
    IF v_id IS NULL THEN CONTINUE; END IF;   -- reenvio

    -- Andando, sem nenhuma jornada no veículo naquele momento, e sem alerta
    -- aberto recente: avisa o gestor.
    IF COALESCE(v_kmh, 0) >= k_kmh_veiculo
       AND NOT EXISTS (
         SELECT 1 FROM public.frota_rastreamento_sessoes s
         WHERE s.vehicle_id = v_veic AND s.iniciada_em <= v_t
           AND (s.encerrada_em IS NULL OR s.encerrada_em >= v_t))
       AND NOT EXISTS (
         SELECT 1 FROM public.frota_rastreamento_alertas a
         WHERE a.vehicle_id = v_veic AND a.tipo = 'em_uso_sem_jornada'
           AND a.resolvido_em IS NULL AND a.de > v_t - interval '2 hours')
    THEN
      SELECT placa INTO v_placa FROM public.vehicles WHERE id = v_veic;
      INSERT INTO public.frota_rastreamento_alertas (tipo, vehicle_id, employee_id, mensagem, de, ate)
      VALUES (
        'em_uso_sem_jornada', v_veic, v_emp,
        format('Veículo %s andando a %s km/h sem jornada aberta (detectado pelo beacon no celular de %s às %s). Ninguém está registrando o trajeto.',
               v_placa, round(v_kmh), COALESCE(v_nome, 'um motorista'),
               to_char(v_t AT TIME ZONE 'America/Sao_Paulo', 'DD/MM HH24:MI')),
        v_t, v_t
      )
      RETURNING id INTO v_alerta;
      UPDATE public.frota_beacon_avistamentos SET alerta_id = v_alerta WHERE id = v_id;
      v_alertas := v_alertas + 1;
    END IF;
  END LOOP;

  RETURN jsonb_build_object('ok', true, 'aceitos', to_jsonb(v_ok), 'descartados', v_desc, 'alertas', v_alertas);
END $$;

CREATE OR REPLACE FUNCTION public.frota_app_registrar_avistamentos(p_avistamentos jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_emp uuid;
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'Sessão expirada: entre novamente no app.' USING ERRCODE = '28000';
  END IF;
  SELECT e.id INTO v_emp FROM public.employees e
  WHERE e.user_id = auth.uid() AND e.acesso_app_motorista IS TRUE LIMIT 1;
  IF v_emp IS NULL THEN
    RAISE EXCEPTION 'Usuário sem acesso ao App Motorista.' USING ERRCODE = '42501';
  END IF;
  RETURN public.frota_registrar_avistamentos_de(v_emp, p_avistamentos);
END $$;

-- ─── 3. BEACONS DA FROTA PARA O APP ─────────────────────────────────────────
-- Sem jornada, o app procura os beacons de todos os veículos para sugerir
-- "Iniciar jornada neste veículo?" e registrar o avistamento.

CREATE OR REPLACE FUNCTION public.frota_app_beacons_frota()
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.employees e WHERE e.user_id = auth.uid() AND e.acesso_app_motorista IS TRUE) THEN
    RAISE EXCEPTION 'Usuário sem acesso ao App Motorista.' USING ERRCODE = '42501';
  END IF;
  RETURN COALESCE((
    SELECT jsonb_agg(jsonb_build_object(
      'vehicle_id', b.vehicle_id, 'placa', v.placa, 'tipo', b.tipo,
      'uuid', lower(b.uuid), 'major', b.major, 'minor', b.minor,
      'namespace_id', lower(b.namespace_id), 'instance_id', lower(b.instance_id), 'mac', upper(b.mac)
    ) ORDER BY v.placa)
    FROM public.frota_veiculo_beacons b JOIN public.vehicles v ON v.id = b.vehicle_id
    WHERE b.ativo), '[]'::jsonb);
END $$;

-- ─── 4. PERMISSÕES ──────────────────────────────────────────────────────────

ALTER TABLE public.frota_beacon_avistamentos ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS frota_avistamentos_select ON public.frota_beacon_avistamentos;
CREATE POLICY frota_avistamentos_select ON public.frota_beacon_avistamentos FOR SELECT TO authenticated
  USING (public.can_access_vehicle_record(vehicle_id));
REVOKE ALL ON public.frota_beacon_avistamentos FROM anon;
GRANT SELECT ON public.frota_beacon_avistamentos TO authenticated;

REVOKE ALL ON FUNCTION public.frota_registrar_avistamentos_de(uuid, jsonb) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.frota_app_registrar_avistamentos(jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.frota_app_registrar_avistamentos(jsonb) TO authenticated;
REVOKE ALL ON FUNCTION public.frota_app_beacons_frota() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.frota_app_beacons_frota() TO authenticated;
REVOKE ALL ON FUNCTION public.frota_encerrar_por_substituicao(uuid, timestamptz, uuid) FROM PUBLIC, anon, authenticated;

-- ┌──────────────────────────────────────────────────────────────────────────
-- │ 20261210000004_rastreamento_beacon_segundo_plano_hodometro
-- └──────────────────────────────────────────────────────────────────────────

-- ════════════════════════════════════════════════════════════════════════════
-- Rastreamento próprio — beacon com o app fechado e conferência de hodômetro
-- ════════════════════════════════════════════════════════════════════════════
--
-- 1. Token do aparelho: com o app FECHADO, o próprio Android acorda o app ao
--    ver o beacon de um veículo (scan com PendingIntent). Sem a sessão do
--    usuário (o JavaScript não roda), o envio do avistamento usa um token do
--    aparelho que só serve para isso — revogável e sem acesso a mais nada.
--
-- 2. Conferência de hodômetro: compara cada par de leituras de hodômetro
--    seguidas do veículo (abastecimento, checklist, inspeção, manutenção e o
--    KM do painel ao iniciar/encerrar a jornada) com o KM rastreado no mesmo
--    intervalo (jornadas confirmadas + rastreador). Diferença acima da
--    tolerância → alerta "X km sem jornada entre ... e ...". Pega o uso
--    escondido mesmo de quem não tem o app e em veículo sem rastreador.
--
-- Depende das migrations 0001, 0002 e 0003. Idempotente.

-- ─── 1. TOKEN DO APARELHO PARA AVISTAMENTOS ─────────────────────────────────

CREATE TABLE IF NOT EXISTS public.frota_app_tokens_avistamento (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  employee_id   uuid NOT NULL REFERENCES public.employees(id) ON DELETE CASCADE,
  token_hash    text NOT NULL UNIQUE,
  criado_em     timestamptz NOT NULL DEFAULT now(),
  ultimo_uso_em timestamptz,
  revogado_em   timestamptz
);

CREATE INDEX IF NOT EXISTS idx_frota_tokens_avist_emp ON public.frota_app_tokens_avistamento(employee_id, criado_em DESC);

CREATE OR REPLACE FUNCTION public.frota_hash_token(p_token text)
RETURNS text LANGUAGE sql IMMUTABLE
AS $$ SELECT encode(sha256(convert_to(p_token, 'UTF8')), 'hex') $$;

-- App logado: gera o token deste aparelho (mantém os 3 mais novos do motorista).
CREATE OR REPLACE FUNCTION public.frota_app_token_avistamentos()
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_emp   uuid;
  v_token text;
BEGIN
  SELECT e.id INTO v_emp FROM public.employees e
  WHERE e.user_id = auth.uid() AND e.acesso_app_motorista IS TRUE LIMIT 1;
  IF v_emp IS NULL THEN
    RAISE EXCEPTION 'Usuário sem acesso ao App Motorista.' USING ERRCODE = '42501';
  END IF;

  v_token := replace(gen_random_uuid()::text, '-', '') || replace(gen_random_uuid()::text, '-', '');
  INSERT INTO public.frota_app_tokens_avistamento (employee_id, token_hash)
  VALUES (v_emp, public.frota_hash_token(v_token));

  UPDATE public.frota_app_tokens_avistamento SET revogado_em = now()
  WHERE employee_id = v_emp AND revogado_em IS NULL
    AND id NOT IN (SELECT id FROM public.frota_app_tokens_avistamento
                   WHERE employee_id = v_emp AND revogado_em IS NULL
                   ORDER BY criado_em DESC LIMIT 3);
  RETURN v_token;
END $$;

-- Logout: o aparelho deixa de poder enviar.
CREATE OR REPLACE FUNCTION public.frota_app_revogar_token_avistamentos(p_token text)
RETURNS void
LANGUAGE sql
SECURITY DEFINER
SET search_path = public
AS $$
  UPDATE public.frota_app_tokens_avistamento t SET revogado_em = now()
  WHERE t.token_hash = public.frota_hash_token(p_token) AND t.revogado_em IS NULL
    AND t.employee_id IN (SELECT e.id FROM public.employees e WHERE e.user_id = auth.uid());
$$;

-- Envio do celular com o app fechado (chamado pelo código nativo, sem login).
CREATE OR REPLACE FUNCTION public.frota_app_avistamentos_por_token(p_token text, p_avistamentos jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_tok public.frota_app_tokens_avistamento%ROWTYPE;
BEGIN
  IF p_token IS NULL OR length(p_token) <> 64 THEN
    RAISE EXCEPTION 'Token do aparelho inválido.' USING ERRCODE = '28000';
  END IF;
  SELECT t.* INTO v_tok FROM public.frota_app_tokens_avistamento t
  JOIN public.employees e ON e.id = t.employee_id AND e.acesso_app_motorista IS TRUE
  WHERE t.token_hash = public.frota_hash_token(p_token) AND t.revogado_em IS NULL;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Token do aparelho inválido.' USING ERRCODE = '28000';
  END IF;
  UPDATE public.frota_app_tokens_avistamento SET ultimo_uso_em = now() WHERE id = v_tok.id;
  RETURN public.frota_registrar_avistamentos_de(v_tok.employee_id, p_avistamentos);
END $$;

-- ─── 2. LEITURAS DE HODÔMETRO ───────────────────────────────────────────────
-- Datas sem hora (abastecimento, manutenção) viram meio-dia do dia, ou a hora
-- do lançamento se foi lançado no mesmo dia.

CREATE OR REPLACE VIEW public.frota_leituras_hodometro
WITH (security_invoker = true) AS
  SELECT f.vehicle_id,
         CASE WHEN (f.created_at AT TIME ZONE 'America/Sao_Paulo')::date = f.data_abastecimento THEN f.created_at
              ELSE (f.data_abastecimento + time '12:00') AT TIME ZONE 'America/Sao_Paulo' END AS lido_em,
         f.km_no_abastecimento::numeric AS km, 'abastecimento'::text AS fonte, f.id::text AS ref
  FROM public.vehicle_fuel_logs f
  WHERE f.km_no_abastecimento > 0
UNION ALL
  SELECT c.vehicle_id, c.data_inspecao, c.km_atual::numeric, 'checklist', c.id::text
  FROM public.inspection_checklists c WHERE c.km_atual > 0
UNION ALL
  SELECT h.vehicle_id, h.data_inspecao, h.km_atual::numeric, 'inspecao', h.id::text
  FROM public.heavy_vehicle_inspections h WHERE h.km_atual > 0
UNION ALL
  SELECT m.vehicle_id, (m.data_realizada + time '12:00') AT TIME ZONE 'America/Sao_Paulo',
         m.quilometragem::numeric, 'manutencao', m.id::text
  FROM public.maintenance_records m WHERE m.quilometragem > 0 AND m.data_realizada IS NOT NULL
UNION ALL
  SELECT s.vehicle_id, s.iniciada_em, s.km_inicio, 'jornada_inicio', s.id::text
  FROM public.frota_rastreamento_sessoes s WHERE s.km_inicio > 0
UNION ALL
  SELECT s.vehicle_id, s.encerrada_em, s.km_fim, 'jornada_fim', s.id::text
  FROM public.frota_rastreamento_sessoes s WHERE s.km_fim > 0 AND s.encerrada_em IS NOT NULL;

-- KM rastreado do veículo no intervalo: só trechos confirmados, ponto a ponto
-- dentro da mesma jornada (ou do mesmo rastreador) — o salto entre uma jornada
-- e outra NÃO conta, é justamente o que pode ter sido rodado sem jornada.
CREATE OR REPLACE FUNCTION public.frota_km_rastreado(p_vehicle_id uuid, p_de timestamptz, p_ate timestamptz)
RETURNS numeric
LANGUAGE sql
STABLE
SET search_path = public
AS $$
  WITH p AS (
    SELECT latitude AS la, longitude AS lo, device_time AS t, atribuicao AS a,
           COALESCE(sessao_id::text, rastreador_id::text, origem) AS g,
           lag(latitude)   OVER w AS la0, lag(longitude) OVER w AS lo0,
           lag(device_time) OVER w AS t0, lag(atribuicao) OVER w AS a0,
           lag(COALESCE(sessao_id::text, rastreador_id::text, origem)) OVER w AS g0
    FROM public.frota_posicoes
    WHERE vehicle_id = p_vehicle_id AND device_time BETWEEN p_de AND p_ate
    WINDOW w AS (ORDER BY device_time, id)
  ), d AS (
    SELECT 2 * 6371000 * asin(sqrt(
             power(sin(radians(la - la0) / 2), 2)
             + cos(radians(la0)) * cos(radians(la)) * power(sin(radians(lo - lo0) / 2), 2))) AS m,
           extract(epoch FROM t - t0) AS s
    FROM p
    WHERE la0 IS NOT NULL AND a = 'confirmada' AND a0 = 'confirmada' AND g = g0
  )
  SELECT round((COALESCE(sum(m) FILTER (WHERE s > 0 AND m / s * 3.6 <= 200), 0) / 1000)::numeric, 1) FROM d;
$$;

-- ─── 3. CONFERÊNCIA ─────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS public.frota_hodometro_conferencias (
  id             bigserial PRIMARY KEY,
  vehicle_id     uuid NOT NULL REFERENCES public.vehicles(id) ON DELETE CASCADE,
  de             timestamptz NOT NULL,
  ate            timestamptz NOT NULL,
  km_de          numeric(10,1) NOT NULL,
  km_ate         numeric(10,1) NOT NULL,
  fonte_de       text NOT NULL,
  fonte_ate      text NOT NULL,
  km_hodometro   numeric(10,1) NOT NULL,
  km_rastreado   numeric(10,1),
  km_sem_jornada numeric(10,1),
  situacao       text NOT NULL CHECK (situacao IN ('ok', 'sem_jornada', 'hodometro_inconsistente')),
  alerta_id      uuid REFERENCES public.frota_rastreamento_alertas(id) ON DELETE SET NULL,
  conferido_em   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (vehicle_id, de, ate)
);

CREATE INDEX IF NOT EXISTS idx_frota_conf_hod_veic ON public.frota_hodometro_conferencias(vehicle_id, ate DESC);

-- Confere os pares de leituras ainda não conferidos. Espera o prazo de
-- confirmação dos trechos + 6 h (mínimo 24 h) depois da segunda leitura, para
-- dar tempo de chegarem jornadas gravadas sem sinal.
-- Agendada de hora em hora (pg_cron); p_agora existe para os testes.
CREATE OR REPLACE FUNCTION public.frota_conferir_hodometro(p_vehicle_id uuid DEFAULT NULL, p_agora timestamptz DEFAULT now())
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_cfg     public.fleet_config%ROWTYPE;
  v_desde   timestamptz;
  v_espera  interval;
  v_tol_km  numeric;
  v_tol_pct numeric;
  v_veic    uuid;
  r         record;
  v_delta   numeric;
  v_horas   numeric;
  v_rastr   numeric;
  v_sem     numeric;
  v_sit     text;
  v_conf    bigint;
  v_alerta  uuid;
  v_placa   text;
  v_alertas integer := 0;
BEGIN
  SELECT * INTO v_cfg FROM public.fleet_config WHERE id = 1;
  v_desde   := COALESCE(v_cfg.rastreamento_conferir_km_desde, p_agora);
  v_espera  := GREATEST(interval '24 hours', make_interval(hours => COALESCE(v_cfg.rastreamento_prazo_confirmacao_h, 24) + 6));
  v_tol_km  := COALESCE(v_cfg.rastreamento_km_tolerancia_km, 5);
  v_tol_pct := COALESCE(v_cfg.rastreamento_km_tolerancia_pct, 10);

  FOR v_veic IN
    SELECT DISTINCT l.vehicle_id FROM public.frota_leituras_hodometro l
    WHERE l.lido_em >= v_desde AND (p_vehicle_id IS NULL OR l.vehicle_id = p_vehicle_id)
  LOOP
    FOR r IN
      SELECT * FROM (
        SELECT l.lido_em, l.km, l.fonte,
               lead(l.lido_em) OVER w AS prox_em, lead(l.km) OVER w AS prox_km, lead(l.fonte) OVER w AS prox_fonte
        FROM public.frota_leituras_hodometro l
        WHERE l.vehicle_id = v_veic AND l.lido_em >= v_desde AND l.lido_em <= p_agora
        WINDOW w AS (ORDER BY l.lido_em, l.km)
      ) x
      WHERE x.prox_em IS NOT NULL AND x.prox_em <= p_agora - v_espera AND x.prox_em > x.lido_em
        AND NOT EXISTS (SELECT 1 FROM public.frota_hodometro_conferencias c
                        WHERE c.vehicle_id = v_veic AND c.de = x.lido_em AND c.ate = x.prox_em)
      ORDER BY x.lido_em
    LOOP
      v_delta := r.prox_km - r.km;
      v_horas := extract(epoch FROM r.prox_em - r.lido_em) / 3600;
      v_rastr := NULL; v_sem := NULL;
      -- KM voltou ou andou mais do que daria para rodar no intervalo: leitura errada.
      IF v_delta < -1 OR v_delta > GREATEST(v_horas, 0.25) * 130 + 50 THEN
        v_sit := 'hodometro_inconsistente';
      ELSE
        v_rastr := public.frota_km_rastreado(v_veic, r.lido_em, r.prox_em);
        v_sem   := GREATEST(v_delta - v_rastr, 0);
        v_sit   := CASE WHEN v_sem > GREATEST(v_tol_km, v_delta * v_tol_pct / 100) THEN 'sem_jornada' ELSE 'ok' END;
      END IF;

      INSERT INTO public.frota_hodometro_conferencias (
        vehicle_id, de, ate, km_de, km_ate, fonte_de, fonte_ate, km_hodometro, km_rastreado, km_sem_jornada, situacao
      ) VALUES (
        v_veic, r.lido_em, r.prox_em, r.km, r.prox_km, r.fonte, r.prox_fonte, v_delta, v_rastr, v_sem, v_sit
      )
      ON CONFLICT (vehicle_id, de, ate) DO NOTHING
      RETURNING id INTO v_conf;

      IF v_conf IS NOT NULL AND v_sit = 'sem_jornada' THEN
        SELECT placa INTO v_placa FROM public.vehicles WHERE id = v_veic;
        INSERT INTO public.frota_rastreamento_alertas (tipo, vehicle_id, mensagem, de, ate)
        VALUES (
          'km_sem_jornada', v_veic,
          format('Veículo %s: %s km sem jornada entre %s e %s. Hodômetro %s → %s (%s km); jornadas e rastreador: %s km.',
                 v_placa, round(v_sem),
                 to_char(r.lido_em AT TIME ZONE 'America/Sao_Paulo', 'DD/MM HH24:MI'),
                 to_char(r.prox_em AT TIME ZONE 'America/Sao_Paulo', 'DD/MM HH24:MI'),
                 round(r.km), round(r.prox_km), round(v_delta), round(v_rastr)),
          r.lido_em, r.prox_em
        )
        RETURNING id INTO v_alerta;
        UPDATE public.frota_hodometro_conferencias SET alerta_id = v_alerta WHERE id = v_conf;
        v_alertas := v_alertas + 1;
      END IF;
    END LOOP;
  END LOOP;

  RETURN v_alertas;
END $$;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_cron') THEN
    BEGIN
      EXECUTE 'SELECT cron.unschedule($1)' USING 'frota_conferir_hodometro';
    EXCEPTION WHEN OTHERS THEN NULL;
    END;
    EXECUTE 'SELECT cron.schedule($1,$2,$3)'
      USING 'frota_conferir_hodometro', '17 * * * *', 'SELECT public.frota_conferir_hodometro()';
  END IF;
END $$;

-- ─── 4. FOTO DO PAINEL ──────────────────────────────────────────────────────
-- Bucket privado; o app grava em <user_id>/<jornada>-inicio|fim.jpg. Quem vê:
-- o próprio motorista e quem tem acesso ao veículo da jornada.

DO $$
BEGIN
  IF to_regclass('storage.buckets') IS NOT NULL THEN
    INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
    VALUES ('rastreamento-km', 'rastreamento-km', false, 2097152, ARRAY['image/jpeg', 'image/webp'])
    ON CONFLICT (id) DO NOTHING;

    EXECUTE 'DROP POLICY IF EXISTS rastreamento_km_insert ON storage.objects';
    EXECUTE $p$CREATE POLICY rastreamento_km_insert ON storage.objects FOR INSERT TO authenticated
      WITH CHECK (bucket_id = 'rastreamento-km' AND (storage.foldername(name))[1] = auth.uid()::text)$p$;
    EXECUTE 'DROP POLICY IF EXISTS rastreamento_km_select ON storage.objects';
    EXECUTE $p$CREATE POLICY rastreamento_km_select ON storage.objects FOR SELECT TO authenticated
      USING (bucket_id = 'rastreamento-km' AND (
        (storage.foldername(name))[1] = auth.uid()::text
        OR EXISTS (SELECT 1 FROM public.frota_rastreamento_sessoes s
                   WHERE (s.km_inicio_foto = name OR s.km_fim_foto = name)
                     AND public.can_access_vehicle_record(s.vehicle_id))))$p$;
  END IF;
END $$;

-- ─── 5. PERMISSÕES ──────────────────────────────────────────────────────────

ALTER TABLE public.frota_app_tokens_avistamento ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.frota_app_tokens_avistamento FROM anon, authenticated;

ALTER TABLE public.frota_hodometro_conferencias ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS frota_conf_hod_select ON public.frota_hodometro_conferencias;
CREATE POLICY frota_conf_hod_select ON public.frota_hodometro_conferencias FOR SELECT TO authenticated
  USING (public.can_access_vehicle_record(vehicle_id));
REVOKE ALL ON public.frota_hodometro_conferencias FROM anon;
GRANT SELECT ON public.frota_hodometro_conferencias TO authenticated;

REVOKE ALL ON public.frota_leituras_hodometro FROM anon;
GRANT SELECT ON public.frota_leituras_hodometro TO authenticated;

REVOKE ALL ON FUNCTION public.frota_app_token_avistamentos() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.frota_app_token_avistamentos() TO authenticated;
REVOKE ALL ON FUNCTION public.frota_app_revogar_token_avistamentos(text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.frota_app_revogar_token_avistamentos(text) TO authenticated;
-- Única função liberada sem login: exige o token do aparelho.
REVOKE ALL ON FUNCTION public.frota_app_avistamentos_por_token(text, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.frota_app_avistamentos_por_token(text, jsonb) TO anon, authenticated;

REVOKE ALL ON FUNCTION public.frota_km_rastreado(uuid, timestamptz, timestamptz) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.frota_km_rastreado(uuid, timestamptz, timestamptz) TO authenticated;
REVOKE ALL ON FUNCTION public.frota_conferir_hodometro(uuid, timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.frota_conferir_hodometro(uuid, timestamptz) TO service_role;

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
  FOREACH v_mig IN ARRAY ARRAY['20261210000001_rastreamento_proprio_posicoes', '20261210000002_rastreamento_atribuicao_veiculo', '20261210000003_rastreamento_jornadas_concorrentes_avistamentos', '20261210000004_rastreamento_beacon_segundo_plano_hodometro'] LOOP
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
