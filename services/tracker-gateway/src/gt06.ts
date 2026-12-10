/**
 * Protocolo GT06 (Concox) — GT06, GT06N, J16 e clones.
 *
 * Quadro:
 *   78 78 | tam (1) | protocolo (1) | conteúdo | serial (2) | CRC (2) | 0D 0A
 *   79 79 | tam (2) | ...                                               (longo)
 * `tam` conta de protocolo até CRC. CRC-ITU (X-25) de `tam` até o serial.
 *
 * Mensagens tratadas:
 *   0x01 login (IMEI em BCD)                     → responde
 *   0x12 localização GPS+LBS                      → sem resposta
 *   0x22 localização (GT06N/J16, com ACC e flag de reenvio) → sem resposta
 *   0x16 / 0x26 alarme com GPS                    → responde
 *   0x13 heartbeat (status, ACC)                  → responde
 *   0x8A pedido de hora                           → responde com hora UTC
 * Outras: resposta genérica com o mesmo protocolo e serial (inofensivo; o
 * rastreador que não espera resposta ignora).
 *
 * Hora: o rastreador deve estar em GMT+0 (padrão de fábrica; comando SMS
 * "GMT,E,0,0#"). O banco trata tudo em UTC.
 */
import { crc16X25 } from "./crc.ts";
import type { Posicao } from "./tipos.ts";

export const GT06 = {
  LOGIN: 0x01,
  LOCALIZACAO: 0x12,
  HEARTBEAT: 0x13,
  ALARME: 0x16,
  LOCALIZACAO_2: 0x22,
  ALARME_2: 0x26,
  PEDIDO_HORA: 0x8a,
} as const;

const SEM_RESPOSTA = new Set<number>([GT06.LOCALIZACAO, GT06.LOCALIZACAO_2]);

export interface MensagemGt06 {
  protocolo: number;
  serial: number;
  imei?: string;
  posicao?: Posicao;
  ignicao?: boolean;
}

export function montarQuadro(protocolo: number, conteudo: Uint8Array, serial: number): Buffer {
  const tam = 1 + conteudo.length + 2 + 2;
  const b = Buffer.alloc(2 + 1 + tam + 2);
  b[0] = 0x78; b[1] = 0x78; b[2] = tam; b[3] = protocolo;
  Buffer.from(conteudo).copy(b, 4);
  b.writeUInt16BE(serial, 4 + conteudo.length);
  b.writeUInt16BE(crc16X25(b, 2, 6 + conteudo.length), 6 + conteudo.length);
  b[8 + conteudo.length] = 0x0d; b[9 + conteudo.length] = 0x0a;
  return b;
}

export function respostaPara(m: MensagemGt06, agora = new Date()): Buffer | null {
  if (SEM_RESPOSTA.has(m.protocolo)) return null;
  if (m.protocolo === GT06.PEDIDO_HORA) {
    const c = Buffer.from([
      agora.getUTCFullYear() % 100, agora.getUTCMonth() + 1, agora.getUTCDate(),
      agora.getUTCHours(), agora.getUTCMinutes(), agora.getUTCSeconds(),
    ]);
    return montarQuadro(GT06.PEDIDO_HORA, c, m.serial);
  }
  return montarQuadro(m.protocolo, new Uint8Array(0), m.serial);
}

function bcdParaImei(b: Buffer): string {
  let s = "";
  for (const x of b) s += (x >> 4).toString(16) + (x & 0x0f).toString(16);
  return s.replace(/^0+/, "").replace(/f+$/i, "");
}

/** Bloco de GPS comum a 0x12/0x16/0x22/0x26, a partir de `o`. */
function lerGps(c: Buffer, o: number) {
  const data = new Date(Date.UTC(2000 + c[o], c[o + 1] - 1, c[o + 2], c[o + 3], c[o + 4], c[o + 5]));
  const satelites = c[o + 6] & 0x0f;
  let lat = c.readUInt32BE(o + 7) / 1_800_000;
  let lon = c.readUInt32BE(o + 11) / 1_800_000;
  const kmh = c[o + 15];
  const flags = c.readUInt16BE(o + 16);
  const rumo = flags & 0x03ff;
  const valida = (flags & 0x1000) !== 0;       // bit 12: posicionado
  if ((flags & 0x0400) === 0) lat = -lat;      // bit 10: 1 = norte
  if ((flags & 0x0800) !== 0) lon = -lon;      // bit 11: 1 = oeste
  return { data, satelites, lat, lon, kmh, rumo, valida, fim: o + 18 };
}

