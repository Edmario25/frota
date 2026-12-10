import { useEffect, useState } from "react";
import { formatDistanceToNow } from "date-fns";
import { ptBR } from "date-fns/locale";
import { MapPin, Play, Square, RefreshCw, CloudOff, BatteryWarning, AlertTriangle } from "lucide-react";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent,
  AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { useRastreamentoJornada } from "@/hooks/useRastreamentoJornada";
import { useOnlineStatus } from "@/hooks/useOnlineStatus";
import { bateriaSemRestricao, pedirBateriaSemRestricao } from "@/lib/rastreamento/coletor";
import { useToast } from "@/hooks/use-toast";
import { cn } from "@/lib/utils";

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

  useEffect(() => {
    if (j.ativa) bateriaSemRestricao().then(setBateriaOk);
  }, [j.ativa]);

  if (!j.carregado) return null;

  const ativaOutroVeiculo = j.ativa && vehicle && j.ativa.vehicle_id !== vehicle.id;

  const iniciar = async () => {
    if (!vehicle) return;
    setOcupado(true);
    try {
      await j.iniciarJornada({ id: vehicle.id, placa: vehicle.placa });
      toast({ title: "Jornada iniciada", description: "O trajeto será registrado mesmo sem sinal de celular." });
    } catch (e: any) {
      toast({ title: "Não foi possível iniciar", description: e?.message ?? String(e), variant: "destructive" });
    } finally {
      setOcupado(false);
    }
  };

  const pedirInicio = () => {
    if (localStorage.getItem(CHAVE_CONSENTIMENTO)) void iniciar();
    else setConsentir(true);
  };

  const encerrar = async () => {
    setOcupado(true);
    try {
      await j.encerrarJornada();
      toast({ title: "Jornada encerrada", description: "A localização parou de ser registrada." });
    } finally {
      setOcupado(false);
      setConfirmarFim(false);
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
            {ativaOutroVeiculo && (
              <p className="text-xs text-amber-600">A jornada ativa é de outro veículo. Encerre e inicie de novo com o veículo atual.</p>
            )}
          </>
        ) : (
          <p className="text-sm text-slate-500">
            {vehicle
              ? "Inicie ao pegar o veículo. O GPS do celular registra o trajeto mesmo em obra sem sinal e envia quando a rede voltar."
              : "Sem veículo vinculado a você. Peça ao gestor para atribuir um veículo."}
          </p>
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
            onClick={() => setConfirmarFim(true)}
            disabled={ocupado}
            className="w-full flex items-center justify-center gap-2 rounded-xl bg-red-600 py-3 text-sm font-semibold text-white active:scale-[0.98] disabled:opacity-60"
          >
            <Square className="h-4 w-4" /> Encerrar jornada
          </button>
        ) : (
          <button
            onClick={pedirInicio}
            disabled={!vehicle || ocupado}
            className="w-full flex items-center justify-center gap-2 rounded-xl bg-green-600 py-3 text-sm font-semibold text-white active:scale-[0.98] disabled:opacity-50"
          >
            <Play className="h-4 w-4" /> Iniciar jornada{vehicle ? ` · ${vehicle.placa}` : ""}
          </button>
        )}
      </div>

      {/* Consentimento (LGPD) — uma vez por aparelho */}
      <AlertDialog open={consentir} onOpenChange={setConsentir}>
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
                void iniciar();
              }}
            >
              Concordo e iniciar
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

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
            <AlertDialogAction onClick={encerrar}>Encerrar</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
