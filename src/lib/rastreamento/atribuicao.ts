/**
 * Vínculo celular ↔ veículo durante a jornada (máquina de estados do app).
 *
 * O GPS é do celular, não do veículo. Se o motorista estaciona e sai de carona
 * com o celular no bolso, os pontos não podem virar KM, zona ou infração do
 * veículo. Cada ponto sai daqui com uma atribuição:
 *
 *   confirmada     — o celular está no veículo (conta KM, zonas e infrações)
 *   nao_confirmada — o celular se moveu depois de estacionar e o motorista ainda
 *                    não respondeu "estou dirigindo?" (gravado, fora das contas)
 *   pessoal        — o motorista não está no veículo (a pé, carona, outro carro)
 *
 * Estados:
 *
 *   dirigindo ──(parado > parada_min)──▶ estacionado
 *   estacionado ──(≥ 15 km/h, > 50 m da vaga)──▶ movendo_nao_confirmado  [pergunta]
 *   movendo_nao_confirmado ──Sim──▶ dirigindo        (trecho confirmado de trás para frente)
 *   movendo_nao_confirmado ──Não──▶ pessoal          (trecho é do motorista, veículo fica na vaga)
 *   movendo_nao_confirmado ──sem resposta, > raio_carona da vaga──▶ pessoal (carona presumida + alerta)
 *   movendo_nao_confirmado ──sem resposta, perto da vaga──▶ continua, alerta "sem resposta" ao gestor
 *   pessoal ──(volta a ≤ 100 m da vaga)──▶ estacionado
 *   qualquer ──"Estou dirigindo"──▶ dirigindo
 *
 * Com beacon Bluetooth no veículo (e já visto nesta jornada), o beacon decide
 * sem perguntar: visto há ≤ 2 min → confirmada; sumiu há > 2 min → pessoal.
 * Beacon sem sinal por 2 h (ou nunca visto com o veículo andando) → volta para
 * a pergunta e avisa o gestor uma vez ("beacon sem sinal").
 *
 * Também encerra a jornada sozinho: estacionado há `encerrar_parado_h` horas
 * ou passado o fim do turno (sem estar dirigindo), com aviso 15 min antes.
 *
 * Puro e sem dependências (testado no Node: scripts/test-rastreamento-atribuicao.mjs).
 * O contexto é JSON simples para o app guardar e retomar depois de reiniciar.
 */

export type Atribuicao = "confirmada" | "nao_confirmada" | "pessoal";
export type EstadoAtribuicao = "dirigindo" | "estacionado" | "movendo_nao_confirmado" | "pessoal";

export type TipoEvento =
  | "estacionado" | "movimento" | "confirmado" | "confirmado_beacon" | "negado"
  | "carona_presumida" | "sem_resposta" | "beacon_perdido" | "beacon_sem_sinal"
  | "encerramento_automatico" | "retomada_manual";

export interface EventoAtribuicao {
  uid: string;
  tipo: TipoEvento;
  ms: number;
  de: number | null;
  ate: number | null;
  lat: number | null;
  lon: number | null;
  detalhes?: Record<string, unknown>;
}

export type Acao =
  | { tipo: "evento"; evento: EventoAtribuicao }
  /** Troca a atribuição dos pontos ainda na fila do aparelho (só os não confirmados). */
  | { tipo: "reatribuir"; de: number; ate: number; atribuicao: "confirmada" | "pessoal" }
  | { tipo: "perguntar"; desde: number }
  | { tipo: "fechar_pergunta" }
  | { tipo: "avisar_encerramento"; motivo: MotivoEncerramento; em: number }
  | { tipo: "encerrar"; motivo: MotivoEncerramento };

export type MotivoEncerramento = "parado" | "fim_turno";

export interface ConfigAtribuicao {
  parada_min: number;          // minutos sem sair de 50 m = estacionado
  resposta_min: number;        // minutos para responder antes de alertar / presumir carona
  raio_carona_m: number;       // longe assim da vaga sem resposta = carona
  encerrar_parado_h: number;   // 0 = não encerra por tempo parado
  fim_turno: string | null;    // "HH:MM" no horário do aparelho; null = sem fim de turno
  /** Há beacon cadastrado E o scanner Bluetooth está rodando. */
  beacon: boolean;
}

