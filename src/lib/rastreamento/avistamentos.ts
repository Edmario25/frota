/**
 * Beacon de veículo visto pelo celular SEM jornada aberta.
 *
 * Sem jornada, o app procura os beacons da frota toda. Ao ver um:
 *   • sugere "Iniciar jornada neste veículo?" (check-in pelo beacon);
 *   • guarda o avistamento (com a velocidade do GPS) numa fila offline e envia
 *     para `frota_app_registrar_avistamentos` — o servidor avisa o gestor se o
 *     veículo estava andando sem nenhuma jornada aberta.
 *
 * Puro e sem dependências (testado em scripts/test-rastreamento-avistamentos.mjs).
 */

export interface Avistamento {
  uid: string;
  vehicle_id: string;
  t: string;
  ms: number;
  lat: number | null;
  lon: number | null;
  kmh: number | null;
  rssi: number | null;
}

export interface Guardar {
  getItem(k: string): string | null;
  setItem(k: string, v: string): void;
}

export const LIMITES_AVISTAMENTO = {
  maxFila: 500,
  idadeMaxMs: 7 * 24 * 3600_000,
  registrarCadaMs: 60_000,          // 1 avistamento por veículo por minuto
  adiarSugestaoMs: 30 * 60_000,     // "Agora não" esconde a sugestão daquele veículo por 30 min
  sugestaoValidaMs: 3 * 60_000,     // sugestão some se o beacon não for mais visto
};

/** Fila offline em localStorage (poucos itens; não precisa de IndexedDB). */
export class FilaAvistamentos {
  private readonly guardar: Guardar;
  private readonly chave: string;

  constructor(guardar: Guardar, chave = "rastreamento_avistamentos") {
    this.guardar = guardar;
    this.chave = chave;
  }

  ler(): Avistamento[] {
    try {
      const v = JSON.parse(this.guardar.getItem(this.chave) ?? "[]");
      return Array.isArray(v) ? v : [];
    } catch {
      return [];
    }
  }

  private gravar(lista: Avistamento[]) {
    try { this.guardar.setItem(this.chave, JSON.stringify(lista)); } catch { /* cheio: perde o avistamento */ }
  }

  adicionar(a: Avistamento, agora = Date.now()) {
    const lista = this.ler().filter((x) => agora - x.ms <= LIMITES_AVISTAMENTO.idadeMaxMs);
    lista.push(a);
    lista.sort((x, y) => x.ms - y.ms);
    this.gravar(lista.slice(-LIMITES_AVISTAMENTO.maxFila));
  }

  pendentes(limite = 200): Avistamento[] {
    return this.ler().slice(0, limite);
  }

  remover(uids: string[]) {
    const fora = new Set(uids);
    this.gravar(this.ler().filter((a) => !fora.has(a.uid)));
  }

  get tamanho() { return this.ler().length; }
}

/** Decide quando registrar e quando sugerir a jornada, por veículo. */
export class ControleAvistamento {
  private ultimoRegistro = new Map<string, number>();
  private adiadoAte = new Map<string, number>();
  private vistoEm = new Map<string, number>();

  /** Beacon do veículo visto agora. */
  visto(vehicleId: string, ms: number): { registrar: boolean } {
    this.vistoEm.set(vehicleId, ms);
    const ultimo = this.ultimoRegistro.get(vehicleId);
    if (ultimo != null && ms - ultimo < LIMITES_AVISTAMENTO.registrarCadaMs) return { registrar: false };
    this.ultimoRegistro.set(vehicleId, ms);
    return { registrar: true };
  }

  /** "Agora não": não sugere este veículo por 30 min. */
  adiar(vehicleId: string, ms: number) {
    this.adiadoAte.set(vehicleId, ms + LIMITES_AVISTAMENTO.adiarSugestaoMs);
  }

  /**
   * Veículo a sugerir agora: visto há pouco e não adiado. Com vários, o mais
   * recente (o motorista está nele ou ao lado).
   */
  sugestao(ms: number): string | null {
    let melhor: string | null = null;
    let melhorMs = -Infinity;
    for (const [v, visto] of this.vistoEm) {
      if (ms - visto > LIMITES_AVISTAMENTO.sugestaoValidaMs) continue;
      if ((this.adiadoAte.get(v) ?? 0) > ms) continue;
      if (visto > melhorMs) { melhor = v; melhorMs = visto; }
    }
    return melhor;
  }

  limpar() {
    this.vistoEm.clear();
  }
}
