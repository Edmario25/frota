/**
 * Protocolo Teltonika por TCP — Codec 8 e Codec 8 Extended (FMC920, FMC130,
 * FMB920 e família).
 *
 * 1. Ao conectar, o aparelho manda o IMEI: tam (2) + IMEI ASCII.
 *    Servidor responde 0x01 (aceito) ou 0x00 (recusado).
 * 2. Depois, pacotes AVL:
 *      00000000 | tam dados (4) | codec (1) | N1 (1) | registros | N2 (1) | CRC (4)
 *    CRC-16/IBM de codec até N2. Servidor responde com N (4 bytes) = quantos
 *    registros aceitou. Sem essa resposta o aparelho guarda e reenvia — é o que
 *    garante que nada se perde quando a obra fica sem sinal: o FMC guarda os
 *    registros na memória e descarrega tudo ao voltar a rede.
 *
 * Registro AVL: timestamp ms (8) | prioridade (1) | GPS (15) | IO.
 *   GPS: lon (4, ×1e7, com sinal) | lat (4) | altitude (2) | ângulo (2) | satélites (1) | velocidade (2, km/h)
 *   IO Codec 8:  evento (1) | total (1) | N1 (1) [id 1 + valor 1]… | N2 [id 1 + valor 2]… | N4 … | N8 …
 *   IO Codec 8E: evento (2) | total (2) | N1 (2) [id 2 + valor 1]… | N2 | N4 | N8 | NX (2) [id 2 + tam 2 + valor]…
 */
import { crc16Ibm } from "./crc.ts";
import type { Posicao } from "./tipos.ts";

export const CODEC_8 = 0x08;
export const CODEC_8E = 0x8e;

// IOs conhecidos (iguais em toda a família FMx).
const IO = {
  IGNICAO: 239,
  MOVIMENTO: 240,
  ODOMETRO_TOTAL: 16,    // metros, 4 bytes
  HDOP: 182,             // ×10
  PDOP: 181,             // ×10
  TENSAO_EXTERNA: 66,    // mV
  SINAL_GSM: 21,
} as const;

export interface PacoteAvl {
  codec: number;
  registros: Posicao[];
}

export class ErroTeltonika extends Error {}

function lerIo(b: Buffer, o: number, estendido: boolean) {
  const io = new Map<number, number | bigint | string>();
  const larg = estendido ? 2 : 1;
  const lerN = (p: number) => (estendido ? b.readUInt16BE(p) : b[p]);

  const evento = lerN(o); o += larg;
  o += larg; // total de IOs (informativo)

  for (const tamValor of [1, 2, 4, 8]) {
    const n = lerN(o); o += larg;
    for (let k = 0; k < n; k++) {
      const id = lerN(o); o += larg;
      let v: number | bigint;
      if (tamValor === 1) v = b[o];
      else if (tamValor === 2) v = b.readUInt16BE(o);
      else if (tamValor === 4) v = b.readUInt32BE(o);
      else v = b.readBigUInt64BE(o);
      o += tamValor;
      io.set(id, v);
    }
  }

  if (estendido) {
    const nx = b.readUInt16BE(o); o += 2;
    for (let k = 0; k < nx; k++) {
      const id = b.readUInt16BE(o); o += 2;
      const tam = b.readUInt16BE(o); o += 2;
      io.set(id, b.subarray(o, o + tam).toString("hex"));
      o += tam;
    }
  }
  return { evento, io, fim: o };
}

function paraNumero(v: number | bigint | string | undefined): number | null {
  if (v === undefined || typeof v === "string") return null;
  return typeof v === "bigint" ? Number(v) : v;
}