export const CONFIG_PADRAO: ConfigAtribuicao = {
  parada_min: 5,
  resposta_min: 10,
  raio_carona_m: 300,
  encerrar_parado_h: 4,
  fim_turno: null,
  beacon: false,
};

export const LIMIARES = {
  raioParadaM: 50,               // dentro disto o veículo "não saiu do lugar"
  velocidadeVeiculoKmh: 15,      // acima disto o celular está num veículo
  raioRetornoM: 100,             // voltou para perto da vaga
  beaconPresenteMs: 2 * 60_000,  // visto há até 2 min = no veículo
  beaconRecenteMs: 45_000,       // visto há até 45 s = decide uma saída da vaga na hora
  beaconSemSinalMs: 2 * 3600_000,
  beaconNuncaVistoMs: 10 * 60_000, // jornada andando há 10 min sem nunca ver o beacon
  avisoEncerramentoMs: 15 * 60_000,
};

export interface Posicao { lat: number; lon: number; ms: number }

export interface ContextoAtribuicao {
  estado: EstadoAtribuicao;
  inicioMs: number;
  /** Último lugar onde o celular "chegou" (> 50 m do anterior): mede o tempo parado. */
  ancora: Posicao | null;
  /** Onde e quando o veículo ficou estacionado. */
  vaga: Posicao | null;
  /** Início do trecho não confirmado (ou pessoal) atual. */
  trechoDesde: number | null;
  perguntaAberta: boolean;
  alertouSemResposta: boolean;
  ultima: (Posicao & { kmh: number | null }) | null;
  beaconVistoEm: number | null;
  /** Posição do celular na última vez que viu o beacon (= onde o veículo está). */
  beaconPos: Posicao | null;
  alertouBeaconSemSinal: boolean;
  avisouParado: boolean;
  avisouTurno: boolean;
  encerrado: boolean;
}

export interface LeituraAtribuicao {
  ms: number;
  lat: number;
  lon: number;
  kmh: number | null;
}

export interface Opcoes {
  uid?: () => string;
  /** Minuto do dia (0–1439) no fuso do aparelho. Injetável nos testes. */
  minutoDoDia?: (ms: number) => number;
}

// ─── utilidades ──────────────────────────────────────────────────────────────

function distancia(a: { lat: number; lon: number }, b: { lat: number; lon: number }): number {
  const r = 6371000;
  const rad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * rad;
  const dLon = (b.lon - a.lon) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLon / 2) ** 2;
  return 2 * r * Math.asin(Math.sqrt(h));
}

const uidPadrao = () =>
  (globalThis as any).crypto?.randomUUID?.() ?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;

const minutoLocal = (ms: number) => {
  const d = new Date(ms);
  return d.getHours() * 60 + d.getMinutes();
};

function minutosDe(hhmm: string | null): number | null {
  if (!hhmm) return null;
  const m = /^(\d{1,2}):(\d{2})/.exec(hhmm);
  if (!m) return null;
  const v = Number(m[1]) * 60 + Number(m[2]);
  return v >= 0 && v < 1440 ? v : null;
}

/** Primeiro fim de turno depois do início da jornada (ms), ou null. */
export function prazoFimTurno(inicioMs: number, fim: string | null, minutoDoDia = minutoLocal): number | null {
  const alvo = minutosDe(fim);
  if (alvo == null) return null;
  const agoraMin = minutoDoDia(inicioMs);
  const falta = ((alvo - agoraMin + 1440) % 1440) || 1440;
  // Arredonda para o minuto cheio do alvo (descarta os segundos do início).
  return inicioMs - (inicioMs % 60_000) + falta * 60_000;
}

export function novoContexto(inicioMs: number): ContextoAtribuicao {
  return {
    estado: "dirigindo",
    inicioMs,
    ancora: null,
    vaga: null,
    trechoDesde: null,
    perguntaAberta: false,
    alertouSemResposta: false,
    ultima: null,
    beaconVistoEm: null,
    beaconPos: null,
    alertouBeaconSemSinal: false,
    avisouParado: false,
    avisouTurno: false,
    encerrado: false,
  };
}

