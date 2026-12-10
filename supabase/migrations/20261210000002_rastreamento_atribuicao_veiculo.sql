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
