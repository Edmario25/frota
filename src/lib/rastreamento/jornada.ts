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
  iniciarColeta, pararColeta, modoColeta, pedirPermissaoNotificacao, plugin, type ModoColeta,
} from "./coletor";
import {
  deveGuardar, ErroDefinitivo, Sincronizador, type Leitura, type EnviarLote, type SessaoFila,
} from "./fila";
import {
  CONFIG_PADRAO, novoContexto, processarLeitura, processarTick, responder, beaconVisto,
  retomarManual, descreverEstado,
  type Acao, type ConfigAtribuicao, type ContextoAtribuicao, type EstadoAtribuicao, type MotivoEncerramento,
} from "./atribuicao";
import { ScannerBeacon, type BeaconCadastrado, type StatusBeacon } from "./beacon";
import { ControleAvistamento, FilaAvistamentos, type Avistamento } from "./avistamentos";
import { FotosKm, type ModoKmPainel } from "./kmPainel";

/** Por que a jornada terminou sem o motorista tocar em Encerrar. */
export type MotivoFim = MotivoEncerramento | "substituida";

export type Checkin = "atribuido" | "qr" | "beacon";
export interface BeaconFrota extends BeaconCadastrado { vehicle_id: string; placa: string | null }

/** Parâmetros da frota + veículo + beacon (RPC frota_app_config_rastreamento). */
export interface ConfigRastreamento {
  exigir_qr: boolean;
  parada_min: number;
  resposta_min: number;
  raio_carona_m: number;
  encerrar_parado_h: number;
  fim_turno: string | null;
  /** KM do painel ao iniciar/encerrar a jornada. */
  km_painel?: ModoKmPainel;
  veiculo: { id: string; placa: string | null; responsavel: boolean; km_referencia?: number | null } | null;
  beacon: BeaconCadastrado | null;
}

/** KM do painel e foto (data URL) informados ao iniciar ou encerrar. */
export interface KmInformado { km: number | null; foto?: string | null }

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
  /** Vínculo celular ↔ veículo da jornada ativa. */
  atribuicao: EstadoAtribuicao | null;
  descricaoAtribuicao: string | null;
  /** Pergunta "Você está dirigindo?" aberta. */
  pergunta: { placa: string | null; desde: number } | null;
  avisoEncerramento: { motivo: MotivoEncerramento; em: number } | null;
  /** Jornada anterior encerrada sozinha (para avisar ao abrir o app). */
  encerradaAutomaticamente: MotivoFim | null;
  /** Sem jornada: beacon de um veículo por perto ("Iniciar jornada neste veículo?"). */
  sugestaoVeiculo: { vehicle_id: string; placa: string | null } | null;
  /** Beacon com o app fechado: ligado, falta "Permitir o tempo todo", ou indisponível. */
  beaconAppFechado: "ativo" | "sem_permissao" | "indisponivel" | null;
  beacon: StatusBeacon | "sem_beacon";
  beaconErro: string | null;
  beaconVistoEm: number | null;
  exigirQr: boolean;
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
  atribuicao: null,
  descricaoAtribuicao: null,
  pergunta: null,
  avisoEncerramento: null,
  encerradaAutomaticamente: null,
  sugestaoVeiculo: null,
  beaconAppFechado: null,
  beacon: "sem_beacon",
  beaconErro: null,
  beaconVistoEm: null,
  exigirQr: false,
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

const enviar: EnviarLote = async (sessao, pontos, eventos = []) => {
  const fotosOk = await subirFotosKm(sessao.id);
  // Fechamento da jornada com foto ainda no celular: espera subir (até 3 dias).
  if (!fotosOk && sessao.encerrada_em && pontos.length === 0 && eventos.length === 0) {
    throw new Error("A foto do painel ainda não subiu.");
  }
  const { data, error } = await (supabase as any).rpc("frota_app_enviar_posicoes", {
    p_sessao: { ...sessao, ...fotosKm.caminhos(sessao.id) },
    p_pontos: pontos,
    p_eventos: eventos,
  });
  if (error) {
    // 42501: veículo não vinculado / jornada de outro motorista — tentar de novo não muda.
    if (error.code === "42501") throw new ErroDefinitivo(error.message);
    throw new Error(error.message || "Falha ao enviar posições");
  }
  const resposta = {
    aceitos: data?.aceitos ?? [],
    duplicados: data?.duplicados ?? [],
    descartados: data?.descartados ?? [],
    eventosAceitos: data?.eventos_aceitos ?? [],
    eventosDescartados: data?.eventos_descartados ?? [],
  };
  // Outro motorista abriu jornada neste veículo depois desta: encerra aqui também.
  if (data?.sessao_substituida && estado.ativa?.id === sessao.id && !sessao.encerrada_em) {
    setTimeout(() => { void encerrarJornada("substituida"); }, 0);
  }
  return resposta;
};

