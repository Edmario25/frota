/**
 * Bloco "Rastreamento pelo app" do cadastro de veículo (leve e pesado).
 * Beacon Bluetooth (mesma tabela da aba Configurações → Rastreadores), atalho
 * para o QR Code do veículo e um resumo só de leitura da jornada atual.
 * O beacon salva na hora, separado do botão "Salvar" do veículo.
 */
import { useEffect, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { formatDistanceToNowStrict } from "date-fns";
import { ptBR } from "date-fns/locale";
import { toast } from "sonner";
import { supabase } from "@/integrations/supabase/client";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Bluetooth, QrCode, RadioTower, Trash2 } from "lucide-react";
import { QrCodeVeiculoDialog } from "@/components/frota/QrCodeVeiculoDialog";
import {
  BEACON_VAZIO, beaconDuplicado, beaconParaDigitado, identificacaoBeacon, montarBeacon,
  type BeaconDigitado, type BeaconLinha, type TipoBeacon,
} from "@/lib/rastreamento/beaconCadastro";

interface Props {
  vehicle: { id: string; placa: string; marca?: string | null; modelo?: string | null; ano?: number | null } | null | undefined;
}

const db = supabase as any;

export function RastreamentoVeiculoSection({ vehicle }: Props) {
  const qc = useQueryClient();
  const [qrAberto, setQrAberto] = useState(false);
  const [editando, setEditando] = useState(false);
  const [d, setD] = useState<BeaconDigitado>(BEACON_VAZIO);
  const [salvando, setSalvando] = useState(false);
  const id = vehicle?.id;

  const { data: beacons = [] } = useQuery({
    queryKey: ["frota_veiculo_beacons"],
    enabled: !!id,
    queryFn: async () => {
      const { data, error } = await db.from("frota_veiculo_beacons")
        .select("vehicle_id, tipo, uuid, major, minor, namespace_id, instance_id, mac, descricao, ativo");
      if (error) throw error;
      return (data ?? []) as BeaconLinha[];
    },
  });
  const meu = beacons.find((b) => b.vehicle_id === id) ?? null;

  const { data: resumo } = useQuery({
    queryKey: ["rastreamento-veiculo-resumo", id],
    enabled: !!id,
    queryFn: async () => {
      const [sessaoRes, estadoRes] = await Promise.all([
        db.from("frota_rastreamento_sessoes").select("employee_id, iniciada_em")
          .eq("vehicle_id", id).is("encerrada_em", null).order("iniciada_em", { ascending: false }).limit(1),
        db.from("frota_rastreamento_estado").select("ultimo_device_time").eq("vehicle_id", id).maybeSingle(),
      ]);
      const sessao = sessaoRes.data?.[0] ?? null;
      let motorista: string | null = null;
      if (sessao) {
        const { data } = await db.from("employees").select("nome").eq("id", sessao.employee_id).maybeSingle();
        motorista = data?.nome ?? "—";
      }
      return { sessao, motorista, ultimaPosicao: (estadoRes.data?.ultimo_device_time as string | null) ?? null };
    },
  });

  useEffect(() => { setEditando(false); setD(meu ? beaconParaDigitado(meu) : BEACON_VAZIO); }, [id, meu?.vehicle_id]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!vehicle?.id) {
    return (
      <div className="rounded-lg border border-sky-200 bg-sky-50/50 p-4 text-sm text-muted-foreground">
        <div className="flex items-center gap-2 text-sky-700 font-semibold mb-1"><RadioTower className="h-4 w-4" /> Rastreamento pelo app</div>
        Salve o veículo primeiro. Depois, ao editar, aparecem o beacon e o QR Code.
      </div>
    );
  }

  const salvar = async () => {
    const { linha, erro } = montarBeacon(vehicle.id, d);
    if (erro) { toast.error(erro); return; }
    // Confere no banco na hora (a lista em cache pode estar velha).
    const { data: todos, error: e1 } = await db.from("frota_veiculo_beacons")
      .select("vehicle_id, tipo, uuid, major, minor, namespace_id, instance_id, mac");
    if (e1) { toast.error(`Não foi possível conferir os beacons: ${e1.message}`); return; }
    const dup = beaconDuplicado(linha!, (todos ?? []) as BeaconLinha[]);
    if (dup) {
      const { data: v } = await db.from("vehicles").select("placa").eq("id", dup.vehicle_id).maybeSingle();
      toast.error(`Este beacon já está cadastrado no veículo ${v?.placa ?? "outro veículo"}. Remova de lá antes ou confira o major/minor.`);
      return;
    }
    setSalvando(true);
    const { error } = await db.from("frota_veiculo_beacons").upsert(linha, { onConflict: "vehicle_id" });
    setSalvando(false);
    if (error) {
      toast.error(error.code === "23514" ? "Identificação inválida: confira o UUID, namespace, instância ou MAC." : `Não foi possível salvar: ${error.message}`);
      return;
    }
    toast.success("Beacon salvo. Vale a partir da próxima jornada neste veículo.");
    setEditando(false);
    qc.invalidateQueries({ queryKey: ["frota_veiculo_beacons"] });
  };

  const remover = async () => {
    const { error } = await db.from("frota_veiculo_beacons").delete().eq("vehicle_id", vehicle.id);
    if (error) { toast.error(`Não foi possível remover: ${error.message}`); return; }
    toast.success("Beacon removido.");
    qc.invalidateQueries({ queryKey: ["frota_veiculo_beacons"] });
  };

  const campo = (k: keyof BeaconDigitado) => ({ value: d[k] as string, onChange: (e: React.ChangeEvent<HTMLInputElement>) => setD({ ...d, [k]: e.target.value }) });

  return (
    <div className="rounded-lg border border-sky-200 bg-sky-50/50 p-4 space-y-4">
      <div className="flex items-center gap-2 text-sky-700">
        <RadioTower className="h-4 w-4" />
        <span className="text-sm font-semibold">Rastreamento pelo app</span>
      </div>

      {/* Resumo da jornada */}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 text-xs">
        <div>
          <div className="text-muted-foreground">Jornada atual</div>
          <div className="font-medium">
            {resumo?.sessao
              ? `aberta desde ${new Date(resumo.sessao.iniciada_em).toLocaleString("pt-BR", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" })}`
              : "nenhuma"}
          </div>
        </div>
        <div>
          <div className="text-muted-foreground">Motorista</div>
          <div className="font-medium">{resumo?.motorista ?? "—"}</div>
        </div>
        <div>
          <div className="text-muted-foreground">Última posição</div>
          <div className="font-medium">
            {resumo?.ultimaPosicao ? formatDistanceToNowStrict(new Date(resumo.ultimaPosicao), { locale: ptBR, addSuffix: true }) : "nenhuma ainda"}
          </div>
        </div>
      </div>

      {/* QR Code */}
      <div className="flex flex-wrap items-center gap-3">
        <Button type="button" variant="outline" size="sm" className="gap-2" onClick={() => setQrAberto(true)}>
          <QrCode className="h-4 w-4" /> Ver / imprimir QR Code
        </Button>
        <span className="text-xs text-muted-foreground">O motorista lê este QR para iniciar a jornada.</span>
      </div>

      {/* Beacon */}
      <div className="space-y-2">
        <div className="flex items-center gap-2 text-sm font-medium"><Bluetooth className="h-4 w-4 text-sky-600" /> Beacon Bluetooth</div>
        {!editando ? (
          meu ? (
            <div className="flex flex-wrap items-center gap-2 text-xs">
              <span className="rounded border bg-background px-2 py-1 font-mono">
                {meu.tipo === "ibeacon" ? "iBeacon" : meu.tipo === "eddystone" ? "Eddystone" : "MAC"} · {identificacaoBeacon(meu)}
              </span>
              {meu.ativo === false && <span className="text-amber-700">(desligado em Configurações → Rastreadores)</span>}
              <Button type="button" size="sm" variant="ghost" onClick={() => setEditando(true)}>Alterar</Button>
              <Button type="button" size="sm" variant="ghost" className="text-destructive gap-1" onClick={remover}><Trash2 className="h-3.5 w-3.5" /> Remover</Button>
            </div>
          ) : (
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-xs text-muted-foreground">Sem beacon: o app pergunta ao motorista quando o veículo volta a andar.</span>
              <Button type="button" size="sm" variant="outline" onClick={() => { setD(BEACON_VAZIO); setEditando(true); }}>Cadastrar beacon</Button>
            </div>
          )
        ) : (
          <div className="space-y-2">
            <div className="flex flex-wrap gap-2">
              <Select value={d.tipo} onValueChange={(v) => setD({ ...d, tipo: v as TipoBeacon })}>
                <SelectTrigger className="w-40"><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="ibeacon">iBeacon</SelectItem>
                  <SelectItem value="eddystone">Eddystone-UID</SelectItem>
                  <SelectItem value="mac">Só o MAC</SelectItem>
                </SelectContent>
              </Select>
              {d.tipo === "ibeacon" && (
                <>
                  <Input className="w-80 font-mono" placeholder="UUID fda50693-a4e2-4fb1-afcf-c6eb07647825" {...campo("uuid")} />
                  <Input className="w-24" placeholder="Major" inputMode="numeric" {...campo("major")} />
                  <Input className="w-24" placeholder="Minor" inputMode="numeric" {...campo("minor")} />
                  <Input className="w-48 font-mono" placeholder="MAC (opcional)" {...campo("mac")} />
                </>
              )}
              {d.tipo === "eddystone" && (
                <>
                  <Input className="w-64 font-mono" placeholder="Namespace (20 hex)" {...campo("namespace_id")} />
                  <Input className="w-44 font-mono" placeholder="Instância (12 hex)" {...campo("instance_id")} />
                </>
              )}
              {d.tipo === "mac" && <Input className="w-52 font-mono" placeholder="AA:BB:CC:DD:EE:FF" {...campo("mac")} />}
              <Input className="w-48" placeholder="Descrição (opcional)" {...campo("descricao")} />
            </div>
            <div className="flex gap-2">
              <Button type="button" size="sm" onClick={salvar} disabled={salvando}>{salvando ? "Salvando…" : "Salvar beacon"}</Button>
              <Button type="button" size="sm" variant="ghost" onClick={() => setEditando(false)}>Cancelar</Button>
            </div>
          </div>
        )}
      </div>

      <QrCodeVeiculoDialog
        vehicle={{ id: vehicle.id, placa: vehicle.placa, marca: vehicle.marca ?? "", modelo: vehicle.modelo ?? "", ano: vehicle.ano ?? null }}
        open={qrAberto}
        onOpenChange={setQrAberto}
      />
    </div>
  );
}
