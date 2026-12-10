/**
 * Fila offline do rastreamento do App Motorista.
 *
 * O celular grava cada posição aqui primeiro, com ou sem sinal. O sincronizador
 * envia em lotes (até 500, uma jornada por lote, mais antigos primeiro) e só
 * apaga da fila o que o servidor confirmou — aceito, duplicado ou descartado.
 * Falha de rede não perde nada: espera com backoff e tenta de novo.
 *
 * Este arquivo não importa nada do app (nem alias `@/`), para poder ser testado
 * direto no Node: `node scripts/test-rastreamento-fila.mjs`.
 */

export interface PontoFila {
  uid: string;            // UUID gerado no aparelho: chave de deduplicação no servidor
  sessao_id: string;
  ms: number;             // hora do GPS em epoch ms (ordenação)
  t: string;              // a mesma hora em ISO, como vai para o servidor
  lat: number;
  lon: number;
  kmh: number | null;
  rumo: number | null;
  precisao: number | null;
  alt: number | null;
  /** Vínculo com o veículo (ver atribuicao.ts). Ausente = confirmada. */
  atribuicao?: "confirmada" | "nao_confirmada" | "pessoal";
}

/** Evento da jornada (estacionou, respondeu, beacon...) para o servidor. */
export interface EventoFila {
  uid: string;
  sessao_id: string;
  ms: number;
  tipo: string;
  t: string;
  de: string | null;
  ate: string | null;
  lat: number | null;
  lon: number | null;
  detalhes?: Record<string, unknown>;
}

export interface SessaoFila {
  id: string;
  vehicle_id: string;
  placa?: string | null;
  user_id: string;
  iniciada_em: string;
  encerrada_em: string | null;
  dispositivo?: Record<string, unknown>;
  /** O servidor já conhece a jornada (vínculo conferido). */
  confirmada?: boolean;
  /** Como o motorista se vinculou ao veículo: veículo atribuído ou QR lido. */
  checkin?: "atribuido" | "qr" | "beacon";
  /** Encerrada sozinha: "parado", "fim_turno". */
  encerramento_motivo?: string | null;
  /** KM do painel digitado pelo motorista (conferência de hodômetro). */
  km_inicio?: number | null;
  km_fim?: number | null;
}

export interface ArmazemRastreamento {
  adicionarPonto(p: PontoFila): Promise<void>;
  /** Mais antigos primeiro (por `ms`). */
  pontosMaisAntigos(limite: number): Promise<PontoFila[]>;
  removerPontos(uids: string[]): Promise<void>;
  contarPontos(): Promise<number>;
  contarPontosDaSessao(sessaoId: string): Promise<number>;
  removerPontosDaSessao(sessaoId: string): Promise<number>;
  /** Remove pontos medidos antes de `ms`. Devolve quantos saíram. */
  podarAntesDe(ms: number): Promise<number>;
  /** Mantém só os `max` mais recentes. Devolve quantos saíram. */
  podarExcedente(max: number): Promise<number>;
  salvarSessao(s: SessaoFila): Promise<void>;
  obterSessao(id: string): Promise<SessaoFila | undefined>;
  listarSessoes(): Promise<SessaoFila[]>;
  removerSessao(id: string): Promise<void>;
  /** Troca a atribuição dos pontos ainda na fila: só os não confirmados, entre de e ate (ms). */
  reatribuirPontos(sessaoId: string, de: number, ate: number, atribuicao: "confirmada" | "pessoal"): Promise<number>;
  adicionarEvento(e: EventoFila): Promise<void>;
  /** Eventos da jornada, mais antigos primeiro. */
  eventosDaSessao(sessaoId: string, limite: number): Promise<EventoFila[]>;
  removerEventos(uids: string[]): Promise<void>;
  contarEventosDaSessao(sessaoId: string): Promise<number>;
}

export interface RespostaLote {
  aceitos: string[];
  duplicados: string[];
  descartados: { uid: string; motivo: string }[];
  eventosAceitos?: string[];
  eventosDescartados?: { uid: string; motivo: string }[];
}

/** Payload da jornada como a RPC `frota_app_enviar_posicoes` espera. */
export interface SessaoPayload {
  id: string;
  vehicle_id: string;
  iniciada_em: string;
  encerrada_em: string | null;
  dispositivo?: Record<string, unknown>;
  checkin?: "atribuido" | "qr" | "beacon";
  encerramento_motivo?: string | null;
  km_inicio?: number | null;
  km_fim?: number | null;
  /** Caminho da foto do painel no Storage (preenchido quando a foto sobe). */
  km_inicio_foto?: string;
  km_fim_foto?: string;
}

