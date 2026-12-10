/**
 * Controle da jornada de rastreamento do App Motorista.
 *
 * Fica fora do React (um por app) porque a coleta não pode depender da aba
 * aberta: trocar de aba desmonta a tela Início, e a coleta tem que continuar.
 * Os componentes leem o estado por `useRastreamentoJornada`.
 */
import { supabase } from "@/integrations/supabase/client";
import { armazemRastreamento } from "./armazemIndexedDb";
import {
  iniciarColeta, pararColeta, modoColeta, pedirPermissaoNotificacao, type ModoColeta,
} from "./coletor";
import {
  deveGuardar, ErroDefinitivo, Sincronizador, type Leitura, type EnviarLote, type SessaoFila,
} from "./fila";

export interface EstadoJornada {
  carregado: boolean;
  ativa: SessaoFila | null;
  modo: ModoColeta;
  pendentes: number;
  ultimoPontoEm: number | null;
  ultimaSincronizacaoEm: number | null;
  sincronizando: boolean;
  erroEnvio: string | null;
  erroGps: string | null;
  leiturasSimuladas: number;
}

const INTERVALO_SYNC_MS = 30_000;
const chaveAtiva = (userId: string) => `rastreamento_jornada_ativa:${userId}`;

let estado: EstadoJornada = {
  carregado: false,
  ativa: null,
  modo: modoColeta(),
  pendentes: 0,
  ultimoPontoEm: null,
  ultimaSincronizacaoEm: null,
  sincronizando: false,
  erroEnvio: null,
  erroGps: null,
  leiturasSimuladas: 0,
};
const ouvintes = new Set<() => void>();

function atualizar(parcial: Partial<EstadoJornada>) {
  estado = { ...estado, ...parcial };
  ouvintes.forEach((f) => f());
}

export function obterEstado() { return estado; }
export function assinar(f: () => void) {
  ouvintes.add(f);
  return () => { ouvintes.delete(f); };
}

// ─── Envio ───────────────────────────────────────────────────────────────────

const enviar: EnviarLote = async (sessao, pontos) => {
  const { data, error } = await (supabase as any).rpc("frota_app_enviar_posicoes", {
    p_sessao: sessao,
    p_pontos: pontos,
  });
  if (error) {
    // 42501: veículo não vinculado / jornada de outro motorista — tentar de novo não muda.
    if (error.code === "42501") throw new ErroDefinitivo(error.message);
    throw new Error(error.message || "Falha ao enviar posições");
  }
  return {
    aceitos: data?.aceitos ?? [],
    duplicados: data?.duplicados ?? [],
    descartados: data?.descartados ?? [],
  };
};

const armazem = armazemRastreamento();
const sincronizador = new Sincronizador(armazem, enviar);

async function contarPendentes() {
  atualizar({ pendentes: await armazem.contarPontos().catch(() => estado.pendentes) });
}

export async function sincronizarAgora(forcar = false) {
  if (typeof navigator !== "undefined" && navigator.onLine === false && !forcar) {
    await contarPendentes();
    return;
  }
  atualizar({ sincronizando: true });
  try {
    const r = await sincronizador.sincronizar({ forcar });
    atualizar({
      pendentes: r.pendentes,
      erroEnvio: r.adiado ? estado.erroEnvio : sincronizador.ultimoErro,
      ultimaSincronizacaoEm: sincronizador.ultimaSincronizacaoEm ?? estado.ultimaSincronizacaoEm,
    });
  } finally {
    atualizar({ sincronizando: false });
  }
}

// ─── Coleta ──────────────────────────────────────────────────────────────────

let ultimaGuardada: Leitura | null = null;

