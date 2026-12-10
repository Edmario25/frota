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
