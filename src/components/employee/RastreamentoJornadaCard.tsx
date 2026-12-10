import { useEffect, useState } from "react";
import { formatDistanceToNow } from "date-fns";
import { ptBR } from "date-fns/locale";
import {
  MapPin, Play, Square, RefreshCw, CloudOff, BatteryWarning, AlertTriangle, QrCode, Bluetooth, Car, Clock,
} from "lucide-react";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent,
  AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { useRastreamentoJornada } from "@/hooks/useRastreamentoJornada";
import { useOnlineStatus } from "@/hooks/useOnlineStatus";
import { bateriaSemRestricao, pedirBateriaSemRestricao } from "@/lib/rastreamento/coletor";
import { useToast } from "@/hooks/use-toast";
import { QrScannerModal } from "@/pages/app/sms/QrScannerModal";
import { cn } from "@/lib/utils";
import { KmPainelDialog } from "./KmPainelDialog";
import type { KmInformado } from "@/lib/rastreamento/jornada";
import type { ModoKmPainel } from "@/lib/rastreamento/kmPainel";

const CHAVE_CONSENTIMENTO = "rastreamento_consentimento_v1";

function haQuanto(ms: number | null) {
  if (!ms) return "nunca";
  return formatDistanceToNow(ms, { addSuffix: true, locale: ptBR });
}

/**
 * Jornada de rastreamento no Início do App Motorista: liga/desliga a coleta
 * de GPS do veículo vinculado e mostra o que ainda falta enviar.
 */