// ─── máquina ─────────────────────────────────────────────────────────────────

export interface Resultado {
  ctx: ContextoAtribuicao;
  acoes: Acao[];
}

export interface ResultadoLeitura extends Resultado {
  atribuicao: Atribuicao;
}

class Passo {
  ctx: ContextoAtribuicao;
  acoes: Acao[] = [];
  cfg: ConfigAtribuicao;
  op: Required<Opcoes>;

  constructor(ctx: ContextoAtribuicao, cfg: ConfigAtribuicao, op: Opcoes) {
    this.ctx = { ...ctx };
    this.cfg = cfg;
    this.op = { uid: op.uid ?? uidPadrao, minutoDoDia: op.minutoDoDia ?? minutoLocal };
  }

  evento(tipo: TipoEvento, ms: number, extra: Partial<Omit<EventoAtribuicao, "uid" | "tipo" | "ms">> = {}) {
    const pos = this.ctx.ultima;
    this.acoes.push({
      tipo: "evento",
      evento: {
        uid: this.op.uid(),
        tipo,
        ms,
        de: extra.de ?? null,
        ate: extra.ate ?? null,
        lat: extra.lat ?? pos?.lat ?? null,
        lon: extra.lon ?? pos?.lon ?? null,
        ...(extra.detalhes ? { detalhes: extra.detalhes } : {}),
      },
    });
  }

  fecharPergunta() {
    if (this.ctx.perguntaAberta) {
      this.ctx.perguntaAberta = false;
      this.acoes.push({ tipo: "fechar_pergunta" });
    }
  }

  irDirigindo(ms: number) {
    const c = this.ctx;
    c.estado = "dirigindo";
    c.trechoDesde = null;
    c.vaga = null;
    c.alertouSemResposta = false;
    c.avisouParado = false;
    c.ancora = c.ultima ? { lat: c.ultima.lat, lon: c.ultima.lon, ms } : null;
    this.fecharPergunta();
  }

  /** Trecho não confirmado vira confirmado (Sim, beacon voltou, "Estou dirigindo"). */
  confirmar(tipo: "confirmado" | "confirmado_beacon" | "retomada_manual", ms: number) {
    const de = this.ctx.trechoDesde ?? ms;
    this.evento(tipo, ms, { de, ate: ms });
    this.acoes.push({ tipo: "reatribuir", de, ate: ms, atribuicao: "confirmada" });
    this.irDirigindo(ms);
  }

  /** Trecho não confirmado vira do motorista; o veículo fica na vaga. */
  tornarPessoal(tipo: "negado" | "carona_presumida" | "beacon_perdido", ms: number, de: number) {
    const c = this.ctx;
    this.evento(tipo, ms, { de, ate: ms });
    this.acoes.push({ tipo: "reatribuir", de, ate: ms, atribuicao: "pessoal" });
    c.estado = "pessoal";
    c.trechoDesde = de;
    this.fecharPergunta();
  }

  saiuDaVaga(_ms: number): boolean {
    const c = this.ctx;
    return !c.vaga || !c.ultima || distancia(c.vaga, c.ultima) > LIMIARES.raioParadaM;
  }

  /** Estacionado e começou a andar em velocidade de veículo. */
  iniciarMovimento(ms: number, perguntar: boolean) {
    const c = this.ctx;
    c.estado = "movendo_nao_confirmado";
    c.trechoDesde = ms;
    c.alertouSemResposta = false;
    this.evento("movimento", ms, { de: ms });
    if (perguntar) {
      c.perguntaAberta = true;
      this.acoes.push({ tipo: "perguntar", desde: ms });
    }
  }

  modoBeacon(ms: number): boolean {
    const v = this.ctx.beaconVistoEm;
    return this.cfg.beacon && v != null && ms - v <= LIMIARES.beaconSemSinalMs;
  }

  beaconPresente(ms: number): boolean {
    const v = this.ctx.beaconVistoEm;
    return v != null && ms - v <= LIMIARES.beaconPresenteMs;
  }

