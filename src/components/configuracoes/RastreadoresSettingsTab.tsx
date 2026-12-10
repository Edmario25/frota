import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { formatDistanceToNow } from "date-fns";
import { ptBR } from "date-fns/locale";
import { toast } from "sonner";
import { RadioTower, Plus, Loader2, Info } from "lucide-react";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Switch } from "@/components/ui/switch";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { supabase } from "@/integrations/supabase/client";
import { JornadaAppSettingsCard } from "./JornadaAppSettingsCard";

interface Rastreador {
  id: string;
  imei: string;
  protocolo: "gt06" | "teltonika";
  vehicle_id: string | null;
  apelido: string | null;
  modelo: string | null;
  chip_numero: string | null;
  ativo: boolean;
  ultimo_contato_em: string | null;
  ultima_posicao_em: string | null;
}

const SEM_VEICULO = "__nenhum__";
const PORTAS = { gt06: 5023, teltonika: 5027 } as const;

function haQuanto(iso: string | null) {
  return iso ? formatDistanceToNow(new Date(iso), { addSuffix: true, locale: ptBR }) : "nunca";
}

/**
 * Rastreadores físicos do gateway próprio (substituto do Traccar): IMEI →
 * veículo. IMEI que conecta pela primeira vez aparece aqui sozinho, sem veículo.
 */