// ─── Foto do painel (sobe quando houver sinal) ───────────────────────────────

const fotosKm = new FotosKm(
  typeof localStorage !== "undefined"
    ? localStorage
    : { getItem: () => null, setItem: () => {}, removeItem: () => {}, key: () => null, length: 0 },
);

/** Sobe as fotos pendentes da jornada. false: ficou alguma para depois. */
async function subirFotosKm(sessaoId: string): Promise<boolean> {
  let ok = true;
  for (const f of fotosKm.pendentes(sessaoId)) {
    if (Date.now() - f.em > 3 * 24 * 3600_000) { fotosKm.desistir(sessaoId, f.momento); continue; }
    const uid = (await supabase.auth.getSession()).data.session?.user?.id;
    if (!uid) { ok = false; continue; }
    try {
      const blob = await (await fetch(f.dataUrl)).blob();
      const path = `${uid}/${sessaoId}-${f.momento}.jpg`;
      const { error } = await supabase.storage.from("rastreamento-km").upload(path, blob, { contentType: "image/jpeg", upsert: true });
      if (error) { ok = false; continue; }
      fotosKm.enviada(sessaoId, f.momento, path);
    } catch {
      ok = false;
    }
  }
  return ok;
}

// ─── Parâmetros (guardados para funcionar offline) ───────────────────────────

const chaveConfig = (vehicleId: string | null) => `rastreamento_config:${vehicleId ?? "geral"}`;

function configGuardada(vehicleId: string | null): ConfigRastreamento | null {
  try {
    const v = localStorage.getItem(chaveConfig(vehicleId)) ?? localStorage.getItem(chaveConfig(null));
    return v ? (JSON.parse(v) as ConfigRastreamento) : null;
  } catch {
    return null;
  }
}

/**
 * Busca parâmetros da frota, placa e beacon do veículo. Sem rede, devolve o
 * que foi guardado da última vez (ou null). `P0002` = QR de veículo inexistente.
 */
export async function buscarConfigRastreamento(vehicleId: string | null = null): Promise<ConfigRastreamento | null> {
  const consulta = (supabase as any).rpc("frota_app_config_rastreamento", { p_vehicle_id: vehicleId });
  const limite = new Promise<{ data: null; error: { message: string; code?: string } }>((r) =>
    setTimeout(() => r({ data: null, error: { message: "tempo esgotado" } }), 8000));
  try {
    const { data, error } = await Promise.race([consulta, limite]);
    if (error) {
      if (error.code === "P0002") throw new Error("Este QR não é de um veículo cadastrado.");
      return configGuardada(vehicleId);
    }
    const cfg = data as ConfigRastreamento;
    localStorage.setItem(chaveConfig(vehicleId), JSON.stringify(cfg));
    if (vehicleId) {
      const { veiculo: _v, beacon: _b, ...geral } = cfg;
      localStorage.setItem(chaveConfig(null), JSON.stringify({ ...geral, veiculo: null, beacon: null }));
    }
    atualizar({ exigirQr: !!cfg.exigir_qr });
    return cfg;
  } catch (e) {
    if (e instanceof Error && /QR/.test(e.message)) throw e;
    return configGuardada(vehicleId);
  }
}

function configAtribuicao(cfg: ConfigRastreamento | null, beaconAtivo: boolean): ConfigAtribuicao {
  return {
    parada_min: cfg?.parada_min ?? CONFIG_PADRAO.parada_min,
    resposta_min: cfg?.resposta_min ?? CONFIG_PADRAO.resposta_min,
    raio_carona_m: cfg?.raio_carona_m ?? CONFIG_PADRAO.raio_carona_m,
    encerrar_parado_h: cfg?.encerrar_parado_h ?? CONFIG_PADRAO.encerrar_parado_h,
    fim_turno: cfg?.fim_turno ?? null,
    beacon: beaconAtivo,
  };
}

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

