/**
 * Servidores TCP do gateway: um por protocolo.
 *
 * GT06: login → (resposta) → posições/heartbeat. Posição é gravada em lote
 *   curto (agrupa até 1 s ou 50 pontos) porque o rastreador descarrega o
 *   buffer offline em rajada quando volta o sinal.
 * Teltonika: IMEI → 0x01 → pacotes AVL. O ACK (quantidade de registros) só sai
 *   depois que o banco confirmou; se o banco falhar a conexão é fechada sem ACK
 *   e o rastreador reenvia o mesmo pacote depois — nada se perde.
 */
import net from "node:net";
import { DecodificadorGt06, GT06, respostaPara } from "./gt06.ts";
import { DecodificadorTeltonika, respostaAvl, respostaImei } from "./teltonika.ts";
import { FilaReenvio, type Gravar } from "./banco.ts";
import type { Posicao } from "./tipos.ts";

export interface Log {
  info(msg: string, extra?: Record<string, unknown>): void;
  erro(msg: string, extra?: Record<string, unknown>): void;
}

export interface Metricas {
  conexoes: number;
  pontosRecebidos: number;
  pontosGravados: number;
  errosBanco: number;
  ultimoErro: string | null;
}

export function novasMetricas(): Metricas {
  return { conexoes: 0, pontosRecebidos: 0, pontosGravados: 0, errosBanco: 0, ultimoErro: null };
}

const OCIOSO_MS = 15 * 60_000;   // GT06 manda heartbeat a cada 3–5 min

function ipDe(s: net.Socket) {
  return (s.remoteAddress ?? "").replace(/^::ffff:/, "");
}

export function servidorGt06(gravar: Gravar, fila: FilaReenvio, log: Log, m: Metricas) {
  return net.createServer((sock) => {
    m.conexoes++;
    const dec = new DecodificadorGt06();
    const ip = ipDe(sock);
    let imei: string | null = null;
    let lote: Posicao[] = [];
    let timer: NodeJS.Timeout | null = null;

    const descarregar = async () => {
      if (timer) { clearTimeout(timer); timer = null; }
      if (!imei || lote.length === 0) return;
      const pontos = lote; lote = [];
      try {
        const r = await gravar(imei, "gt06", pontos, ip);
        m.pontosGravados += pontos.length;
        if (!r.vinculado) log.info("GT06 sem veículo vinculado", { imei });
      } catch (e) {
        m.errosBanco++; m.ultimoErro = (e as Error).message;
        fila.adicionar(imei, "gt06", pontos, ip);
        log.erro("GT06: banco indisponível, pontos na fila de reenvio", { imei, pontos: pontos.length, erro: m.ultimoErro });
      }
    };

    sock.setTimeout(OCIOSO_MS, () => sock.destroy());
    sock.on("data", (pedaco) => {
      for (const msg of dec.receber(pedaco)) {
        if (msg.protocolo === GT06.LOGIN && msg.imei) {
          imei = msg.imei;
          log.info("GT06 login", { imei, ip });
          // Registra o contato mesmo sem posição (aparece na tela de rastreadores).
          gravar(imei, "gt06", [], ip).catch(() => {});
        }
        if (msg.posicao) {
          if (!imei) continue;             // posição antes do login: não sabemos de quem é
          m.pontosRecebidos++;
          lote.push(msg.posicao);
          if (lote.length >= 50) void descarregar();
          else if (!timer) timer = setTimeout(() => void descarregar(), 1000);
        }
        const resp = respostaPara(msg);
        if (resp && !sock.destroyed) sock.write(resp);
      }
    });
    sock.on("close", () => { m.conexoes--; void descarregar(); });
    sock.on("error", () => {});
  });
}

export function servidorTeltonika(gravar: Gravar, log: Log, m: Metricas) {
  return net.createServer((sock) => {
    m.conexoes++;
    const dec = new DecodificadorTeltonika();
    const ip = ipDe(sock);
    // Pacotes são processados em ordem: o ACK de um não pode passar à frente do anterior.
    let cadeia: Promise<void> = Promise.resolve();

    sock.setTimeout(OCIOSO_MS, () => sock.destroy());
    sock.on("data", (pedaco) => {
      for (const ev of dec.receber(pedaco)) {
        if (ev.tipo === "imei") {
          log.info("Teltonika conectado", { imei: ev.imei, ip });
          sock.write(respostaImei(true));
        } else if (ev.tipo === "erro") {
          log.erro("Teltonika: pacote inválido", { imei: dec.imei, erro: ev.mensagem });
          sock.destroy();
          return;
        } else {
          const imei = dec.imei!;
          const regs = ev.pacote.registros;
          m.pontosRecebidos += regs.length;
          cadeia = cadeia.then(async () => {
            try {
              const r = await gravar(imei, "teltonika", regs, ip);
              m.pontosGravados += regs.length;
              if (!r.vinculado) log.info("Teltonika sem veículo vinculado", { imei });
              if (!sock.destroyed) sock.write(respostaAvl(regs.length));
            } catch (e) {
              m.errosBanco++; m.ultimoErro = (e as Error).message;
              log.erro("Teltonika: banco indisponível, sem ACK (o rastreador reenvia)", { imei, erro: m.ultimoErro });
              sock.destroy();
            }
          });
        }
      }
    });
    sock.on("close", () => { m.conexoes--; });
    sock.on("error", () => {});
  });
}