/** Decodifica um pacote AVL completo (com preâmbulo e CRC). */
export function decodificarAvl(pacote: Buffer): PacoteAvl {
  if (pacote.length < 12 || pacote.readUInt32BE(0) !== 0) throw new ErroTeltonika("Preâmbulo inválido");
  const tam = pacote.readUInt32BE(4);
  if (pacote.length !== 8 + tam + 4) throw new ErroTeltonika("Tamanho do pacote não confere");
  const crc = pacote.readUInt32BE(8 + tam);
  if (crc16Ibm(pacote, 8, 8 + tam) !== crc) throw new ErroTeltonika("CRC inválido");

  const codec = pacote[8];
  if (codec !== CODEC_8 && codec !== CODEC_8E) throw new ErroTeltonika(`Codec 0x${codec.toString(16)} não suportado`);
  const estendido = codec === CODEC_8E;
  const n1 = pacote[9];
  let o = 10;
  const registros: Posicao[] = [];

  for (let r = 0; r < n1; r++) {
    const ms = Number(pacote.readBigUInt64BE(o)); o += 8;
    const prioridade = pacote[o]; o += 1;
    const lon = pacote.readInt32BE(o) / 1e7;
    const lat = pacote.readInt32BE(o + 4) / 1e7;
    const alt = pacote.readInt16BE(o + 8);
    const angulo = pacote.readUInt16BE(o + 10);
    const sat = pacote[o + 12];
    const kmh = pacote.readUInt16BE(o + 13);
    o += 15;

    const { evento, io, fim } = lerIo(pacote, o, estendido);
    o = fim;

    const ign = paraNumero(io.get(IO.IGNICAO));
    const hdop = paraNumero(io.get(IO.HDOP));
    const atributos: Record<string, unknown> = { prioridade, evento };
    for (const [id, v] of io) atributos[`io${id}`] = typeof v === "bigint" ? v.toString() : v;

    registros.push({
      t: new Date(ms).toISOString(),
      lat, lon,
      kmh,
      rumo: angulo <= 360 ? angulo : null,
      alt,
      sat,
      hdop: hdop != null ? hdop / 10 : null,
      // Sem fix o FMx manda satélites 0 (e a última posição boa, ou zeros).
      valida: sat > 0 && !(lat === 0 && lon === 0),
      ignicao: ign == null ? null : ign === 1,
      odometro_m: paraNumero(io.get(IO.ODOMETRO_TOTAL)),
      atributos,
    });
  }

  const n2 = pacote[o];
  if (n2 !== n1 || o + 1 !== 8 + tam) throw new ErroTeltonika("Quantidade de registros não confere");
  return { codec, registros };
}

export function respostaImei(aceito: boolean): Buffer {
  return Buffer.from([aceito ? 0x01 : 0x00]);
}

export function respostaAvl(quantidade: number): Buffer {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(quantidade);
  return b;
}

export type EventoTeltonika =
  | { tipo: "imei"; imei: string }
  | { tipo: "avl"; pacote: PacoteAvl }
  | { tipo: "erro"; mensagem: string };

/** Máquina de estados por conexão: IMEI primeiro, depois pacotes AVL. */
export class DecodificadorTeltonika {
  private buf: Buffer = Buffer.alloc(0);
  imei: string | null = null;

  receber(pedaco: Buffer): EventoTeltonika[] {
    this.buf = this.buf.length ? Buffer.concat([this.buf, pedaco]) : pedaco;
    const saida: EventoTeltonika[] = [];

    for (;;) {
      if (!this.imei) {
        if (this.buf.length < 2) break;
        const tam = this.buf.readUInt16BE(0);
        if (tam < 8 || tam > 20) {
          saida.push({ tipo: "erro", mensagem: "Cabeçalho de IMEI inválido" });
          this.buf = Buffer.alloc(0);
          break;
        }
        if (this.buf.length < 2 + tam) break;
        const imei = this.buf.subarray(2, 2 + tam).toString("ascii");
        this.buf = this.buf.subarray(2 + tam);
        if (!/^[0-9]{8,20}$/.test(imei)) {
          saida.push({ tipo: "erro", mensagem: "IMEI inválido" });
          break;
        }
        this.imei = imei;
        saida.push({ tipo: "imei", imei });
        continue;
      }

      if (this.buf.length < 8) break;
      if (this.buf.readUInt32BE(0) !== 0) {
        saida.push({ tipo: "erro", mensagem: "Preâmbulo AVL inválido" });
        this.buf = Buffer.alloc(0);
        break;
      }
      const tam = this.buf.readUInt32BE(4);
      if (tam > 1024 * 1024) {
        saida.push({ tipo: "erro", mensagem: "Pacote AVL grande demais" });
        this.buf = Buffer.alloc(0);
        break;
      }
      if (this.buf.length < 12 + tam) break;
      const pacote = Buffer.from(this.buf.subarray(0, 12 + tam));
      this.buf = this.buf.subarray(12 + tam);
      try {
        saida.push({ tipo: "avl", pacote: decodificarAvl(pacote) });
      } catch (e) {
        saida.push({ tipo: "erro", mensagem: (e as Error).message });
      }
    }
    return saida;
  }
}