// ─── Vínculo celular ↔ veículo ───────────────────────────────────────────────

const chaveAtrib = (sessaoId: string) => `rastreamento_atrib:${sessaoId}`;
const chaveAtribCfg = (sessaoId: string) => `rastreamento_atrib_cfg:${sessaoId}`;
const INTERVALO_TICK_MS = 30_000;
const ID_NOTIF_PERGUNTA = 910_001;
const ID_NOTIF_AVISO = 910_002;
const TIPO_ACAO_PERGUNTA = "RASTREAMENTO_PERGUNTA";

let ctxAtrib: ContextoAtribuicao | null = null;
let cfgJornada: ConfigRastreamento | null = null;
let scanner: ScannerBeacon | null = null;
let relogioTick: ReturnType<typeof setInterval> | null = null;
/** Operações na fila do aparelho em ordem (ponto, reatribuição, evento). */
let cadeia: Promise<unknown> = Promise.resolve();
const emOrdem = (f: () => Promise<unknown>) => { cadeia = cadeia.then(f).catch(() => {}); return cadeia; };

function cfgAtual(): ConfigAtribuicao {
  return configAtribuicao(cfgJornada, !!cfgJornada?.beacon && scanner?.status === "procurando");
}

function guardarCtx() {
  const s = estado.ativa;
  if (!s || !ctxAtrib) return;
  try { localStorage.setItem(chaveAtrib(s.id), JSON.stringify(ctxAtrib)); } catch { /* cheio: segue em memória */ }
}

function publicarAtrib() {
  if (!ctxAtrib) {
    atualizar({ atribuicao: null, descricaoAtribuicao: null, pergunta: null });
    return;
  }
  atualizar({
    atribuicao: ctxAtrib.estado,
    descricaoAtribuicao: descreverEstado(ctxAtrib, cfgAtual(), Date.now()),
    pergunta: ctxAtrib.perguntaAberta && estado.ativa
      ? { placa: estado.ativa.placa ?? null, desde: ctxAtrib.trechoDesde ?? Date.now() }
      : null,
    beaconVistoEm: ctxAtrib.beaconVistoEm,
  });
}

function notificacoes(): any | null {
  return plugin<any>("LocalNotifications");
}

let acoesRegistradas = false;
async function registrarAcoesNotificacao() {
  const n = notificacoes();
  if (!n || acoesRegistradas) return;
  acoesRegistradas = true;
  try {
    await n.registerActionTypes({
      types: [{
        id: TIPO_ACAO_PERGUNTA,
        actions: [
          { id: "sim", title: "Sim, continuar" },
          { id: "nao", title: "Não, estou em outro veículo / a pé" },
        ],
      }],
    });
    await n.addListener("localNotificationActionPerformed", (a: any) => {
      if (a?.notification?.extra?.tipo !== "pergunta_rastreamento") return;
      if (a.actionId === "sim") void responderPergunta("sim");
      else if (a.actionId === "nao") void responderPergunta("nao");
      // "tap": abre o app; a pergunta aparece na tela.
    });
  } catch { acoesRegistradas = false; }
}

async function notificar(id: number, titulo: string, corpo: string, extra?: Record<string, unknown>) {
  const n = notificacoes();
  if (!n) return;
  try {
    await n.schedule({
      notifications: [{
        id, title: titulo, body: corpo, extra,
        smallIcon: "ic_stat_icon_config_sample",
        ...(extra?.tipo === "pergunta_rastreamento" ? { actionTypeId: TIPO_ACAO_PERGUNTA, ongoing: false } : {}),
      }],
    });
  } catch { /* sem permissão: fica só o aviso na tela */ }
}

async function cancelarNotificacao(id: number) {
  try { await notificacoes()?.cancel({ notifications: [{ id }] }); } catch { /* nada */ }
}