export function RastreadoresSettingsTab() {
  const qc = useQueryClient();
  const [imei, setImei] = useState("");
  const [protocolo, setProtocolo] = useState<"gt06" | "teltonika">("teltonika");
  const [salvando, setSalvando] = useState(false);

  const { data: rastreadores = [], isLoading, error } = useQuery({
    queryKey: ["frota_rastreadores"],
    refetchInterval: 30_000,
    queryFn: async () => {
      const { data, error } = await (supabase as any)
        .from("frota_rastreadores")
        .select("id, imei, protocolo, vehicle_id, apelido, modelo, chip_numero, ativo, ultimo_contato_em, ultima_posicao_em")
        .order("created_at", { ascending: false });
      if (error) throw error;
      return (data ?? []) as Rastreador[];
    },
  });

  const { data: veiculos = [] } = useQuery({
    queryKey: ["frota_rastreadores_veiculos"],
    queryFn: async () => {
      const { data, error } = await supabase.from("vehicles").select("id, placa, modelo").order("placa");
      if (error) throw error;
      return data ?? [];
    },
  });

  const atualizar = async (id: string, campos: Partial<Rastreador>) => {
    const { error } = await (supabase as any).from("frota_rastreadores").update(campos).eq("id", id);
    if (error) {
      toast.error(error.code === "23505"
        ? "Este veículo já tem outro rastreador ativo. Desative o anterior primeiro."
        : `Não foi possível salvar: ${error.message}`);
    } else {
      toast.success("Rastreador atualizado");
    }
    qc.invalidateQueries({ queryKey: ["frota_rastreadores"] });
  };

  const cadastrar = async () => {
    const limpo = imei.replace(/\D/g, "");
    if (!/^[0-9]{8,20}$/.test(limpo)) {
      toast.error("IMEI deve ter só números (normalmente 15 dígitos).");
      return;
    }
    setSalvando(true);
    const { error } = await (supabase as any).from("frota_rastreadores").insert({ imei: limpo, protocolo });
    setSalvando(false);
    if (error) {
      toast.error(error.code === "23505" ? "Este IMEI já está cadastrado." : error.message);
      return;
    }
    setImei("");
    toast.success("Rastreador cadastrado. Vincule a um veículo na lista.");
    qc.invalidateQueries({ queryKey: ["frota_rastreadores"] });
  };

  const placa = (id: string | null) => veiculos.find((v) => v.id === id)?.placa;

  return (
    <div className="space-y-6">
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2"><RadioTower className="h-5 w-5" /> Rastreadores físicos</CardTitle>
          <CardDescription>
            Plataforma própria de rastreamento (sem Traccar). Configure o rastreador para enviar ao servidor do gateway:
            GT06/J16 na porta <b>{PORTAS.gt06}</b>, Teltonika (FMC920/FMC130) na porta <b>{PORTAS.teltonika}</b>, protocolo TCP.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="flex flex-wrap items-end gap-3">
            <div className="space-y-1">
              <label className="text-sm font-medium">IMEI</label>
              <Input value={imei} onChange={(e) => setImei(e.target.value)} placeholder="356307042441013" className="w-56" inputMode="numeric" />
            </div>
            <div className="space-y-1">
              <label className="text-sm font-medium">Protocolo</label>
              <Select value={protocolo} onValueChange={(v) => setProtocolo(v as any)}>
                <SelectTrigger className="w-48"><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="teltonika">Teltonika (Codec 8/8E)</SelectItem>
                  <SelectItem value="gt06">GT06 / J16</SelectItem>
                </SelectContent>
              </Select>
            </div>
            <Button onClick={cadastrar} disabled={salvando}>
              {salvando ? <Loader2 className="h-4 w-4 animate-spin" /> : <Plus className="h-4 w-4" />} Cadastrar
            </Button>
          </div>
          <p className="text-xs text-muted-foreground flex gap-1">
            <Info className="h-3.5 w-3.5 flex-shrink-0 mt-0.5" />
            Não precisa cadastrar antes: quando um rastreador novo conecta no gateway ele aparece aqui sem veículo. As posições só passam a valer depois do vínculo.
          </p>

          {isLoading ? (
            <p className="text-sm text-muted-foreground">Carregando…</p>
          ) : error ? (
            <p className="text-sm text-destructive">
              Erro ao carregar: {(error as Error).message}. A migration da plataforma própria já foi aplicada?
            </p>
          ) : rastreadores.length === 0 ? (
            <p className="text-sm text-muted-foreground">Nenhum rastreador ainda.</p>
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>IMEI</TableHead>
                  <TableHead>Protocolo</TableHead>
                  <TableHead>Veículo</TableHead>
                  <TableHead>Apelido</TableHead>
                  <TableHead>Último contato</TableHead>
                  <TableHead>Última posição</TableHead>
                  <TableHead>Ativo</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {rastreadores.map((r) => (
                  <TableRow key={r.id}>
                    <TableCell className="font-mono text-xs">{r.imei}</TableCell>
                    <TableCell><Badge variant="outline">{r.protocolo === "gt06" ? "GT06" : "Teltonika"}</Badge></TableCell>
                    <TableCell>
                      <Select
                        value={r.vehicle_id ?? SEM_VEICULO}
                        onValueChange={(v) => atualizar(r.id, { vehicle_id: v === SEM_VEICULO ? null : v })}
                      >
                        <SelectTrigger className="w-40">
                          <SelectValue placeholder="Vincular">{placa(r.vehicle_id) ?? "Sem veículo"}</SelectValue>
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value={SEM_VEICULO}>Sem veículo</SelectItem>
                          {veiculos.map((v) => <SelectItem key={v.id} value={v.id}>{v.placa} {v.modelo ? `· ${v.modelo}` : ""}</SelectItem>)}
                        </SelectContent>
                      </Select>
                    </TableCell>
                    <TableCell>
                      <Input
                        defaultValue={r.apelido ?? ""}
                        className="w-36 h-8"
                        onBlur={(e) => { if ((e.target.value || null) !== r.apelido) atualizar(r.id, { apelido: e.target.value || null }); }}
                      />
                    </TableCell>
                    <TableCell className="text-xs">{haQuanto(r.ultimo_contato_em)}</TableCell>
                    <TableCell className="text-xs">{haQuanto(r.ultima_posicao_em)}</TableCell>
                    <TableCell>
                      <Switch checked={r.ativo} onCheckedChange={(v) => atualizar(r.id, { ativo: v })} />
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
        </CardContent>
      </Card>

      <JornadaAppSettingsCard veiculos={veiculos as { id: string; placa: string }[]} />
    </div>
  );
}