async function ligarColeta(sessao: SessaoFila) {
  const modo = await iniciarColeta({
    onLeitura: (l) => {
      if (!estado.ativa || !deveGuardar(ultimaGuardada, l)) return;
      ultimaGuardada = l;
      const t = new Date(l.ms).toISOString();
      armazem
        .adicionarPonto({
          uid: crypto.randomUUID(),
          sessao_id: sessao.id,
          ms: l.ms,
          t,
          lat: Math.round(l.lat * 1e7) / 1e7,
          lon: Math.round(l.lon * 1e7) / 1e7,
          kmh: l.kmh,
          rumo: l.rumo,
          precisao: l.precisao != null ? Math.round(l.precisao * 10) / 10 : null,
          alt: l.alt != null ? Math.round(l.alt * 10) / 10 : null,
        })
        .then(() => {
          atualizar({ ultimoPontoEm: l.ms, erroGps: null, pendentes: estado.pendentes + 1 });
        })
        .catch((e) => atualizar({ erroGps: `Falha ao guardar ponto: ${e?.message ?? e}` }));
    },
    onSimulada: () => atualizar({ leiturasSimuladas: estado.leiturasSimuladas + 1 }),
    onErro: (msg) => atualizar({ erroGps: msg }),
  });
  atualizar({ modo });
}

// ─── Ciclo de vida ───────────────────────────────────────────────────────────

let usuarioAtual: string | null = null;
let relogio: ReturnType<typeof setInterval> | null = null;
const aoVoltarRede = () => { void sincronizarAgora(true); };

/**
 * Chamado pelo MobileApp quando o motorista está logado. Retoma a jornada que
 * estava ativa (app reaberto, celular reiniciado) e liga a sincronização.
 */
export async function prepararRastreamento(userId: string) {
  if (usuarioAtual === userId && estado.carregado) return;
  usuarioAtual = userId;

  const idAtiva = localStorage.getItem(chaveAtiva(userId));
  const ativa = idAtiva ? (await armazem.obterSessao(idAtiva)) ?? null : null;
  if (idAtiva && !ativa) localStorage.removeItem(chaveAtiva(userId));

  atualizar({ carregado: true, ativa: ativa && !ativa.encerrada_em ? ativa : null });
  await contarPendentes();

  if (estado.ativa) {
    await ligarColeta(estado.ativa).catch((e) => atualizar({ erroGps: e?.message ?? String(e) }));
  }

  if (!relogio) {
    relogio = setInterval(() => { void sincronizarAgora(); }, INTERVALO_SYNC_MS);
    window.addEventListener("online", aoVoltarRede);
  }
  void sincronizarAgora();
}

/** Logout: para a coleta deste usuário (os pontos ficam na fila). */
export async function liberarRastreamento() {
  await pararColeta();
  if (relogio) { clearInterval(relogio); relogio = null; }
  window.removeEventListener("online", aoVoltarRede);
  usuarioAtual = null;
  atualizar({ carregado: false, ativa: null });
}

export async function iniciarJornada(veiculo: { id: string; placa?: string | null }) {
  if (!usuarioAtual) throw new Error("Entre no app antes de iniciar a jornada.");
  if (estado.ativa) return estado.ativa;

  await pedirPermissaoNotificacao();

  const sessao: SessaoFila = {
    id: crypto.randomUUID(),
    vehicle_id: veiculo.id,
    placa: veiculo.placa ?? null,
    user_id: usuarioAtual,
    iniciada_em: new Date().toISOString(),
    encerrada_em: null,
    dispositivo: {
      plataforma: modoColeta(),
      agente: typeof navigator !== "undefined" ? navigator.userAgent.slice(0, 200) : null,
    },
  };

  ultimaGuardada = null;
  try {
    await ligarColeta(sessao);
  } catch (e: any) {
    atualizar({ erroGps: e?.message ?? String(e) });
    throw e;
  }
  await armazem.salvarSessao(sessao);
  localStorage.setItem(chaveAtiva(usuarioAtual), sessao.id);
  atualizar({ ativa: sessao, erroGps: null, leiturasSimuladas: 0 });
  void sincronizarAgora(true);
  return sessao;
}

export async function encerrarJornada() {
  const ativa = estado.ativa;
  if (!ativa) return;
  await pararColeta();
  ultimaGuardada = null;
  const fechada = { ...ativa, encerrada_em: new Date().toISOString() };
  await armazem.salvarSessao(fechada);
  if (usuarioAtual) localStorage.removeItem(chaveAtiva(usuarioAtual));
  atualizar({ ativa: null });
  void sincronizarAgora(true);
}