export type EventoPayload = Omit<EventoFila, "sessao_id" | "ms">;

export type EnviarLote = (
  sessao: SessaoPayload,
  pontos: Omit<PontoFila, "sessao_id" | "ms">[],
  eventos?: EventoPayload[],
) => Promise<RespostaLote>;

/**
 * Recusa que não muda tentando de novo (ex.: veículo não vinculado ao
 * motorista). A jornada e seus pontos saem da fila para não travar as outras.
 */
export class ErroDefinitivo extends Error {}

export const LIMITES_PADRAO = {
  loteMax: 500,
  eventosLoteMax: 200,
  idadeMaxMs: 7 * 24 * 3600_000,   // 7 dias sem conseguir enviar: descarta
  pontosMax: 50_000,               // ~7 dias de jornada contínua a cada 15 s
  backoffBaseMs: 5_000,
  backoffMaxMs: 5 * 60_000,
};
export type Limites = typeof LIMITES_PADRAO;

export interface ResultadoSincronizacao {
  enviados: number;
  pendentes: number;
  podados: number;
  erro?: string;
  adiado?: boolean;
}

export class Sincronizador {
  falhasSeguidas = 0;
  proximaTentativaEm = 0;
  ultimaSincronizacaoEm: number | null = null;
  ultimoErro: string | null = null;
  private emAndamento: Promise<ResultadoSincronizacao> | null = null;
  private readonly limites: Limites;
  private readonly agora: () => number;
  private readonly armazem: ArmazemRastreamento;
  private readonly enviar: EnviarLote;

  constructor(
    armazem: ArmazemRastreamento,
    enviar: EnviarLote,
    opcoes: { agora?: () => number; limites?: Partial<Limites> } = {},
  ) {
    this.armazem = armazem;
    this.enviar = enviar;
    this.limites = { ...LIMITES_PADRAO, ...opcoes.limites };
    this.agora = opcoes.agora ?? Date.now;
  }

  /** Uma sincronização por vez; chamadas concorrentes recebem a mesma promessa. */
  sincronizar(opcoes: { forcar?: boolean } = {}): Promise<ResultadoSincronizacao> {
    if (this.emAndamento) return this.emAndamento;
    this.emAndamento = this.executar(opcoes.forcar ?? false).finally(() => {
      this.emAndamento = null;
    });
    return this.emAndamento;
  }

  private falhou(mensagem: string) {
    this.falhasSeguidas += 1;
    const espera = Math.min(
      this.limites.backoffMaxMs,
      this.limites.backoffBaseMs * 2 ** (this.falhasSeguidas - 1),
    );
    this.proximaTentativaEm = this.agora() + espera;
    this.ultimoErro = mensagem;
  }

  private ok() {
    this.falhasSeguidas = 0;
    this.proximaTentativaEm = 0;
    this.ultimoErro = null;
    this.ultimaSincronizacaoEm = this.agora();
  }

  private payload(s: SessaoFila): SessaoPayload {
    return {
      id: s.id,
      vehicle_id: s.vehicle_id,
      iniciada_em: s.iniciada_em,
      encerrada_em: s.encerrada_em,
      dispositivo: s.dispositivo,
      checkin: s.checkin ?? "atribuido",
      encerramento_motivo: s.encerramento_motivo ?? null,
      km_inicio: s.km_inicio ?? null,
      km_fim: s.km_fim ?? null,
    };
  }

  /** Tenta um envio. Devolve false se deve parar a rodada. */
  private async enviarComTratamento(
    sessao: SessaoFila,
    pontos: PontoFila[],
    eventos: EventoFila[] = [],
  ): Promise<RespostaLote | "parar" | "descartada"> {
    try {
      return await this.enviar(
        this.payload(sessao),
        pontos.map(({ sessao_id: _s, ms: _m, ...resto }) => ({ ...resto, atribuicao: resto.atribuicao ?? "confirmada" })),
        eventos.map(({ sessao_id: _s, ms: _m, ...resto }) => resto),
      );
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (e instanceof ErroDefinitivo) {
        await this.armazem.removerPontosDaSessao(sessao.id);
        await this.armazem.removerEventos(
          (await this.armazem.eventosDaSessao(sessao.id, Number.MAX_SAFE_INTEGER)).map((e) => e.uid),
        );
        await this.armazem.removerSessao(sessao.id);
        this.ultimoErro = msg;
        return "descartada";
      }
      this.falhou(msg);
      return "parar";
    }
  }

