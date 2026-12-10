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