export function RastreamentoJornadaCard({ vehicle }: { vehicle: { id: string; placa: string } | null }) {
  const j = useRastreamentoJornada();
  const { isOnline } = useOnlineStatus();
  const { toast } = useToast();
  const [consentir, setConsentir] = useState(false);
  const [confirmarFim, setConfirmarFim] = useState(false);
  const [ocupado, setOcupado] = useState(false);
  const [bateriaOk, setBateriaOk] = useState<boolean | null>(null);
  const [lerQr, setLerQr] = useState(false);
  // Tela do KM do painel (iniciar ou encerrar).
  const [pedirKm, setPedirKm] = useState<{
    momento: "inicio" | "fim"; placa: string | null; modo: Exclude<ModoKmPainel, "nao">; referencia: number | null; config?: any;
  } | null>(null);
  /** Início pendente de consentimento: veículo atribuído (null) ou lido por QR. */
  const [pendente, setPendente] = useState<{ id: string; placa: string | null; checkin: "atribuido" | "qr" | "beacon"; config?: any } | null>(null);

  useEffect(() => {
    if (j.ativa) bateriaSemRestricao().then(setBateriaOk);
  }, [j.ativa]);

  if (!j.carregado) return null;

  const ativaOutroVeiculo = j.ativa && vehicle && j.ativa.vehicle_id !== vehicle.id;

  const iniciar = async (
    alvo = pendente ?? (vehicle ? { id: vehicle.id, placa: vehicle.placa, checkin: "atribuido" as const } : null),
    km: KmInformado | null = null,
  ) => {
    if (!alvo) return;
    setOcupado(true);
    try {
      await j.iniciarJornada(
        { id: alvo.id, placa: alvo.placa },
        { checkin: alvo.checkin, km, ...(alvo.config !== undefined ? { config: alvo.config } : {}) },
      );
      toast({
        title: "Jornada iniciada",
        description: `${alvo.placa ?? "Veículo"} — o trajeto será registrado mesmo sem sinal de celular.`,
      });
    } catch (e: any) {
      toast({ title: "Não foi possível iniciar", description: e?.message ?? String(e), variant: "destructive" });
    } finally {
      setOcupado(false);
      setPendente(null);
      setPedirKm(null);
    }
  };

  /** Depois do consentimento: pede o KM do painel se a frota exige (config guardada serve offline). */
  const continuarInicio = async (alvo: NonNullable<typeof pendente>) => {
    let cfg = alvo.config;
    if (cfg === undefined) {
      try { cfg = await j.buscarConfigRastreamento(alvo.id); } catch { cfg = null; }
    }
    const modo: ModoKmPainel = cfg?.km_painel ?? "obrigatorio";
    const comCfg = { ...alvo, config: cfg };
    setPendente(comCfg);
    if (modo === "nao") { void iniciar(comCfg); return; }
    setPedirKm({
      momento: "inicio", modo, placa: alvo.placa ?? cfg?.veiculo?.placa ?? null,
      referencia: cfg?.veiculo?.km_referencia != null ? Number(cfg.veiculo.km_referencia) : null, config: cfg,
    });
  };

  const pedirInicio = (alvo: NonNullable<typeof pendente>) => {
    setPendente(alvo);
    if (localStorage.getItem(CHAVE_CONSENTIMENTO)) void continuarInicio(alvo);
    else setConsentir(true);
  };

  /** Encerrar: pede o KM do painel se a frota exige; senão, a confirmação simples. */
  const pedirFim = async () => {
    const ativa = j.ativa;
    if (!ativa) return;
    let cfg: any = null;
    try { cfg = await j.buscarConfigRastreamento(ativa.vehicle_id); } catch { cfg = null; }
    const modo: ModoKmPainel = cfg?.km_painel ?? "obrigatorio";
    if (modo === "nao") { setConfirmarFim(true); return; }
    setPedirKm({
      momento: "fim", modo, placa: ativa.placa ?? null,
      referencia: ativa.km_inicio ?? (cfg?.veiculo?.km_referencia != null ? Number(cfg.veiculo.km_referencia) : null),
    });
  };

  /** QR do veículo lido: confere a placa (online) e inicia com check-in por QR. */
  const aoLerQr = async (id: string) => {
    setLerQr(false);
    setOcupado(true);
    try {
      const cfg = await j.buscarConfigRastreamento(id);
      // Sem rede e sem cache: inicia assim mesmo; o servidor confere o veículo ao sincronizar.
      const placa = cfg?.veiculo?.placa ?? null;
      pedirInicio({ id, placa, checkin: "qr", config: cfg });
    } catch (e: any) {
      toast({ title: "QR não reconhecido", description: e?.message ?? String(e), variant: "destructive" });
    } finally {
      setOcupado(false);
    }
  };

  const corAtrib = j.atribuicao === "dirigindo"
    ? "bg-green-50 text-green-800 border-green-200"
    : j.atribuicao === "movendo_nao_confirmado"
      ? "bg-amber-50 text-amber-800 border-amber-300"
      : "bg-slate-50 text-slate-600 border-slate-200";

  const encerrar = async (km: KmInformado | null = null) => {
    setOcupado(true);
    try {
      await j.encerrarJornada(km);
      toast({ title: "Jornada encerrada", description: "A localização parou de ser registrada." });
    } finally {
      setOcupado(false);
      setConfirmarFim(false);
      setPedirKm(null);
    }
  };

  return (
    <div className="bg-white dark:bg-slate-800 rounded-2xl shadow-sm overflow-hidden">
      <div className="px-4 pt-4 pb-3 border-b border-slate-100 dark:border-slate-700 flex items-center justify-between">
        <p className="text-xs font-semibold text-slate-500 uppercase tracking-wide">Rastreamento da jornada</p>
        <span className={cn(
          "text-[10px] font-semibold px-2 py-0.5 rounded-full flex items-center gap-1",
          j.ativa ? "bg-green-100 text-green-700" : "bg-slate-100 text-slate-500",
        )}>
          {j.ativa && <span className="h-1.5 w-1.5 rounded-full bg-green-500 animate-pulse" />}
          {j.ativa ? "Ativo" : "Desligado"}
        </span>
      </div>

      <div className="p-4 space-y-3">
        {j.ativa ? (
          <>
            <div className="flex items-start gap-3">
              <div className="h-10 w-10 bg-green-50 dark:bg-green-900/30 rounded-xl flex items-center justify-center flex-shrink-0">
                <MapPin className="h-5 w-5 text-green-600" />
              </div>
              <div className="flex-1 min-w-0 text-sm">
                <p className="font-semibold text-slate-800 dark:text-slate-100">
                  {j.ativa.placa ?? "Veículo"} · desde {new Date(j.ativa.iniciada_em).toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" })}
                </p>
                <p className="text-xs text-slate-500">Último ponto GPS: {haQuanto(j.ultimoPontoEm)}</p>
                {j.modo === "navegador" && (
                  <p className="text-xs text-amber-600 mt-1">Pelo navegador a coleta só funciona com esta tela aberta. Use o App Motorista instalado.</p>
                )}
              </div>
            </div>
            {j.descricaoAtribuicao && (
              <div className={cn("rounded-xl border px-3 py-2 text-xs flex items-center gap-2", corAtrib)}>
                <Car className="h-4 w-4 flex-shrink-0" />
                <span className="flex-1">{j.descricaoAtribuicao}</span>
                {j.atribuicao !== "dirigindo" && (
                  <button
                    onClick={() => j.retomarDirigindo()}
                    className="rounded-lg bg-green-600 px-2 py-1 text-[11px] font-semibold text-white"
                  >
                    Estou dirigindo
                  </button>
                )}
              </div>
            )}
            {j.beacon !== "sem_beacon" && (
              <p className={cn("text-xs flex items-center gap-1", j.beacon === "indisponivel" ? "text-amber-600" : "text-slate-500")}>
                <Bluetooth className="h-3.5 w-3.5" />
                {j.beacon === "indisponivel"
                  ? `Beacon do veículo: ${j.beaconErro ?? "Bluetooth indisponível"} O app vai perguntar quando precisar.`
                  : `Beacon do veículo: ${j.beaconVistoEm ? `visto ${haQuanto(j.beaconVistoEm)}` : "procurando…"}`}
              </p>
            )}
            {j.avisoEncerramento && (
              <p className="text-xs text-amber-700 flex gap-1">
                <Clock className="h-3.5 w-3.5 flex-shrink-0 mt-0.5" />
                {j.avisoEncerramento.motivo === "fim_turno" ? "Fim do turno" : "Veículo parado há muito tempo"}: a jornada encerra sozinha às{" "}
                {new Date(j.avisoEncerramento.em).toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" })}.
              </p>
            )}
            {ativaOutroVeiculo && (
              <p className="text-xs text-amber-600">A jornada ativa é de outro veículo. Encerre e inicie de novo com o veículo atual.</p>
            )}
          </>
        ) : (
          <>
            {j.encerradaAutomaticamente && (
              <div className="rounded-xl border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-800 flex gap-2">
                <Clock className="h-4 w-4 flex-shrink-0" />
                <span className="flex-1">
                  {j.encerradaAutomaticamente === "substituida"
                    ? "Sua última jornada foi encerrada porque outro motorista iniciou jornada no mesmo veículo."
                    : `A última jornada foi encerrada sozinha (${j.encerradaAutomaticamente === "fim_turno" ? "fim do turno" : "veículo parado por muito tempo"}).`}
                  {" "}Inicie de novo ao pegar o veículo.
                </span>
                <button onClick={() => j.dispensarAvisoEncerramento()} className="font-semibold">OK</button>
              </div>
            )}
            {j.beaconAppFechado === "sem_permissao" && (
              <div className="rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900 space-y-1.5">
                <p>
                  Para o app reconhecer o veículo mesmo fechado, permita a localização <b>o tempo todo</b>.
                  Só é usada quando o celular encontra o beacon de um veículo da frota.
                </p>
                <button onClick={() => j.permitirBeaconAppFechado()} className="rounded-lg bg-amber-600 px-3 py-1.5 font-semibold text-white">
                  Permitir
                </button>
              </div>
            )}
            {j.sugestaoVeiculo && (
              <div className="rounded-xl border border-blue-200 bg-blue-50 px-3 py-3 text-sm text-blue-900 space-y-2">
                <p className="flex items-center gap-2 font-semibold">
                  <Bluetooth className="h-4 w-4" /> Iniciar jornada neste veículo? · {j.sugestaoVeiculo.placa ?? "veículo"}
                </p>
                <p className="text-xs">O celular está perto do beacon deste veículo.</p>
                <div className="flex gap-2">
                  <button
                    onClick={() => pedirInicio({ id: j.sugestaoVeiculo!.vehicle_id, placa: j.sugestaoVeiculo!.placa, checkin: "beacon" })}
                    disabled={ocupado}
                    className="flex-1 rounded-lg bg-green-600 py-2 text-xs font-semibold text-white disabled:opacity-50"
                  >
                    Iniciar jornada
                  </button>
                  <button onClick={() => j.dispensarSugestao()} className="rounded-lg border border-blue-300 px-3 py-2 text-xs">
                    Agora não
                  </button>
                </div>
              </div>
            )}
            <p className="text-sm text-slate-500">
              {j.exigirQr
                ? "Leia o QR Code colado no veículo para iniciar. O GPS registra o trajeto mesmo em obra sem sinal."
                : vehicle
                  ? "Inicie ao pegar o veículo. O GPS do celular registra o trajeto mesmo em obra sem sinal e envia quando a rede voltar."
                  : "Sem veículo vinculado a você. Leia o QR Code do veículo que vai usar."}
            </p>
          </>
        )}

        {/* Fila e sincronização */}
        <div className="flex items-center justify-between rounded-xl bg-slate-50 dark:bg-slate-900/40 px-3 py-2 text-xs">
          <div className="flex items-center gap-2 text-slate-600 dark:text-slate-300">
            {!isOnline && <CloudOff className="h-3.5 w-3.5 text-amber-500" />}
            <span>
              <b>{j.pendentes.toLocaleString("pt-BR")}</b> ponto{j.pendentes === 1 ? "" : "s"} aguardando envio
              <span className="block text-slate-400">Última sincronização: {haQuanto(j.ultimaSincronizacaoEm)}</span>
            </span>
          </div>
          <button
            onClick={() => j.sincronizarAgora()}
            disabled={j.sincronizando || !isOnline || j.pendentes === 0}
            className="p-1.5 rounded-full text-slate-400 hover:text-blue-500 disabled:opacity-40"
            title="Enviar agora"
          >
            <RefreshCw className={cn("h-4 w-4", j.sincronizando && "animate-spin text-blue-500")} />
          </button>
        </div>

        {j.erroGps && (
          <p className="text-xs text-red-600 flex gap-1"><AlertTriangle className="h-3.5 w-3.5 flex-shrink-0 mt-0.5" />{j.erroGps}</p>
        )}
        {j.erroEnvio && isOnline && (
          <p className="text-xs text-amber-600">Envio pendente: {j.erroEnvio}</p>
        )}
        {j.leiturasSimuladas > 0 && (
          <p className="text-xs text-red-600">Localização simulada detectada: essas leituras foram ignoradas.</p>
        )}
        {j.ativa && bateriaOk === false && (
          <button
            onClick={async () => { await pedirBateriaSemRestricao(); setBateriaOk(await bateriaSemRestricao()); }}
            className="w-full flex items-center gap-2 rounded-xl border border-amber-300 bg-amber-50 px-3 py-2 text-left text-xs text-amber-800"
          >
            <BatteryWarning className="h-4 w-4 flex-shrink-0" />
            A economia de bateria pode interromper o rastreamento. Toque para liberar o App Motorista.
          </button>
        )}

        {j.ativa ? (
          <button
            onClick={() => { void pedirFim(); }}
            disabled={ocupado}
            className="w-full flex items-center justify-center gap-2 rounded-xl bg-red-600 py-3 text-sm font-semibold text-white active:scale-[0.98] disabled:opacity-60"
          >
            <Square className="h-4 w-4" /> Encerrar jornada
          </button>
        ) : (
          <div className="space-y-2">
            {vehicle && !j.exigirQr && (
              <button
                onClick={() => pedirInicio({ id: vehicle.id, placa: vehicle.placa, checkin: "atribuido" })}
                disabled={ocupado}
                className="w-full flex items-center justify-center gap-2 rounded-xl bg-green-600 py-3 text-sm font-semibold text-white active:scale-[0.98] disabled:opacity-50"
              >
                <Play className="h-4 w-4" /> Iniciar jornada · {vehicle.placa}
              </button>
            )}
            <button
              onClick={() => setLerQr(true)}
              disabled={ocupado}
              className={cn(
                "w-full flex items-center justify-center gap-2 rounded-xl py-3 text-sm font-semibold active:scale-[0.98] disabled:opacity-50",
                vehicle && !j.exigirQr
                  ? "border border-slate-300 text-slate-700 dark:text-slate-200"
                  : "bg-green-600 text-white",
              )}
            >
              <QrCode className="h-4 w-4" /> {vehicle && !j.exigirQr ? "Outro veículo? Ler QR Code" : "Ler QR Code do veículo"}
            </button>
          </div>
        )}
      </div>

      {/* Consentimento (LGPD) — uma vez por aparelho */}
      {lerQr && (
        <QrScannerModal
          title="QR Code do veículo"
          hint="Aponte para o QR colado no veículo"
          onScan={(id) => void aoLerQr(id)}
          onClose={() => setLerQr(false)}
        />
      )}

      {/* Pergunta: o celular voltou a andar depois de estacionar */}
      <AlertDialog open={!!j.pergunta}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Você está dirigindo o veículo {j.pergunta?.placa ?? ""}?</AlertDialogTitle>
            <AlertDialogDescription>
              O celular voltou a se mover depois que o veículo ficou estacionado
              {j.pergunta ? ` (desde ${new Date(j.pergunta.desde).toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" })})` : ""}.
              Até você responder, este trecho não conta no KM nem nas velocidades do veículo.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter className="flex-col gap-2 sm:flex-col">
            <AlertDialogAction onClick={() => j.responderPergunta("sim")} className="w-full bg-green-600 hover:bg-green-700">
              Sim, continuar
            </AlertDialogAction>
            <AlertDialogCancel onClick={() => j.responderPergunta("nao")} className="w-full mt-0">
              Não, estou em outro veículo / a pé
            </AlertDialogCancel>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog open={consentir} onOpenChange={(v) => { setConsentir(v); if (!v && !ocupado) setPendente(null); }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Rastreamento durante a jornada</AlertDialogTitle>
            <AlertDialogDescription asChild>
              <div className="space-y-2 text-sm">
                <p>Enquanto a jornada estiver ativa, o app registra a localização do celular para controle do veículo da empresa: trajeto, quilometragem e velocidade nas vias internas da obra.</p>
                <p>O registro <b>só acontece com a jornada iniciada por você</b> e para quando você toca em <b>Encerrar jornada</b>. Uma notificação fica visível o tempo todo enquanto ele estiver ligado.</p>
                <p>Os dados ficam com a empresa e são vistos por quem gere a frota da sua obra.</p>
              </div>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Agora não</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                localStorage.setItem(CHAVE_CONSENTIMENTO, new Date().toISOString());
                if (pendente) void continuarInicio(pendente);
              }}
            >
              Concordo e iniciar
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {pedirKm && (
        <KmPainelDialog
          aberto
          momento={pedirKm.momento}
          placa={pedirKm.placa}
          modo={pedirKm.modo}
          referencia={pedirKm.referencia}
          ocupado={ocupado}
          onCancelar={() => { setPedirKm(null); if (pedirKm.momento === "inicio") setPendente(null); }}
          onConfirmar={(km) => {
            if (pedirKm.momento === "fim") void encerrar(km);
            else if (pendente) void iniciar({ ...pendente, config: pedirKm.config }, km);
          }}
        />
      )}

      <AlertDialog open={confirmarFim} onOpenChange={setConfirmarFim}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Encerrar a jornada?</AlertDialogTitle>
            <AlertDialogDescription>
              O registro da localização para agora. Os pontos que ainda não subiram continuam guardados e são enviados quando houver sinal.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Continuar rastreando</AlertDialogCancel>
            <AlertDialogAction onClick={() => { void encerrar(); }}>Encerrar</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