  private async executar(forcar: boolean): Promise<ResultadoSincronizacao> {
    const agora = this.agora();
    if (!forcar && agora < this.proximaTentativaEm) {
      return { enviados: 0, pendentes: await this.armazem.contarPontos(), podados: 0, adiado: true };
    }

    let podados = await this.armazem.podarAntesDe(agora - this.limites.idadeMaxMs);
    podados += await this.armazem.podarExcedente(this.limites.pontosMax);

    let enviados = 0;
    const sessoes = new Map((await this.armazem.listarSessoes()).map((s) => [s.id, s]));

    // 1. Jornadas novas: apresenta ao servidor (confere o vínculo cedo, mesmo
    //    antes do primeiro ponto, para o motorista saber já se algo está errado).
    for (const s of sessoes.values()) {
      if (s.confirmada) continue;
      const r = await this.enviarComTratamento(s, []);
      if (r === "parar") return this.resultado(enviados, podados);
      if (r === "descartada") { sessoes.delete(s.id); continue; }
      s.confirmada = true;
      await this.armazem.salvarSessao(s);
    }

    // 2. Pontos, mais antigos primeiro, uma jornada por lote.
    for (;;) {
      const candidatos = await this.armazem.pontosMaisAntigos(this.limites.loteMax);
      if (candidatos.length === 0) break;

      const sessaoId = candidatos[0].sessao_id;
      const lote = candidatos.filter((p) => p.sessao_id === sessaoId);
      const sessao = sessoes.get(sessaoId);

      if (!sessao) {
        // Ponto sem jornada (não deveria existir): não há como enviar.
        await this.armazem.removerPontos(lote.map((p) => p.uid));
        podados += lote.length;
        continue;
      }

      const r = await this.enviarComTratamento(sessao, lote);
      if (r === "parar") return this.resultado(enviados, podados);
      if (r === "descartada") { sessoes.delete(sessaoId); continue; }

      const confirmados = new Set([
        ...r.aceitos,
        ...r.duplicados,
        ...r.descartados.map((d) => d.uid),
      ]);
      const remover = lote.filter((p) => confirmados.has(p.uid)).map((p) => p.uid);
      if (remover.length === 0) {
        // Servidor respondeu sem confirmar nada do lote: não insiste em laço.
        this.falhou("Servidor não confirmou o lote enviado.");
        return this.resultado(enviados, podados);
      }
      await this.armazem.removerPontos(remover);
      enviados += r.aceitos.length;
    }

    // 3. Eventos, depois dos pontos: a confirmação ("Sim", beacon) alcança no
    //    servidor os pontos que já chegaram; os que ainda estavam na fila já
    //    saíram com a atribuição trocada aqui no aparelho.
    for (const s of sessoes.values()) {
      for (;;) {
        const eventos = await this.armazem.eventosDaSessao(s.id, this.limites.eventosLoteMax);
        if (eventos.length === 0) break;
        const r = await this.enviarComTratamento(s, [], eventos);
        if (r === "parar") return this.resultado(enviados, podados);
        if (r === "descartada") break;
        const feitos = new Set([
          ...(r.eventosAceitos ?? []),
          ...(r.eventosDescartados ?? []).map((d) => d.uid),
        ]);
        const remover = eventos.filter((e) => feitos.has(e.uid)).map((e) => e.uid);
        if (remover.length === 0) {
          this.falhou("Servidor não confirmou os eventos enviados.");
          return this.resultado(enviados, podados);
        }
        await this.armazem.removerEventos(remover);
      }
    }

    // 4. Encerramentos: jornada fechada e sem nada pendente → avisa e esquece.
    for (const s of sessoes.values()) {
      if (!s.encerrada_em) continue;
      if ((await this.armazem.contarPontosDaSessao(s.id)) > 0) continue;
      if ((await this.armazem.contarEventosDaSessao(s.id)) > 0) continue;
      const r = await this.enviarComTratamento(s, []);
      if (r === "parar") return this.resultado(enviados, podados);
      if (r !== "descartada") await this.armazem.removerSessao(s.id);
    }

    this.ok();
    return this.resultado(enviados, podados);
  }

  private async resultado(enviados: number, podados: number): Promise<ResultadoSincronizacao> {
    return {
      enviados,
      podados,
      pendentes: await this.armazem.contarPontos(),
      erro: this.ultimoErro ?? undefined,
    };
  }
}

// ─── Filtro de coleta ────────────────────────────────────────────────────────

