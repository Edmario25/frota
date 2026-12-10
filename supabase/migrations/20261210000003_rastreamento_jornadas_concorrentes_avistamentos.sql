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
