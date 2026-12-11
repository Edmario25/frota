/**
 * RastreamentoFrotaPanel — situação de cada veículo pelo rastreamento próprio
 * (App Motorista). Substitui a antiga "Sincronização GPS" do Traccar: tudo vem
 * das tabelas frota_*; nada aqui chama o Traccar nem altera o veículo.
 */
import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { formatDistanceToNowStrict } from "date-fns";
import { ptBR } from "date-fns/locale";
import { supabase } from "@/integrations/supabase/client";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Progress } from "@/components/ui/progress";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import {
  AlertTriangle, Bluetooth, CloudOff, Fuel, Loader2, MapPin, RadioTower, RefreshCw, Route, TrendingUp,
} from "lucide-react";

export interface VeiculoRastreamento {
  id: string;
  placa: string;
  marca?: string | null;
  modelo?: string | null;
  status?: string | null;
  quilometragem_maxima_mensal?: number | null;
}

interface Props {
  vehicles: VeiculoRastreamento[];
  onVerTrajeto: (vehicleId: string) => void;
  onVerAlertas: (vehicleId: string) => void;
}

interface Sessao {
  id: string;
  vehicle_id: string;
  employee_id: string;
  iniciada_em: string;
  ultimo_ponto_em: string | null;
  ultima_sincronizacao_em: string | null;
}

interface Linha {
  v: VeiculoRastreamento;
  situacao: "em_jornada" | "estacionado" | "sem_jornada";
  motorista: string | null;
  sessao: Sessao | null;
  ultimaPosicao: { em: string; lat: number; lng: number } | null;
  semSincronizarMin: number | null;
  temBeacon: boolean;
  alertas: number;
  kmMes: number | null;
  litrosMes: number | null;
  eficiencia: number | null;
}

/** Celular com jornada aberta sem mandar nada há mais que isso: provavelmente sem sinal. */
const SEM_SINCRONIZAR_MIN = 30;
const EVENTOS_PARADO = new Set(["estacionado", "beacon_perdido"]);

const db = supabase as any;

function ha(iso: string) {
  return formatDistanceToNowStrict(new Date(iso), { locale: ptBR, addSuffix: true });
}