/** Executa as ações da máquina de estados. Pontos e eventos vão para a fila em ordem. */
function executarAcoes(acoes: Acao[], sessaoId: string) {
  for (const a of acoes) {
    switch (a.tipo) {
      case "evento": {
        const e = a.evento;
        emOrdem(() => armazem.adicionarEvento({
          uid: e.uid, sessao_id: sessaoId, ms: e.ms, tipo: e.tipo,
          t: new Date(e.ms).toISOString(),
          de: e.de != null ? new Date(e.de).toISOString() : null,
          ate: e.ate != null ? new Date(e.ate).toISOString() : null,
          lat: e.lat != null ? Math.round(e.lat * 1e7) / 1e7 : null,
          lon: e.lon != null ? Math.round(e.lon * 1e7) / 1e7 : null,
          detalhes: e.detalhes,
        }));
        break;
      }
      case "reatribuir":
        emOrdem(() => armazem.reatribuirPontos(sessaoId, a.de, a.ate, a.atribuicao));
        break;
      case "perguntar": {
        const placa = estado.ativa?.placa ?? "da jornada";
        void notificar(ID_NOTIF_PERGUNTA, `Você está dirigindo o veículo ${placa}?`,
          "O celular voltou a andar depois do veículo estacionado. Responda para o trajeto contar certo.",
          { tipo: "pergunta_rastreamento" });
        break;
      }
      case "fechar_pergunta":
        void cancelarNotificacao(ID_NOTIF_PERGUNTA);
        break;
      case "avisar_encerramento": {
        atualizar({ avisoEncerramento: { motivo: a.motivo, em: a.em } });
        const hora = new Date(a.em).toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" });
        void notificar(ID_NOTIF_AVISO, "A jornada vai encerrar sozinha",
          a.motivo === "fim_turno"
            ? `Fim do turno às ${hora}. Se ainda estiver trabalhando, toque em "Estou dirigindo" ao sair com o veículo.`
            : `Veículo parado há muito tempo: a jornada encerra às ${hora}. Se ainda estiver usando, toque em "Estou dirigindo".`);
        break;
      }
      case "encerrar":
        // Fora da cadeia: encerrarJornada espera a cadeia esvaziar.
        void cadeia.then(() => encerrarJornada(a.motivo));
        break;
    }
  }
}

function aplicarResultado(r: { ctx: ContextoAtribuicao; acoes: Acao[] }) {
  const s = estado.ativa;
  if (!s) return;
  ctxAtrib = r.ctx;
  guardarCtx();
  executarAcoes(r.acoes, s.id);
  publicarAtrib();
}

function tick() {
  if (!ctxAtrib || !estado.ativa) return;
  aplicarResultado(processarTick(ctxAtrib, Date.now(), cfgAtual()));
}

export async function responderPergunta(resposta: "sim" | "nao") {
  if (!ctxAtrib || !estado.ativa) return;
  aplicarResultado(responder(ctxAtrib, resposta, Date.now(), cfgAtual()));
  void sincronizarAgora();
}

/** Botão "Estou dirigindo": volta a contar o trajeto para o veículo. */
export async function retomarDirigindo() {
  if (!ctxAtrib || !estado.ativa) return;
  aplicarResultado(retomarManual(ctxAtrib, Date.now(), cfgAtual()));
  atualizar({ avisoEncerramento: null });
  void cancelarNotificacao(ID_NOTIF_AVISO);
}

async function ligarAtribuicao(sessao: SessaoFila, cfg: ConfigRastreamento | null) {
  cfgJornada = cfg;
  if (!cfg) {
    try { cfgJornada = JSON.parse(localStorage.getItem(chaveAtribCfg(sessao.id)) ?? "null"); } catch { cfgJornada = null; }
  } else {
    localStorage.setItem(chaveAtribCfg(sessao.id), JSON.stringify(cfg));
  }
  try {
    const guardado = localStorage.getItem(chaveAtrib(sessao.id));
    ctxAtrib = guardado ? JSON.parse(guardado) : novoContexto(Date.parse(sessao.iniciada_em) || Date.now());
  } catch {
    ctxAtrib = novoContexto(Date.now());
  }
  void registrarAcoesNotificacao();

  if (cfgJornada?.beacon) {
    scanner = new ScannerBeacon(
      cfgJornada.beacon,
      (ms) => { if (ctxAtrib && estado.ativa) aplicarResultado(beaconVisto(ctxAtrib, ms, cfgAtual())); },
      (status, erro) => atualizar({ beacon: status, beaconErro: erro }),
    );
    await scanner.iniciar();
  } else {
    atualizar({ beacon: "sem_beacon", beaconErro: null });
  }

  if (!relogioTick) relogioTick = setInterval(tick, INTERVALO_TICK_MS);
  publicarAtrib();
}