function decodificarMensagem(protocolo: number, c: Buffer, serial: number): MensagemGt06 {
  const m: MensagemGt06 = { protocolo, serial };

  if (protocolo === GT06.LOGIN && c.length >= 8) {
    m.imei = bcdParaImei(c.subarray(0, 8));
    return m;
  }

  if (protocolo === GT06.HEARTBEAT && c.length >= 1) {
    m.ignicao = (c[0] & 0x02) !== 0;            // bit 1 do byte de informação do terminal
    return m;
  }

  const comGps = [GT06.LOCALIZACAO, GT06.LOCALIZACAO_2, GT06.ALARME, GT06.ALARME_2] as number[];
  if (comGps.includes(protocolo) && c.length >= 18) {
    const g = lerGps(c, 0);
    let ignicao: boolean | null = null;
    let reenvio = false;
    let odometro: number | null = null;
    const atributos: Record<string, unknown> = { protocolo: `0x${protocolo.toString(16)}` };

    if (protocolo === GT06.LOCALIZACAO_2) {
      // GPS(18) + MCC(2) MNC(1) LAC(2) CellID(3) + ACC(1) + modo(1) + reenvio(1) [+ odômetro(4)]
      const o = g.fim + 8;
      if (c.length >= o + 3) {
        ignicao = c[o] === 0x01;
        atributos.modo_envio = c[o + 1];
        reenvio = c[o + 2] === 0x01;           // 1 = ponto guardado sem rede e reenviado
      }
      if (c.length >= o + 7) odometro = c.readUInt32BE(o + 3);
    } else if (protocolo === GT06.ALARME || protocolo === GT06.ALARME_2) {
      // GPS(18) + tam LBS(1) + MCC(2) MNC(1) LAC(2) CellID(3) + info terminal(1) ...
      const o = g.fim + 9;
      if (c.length > o) {
        ignicao = (c[o] & 0x02) !== 0;
        atributos.alarme = c.length > o + 3 ? c[o + 3] : null;
      }
    }

    if (reenvio) atributos.reenvio = true;
    m.posicao = {
      t: g.data.toISOString(),
      lat: Number(g.lat.toFixed(7)),
      lon: Number(g.lon.toFixed(7)),
      kmh: g.kmh,
      rumo: g.rumo,
      alt: null,
      sat: g.satelites,
      hdop: null,
      valida: g.valida,
      ignicao,
      odometro_m: odometro,
      atributos,
    };
  }
  return m;
}

/**
 * Decodificador por conexão: acumula bytes (TCP entrega pedaços) e devolve as
 * mensagens completas. Lixo e quadro com CRC errado são descartados.
 */
export class DecodificadorGt06 {
  private buf: Buffer = Buffer.alloc(0);
  quadrosInvalidos = 0;

  receber(pedaco: Buffer): MensagemGt06[] {
    this.buf = this.buf.length ? Buffer.concat([this.buf, pedaco]) : pedaco;
    const saida: MensagemGt06[] = [];

    for (;;) {
      // Procura início de quadro.
      let i = 0;
      while (i + 1 < this.buf.length &&
             !((this.buf[i] === 0x78 && this.buf[i + 1] === 0x78) || (this.buf[i] === 0x79 && this.buf[i + 1] === 0x79))) i++;
      if (i > 0) this.buf = this.buf.subarray(i);
      if (this.buf.length < 5) break;

      const longo = this.buf[0] === 0x79;
      const tam = longo ? this.buf.readUInt16BE(2) : this.buf[2];
      const cab = longo ? 4 : 3;
      const total = cab + tam + 2;
      if (tam < 5) { this.buf = this.buf.subarray(2); this.quadrosInvalidos++; continue; }
      if (this.buf.length < total) break;

      const q = this.buf.subarray(0, total);
      const fimDados = cab + tam - 2;                       // posição do CRC
      const crc = q.readUInt16BE(fimDados);
      if (q[total - 2] !== 0x0d || q[total - 1] !== 0x0a || crc16X25(q, 2, fimDados) !== crc) {
        // Quadro truncado/corrompido pode ter "engolido" o começo do próximo:
        // avança só o marcador e procura de novo, em vez de pular o tamanho todo.
        this.buf = this.buf.subarray(2);
        this.quadrosInvalidos++;
        continue;
      }
      this.buf = this.buf.subarray(total);
      const protocolo = q[cab];
      const serial = q.readUInt16BE(fimDados - 2);
      const conteudo = Buffer.from(q.subarray(cab + 1, fimDados - 2));
      saida.push(decodificarMensagem(protocolo, conteudo, serial));
    }

    // Proteção: conexão que só manda lixo não cresce a memória sem fim.
    if (this.buf.length > 64 * 1024) this.buf = Buffer.alloc(0);
    return saida;
  }
}
