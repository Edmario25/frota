/**
 * Gravação no Supabase pela RPC frota_gateway_registrar_posicoes (service role).
 *
 * Usa a API REST direto (fetch nativo), sem dependência do supabase-js.
 */
import type { Posicao, Protocolo } from "./tipos.ts";

export interface RespostaBanco {
  ok: boolean;
  vinculado: boolean;
  novos?: number;
  duplicados?: number;
  descartados?: number;
}

export type Gravar = (imei: string, protocolo: Protocolo, pontos: Posicao[], ip?: string) => Promise<RespostaBanco>;

export function criarGravacaoSupabase(url: string, chaveServico: string, timeoutMs = 15_000): Gravar {
  const endpoint = `${url.replace(/\/$/, "")}/rest/v1/rpc/frota_gateway_registrar_posicoes`;
  return async (imei, protocolo, pontos, ip) => {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetch(endpoint, {
        method: "POST",
        headers: {
          apikey: chaveServico,
          Authorization: `Bearer ${chaveServico}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ p_imei: imei, p_protocolo: protocolo, p_pontos: pontos, p_ip: ip ?? null }),
        signal: ctrl.signal,
      });
      if (!res.ok) {
        const txt = await res.text().catch(() => res.statusText);
        throw new Error(`Supabase ${res.status}: ${txt.slice(0, 300)}`);
      }
      return (await res.json()) as RespostaBanco;
    } finally {
      clearTimeout(timer);
    }
  };
}

/**
 * Fila de reenvio para o GT06: o protocolo não confirma posição, então se o
 * banco cair o gateway segura os pontos em memória e tenta de novo.
 * (Teltonika não precisa: sem ACK o próprio rastreador guarda e reenvia.)
 */
export class FilaReenvio {
  private itens: { imei: string; protocolo: Protocolo; pontos: Posicao[]; ip?: string }[] = [];
  private total = 0;
  private gravar: Gravar;
  private limite: number;
  descartadosPorLimite = 0;

  constructor(gravar: Gravar, limitePontos = 200_000) {
    this.gravar = gravar;
    this.limite = limitePontos;
  }

  get pendentes() { return this.total; }

  adicionar(imei: string, protocolo: Protocolo, pontos: Posicao[], ip?: string) {
    this.itens.push({ imei, protocolo, pontos, ip });
    this.total += pontos.length;
    while (this.total > this.limite && this.itens.length) {
      const fora = this.itens.shift()!;
      this.total -= fora.pontos.length;
      this.descartadosPorLimite += fora.pontos.length;
    }
  }

  /** Tenta esvaziar em ordem; para no primeiro erro. */
  async drenar(): Promise<number> {
    let enviados = 0;
    while (this.itens.length) {
      const i = this.itens[0];
      await this.gravar(i.imei, i.protocolo, i.pontos, i.ip);
      this.itens.shift();
      this.total -= i.pontos.length;
      enviados += i.pontos.length;
    }
    return enviados;
  }
}