  velocidade(l: LeituraAtribuicao): number {
    if (l.kmh != null && Number.isFinite(l.kmh)) return l.kmh;
    const u = this.ctx.ultima;
    if (!u || l.ms <= u.ms) return 0;
    return (distancia(u, l) / ((l.ms - u.ms) / 1000)) * 3.6;
  }

  /** Detecta parada enquanto dirige (âncora não muda há parada_min). */
  detectarParada(ms: number) {
    const c = this.ctx;
    if (c.estado !== "dirigindo" || !c.ancora) return;
    if (ms - c.ancora.ms < this.cfg.parada_min * 60_000) return;
    c.estado = "estacionado";
    c.vaga = { ...c.ancora };
    c.trechoDesde = null;
    this.evento("estacionado", ms, { de: c.vaga.ms, lat: c.vaga.lat, lon: c.vaga.lon });
  }

  atualizarAncora(l: LeituraAtribuicao) {
    const c = this.ctx;
    if (!c.ancora || distancia(c.ancora, l) > LIMIARES.raioParadaM) {
      c.ancora = { lat: l.lat, lon: l.lon, ms: l.ms };
    }
  }

  verificarBeaconSemSinal(ms: number, vel: number) {
    const c = this.ctx;
    if (!this.cfg.beacon || c.alertouBeaconSemSinal) return;
    const semSinal = c.beaconVistoEm == null
      ? ms - c.inicioMs >= LIMIARES.beaconNuncaVistoMs && vel >= LIMIARES.velocidadeVeiculoKmh
      : ms - c.beaconVistoEm > LIMIARES.beaconSemSinalMs;
    if (!semSinal) return;
    c.alertouBeaconSemSinal = true;
    this.evento("beacon_sem_sinal", ms, {
      de: c.beaconVistoEm ?? c.inicioMs, ate: ms,
      detalhes: { nunca_visto: c.beaconVistoEm == null },
    });
  }

  /** Prazo de resposta vencido: carona (longe da vaga) ou alerta ao gestor. */
  verificarResposta(ms: number) {
    const c = this.ctx;
    if (c.estado !== "movendo_nao_confirmado" || c.trechoDesde == null) return;
    if (ms - c.trechoDesde < this.cfg.resposta_min * 60_000) return;
    const longe = c.vaga && c.ultima && distancia(c.vaga, c.ultima) > this.cfg.raio_carona_m;
    if (longe) {
      this.tornarPessoal("carona_presumida", ms, c.trechoDesde);
    } else if (!c.alertouSemResposta) {
      c.alertouSemResposta = true;
      this.evento("sem_resposta", ms, { de: c.trechoDesde, ate: ms });
    }
  }

  verificarEncerramento(ms: number) {
    const c = this.ctx;
    if (c.encerrado) return;
    const parado = c.estado === "estacionado" || c.estado === "pessoal";
    const aviso = LIMIARES.avisoEncerramentoMs;

    const limiteParado = parado && c.vaga && this.cfg.encerrar_parado_h > 0
      ? c.vaga.ms + this.cfg.encerrar_parado_h * 3600_000
      : null;
    const limiteTurno = prazoFimTurno(c.inicioMs, this.cfg.fim_turno, this.op.minutoDoDia);

    if (limiteTurno != null && ms >= limiteTurno && parado) return this.encerrar("fim_turno", ms);
    if (limiteParado != null && ms >= limiteParado) return this.encerrar("parado", ms);

    if (limiteTurno != null && !c.avisouTurno && ms >= limiteTurno - aviso && ms < limiteTurno) {
      c.avisouTurno = true;
      this.acoes.push({ tipo: "avisar_encerramento", motivo: "fim_turno", em: limiteTurno });
    }
    if (limiteParado != null && !c.avisouParado && ms >= limiteParado - aviso) {
      c.avisouParado = true;
      this.acoes.push({ tipo: "avisar_encerramento", motivo: "parado", em: limiteParado });
    }
  }

  encerrar(motivo: MotivoEncerramento, ms: number) {
    this.ctx.encerrado = true;
    this.fecharPergunta();
    this.evento("encerramento_automatico", ms, { detalhes: { motivo } });
    this.acoes.push({ tipo: "encerrar", motivo });
  }

