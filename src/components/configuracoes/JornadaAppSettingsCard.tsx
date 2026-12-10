import { useEffect, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { Smartphone, Bluetooth, Loader2, Trash2 } from "lucide-react";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { Badge } from "@/components/ui/badge";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { supabase } from "@/integrations/supabase/client";

interface ParametrosJornada {
  rastreamento_exigir_qr: boolean;
  rastreamento_parada_min: number;
  rastreamento_resposta_min: number;
  rastreamento_raio_carona_m: number;
  rastreamento_encerrar_parado_h: number;
  rastreamento_fim_turno: string | null;
  rastreamento_prazo_confirmacao_h: number;
  rastreamento_km_painel: "nao" | "opcional" | "obrigatorio";
  rastreamento_km_tolerancia_km: number;
  rastreamento_km_tolerancia_pct: number;
}

interface Beacon {
  vehicle_id: string;
  tipo: "ibeacon" | "eddystone" | "mac";
  uuid: string | null;
  major: number | null;
  minor: number | null;
  namespace_id: string | null;
  instance_id: string | null;
  mac: string | null;
  descricao: string | null;
  ativo: boolean;
}

const PADRAO: ParametrosJornada = {
  rastreamento_exigir_qr: false,
  rastreamento_parada_min: 5,
  rastreamento_resposta_min: 10,
  rastreamento_raio_carona_m: 300,
  rastreamento_encerrar_parado_h: 4,
  rastreamento_fim_turno: null,
  rastreamento_prazo_confirmacao_h: 24,
  rastreamento_km_painel: "obrigatorio",
  rastreamento_km_tolerancia_km: 5,
  rastreamento_km_tolerancia_pct: 10,
};

const CAMPOS: { campo: keyof ParametrosJornada; rotulo: string; ajuda: string; min: number; max: number; passo?: number }[] = [
  { campo: "rastreamento_parada_min", rotulo: "Parado para estacionar (min)", ajuda: "Sem sair de 50 m por este tempo = veículo estacionado; o trajeto pausa.", min: 1, max: 60 },
  { campo: "rastreamento_resposta_min", rotulo: "Prazo de resposta (min)", ajuda: "Tempo para o motorista responder \"Você está dirigindo?\" antes do alerta.", min: 1, max: 120 },
  { campo: "rastreamento_raio_carona_m", rotulo: "Raio de carona (m)", ajuda: "Sem resposta e mais longe que isto da vaga = carona presumida.", min: 100, max: 5000 },
  { campo: "rastreamento_encerrar_parado_h", rotulo: "Encerrar parado após (h)", ajuda: "Estacionado por este tempo, a jornada encerra sozinha (aviso 15 min antes).", min: 0.5, max: 24, passo: 0.5 },
  { campo: "rastreamento_prazo_confirmacao_h", rotulo: "Prazo para conferir trecho (h)", ajuda: "Trecho não confirmado que ninguém resolver sai do KM depois disto.", min: 1, max: 168 },
  { campo: "rastreamento_km_tolerancia_km", rotulo: "Tolerância do hodômetro (km)", ajuda: "Diferença entre o hodômetro e o KM das jornadas aceita sem alerta.", min: 0, max: 1000 },
  { campo: "rastreamento_km_tolerancia_pct", rotulo: "Tolerância do hodômetro (%)", ajuda: "Ou esta porcentagem do trecho, o que for maior (o GPS mede um pouco menos que o painel).", min: 0, max: 100 },
];

const VAZIO = { vehicle_id: "", tipo: "ibeacon" as Beacon["tipo"], uuid: "", major: "", minor: "", namespace_id: "", instance_id: "", mac: "", descricao: "" };

function identificacao(b: Beacon) {
  if (b.tipo === "ibeacon") return `${b.uuid}${b.major != null ? ` · ${b.major}` : ""}${b.minor != null ? `/${b.minor}` : ""}${b.mac ? ` · ${b.mac}` : ""}`;
  if (b.tipo === "eddystone") return `${b.namespace_id} · ${b.instance_id}`;
  return b.mac ?? "";
}

/**
 * Regras do vínculo celular ↔ veículo no App Motorista (fleet_config) e
 * beacons Bluetooth por veículo. Com beacon cadastrado e ativo, o app usa o
 * beacon automaticamente naquele veículo — não há chave geral para desligar.
 */
export function JornadaAppSettingsCard({ veiculos }: { veiculos: { id: string; placa: string }[] }) {
  const qc = useQueryClient();
  const [p, setP] = useState<ParametrosJornada>(PADRAO);
  const [salvando, setSalvando] = useState(false);
  const [novo, setNovo] = useState(VAZIO);

  const { data: cfg, isLoading } = useQuery({
    queryKey: ["fleet_config_rastreamento"],
    queryFn: async () => {
      const { data, error } = await (supabase as any)
        .from("fleet_config")
        .select(Object.keys(PADRAO).join(", "))
        .eq("id", 1)
        .maybeSingle();
      if (error) throw error;
      return (data ?? null) as ParametrosJornada | null;
    },
  });
  useEffect(() => { if (cfg) setP({ ...PADRAO, ...cfg }); }, [cfg]);

  const { data: beacons = [] } = useQuery({
    queryKey: ["frota_veiculo_beacons"],
    queryFn: async () => {
      const { data, error } = await (supabase as any)
        .from("frota_veiculo_beacons")
        .select("vehicle_id, tipo, uuid, major, minor, namespace_id, instance_id, mac, descricao, ativo");
      if (error) throw error;
      return (data ?? []) as Beacon[];
    },
  });

  const salvarParametros = async () => {
    setSalvando(true);
    const { error } = await (supabase as any)
      .from("fleet_config")
      .update({ ...p, rastreamento_fim_turno: p.rastreamento_fim_turno || null, updated_at: new Date().toISOString() })
      .eq("id", 1);
    setSalvando(false);
    if (error) toast.error(`Não foi possível salvar: ${error.message}`);
    else {
      toast.success("Regras da jornada salvas. O app usa a partir da próxima jornada.");
      qc.invalidateQueries({ queryKey: ["fleet_config_rastreamento"] });
    }
  };

  const salvarBeacon = async () => {
    if (!novo.vehicle_id) { toast.error("Escolha o veículo."); return; }
    if (novo.tipo === "ibeacon" && (novo.major.trim() === "" || novo.minor.trim() === "")) {
      toast.error("Informe major e minor: beacons de fábrica vêm com o mesmo UUID, e é o major/minor que separa um veículo do outro.");
      return;
    }
    const num = (v: string) => (v.trim() === "" ? null : Number(v));
    const hex = (v: string) => v.replace(/[^0-9a-f]/gi, "").toLowerCase() || null;
    const linha = {
      vehicle_id: novo.vehicle_id,
      tipo: novo.tipo,
      uuid: novo.tipo === "ibeacon" ? novo.uuid.trim().toLowerCase() || null : null,
      major: novo.tipo === "ibeacon" ? num(novo.major) : null,
      minor: novo.tipo === "ibeacon" ? num(novo.minor) : null,
      namespace_id: novo.tipo === "eddystone" ? hex(novo.namespace_id) : null,
      instance_id: novo.tipo === "eddystone" ? hex(novo.instance_id) : null,
      mac: novo.tipo !== "eddystone" ? (hex(novo.mac)?.match(/.{2}/g)?.join(":").toUpperCase() ?? null) : null,
      descricao: novo.descricao.trim() || null,
      ativo: true,
    };
    const { error } = await (supabase as any).from("frota_veiculo_beacons").upsert(linha, { onConflict: "vehicle_id" });
    if (error) {
      toast.error(error.code === "23514"
        ? "Identificação inválida: confira o UUID (8-4-4-4-12), namespace (20 hex), instância (12 hex) ou MAC."
        : `Não foi possível salvar: ${error.message}`);
      return;
    }
    toast.success("Beacon cadastrado. Vale a partir da próxima jornada neste veículo.");
    setNovo(VAZIO);
    qc.invalidateQueries({ queryKey: ["frota_veiculo_beacons"] });
  };

  const alterarBeacon = async (vehicleId: string, campos: Partial<Beacon> | null) => {
    const q = (supabase as any).from("frota_veiculo_beacons");
    const { error } = campos ? await q.update(campos).eq("vehicle_id", vehicleId) : await q.delete().eq("vehicle_id", vehicleId);
    if (error) toast.error(`Não foi possível salvar: ${error.message}`);
    qc.invalidateQueries({ queryKey: ["frota_veiculo_beacons"] });
  };

  const placa = (id: string) => veiculos.find((v) => v.id === id)?.placa ?? "—";

  return (
    <>
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2"><Smartphone className="h-5 w-5" /> Jornada no App Motorista</CardTitle>
          <CardDescription>
            O GPS é do celular. Quando o veículo estaciona, o trajeto pausa; se o celular voltar a andar, o app pergunta
            "Você está dirigindo?". Trecho sem confirmação ou de carona não conta KM, zonas nem infrações do veículo.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          {isLoading ? (
            <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />
          ) : (
            <>
              <div className="flex items-center justify-between rounded-lg border p-3">
                <div>
                  <p className="text-sm font-medium">Exigir QR Code na saída</p>
                  <p className="text-xs text-muted-foreground">
                    Ligado: o motorista só inicia a jornada lendo o QR colado no veículo. Desligado: o veículo atribuído a ele serve de atalho.
                  </p>
                </div>
                <Switch checked={p.rastreamento_exigir_qr} onCheckedChange={(v) => setP({ ...p, rastreamento_exigir_qr: v })} />
              </div>
              <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
                {CAMPOS.map((c) => (
                  <div key={c.campo} className="space-y-1">
                    <label className="text-sm font-medium">{c.rotulo}</label>
                    <Input
                      type="number" min={c.min} max={c.max} step={c.passo ?? 1}
                      value={String(p[c.campo] ?? "")}
                      onChange={(e) => setP({ ...p, [c.campo]: Number(e.target.value) })}
                    />
                    <p className="text-xs text-muted-foreground">{c.ajuda}</p>
                  </div>
                ))}
                <div className="space-y-1">
                  <label className="text-sm font-medium">KM do painel na jornada</label>
                  <select
                    className="flex h-10 w-full rounded-md border border-input bg-background px-3 text-sm"
                    value={p.rastreamento_km_painel}
                    onChange={(e) => setP({ ...p, rastreamento_km_painel: e.target.value as ParametrosJornada["rastreamento_km_painel"] })}
                  >
                    <option value="obrigatorio">Obrigatório ao iniciar e encerrar</option>
                    <option value="opcional">Opcional</option>
                    <option value="nao">Não pedir</option>
                  </select>
                  <p className="text-xs text-muted-foreground">
                    O motorista digita o hodômetro (foto opcional). Junto com abastecimento, checklist e manutenção, o sistema
                    confere o hodômetro com o KM das jornadas e avisa "X km sem jornada".
                  </p>
                </div>
                <div className="space-y-1">
                  <label className="text-sm font-medium">Fim do turno</label>
                  <Input
                    type="time"
                    value={p.rastreamento_fim_turno?.slice(0, 5) ?? ""}
                    onChange={(e) => setP({ ...p, rastreamento_fim_turno: e.target.value || null })}
                  />
                  <p className="text-xs text-muted-foreground">Passado este horário, a jornada encerra quando o veículo estacionar. Vazio = sem horário.</p>
                </div>
              </div>
              <Button onClick={salvarParametros} disabled={salvando}>
                {salvando && <Loader2 className="h-4 w-4 mr-2 animate-spin" />} Salvar regras
              </Button>
            </>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2"><Bluetooth className="h-5 w-5" /> Beacons Bluetooth dos veículos</CardTitle>
          <CardDescription>
            Opcional. Com um beacon colado no veículo, o app sabe sozinho se o celular está nele: perto do beacon conta,
            longe por mais de 2 min não conta — sem perguntar. Aceita <b>iBeacon</b> (UUID + major + minor, MAC opcional) e
            <b>Eddystone-UID</b>, os dois com a tela do celular apagada. Cada veículo precisa de major/minor (ou instância)
            próprio. Beacon sem sinal por 2 h volta para a pergunta e gera alerta.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="flex flex-wrap items-end gap-3">
            <div className="space-y-1">
              <label className="text-sm font-medium">Veículo</label>
              <Select value={novo.vehicle_id} onValueChange={(v) => setNovo({ ...novo, vehicle_id: v })}>
                <SelectTrigger className="w-40"><SelectValue placeholder="Placa" /></SelectTrigger>
                <SelectContent>{veiculos.map((v) => <SelectItem key={v.id} value={v.id}>{v.placa}</SelectItem>)}</SelectContent>
              </Select>
            </div>
            <div className="space-y-1">
              <label className="text-sm font-medium">Formato</label>
              <Select value={novo.tipo} onValueChange={(v) => setNovo({ ...novo, tipo: v as Beacon["tipo"] })}>
                <SelectTrigger className="w-44"><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="ibeacon">iBeacon</SelectItem>
                  <SelectItem value="eddystone">Eddystone-UID</SelectItem>
                  <SelectItem value="mac">Endereço MAC</SelectItem>
                </SelectContent>
              </Select>
            </div>
            {novo.tipo === "ibeacon" && (
              <>
                <Input className="w-80" placeholder="UUID fda50693-a4e2-4fb1-afcf-c6eb07647825" value={novo.uuid} onChange={(e) => setNovo({ ...novo, uuid: e.target.value })} />
                <Input className="w-24" placeholder="Major" inputMode="numeric" value={novo.major} onChange={(e) => setNovo({ ...novo, major: e.target.value })} />
                <Input className="w-24" placeholder="Minor" inputMode="numeric" value={novo.minor} onChange={(e) => setNovo({ ...novo, minor: e.target.value })} />
                <Input className="w-48" placeholder="MAC (opcional)" value={novo.mac} onChange={(e) => setNovo({ ...novo, mac: e.target.value })} />
              </>
            )}
            {novo.tipo === "eddystone" && (
              <>
                <Input className="w-64" placeholder="Namespace (20 hex)" value={novo.namespace_id} onChange={(e) => setNovo({ ...novo, namespace_id: e.target.value })} />
                <Input className="w-44" placeholder="Instância (12 hex)" value={novo.instance_id} onChange={(e) => setNovo({ ...novo, instance_id: e.target.value })} />
              </>
            )}
            {novo.tipo === "mac" && (
              <Input className="w-52" placeholder="AA:BB:CC:DD:EE:FF" value={novo.mac} onChange={(e) => setNovo({ ...novo, mac: e.target.value })} />
            )}
            <Input className="w-48" placeholder="Descrição (opcional)" value={novo.descricao} onChange={(e) => setNovo({ ...novo, descricao: e.target.value })} />
            <Button onClick={salvarBeacon}>Salvar beacon</Button>
          </div>

          {beacons.length === 0 ? (
            <p className="text-sm text-muted-foreground">Nenhum beacon cadastrado. Sem beacon, o app usa a pergunta ao motorista.</p>
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Veículo</TableHead>
                  <TableHead>Formato</TableHead>
                  <TableHead>Identificação</TableHead>
                  <TableHead>Descrição</TableHead>
                  <TableHead>Ativo</TableHead>
                  <TableHead />
                </TableRow>
              </TableHeader>
              <TableBody>
                {beacons.map((b) => (
                  <TableRow key={b.vehicle_id}>
                    <TableCell className="font-medium">{placa(b.vehicle_id)}</TableCell>
                    <TableCell><Badge variant="outline">{b.tipo === "ibeacon" ? "iBeacon" : b.tipo === "eddystone" ? "Eddystone-UID" : "MAC"}</Badge></TableCell>
                    <TableCell className="font-mono text-xs">{identificacao(b)}</TableCell>
                    <TableCell className="text-sm">{b.descricao ?? "—"}</TableCell>
                    <TableCell><Switch checked={b.ativo} onCheckedChange={(v) => alterarBeacon(b.vehicle_id, { ativo: v })} /></TableCell>
                    <TableCell>
                      <Button size="icon" variant="ghost" title="Remover beacon" onClick={() => alterarBeacon(b.vehicle_id, null)}>
                        <Trash2 className="h-4 w-4" />
                      </Button>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
        </CardContent>
      </Card>
    </>
  );
}