export interface Leitura {
  ms: number;
  lat: number;
  lon: number;
  precisao: number | null;
}

export const COLETA = {
  intervaloMinMs: 15_000,      // parado ou devagar: um ponto a cada 15 s no máximo
  distanciaMinM: 50,           // andando: ponto a cada 50 m...
  intervaloEmMovimentoMs: 5_000, // ...mas não mais que um a cada 5 s
  precisaoMaxM: 100,
};

export function distanciaMetros(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const r = 6371000;
  const rad = Math.PI / 180;
  const dLat = (lat2 - lat1) * rad;
  const dLon = (lon2 - lon1) * rad;
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(dLon / 2) ** 2;
  return 2 * r * Math.asin(Math.sqrt(a));
}

/**
 * Decide se a leitura nova vira ponto. Parado, o plugin quase não emite (filtro
 * de distância nativo); andando, guarda a cada 50 m sem passar de 1 a cada 5 s,
 * o que dá amostras suficientes para as zonas de velocidade (mín. 2 em 3 s).
 */
export function deveGuardar(anterior: Leitura | null, nova: Leitura): boolean {
  if (nova.precisao != null && nova.precisao > COLETA.precisaoMaxM) return false;
  if (!anterior) return true;
  const dt = nova.ms - anterior.ms;
  if (dt <= 0) return false;
  if (dt >= COLETA.intervaloMinMs) return true;
  return (
    dt >= COLETA.intervaloEmMovimentoMs &&
    distanciaMetros(anterior.lat, anterior.lon, nova.lat, nova.lon) >= COLETA.distanciaMinM
  );
}

// ─── Armazém em memória (testes e navegador sem IndexedDB) ───────────────────

export class ArmazemMemoria implements ArmazemRastreamento {
  pontos = new Map<string, PontoFila>();
  sessoes = new Map<string, SessaoFila>();
  eventos = new Map<string, EventoFila>();

  private ordenados() {
    return [...this.pontos.values()].sort((a, b) => a.ms - b.ms);
  }
  async adicionarPonto(p: PontoFila) { this.pontos.set(p.uid, { ...p }); }
  async pontosMaisAntigos(limite: number) { return this.ordenados().slice(0, limite); }
  async removerPontos(uids: string[]) { for (const u of uids) this.pontos.delete(u); }
  async contarPontos() { return this.pontos.size; }
  async contarPontosDaSessao(id: string) {
    return [...this.pontos.values()].filter((p) => p.sessao_id === id).length;
  }
  async removerPontosDaSessao(id: string) {
    let n = 0;
    for (const [u, p] of this.pontos) if (p.sessao_id === id) { this.pontos.delete(u); n++; }
    return n;
  }
  async podarAntesDe(ms: number) {
    let n = 0;
    for (const [u, p] of this.pontos) if (p.ms < ms) { this.pontos.delete(u); n++; }
    return n;
  }
  async podarExcedente(max: number) {
    const ord = this.ordenados();
    const sobra = ord.length - max;
    if (sobra <= 0) return 0;
    for (const p of ord.slice(0, sobra)) this.pontos.delete(p.uid);
    return sobra;
  }
  async salvarSessao(s: SessaoFila) { this.sessoes.set(s.id, { ...s }); }
  async obterSessao(id: string) { const s = this.sessoes.get(id); return s ? { ...s } : undefined; }
  async listarSessoes() { return [...this.sessoes.values()].map((s) => ({ ...s })); }
  async removerSessao(id: string) { this.sessoes.delete(id); }
  async reatribuirPontos(sessaoId: string, de: number, ate: number, atribuicao: "confirmada" | "pessoal") {
    let n = 0;
    for (const p of this.pontos.values()) {
      if (p.sessao_id === sessaoId && p.atribuicao === "nao_confirmada" && p.ms >= de && p.ms <= ate) {
        p.atribuicao = atribuicao;
        n++;
      }
    }
    return n;
  }
  async adicionarEvento(e: EventoFila) { this.eventos.set(e.uid, { ...e }); }
  async eventosDaSessao(sessaoId: string, limite: number) {
    return [...this.eventos.values()]
      .filter((e) => e.sessao_id === sessaoId)
      .sort((a, b) => a.ms - b.ms)
      .slice(0, limite)
      .map((e) => ({ ...e }));
  }
  async removerEventos(uids: string[]) { for (const u of uids) this.eventos.delete(u); }
  async contarEventosDaSessao(sessaoId: string) {
    return [...this.eventos.values()].filter((e) => e.sessao_id === sessaoId).length;
  }
}