  /** Regras do beacon. Devolve a atribuição do ponto ou null se o beacon não decide. */
  aplicarBeacon(ms: number, vel: number): Atribuicao | null {
    const c = this.ctx;
    if (!this.modoBeacon(ms)) return null;

    if (this.beaconPresente(ms)) {
      // Visto agora há pouco: decide na hora.
      if (ms - c.beaconVistoEm! <= LIMIARES.beaconRecenteMs) {
        if (c.estado === "pessoal" || c.estado === "movendo_nao_confirmado") {
          this.confirmar("confirmado_beacon", ms);
        } else if (c.estado === "estacionado" && vel >= LIMIARES.velocidadeVeiculoKmh) {
          this.evento("confirmado_beacon", ms, { de: ms, ate: ms });
          this.irDirigindo(ms);
        }
        return c.estado === "estacionado" ? "pessoal" : "confirmada";
      }
      // Visto há 45 s–2 min: dirigindo segue valendo, mas uma saída da vaga
      // fica pendente até o próximo scan (pode ser o motorista indo de carona).
      if (c.estado === "dirigindo") return "confirmada";
      if (c.estado === "estacionado" && vel >= LIMIARES.velocidadeVeiculoKmh && this.saiuDaVaga(ms)) {
        this.iniciarMovimento(ms, false);
      }
      return c.estado === "movendo_nao_confirmado" ? "nao_confirmada" : "pessoal";
    }

    // Beacon sumiu há mais de 2 min: o motorista saiu do veículo.
    if (c.estado !== "pessoal") {
      const desde = c.beaconVistoEm!;
      if (!c.vaga) {
        c.vaga = c.beaconPos ? { ...c.beaconPos } : (c.ancora ? { ...c.ancora } : null);
      }
      this.tornarPessoal("beacon_perdido", ms, desde);
    }
    return "pessoal";
  }

  /** Regras sem beacon (ou beacon sem sinal). */
  aplicarSoftware(l: LeituraAtribuicao, vel: number): Atribuicao {
    const c = this.ctx;
    switch (c.estado) {
      case "dirigindo":
        return "confirmada";

      case "estacionado":
        if (this.saiuDaVaga(l.ms) && vel >= LIMIARES.velocidadeVeiculoKmh) {
          this.iniciarMovimento(l.ms, true);
          return "nao_confirmada";
        }
        return "pessoal";

      case "movendo_nao_confirmado":
        return "nao_confirmada";

      case "pessoal":
        if (c.vaga && distancia(c.vaga, l) <= LIMIARES.raioRetornoM && vel < LIMIARES.velocidadeVeiculoKmh) {
          c.estado = "estacionado";
          c.trechoDesde = null;
        }
        return "pessoal";
    }
  }

  resultado(): Resultado { return { ctx: this.ctx, acoes: this.acoes }; }
}

/** Nova posição do GPS: decide a atribuição do ponto e as transições. */
export function processarLeitura(
  ctx: ContextoAtribuicao,
  l: LeituraAtribuicao,
  cfg: ConfigAtribuicao,
  op: Opcoes = {},
): ResultadoLeitura {
  const p = new Passo(ctx, cfg, op);
  const vel = p.velocidade(l);
  p.ctx.ultima = { lat: l.lat, lon: l.lon, ms: l.ms, kmh: l.kmh };

  if (p.ctx.encerrado) return { ...p.resultado(), atribuicao: "pessoal" };

  p.verificarBeaconSemSinal(l.ms, vel);

  let atribuicao = p.aplicarBeacon(l.ms, vel) ?? p.aplicarSoftware(l, vel);

  // Andando com o beacon presente: mantém a âncora para detectar a próxima parada.
  if (p.ctx.estado === "dirigindo") {
    p.atualizarAncora(l);
    p.detectarParada(l.ms);
  }
  p.verificarResposta(l.ms);
  if (p.ctx.estado === "pessoal" && atribuicao === "nao_confirmada") atribuicao = "pessoal";
  p.verificarEncerramento(l.ms);
  return { ...p.resultado(), atribuicao };
}

/**
 * Relógio (a cada ~30 s). Parado, o plugin de GPS quase não emite, então
 * estacionar, prazo de resposta, beacon sumido e encerramento dependem disto.
 */