async function desligarAtribuicao(sessaoId: string | null) {
  if (relogioTick) { clearInterval(relogioTick); relogioTick = null; }
  await scanner?.parar();
  scanner = null;
  ctxAtrib = null;
  cfgJornada = null;
  if (sessaoId) {
    localStorage.removeItem(chaveAtrib(sessaoId));
    localStorage.removeItem(chaveAtribCfg(sessaoId));
  }
  void cancelarNotificacao(ID_NOTIF_PERGUNTA);
  atualizar({ beacon: "sem_beacon", beaconErro: null, beaconVistoEm: null, avisoEncerramento: null });
  publicarAtrib();
}

async function ligarColeta(sessao: SessaoFila) {
  const modo = await iniciarColeta({
    onLeitura: (l) => {
      if (!estado.ativa || !deveGuardar(ultimaGuardada, l)) return;
      ultimaGuardada = l;
      const t = new Date(l.ms).toISOString();
      let atribuicao: "confirmada" | "nao_confirmada" | "pessoal" = "confirmada";
      if (ctxAtrib) {
        const r = processarLeitura(ctxAtrib, { ms: l.ms, lat: l.lat, lon: l.lon, kmh: l.kmh }, cfgAtual());
        atribuicao = r.atribuicao;
        aplicarResultado(r);
      }
      emOrdem(() => armazem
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
          atribuicao,
        })
        .then(() => {
          atualizar({ ultimoPontoEm: l.ms, erroGps: null, pendentes: estado.pendentes + 1 });
        })
        .catch((e) => atualizar({ erroGps: `Falha ao guardar ponto: ${e?.message ?? e}` })));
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

  const motivoAuto = localStorage.getItem(`rastreamento_encerrada_auto:${userId}`) as MotivoFim | null;
  if (motivoAuto) atualizar({ encerradaAutomaticamente: motivoAuto });

  if (estado.ativa) {
    await ligarAtribuicao(estado.ativa, null);
    await ligarColeta(estado.ativa).catch((e) => atualizar({ erroGps: e?.message ?? String(e) }));
    // Atualiza parâmetros/beacon em segundo plano (vale a partir da próxima jornada se mudou o beacon).
    void buscarConfigRastreamento(estado.ativa.vehicle_id).then((cfg) => {
      if (cfg && estado.ativa) localStorage.setItem(chaveAtribCfg(estado.ativa.id), JSON.stringify(cfg));
    });
  } else {
    void buscarConfigRastreamento(null);
    void ligarDetectorFrota();
  }

  if (!relogio) {
    relogio = setInterval(() => { void sincronizarAgora(); void drenarSegundoPlano(); void enviarAvistamentos(); }, INTERVALO_SYNC_MS);
    if (typeof document !== "undefined") document.addEventListener("visibilitychange", aoVoltarAoApp);
    fotosKm.podar();
    void drenarSegundoPlano();
    window.addEventListener("online", aoVoltarRede);
  }
  void sincronizarAgora();
}

/** Logout: para a coleta deste usuário (os pontos ficam na fila). */
export async function liberarRastreamento() {
  await desligarDetectorFrota({ esquecer: true });
  const token = usuarioAtual ? localStorage.getItem(chaveToken()) : null;
  if (token) {
    localStorage.removeItem(chaveToken());
    void (supabase as any).rpc("frota_app_revogar_token_avistamentos", { p_token: token }).then(() => {}, () => {});
  }
  if (typeof document !== "undefined") document.removeEventListener("visibilitychange", aoVoltarAoApp);
  await pararColeta();
  if (relogioTick) { clearInterval(relogioTick); relogioTick = null; }
  await scanner?.parar();
  scanner = null;
  ctxAtrib = null;
  if (relogio) { clearInterval(relogio); relogio = null; }
  window.removeEventListener("online", aoVoltarRede);
  usuarioAtual = null;
  atualizar({ carregado: false, ativa: null });
}

/**
 * Inicia a jornada. `checkin: "qr"` quando o motorista leu o QR do veículo
 * (vale para qualquer veículo); "atribuido" usa o veículo vinculado a ele e é
 * recusado se a frota exigir QR.
 */
export async function iniciarJornada(
  veiculo: { id: string; placa?: string | null },
  opcoes: { checkin?: Checkin; config?: ConfigRastreamento | null; km?: KmInformado | null } = {},
) {
  if (!usuarioAtual) throw new Error("Entre no app antes de iniciar a jornada.");
  if (estado.ativa) return estado.ativa;
  const checkin = opcoes.checkin ?? "atribuido";

  const cfg = opcoes.config !== undefined ? opcoes.config : await buscarConfigRastreamento(veiculo.id);
  if (checkin === "atribuido" && cfg?.exigir_qr) {
    throw new Error("A frota exige ler o QR Code do veículo para iniciar a jornada.");
  }

  await pedirPermissaoNotificacao();

  const sessao: SessaoFila = {
    id: crypto.randomUUID(),
    vehicle_id: veiculo.id,
    placa: veiculo.placa ?? cfg?.veiculo?.placa ?? null,
    user_id: usuarioAtual,
    checkin,
    iniciada_em: new Date().toISOString(),
    encerrada_em: null,
    km_inicio: opcoes.km?.km ?? null,
    dispositivo: {
      plataforma: modoColeta(),
      agente: typeof navigator !== "undefined" ? navigator.userAgent.slice(0, 200) : null,
    },
  };

  ultimaGuardada = null;
  await desligarDetectorFrota();
  localStorage.removeItem(`rastreamento_encerrada_auto:${usuarioAtual}`);
  atualizar({ encerradaAutomaticamente: null, avisoEncerramento: null });
  if (opcoes.km?.foto) fotosKm.guardar(sessao.id, "inicio", opcoes.km.foto);
  // Jornada e contexto da atribuição existem antes do primeiro ponto.
  await armazem.salvarSessao(sessao);
  atualizar({ ativa: sessao });
  await ligarAtribuicao(sessao, cfg);
  try {
    await ligarColeta(sessao);
  } catch (e: any) {
    await desligarAtribuicao(sessao.id);
    await armazem.removerPontosDaSessao(sessao.id).catch(() => 0);
    await armazem.removerSessao(sessao.id).catch(() => {});
    atualizar({ ativa: null, erroGps: e?.message ?? String(e) });
    void ligarDetectorFrota();
    throw e;
  }
  localStorage.setItem(chaveAtiva(usuarioAtual), sessao.id);
  atualizar({ ativa: sessao, erroGps: null, leiturasSimuladas: 0 });
  void sincronizarAgora(true);
  return sessao;
}

/** Encerra a jornada. Com `motivo`, foi o app que encerrou sozinho (parado, fim do turno). */
export async function encerrarJornada(motivo?: MotivoFim, km?: KmInformado | null) {
  const ativa = estado.ativa;
  if (!ativa) return;
  if (km?.foto) fotosKm.guardar(ativa.id, "fim", km.foto);
  await pararColeta();
  ultimaGuardada = null;
  await cadeia;   // pontos e eventos já decididos entram na fila antes do fechamento
  const fechada: SessaoFila = {
    ...ativa,
    encerrada_em: new Date().toISOString(),
    encerramento_motivo: motivo ?? "motorista",
    km_fim: km?.km ?? null,
  };
  await armazem.salvarSessao(fechada);
  await desligarAtribuicao(ativa.id);
  if (usuarioAtual) {
    localStorage.removeItem(chaveAtiva(usuarioAtual));
    if (motivo) localStorage.setItem(`rastreamento_encerrada_auto:${usuarioAtual}`, motivo);
  }
  atualizar({ ativa: null, encerradaAutomaticamente: motivo ?? null });
  if (motivo) {
    void notificar(ID_NOTIF_AVISO, "Jornada encerrada automaticamente",
      motivo === "fim_turno" ? "Fim do turno com o veículo parado."
        : motivo === "substituida" ? `Outro motorista iniciou jornada no veículo ${ativa.placa ?? ""}. O seu trajeto parou de contar para ele.`
          : "Veículo parado por muito tempo.");
  }
  void sincronizarAgora(true);
  void ligarDetectorFrota();
}

// ─── Sem jornada: beacons da frota por perto ─────────────────────────────────

const filaAvistamentos = new FilaAvistamentos(
  typeof localStorage !== "undefined" ? localStorage : { getItem: () => null, setItem: () => {} },
);
const controleAvistamento = new ControleAvistamento();
let detectorFrota: ScannerBeacon | null = null;
let relogioSugestao: ReturnType<typeof setInterval> | null = null;
let listaFrota: BeaconFrota[] = [];
const CHAVE_BEACONS_FROTA = "rastreamento_beacons_frota";

/** Plugin nativo (Android): scan com o app fechado — ver BeaconSegundoPlano.java. */
interface PluginSegundoPlano {
  ativarSegundoPlano(o: { beacons: BeaconFrota[]; url: string; chave: string; token: string }):
    Promise<{ ativo: boolean; erro: string | null; localizacaoSempre: boolean }>;
  desativarSegundoPlano(o: { esquecer?: boolean }): Promise<void>;
  lerAvistamentos(): Promise<{ avistamentos: Avistamento[] }>;
  lerSugestao(): Promise<{ vehicle_id?: string; placa?: string; ms?: number }>;
  pedirLocalizacaoSempre(): Promise<void>;
}
const nativoBg = () => plugin<PluginSegundoPlano>("ScannerBeacon");
const chaveToken = () => `rastreamento_token_avist:${usuarioAtual}`;

/** Token deste aparelho, só para enviar avistamentos com o app fechado. */
async function tokenAparelho(): Promise<string | null> {
  const guardado = localStorage.getItem(chaveToken());
  if (guardado) return guardado;
  try {
    const { data, error } = await (supabase as any).rpc("frota_app_token_avistamentos");
    if (error || typeof data !== "string") return null;
    localStorage.setItem(chaveToken(), data);
    return data;
  } catch {
    return null;
  }
}

async function ligarSegundoPlano(beacons: BeaconFrota[]) {
  const n = nativoBg();
  if (!n || beacons.length === 0) return;
  const token = await tokenAparelho();
  if (!token || estado.ativa) return;
  try {
    const r = await n.ativarSegundoPlano({
      beacons,
      url: (supabase as any).supabaseUrl,
      chave: (supabase as any).supabaseKey,
      token,
    });
    atualizar({ beaconAppFechado: !r.ativo ? "indisponivel" : r.localizacaoSempre ? "ativo" : "sem_permissao" });
  } catch {
    atualizar({ beaconAppFechado: "indisponivel" });
  }
}

/** "Permitir o tempo todo" (Android 10+) para o beacon com o app fechado. */
export async function permitirBeaconAppFechado() {
  await nativoBg()?.pedirLocalizacaoSempre().catch(() => {});
  if (!estado.ativa && listaFrota.length) void ligarSegundoPlano(listaFrota);
}

/** Traz do Android o que foi visto com o app fechado (avistamentos e sugestão). */
async function drenarSegundoPlano() {
  const n = nativoBg();
  if (!n) return;
  try {
    const { avistamentos } = await n.lerAvistamentos();
    for (const a of avistamentos ?? []) {
      if (a?.uid && a?.vehicle_id) filaAvistamentos.adicionar({ ...a, ms: a.ms ?? Date.parse(a.t) });
    }
    if (avistamentos?.length) void enviarAvistamentos();
    const s = await n.lerSugestao();
    if (s?.vehicle_id && !estado.ativa && Date.now() - (s.ms ?? 0) < 15 * 60_000) {
      controleAvistamento.visto(s.vehicle_id, Date.now());
      if (!listaFrota.some((b) => b.vehicle_id === s.vehicle_id)) {
        atualizar({ sugestaoVeiculo: { vehicle_id: s.vehicle_id, placa: s.placa ?? null } });
      } else {
        atualizarSugestao(listaFrota);
      }
    }
  } catch { /* plugin antigo (APK sem o scan em segundo plano) */ }
}

const aoVoltarAoApp = () => {
  if (typeof document !== "undefined" && document.visibilityState === "visible") void drenarSegundoPlano();
};

async function beaconsDaFrota(): Promise<BeaconFrota[]> {
  try {
    const { data, error } = await (supabase as any).rpc("frota_app_beacons_frota");
    if (!error && Array.isArray(data)) {
      localStorage.setItem(CHAVE_BEACONS_FROTA, JSON.stringify(data));
      return data as BeaconFrota[];
    }
  } catch { /* offline: usa a lista guardada */ }
  try { return JSON.parse(localStorage.getItem(CHAVE_BEACONS_FROTA) ?? "[]"); } catch { return []; }
}

/** Velocidade e posição agora (uma leitura), para saber se o veículo está andando. */
function posicaoAgora(): Promise<{ lat: number; lon: number; kmh: number | null } | null> {
  if (typeof navigator === "undefined" || !navigator.geolocation) return Promise.resolve(null);
  return new Promise((resolve) => {
    navigator.geolocation.getCurrentPosition(
      (p) => resolve({
        lat: p.coords.latitude,
        lon: p.coords.longitude,
        kmh: p.coords.speed != null && p.coords.speed >= 0 ? Math.round(p.coords.speed * 36) / 10 : null,
      }),
      () => resolve(null),
      { enableHighAccuracy: true, maximumAge: 15_000, timeout: 15_000 },
    );
  });
}

function atualizarSugestao(beacons: BeaconFrota[]) {
  const v = estado.ativa ? null : controleAvistamento.sugestao(Date.now());
  const b = v ? beacons.find((x) => x.vehicle_id === v) : null;
  const atual = estado.sugestaoVeiculo;
  if ((b?.vehicle_id ?? null) === (atual?.vehicle_id ?? null)) return;
  atualizar({ sugestaoVeiculo: b ? { vehicle_id: b.vehicle_id, placa: b.placa } : null });
}

/** Sem jornada aberta: procura os beacons da frota (app aberto). */
async function ligarDetectorFrota() {
  if (detectorFrota || estado.ativa || !usuarioAtual) return;
  const beacons = await beaconsDaFrota();
  listaFrota = beacons;
  if (beacons.length === 0 || estado.ativa || detectorFrota) return;
  void ligarSegundoPlano(beacons);
  const det = new ScannerBeacon(beacons, (ms, rssi, b) => {
    const veic = (b as BeaconFrota).vehicle_id;
    if (controleAvistamento.visto(veic, ms).registrar) {
      void posicaoAgora().then((pos) => {
        filaAvistamentos.adicionar({
          uid: crypto.randomUUID(), vehicle_id: veic, t: new Date(ms).toISOString(), ms,
          lat: pos ? Math.round(pos.lat * 1e7) / 1e7 : null,
          lon: pos ? Math.round(pos.lon * 1e7) / 1e7 : null,
          kmh: pos?.kmh ?? null, rssi,
        });
        void enviarAvistamentos();
      });
    }
    atualizarSugestao(beacons);
  });
  detectorFrota = det;
  if (!(await det.iniciar())) { detectorFrota = null; return; }
  relogioSugestao = setInterval(() => atualizarSugestao(beacons), 30_000);
}

async function desligarDetectorFrota(opcoes: { esquecer?: boolean } = {}) {
  // Jornada aberta (o scan da jornada assume) ou logout: desliga o do app fechado.
  await nativoBg()?.desativarSegundoPlano({ esquecer: !!opcoes.esquecer }).catch(() => {});
  atualizar({ beaconAppFechado: null });
  if (relogioSugestao) { clearInterval(relogioSugestao); relogioSugestao = null; }
  const det = detectorFrota;
  detectorFrota = null;
  await det?.parar();
  controleAvistamento.limpar();
  atualizar({ sugestaoVeiculo: null });
}

let enviandoAvistamentos = false;
async function enviarAvistamentos() {
  if (enviandoAvistamentos || (typeof navigator !== "undefined" && navigator.onLine === false)) return;
  const lote = filaAvistamentos.pendentes(200);
  if (lote.length === 0) return;
  enviandoAvistamentos = true;
  try {
    const { data, error } = await (supabase as any).rpc("frota_app_registrar_avistamentos", {
      p_avistamentos: lote.map(({ ms: _ms, ...a }) => a),
    });
    if (!error) {
      filaAvistamentos.remover([
        ...(data?.aceitos ?? []),
        ...((data?.descartados ?? []) as { uid: string }[]).map((d) => d.uid),
      ]);
    } else if (error.code === "42501") {
      filaAvistamentos.remover(lote.map((a) => a.uid));   // sem acesso ao app: não adianta insistir
    }
  } catch { /* sem rede: tenta no próximo ciclo */ } finally {
    enviandoAvistamentos = false;
  }
}

/** "Agora não" na sugestão de jornada. */
export function dispensarSugestao() {
  const s = estado.sugestaoVeiculo;
  if (!s) return;
  controleAvistamento.adiar(s.vehicle_id, Date.now());
  atualizar({ sugestaoVeiculo: null });
}

/** Fecha o aviso de "jornada encerrada sozinha" mostrado ao abrir o app. */
export function dispensarAvisoEncerramento() {
  if (usuarioAtual) localStorage.removeItem(`rastreamento_encerrada_auto:${usuarioAtual}`);
  atualizar({ encerradaAutomaticamente: null });
}