export function RastreamentoFrotaPanel({ vehicles, onVerTrajeto, onVerAlertas }: Props) {
  const ativos = useMemo(
    () => vehicles.filter((v) => v.status !== "inativo").sort((a, b) => a.placa.localeCompare(b.placa)),
    [vehicles],
  );
  const ids = useMemo(() => ativos.map((v) => v.id), [ativos]);

  const agora = new Date();
  const inicioMes = new Date(agora.getFullYear(), agora.getMonth(), 1);

  const { data, isLoading, isFetching, error, refetch } = useQuery({
    queryKey: ["rastreamento-frota", 2, ids],
    enabled: ids.length > 0,
    refetchInterval: 60_000,
    queryFn: async () => {
      const [sessoesRes, estadoRes, beaconsRes, alertasRes, combRes] = await Promise.all([
        db.from("frota_rastreamento_sessoes")
          .select("id, vehicle_id, employee_id, iniciada_em, ultimo_ponto_em, ultima_sincronizacao_em")
          .in("vehicle_id", ids).is("encerrada_em", null),
        db.from("frota_rastreamento_estado")
          .select("vehicle_id, ultimo_device_time, ultima_latitude, ultima_longitude")
          .in("vehicle_id", ids),
        db.from("frota_veiculo_beacons").select("vehicle_id").in("vehicle_id", ids).eq("ativo", true),
        db.from("frota_rastreamento_alertas").select("vehicle_id").in("vehicle_id", ids).is("resolvido_em", null),
        db.from("vehicle_fuel_logs").select("vehicle_id, litros").in("vehicle_id", ids)
          .gte("data_abastecimento", inicioMes.toISOString().slice(0, 10)),
      ]);
      for (const r of [sessoesRes, estadoRes, beaconsRes, alertasRes]) if (r.error) throw r.error;

      const sessoes = (sessoesRes.data ?? []) as Sessao[];
      const idsSessao = sessoes.map((s) => s.id);
      const idsMotorista = [...new Set(sessoes.map((s) => s.employee_id))];

      const [eventosRes, nomesRes, kms] = await Promise.all([
        idsSessao.length
          ? db.from("frota_rastreamento_eventos").select("sessao_id, tipo, ocorrido_em")
              .in("sessao_id", idsSessao).order("ocorrido_em", { ascending: false }).limit(500)
          : Promise.resolve({ data: [] }),
        idsMotorista.length
          ? db.from("employees").select("id, nome").in("id", idsMotorista)
          : Promise.resolve({ data: [] }),
        Promise.all(ids.map(async (id) => {
          const { data: km, error: e } = await db.rpc("frota_km_rastreado", {
            p_vehicle_id: id, p_de: inicioMes.toISOString(), p_ate: new Date().toISOString(),
          });
          return [id, e ? null : Number(km ?? 0)] as const;
        })),
      ]);

      // Só JSON puro aqui: o cache das queries é salvo no localStorage (PersistQueryClientProvider)
      // e Map/Set voltariam como {} ao recarregar a página.
      const ultimoEvento: Record<string, string> = {};
      for (const e of eventosRes.data ?? []) if (!(e.sessao_id in ultimoEvento)) ultimoEvento[e.sessao_id] = e.tipo;
      const nome: Record<string, string> = {};
      for (const n of nomesRes.data ?? []) nome[n.id] = n.nome;
      const litros: Record<string, number> = {};
      for (const c of combRes.data ?? []) litros[c.vehicle_id] = (litros[c.vehicle_id] ?? 0) + Number(c.litros ?? 0);
      const estado: Record<string, any> = {};
      for (const e of estadoRes.data ?? []) estado[e.vehicle_id] = e;
      const alertas: Record<string, number> = {};
      for (const a of alertasRes.data ?? []) alertas[a.vehicle_id] = (alertas[a.vehicle_id] ?? 0) + 1;
      const kmMes: Record<string, number | null> = {};
      for (const [id, km] of kms) kmMes[id] = km;

      return {
        versao: 2 as const,
        sessoes, ultimoEvento, nome, litros, estado, alertas, kmMes,
        beacons: (beaconsRes.data ?? []).map((b: any) => b.vehicle_id as string),
      };
    },
  });

  const linhas: Linha[] = useMemo(() => {
    // Cache salvo por uma versão anterior (com Map) não tem "versao": ignora até a nova busca chegar.
    if (!data || (data as any).versao !== 2 || !Array.isArray(data.sessoes)) return [];
    const beacons = new Set(data.beacons ?? []);
    return ativos.map((v) => {
      // Mais de uma jornada aberta é corrigido pelo banco; aqui vale a mais recente.
      const sessao = data.sessoes.filter((s) => s.vehicle_id === v.id)
        .sort((a, b) => b.iniciada_em.localeCompare(a.iniciada_em))[0] ?? null;
      const est = data.estado?.[v.id];
      const ultimaPosicao = est?.ultimo_device_time && est.ultima_latitude != null
        ? { em: est.ultimo_device_time, lat: est.ultima_latitude, lng: est.ultima_longitude }
        : null;
      const sinc = sessao?.ultima_sincronizacao_em ?? sessao?.iniciada_em ?? null;
      const semSincronizarMin = sessao && sinc ? Math.floor((Date.now() - new Date(sinc).getTime()) / 60_000) : null;
      const kmMes = data.kmMes?.[v.id] ?? null;
      const litrosMes = data.litros?.[v.id] ?? null;
      return {
        v,
        sessao,
        situacao: !sessao ? "sem_jornada" : EVENTOS_PARADO.has(data.ultimoEvento?.[sessao.id] ?? "") ? "estacionado" : "em_jornada",
        motorista: sessao ? data.nome?.[sessao.employee_id] ?? "—" : null,
        ultimaPosicao,
        semSincronizarMin,
        temBeacon: beacons.has(v.id),
        alertas: data.alertas?.[v.id] ?? 0,
        kmMes,
        litrosMes: litrosMes && litrosMes > 0 ? litrosMes : null,
        eficiencia: kmMes && litrosMes && litrosMes > 0 ? kmMes / litrosMes : null,
      };
    });
  }, [data, ativos]);

  const emJornada = linhas.filter((l) => l.situacao !== "sem_jornada").length;
  const fmt = (n: number, casas = 0) => n.toLocaleString("pt-BR", { minimumFractionDigits: casas, maximumFractionDigits: casas });

  return (
    <Card className="border-0 shadow-medium rounded-2xl mt-6">
      <CardHeader>
        <div className="flex items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <div className="h-10 w-10 rounded-xl bg-sky-100 flex items-center justify-center">
              <RadioTower className="h-5 w-5 text-sky-600" />
            </div>
            <div>
              <CardTitle className="text-lg">Rastreamento</CardTitle>
              <CardDescription>
                {ativos.length} veículo(s) · {emJornada} em jornada agora ·{" "}
                {agora.toLocaleDateString("pt-BR", { month: "long", year: "numeric" })} · posições do App Motorista
              </CardDescription>
            </div>
          </div>
          <Button variant="outline" size="sm" className="gap-2 rounded-xl" onClick={() => refetch()} disabled={isFetching}>
            {isFetching ? <Loader2 className="h-4 w-4 animate-spin" /> : <RefreshCw className="h-4 w-4" />} Atualizar
          </Button>
        </div>
      </CardHeader>

      <CardContent className="p-0">
        {ativos.length === 0 ? (
          <p className="px-6 pb-6 text-sm text-muted-foreground">Nenhum veículo ativo.</p>
        ) : isLoading ? (
          <div className="flex items-center gap-2 text-muted-foreground py-8 justify-center">
            <Loader2 className="h-5 w-5 animate-spin" /> Carregando rastreamento…
          </div>
        ) : error ? (
          <p className="px-6 pb-6 text-sm text-destructive">Erro ao carregar: {(error as Error).message}</p>
        ) : (
          <div className="overflow-x-auto rounded-b-2xl">
            <table className="w-full text-sm">
              <thead className="bg-muted/50 border-t border-border">
                <tr className="text-muted-foreground">
                  <th className="text-left px-4 py-3 font-medium">Veículo</th>
                  <th className="text-left px-4 py-3 font-medium">Situação</th>
                  <th className="text-left px-4 py-3 font-medium">Última posição</th>
                  <th className="text-right px-4 py-3 font-medium">KM no mês</th>
                  <th className="text-right px-4 py-3 font-medium">Combustível mês</th>
                  <th className="text-right px-4 py-3 font-medium">Eficiência</th>
                  <th className="text-center px-4 py-3 font-medium">Beacon</th>
                  <th className="text-center px-4 py-3 font-medium">Ações</th>
                </tr>
              </thead>
              <tbody>
                {linhas.map((l, i) => {
                  const limite = l.v.quilometragem_maxima_mensal ?? 0;
                  const pct = l.kmMes != null && limite > 0 ? Math.min((l.kmMes / limite) * 100, 100) : null;
                  const atrasado = l.semSincronizarMin != null && l.semSincronizarMin >= SEM_SINCRONIZAR_MIN;
                  return (
                    <tr key={l.v.id} className={(i % 2 === 0 ? "bg-background" : "bg-muted/20") + " border-t border-border/50 align-top"}>
                      <td className="px-4 py-3">
                        <div className="font-semibold">{l.v.placa}</div>
                        <div className="text-xs text-muted-foreground">{[l.v.marca, l.v.modelo].filter(Boolean).join(" ")}</div>
                      </td>

                      <td className="px-4 py-3 space-y-1">
                        {l.situacao === "em_jornada" ? (
                          <Badge className="bg-green-100 text-green-700 hover:bg-green-100 border-0 text-xs">
                            <span className="w-1.5 h-1.5 rounded-full bg-green-500 inline-block mr-1.5 animate-pulse" />Em jornada
                          </Badge>
                        ) : l.situacao === "estacionado" ? (
                          <Badge className="bg-blue-100 text-blue-800 hover:bg-blue-100 border-0 text-xs">Estacionado</Badge>
                        ) : (
                          <Badge variant="outline" className="text-xs text-muted-foreground">Sem jornada</Badge>
                        )}
                        {l.motorista && <div className="text-xs">{l.motorista}</div>}
                        {l.sessao && <div className="text-xs text-muted-foreground">desde {new Date(l.sessao.iniciada_em).toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" })}</div>}
                      </td>

                      <td className="px-4 py-3">
                        {l.ultimaPosicao ? (
                          <div className="text-xs">{ha(l.ultimaPosicao.em)}</div>
                        ) : (
                          <span className="text-xs text-muted-foreground">nenhuma ainda</span>
                        )}
                        {atrasado && (
                          <div className="text-xs text-orange-700 flex items-center gap-1 mt-1" title="A jornada está aberta, mas o celular não envia pontos há um tempo. Se estiver sem sinal, os pontos chegam quando a rede voltar.">
                            <CloudOff className="h-3 w-3" /> celular sem enviar há {l.semSincronizarMin! >= 60 ? `${Math.floor(l.semSincronizarMin! / 60)} h` : `${l.semSincronizarMin} min`}
                          </div>
                        )}
                      </td>

                      <td className="px-4 py-3 text-right">
                        {l.kmMes != null ? (
                          <div className="space-y-1">
                            <div className="flex items-center justify-end gap-1">
                              <Route className="h-3.5 w-3.5 text-muted-foreground" />
                              <span className="font-medium">{fmt(l.kmMes, 1)} km</span>
                            </div>
                            {pct !== null && (
                              <div className="w-24 ml-auto">
                                <Progress value={pct} className="h-1.5" />
                                <span className="text-xs text-muted-foreground">{fmt(pct)}% do limite</span>
                              </div>
                            )}
                          </div>
                        ) : <span className="text-muted-foreground text-xs">—</span>}
                      </td>

                      <td className="px-4 py-3 text-right">
                        {l.litrosMes != null ? (
                          <div className="flex items-center justify-end gap-1">
                            <Fuel className="h-3.5 w-3.5 text-amber-500" /> {fmt(l.litrosMes, 1)} L
                          </div>
                        ) : <span className="text-muted-foreground text-xs">—</span>}
                      </td>

                      <td className="px-4 py-3 text-right">
                        {l.eficiencia != null ? (
                          <div className="flex items-center justify-end gap-1">
                            <TrendingUp className="h-3.5 w-3.5 text-emerald-500" />
                            <span className="font-semibold text-emerald-700">{fmt(l.eficiencia, 1)} km/L</span>
                          </div>
                        ) : <span className="text-muted-foreground text-xs">—</span>}
                      </td>

                      <td className="px-4 py-3 text-center">
                        {l.temBeacon
                          ? <Bluetooth className="h-4 w-4 text-sky-600 inline" aria-label="Beacon cadastrado" />
                          : <span className="text-xs text-muted-foreground">não</span>}
                      </td>

                      <td className="px-4 py-3">
                        <div className="flex items-center justify-center gap-1">
                          <Button size="sm" variant="ghost" className="h-7 px-2 rounded-lg gap-1" onClick={() => onVerTrajeto(l.v.id)} title="Ver o trajeto de hoje">
                            <Route className="h-3.5 w-3.5" /> Trajeto
                          </Button>
                          {l.ultimaPosicao && (
                            <Button asChild size="sm" variant="ghost" className="h-7 w-7 p-0 rounded-lg text-sky-600" title="Abrir a última posição no mapa">
                              <a href={`https://www.google.com/maps?q=${l.ultimaPosicao.lat},${l.ultimaPosicao.lng}&z=16`} target="_blank" rel="noreferrer">
                                <MapPin className="h-3.5 w-3.5" />
                              </a>
                            </Button>
                          )}
                          {l.alertas > 0 && (
                            <Button size="sm" variant="ghost" className="h-7 px-2 rounded-lg gap-1 text-amber-700" onClick={() => onVerAlertas(l.v.id)} title="Ver os alertas abertos">
                              <AlertTriangle className="h-3.5 w-3.5" /> {l.alertas}
                            </Button>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
        <p className="px-6 py-3 text-xs text-muted-foreground border-t">
          KM no mês = só os trechos confirmados das jornadas do app (carona e uso pessoal não contam).
          Pontos coletados sem sinal ficam no celular e chegam quando a rede volta.
        </p>
      </CardContent>
    </Card>
  );
}