export function processarTick(ctx: ContextoAtribuicao, ms: number, cfg: ConfigAtribuicao, op: Opcoes = {}): Resultado {
  const p = new Passo(ctx, cfg, op);
  if (p.ctx.encerrado) return p.resultado();
  p.verificarBeaconSemSinal(ms, p.ctx.ultima?.kmh ?? 0);
  if (p.modoBeacon(ms) && !p.beaconPresente(ms)) p.aplicarBeacon(ms, 0);
  p.detectarParada(ms);
  p.verificarResposta(ms);
  p.verificarEncerramento(ms);
  return p.resultado();
}

/** O scanner Bluetooth viu o beacon do veículo. */
export function beaconVisto(ctx: ContextoAtribuicao, ms: number, cfg: ConfigAtribuicao, op: Opcoes = {}): Resultado {
  const p = new Passo(ctx, cfg, op);
  p.ctx.beaconVistoEm = Math.max(ms, p.ctx.beaconVistoEm ?? 0);
  if (p.ctx.ultima) p.ctx.beaconPos = { lat: p.ctx.ultima.lat, lon: p.ctx.ultima.lon, ms };
  if (p.ctx.encerrado || !cfg.beacon) return p.resultado();
  // Voltou ao veículo: confirma o trecho pendente sem perguntar.
  if (p.ctx.estado === "pessoal" || p.ctx.estado === "movendo_nao_confirmado") {
    const vel = p.ctx.ultima?.kmh ?? 0;
    if (p.ctx.estado === "movendo_nao_confirmado" || vel >= LIMIARES.velocidadeVeiculoKmh) {
      p.confirmar("confirmado_beacon", ms);
    } else {
      // Perto do veículo parado: volta a "estacionado" (sem KM até andar).
      p.ctx.estado = "estacionado";
      p.ctx.trechoDesde = null;
    }
  }
  return p.resultado();
}

/** Resposta do motorista à pergunta "Você está dirigindo o veículo?". */
export function responder(
  ctx: ContextoAtribuicao,
  resposta: "sim" | "nao",
  ms: number,
  cfg: ConfigAtribuicao,
  op: Opcoes = {},
): Resultado {
  const p = new Passo(ctx, cfg, op);
  const c = p.ctx;
  if (c.encerrado) return p.resultado();
  // Resposta atrasada (notificação velha, trecho já resolvido): só fecha a pergunta.
  // Carona presumida já saiu da conta; quem corrige é o gestor pelo alerta.
  if (c.estado !== "movendo_nao_confirmado") {
    p.fecharPergunta();
    return p.resultado();
  }
  if (resposta === "sim") p.confirmar("confirmado", ms);
  else p.tornarPessoal("negado", ms, c.trechoDesde ?? ms);
  return p.resultado();
}

/** Botão "Estou dirigindo" (o motorista assume o veículo de novo, de onde estiver). */
export function retomarManual(ctx: ContextoAtribuicao, ms: number, cfg: ConfigAtribuicao, op: Opcoes = {}): Resultado {
  const p = new Passo(ctx, cfg, op);
  if (p.ctx.encerrado || p.ctx.estado === "dirigindo") return p.resultado();
  // Só o trecho pendente (não confirmado) é confirmado; parado ou pessoal começa agora.
  if (p.ctx.estado !== "movendo_nao_confirmado") p.ctx.trechoDesde = null;
  p.confirmar("retomada_manual", ms);
  return p.resultado();
}

/** Texto curto do estado para a tela do motorista. */
export function descreverEstado(c: ContextoAtribuicao, cfg: ConfigAtribuicao, ms: number): string {
  switch (c.estado) {
    case "dirigindo": return "Dirigindo — trajeto contando para o veículo";
    case "estacionado": return "Veículo estacionado — trajeto pausado";
    case "movendo_nao_confirmado": return "Movimento sem confirmação — responda se está dirigindo";
    case "pessoal":
      return cfg.beacon && c.beaconVistoEm != null && ms - c.beaconVistoEm <= LIMIARES.beaconSemSinalMs
        ? "Longe do veículo (beacon fora de alcance) — trajeto não conta"
        : "Fora do veículo — trajeto não conta para o veículo";
  }
}
