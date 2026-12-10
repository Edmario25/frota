import { useEffect, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { format } from "date-fns";
import { Route, CloudOff, ExternalLink, ParkingSquare, AlertTriangle, Check, User, Bluetooth } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useToast } from "@/hooks/use-toast";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { supabase } from "@/integrations/supabase/client";

interface Posicao {
  id: number;
  origem: "app" | "gt06" | "teltonika" | "traccar_legado";
  latitude: number;
  longitude: number;
  velocidade_kmh: number | null;
  device_time: string;
  recebido_em: string;
  atrasado: boolean;
  processamento: string | null;
  sessao_id: string | null;
  employee_id: string | null;
  atribuicao: "confirmada" | "nao_confirmada" | "pessoal";
}

/** Uma cor por motorista (sem cinza: cinza é trecho fora do veículo). */
const CORES_MOTORISTA = ["#2563eb", "#16a34a", "#9333ea", "#db2777", "#0891b2", "#ca8a04", "#4f46e5", "#be123c"];
const SEM_MOTORISTA = "__sem__";

interface EventoJornada {
  id: number;
  tipo: string;
  ocorrido_em: string;
  latitude: number | null;
  longitude: number | null;
  de: string | null;
  ate: string | null;
}

interface AlertaJornada {
  id: string;
  tipo: "sem_resposta" | "carona_presumida" | "beacon_sem_sinal" | "jornada_substituida" | "em_uso_sem_jornada" | "km_sem_jornada";
  mensagem: string;
  de: string | null;
  ate: string | null;
  criado_em: string;
  resolvido_em: string | null;
  resolucao: string | null;
}

const EVENTO: Record<string, string> = {
  estacionado: "Estacionou",
  movimento: "Celular voltou a andar (aguardando resposta)",
  confirmado: "Motorista confirmou que estava dirigindo",
  confirmado_beacon: "Beacon do veículo detectado — dirigindo",
  negado: "Motorista disse que NÃO estava no veículo",
  carona_presumida: "Sem resposta e longe do veículo — carona presumida",
  sem_resposta: "Sem resposta do motorista",
  beacon_perdido: "Beacon fora de alcance — motorista saiu do veículo",
  beacon_sem_sinal: "Beacon sem sinal (bateria?)",
  encerramento_automatico: "Jornada encerrada automaticamente",
  retomada_manual: "Motorista tocou em \"Estou dirigindo\"",
};

const LIMITE = 5000;
const ORIGEM: Record<Posicao["origem"], string> = {
  app: "App do motorista",
  gt06: "Rastreador GT06",
  teltonika: "Rastreador Teltonika",
  traccar_legado: "Traccar (legado)",
};

function distanciaM(a: Posicao, b: Posicao) {
  const r = 6371000, rad = Math.PI / 180;
  const dLat = (b.latitude - a.latitude) * rad, dLon = (b.longitude - a.longitude) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.latitude * rad) * Math.cos(b.latitude * rad) * Math.sin(dLon / 2) ** 2;
  return 2 * r * Math.asin(Math.sqrt(h));
}

/**
 * Trajeto do dia de um veículo, da tabela própria de posições (app, rastreador
 * físico ou cópia do Traccar). Trechos coletados sem sinal e enviados depois
 * aparecem tracejados; cada motorista tem uma cor.
 */
interface TrajetoVeiculoPanelProps {
  vehicles: { id: string; placa: string }[];
  /** Veículo escolhido de fora (ex.: botão "Ver trajeto" da tela de rastreamento). */
  vehicleId?: string;
  onVehicleIdChange?: (id: string) => void;
  /** Muda a cada pedido de abrir o trajeto: volta o dia para hoje. */
  abrirHoje?: number;
}

export function TrajetoVeiculoPanel({ vehicles, vehicleId: vehicleIdExterno, onVehicleIdChange, abrirHoje }: TrajetoVeiculoPanelProps) {
  const [vehicleIdInterno, setVehicleIdInterno] = useState<string>("");
  const vehicleId = vehicleIdExterno ?? vehicleIdInterno;
  const setVehicleId = (id: string) => { setVehicleIdInterno(id); onVehicleIdChange?.(id); };
  const [dia, setDia] = useState(format(new Date(), "yyyy-MM-dd"));
  useEffect(() => {
    if (abrirHoje) setDia(format(new Date(), "yyyy-MM-dd"));
  }, [abrirHoje]);

  const { data: posicoes = [], isLoading, error } = useQuery({
    queryKey: ["frota_posicoes", vehicleId, dia],
    enabled: !!vehicleId,
    queryFn: async () => {
      const inicio = new Date(`${dia}T00:00:00`);
      const fim = new Date(inicio.getTime() + 24 * 3600_000);
      const { data, error } = await (supabase as any)
        .from("frota_posicoes")
        .select("id, origem, latitude, longitude, velocidade_kmh, device_time, recebido_em, atrasado, processamento, sessao_id, employee_id, atribuicao")
        .eq("vehicle_id", vehicleId)
        .gte("device_time", inicio.toISOString())
        .lt("device_time", fim.toISOString())
        .order("device_time", { ascending: true })
        .limit(LIMITE);
      if (error) throw error;
      return (data ?? []) as Posicao[];
    },
  });

  const intervalo = () => {
    const inicio = new Date(`${dia}T00:00:00`);
    return [inicio.toISOString(), new Date(inicio.getTime() + 24 * 3600_000).toISOString()];
  };

  const { data: eventos = [] } = useQuery({
    queryKey: ["frota_rastreamento_eventos", vehicleId, dia],
    enabled: !!vehicleId,
    queryFn: async () => {
      const [de, ate] = intervalo();
      const { data, error } = await (supabase as any)
        .from("frota_rastreamento_eventos")
        .select("id, tipo, ocorrido_em, latitude, longitude, de, ate")
        .eq("vehicle_id", vehicleId)
        .gte("ocorrido_em", de)
        .lt("ocorrido_em", ate)
        .order("ocorrido_em", { ascending: true })
        .limit(500);
      if (error) throw error;
      return (data ?? []) as EventoJornada[];
    },
  });

  const { data: alertas = [] } = useQuery({
    queryKey: ["frota_rastreamento_alertas", vehicleId, dia],
    enabled: !!vehicleId,
    queryFn: async () => {
      const [de, ate] = intervalo();
      const { data, error } = await (supabase as any)
        .from("frota_rastreamento_alertas")
        .select("id, tipo, mensagem, de, ate, criado_em, resolvido_em, resolucao")
        .eq("vehicle_id", vehicleId)
        .or(`resolvido_em.is.null,and(criado_em.gte."${de}",criado_em.lt."${ate}")`)
        .order("criado_em", { ascending: false })
        .limit(50);
      if (error) throw error;
      return (data ?? []) as AlertaJornada[];
    },
  });

  const qc = useQueryClient();
  const { toast } = useToast();
  const resolver = useMutation({
    mutationFn: async ({ id, resolucao }: { id: string; resolucao: "confirmada" | "pessoal" | "ciente" }) => {
      const { data, error } = await (supabase as any).rpc("frota_resolver_alerta_rastreamento", {
        p_alerta_id: id, p_resolucao: resolucao,
      });
      if (error) throw error;
      return data;
    },
    onSuccess: (_d, v) => {
      qc.invalidateQueries({ queryKey: ["frota_rastreamento_alertas", vehicleId] });
      qc.invalidateQueries({ queryKey: ["frota_posicoes", vehicleId] });
      toast({
        title: "Alerta resolvido",
        description: v.resolucao === "confirmada"
          ? "O trecho passa a contar para o veículo (KM, zonas e infrações)."
          : v.resolucao === "pessoal" ? "O trecho fica fora do veículo." : "Marcado como ciente.",
      });
    },
    onError: (e: any) => toast({ title: "Não foi possível resolver", description: e?.message ?? String(e), variant: "destructive" }),
  });

  // Motoristas do dia, na ordem em que aparecem no trajeto: nome, cor e km.
  const idsMotoristas = useMemo(
    () => [...new Set(posicoes.map((p) => p.employee_id ?? SEM_MOTORISTA))],
    [posicoes],
  );
  const { data: nomes = {} } = useQuery({
    queryKey: ["frota_trajeto_motoristas", idsMotoristas.join(",")],
    enabled: idsMotoristas.some((i) => i !== SEM_MOTORISTA),
    queryFn: async () => {
      const { data, error } = await (supabase as any)
        .from("employees").select("id, nome").in("id", idsMotoristas.filter((i) => i !== SEM_MOTORISTA));
      if (error) throw error;
      return Object.fromEntries((data ?? []).map((e: { id: string; nome: string }) => [e.id, e.nome])) as Record<string, string>;
    },
  });
  const motoristas = useMemo(() => {
    const kmPor = new Map<string, number>();
    for (let i = 1; i < posicoes.length; i++) {
      const a = posicoes[i - 1], b = posicoes[i];
      if (a.atribuicao !== "confirmada" || b.atribuicao !== "confirmada") continue;
      if ((a.employee_id ?? SEM_MOTORISTA) !== (b.employee_id ?? SEM_MOTORISTA)) continue;
      const d = distanciaM(a, b);
      const dt = (Date.parse(b.device_time) - Date.parse(a.device_time)) / 1000;
      if (dt > 0 && (d / dt) * 3.6 <= 200) {
        const k = b.employee_id ?? SEM_MOTORISTA;
        kmPor.set(k, (kmPor.get(k) ?? 0) + d / 1000);
      }
    }
    return idsMotoristas.map((id, i) => ({
      id,
      cor: CORES_MOTORISTA[i % CORES_MOTORISTA.length],
      nome: id === SEM_MOTORISTA ? "Sem motorista identificado (rastreador)" : nomes[id] ?? "Motorista",
      km: kmPor.get(id) ?? 0,
    }));
  }, [posicoes, idsMotoristas, nomes]);
  const corDe = useMemo(() => new Map(motoristas.map((m) => [m.id, m.cor])), [motoristas]);

  const resumo = useMemo(() => {
    if (posicoes.length === 0) return null;
    let metros = 0;
    let foraVeiculo = 0;
    for (let i = 1; i < posicoes.length; i++) {
      // KM do veículo só conta trechos confirmados (celular no veículo).
      if (posicoes[i].atribuicao !== "confirmada" || posicoes[i - 1].atribuicao !== "confirmada") continue;
      const d = distanciaM(posicoes[i - 1], posicoes[i]);
      const dt = (Date.parse(posicoes[i].device_time) - Date.parse(posicoes[i - 1].device_time)) / 1000;
      if (dt > 0 && (d / dt) * 3.6 <= 200) metros += d;
    }
    for (const p of posicoes) if (p.atribuicao !== "confirmada") foraVeiculo++;
    const atrasados = posicoes.filter((p) => p.atrasado).length;
    const maxKmh = Math.max(0, ...posicoes.filter((p) => p.atribuicao === "confirmada").map((p) => Number(p.velocidade_kmh ?? 0)));
    const origens = [...new Set(posicoes.map((p) => p.origem))];
    const maiorAtraso = Math.max(0, ...posicoes.map((p) => Date.parse(p.recebido_em) - Date.parse(p.device_time)));
    return { km: metros / 1000, atrasados, maxKmh, origens, maiorAtrasoH: maiorAtraso / 3600_000, foraVeiculo };
  }, [posicoes]);

  // Projeção simples (equirretangular) para desenhar o trajeto em SVG.
  const desenho = useMemo(() => {
    if (posicoes.length < 2) return null;
    const lats = posicoes.map((p) => p.latitude), lons = posicoes.map((p) => p.longitude);
    const minLat = Math.min(...lats), maxLat = Math.max(...lats);
    const minLon = Math.min(...lons), maxLon = Math.max(...lons);
    const kx = Math.cos(((minLat + maxLat) / 2) * Math.PI / 180);
    const w = Math.max((maxLon - minLon) * kx, 1e-6), h = Math.max(maxLat - minLat, 1e-6);
    const escala = Math.min(560 / w, 300 / h);
    const pt = (p: Posicao) => [
      20 + ((p.longitude - minLon) * kx) * escala,
      320 - 10 - (p.latitude - minLat) * escala,
    ];
    // Cada trecho p[i-1]→p[i] herda a marca de p[i]; trechos seguidos com a
    // mesma marca viram um único traço.
    const xy = (p: Posicao) => pt(p).map((n) => n.toFixed(1)).join(" ");
    // Cinza: celular fora do veículo ou trecho ainda não confirmado.
    // Cor do motorista do trecho; tracejado = coletado sem sinal.
    const segmentos: { d: string; atrasado: boolean; cinza: boolean; cor: string }[] = [];
    for (let i = 1; i < posicoes.length; i++) {
      const atrasado = posicoes[i].atrasado;
      const cinza = posicoes[i].atribuicao !== "confirmada";
      const cor = cinza ? "#9ca3af" : corDe.get(posicoes[i].employee_id ?? SEM_MOTORISTA) ?? "#2563eb";
      const ultimo = segmentos[segmentos.length - 1];
      if (ultimo && ultimo.atrasado === atrasado && ultimo.cinza === cinza && ultimo.cor === cor) ultimo.d += ` L${xy(posicoes[i])}`;
      else segmentos.push({ d: `M${xy(posicoes[i - 1])} L${xy(posicoes[i])}`, atrasado, cinza, cor });
    }
    const [x0, y0] = pt(posicoes[0]);
    const [x1, y1] = pt(posicoes[posicoes.length - 1]);
    const vagas = eventos
      .filter((e) => e.tipo === "estacionado" && e.latitude != null && e.longitude != null)
      .map((e) => ({ id: e.id, xy: pt({ latitude: e.latitude!, longitude: e.longitude! } as Posicao) }));
    return { segmentos, inicio: [x0, y0], fim: [x1, y1], vagas };
  }, [posicoes, eventos, corDe]);

  const alertasAbertos = alertas.filter((a) => !a.resolvido_em);
  const ultimo = posicoes[posicoes.length - 1];

  return (
    <Card id="trajeto-veiculo" className="mt-6 scroll-mt-4">
      <CardHeader className="pb-3">
        <CardTitle className="text-base flex items-center gap-2">
          <Route className="h-4 w-4" /> Trajeto do veículo
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="flex flex-wrap gap-3">
          <Select value={vehicleId} onValueChange={setVehicleId}>
            <SelectTrigger className="w-56"><SelectValue placeholder="Escolha o veículo" /></SelectTrigger>
            <SelectContent>
              {vehicles.map((v) => <SelectItem key={v.id} value={v.id}>{v.placa}</SelectItem>)}
            </SelectContent>
          </Select>
          <Input type="date" value={dia} onChange={(e) => setDia(e.target.value)} className="w-44" />
        </div>

        {!vehicleId ? (
          <p className="text-sm text-muted-foreground">Escolha um veículo para ver o trajeto do dia.</p>
        ) : isLoading ? (
          <p className="text-sm text-muted-foreground">Carregando posições…</p>
        ) : error ? (
          <p className="text-sm text-destructive">Erro ao carregar: {(error as Error).message}</p>
        ) : posicoes.length === 0 ? (
          <p className="text-sm text-muted-foreground">Nenhuma posição neste dia. Se o motorista trabalhou sem sinal, os pontos aparecem quando o celular voltar a ter rede.</p>
        ) : (
          <>
            <div className="flex flex-wrap gap-2 text-xs">
              <Badge variant="secondary">{posicoes.length.toLocaleString("pt-BR")} pontos{posicoes.length >= LIMITE ? " (limite)" : ""}</Badge>
              <Badge variant="secondary">~{resumo!.km.toFixed(1)} km</Badge>
              <Badge variant="secondary">máx. {resumo!.maxKmh.toFixed(0)} km/h</Badge>
              {resumo!.origens.map((o) => <Badge key={o} variant="outline">{ORIGEM[o]}</Badge>)}
              {resumo!.foraVeiculo > 0 && (
                <Badge className="bg-slate-200 text-slate-700 hover:bg-slate-200 gap-1">
                  <User className="h-3 w-3" />
                  {resumo!.foraVeiculo} pontos fora do veículo ou sem confirmação (não contam KM)
                </Badge>
              )}
              {resumo!.atrasados > 0 && (
                <Badge className="bg-orange-100 text-orange-800 hover:bg-orange-100 gap-1">
                  <CloudOff className="h-3 w-3" />
                  {resumo!.atrasados} coletados sem sinal · chegaram até {resumo!.maiorAtrasoH.toFixed(1)} h depois
                </Badge>
              )}
            </div>

            {desenho && (
              <svg viewBox="0 0 600 320" className="w-full max-w-3xl rounded-lg border bg-muted/30" role="img" aria-label="Trajeto do veículo">
                {desenho.segmentos.map((s, i) => (
                  <path key={i} d={s.d} fill="none"
                    stroke={s.cor} strokeWidth={s.cinza ? 2 : 2.5}
                    strokeDasharray={s.atrasado ? "6 4" : s.cinza ? "2 3" : undefined} strokeLinejoin="round" strokeLinecap="round" />
                ))}
                {desenho.vagas.map((v) => (
                  <g key={v.id}>
                    <rect x={v.xy[0] - 6} y={v.xy[1] - 6} width={12} height={12} rx={2} fill="#1e3a8a" />
                    <text x={v.xy[0]} y={v.xy[1] + 4} textAnchor="middle" fontSize="10" fontWeight="700" fill="#fff">P</text>
                  </g>
                ))}
                <circle cx={desenho.inicio[0]} cy={desenho.inicio[1]} r={5} fill="#16a34a" />
                <circle cx={desenho.fim[0]} cy={desenho.fim[1]} r={5} fill="#dc2626" />
              </svg>
            )}

            <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs">
              <span className="font-medium">Motorista:</span>
              {motoristas.map((m) => (
                <span key={m.id} className="flex items-center gap-1.5">
                  <span className="inline-block h-1 w-5 rounded" style={{ backgroundColor: m.cor }} />
                  {m.nome} <span className="text-muted-foreground">· {m.km.toFixed(1)} km</span>
                </span>
              ))}
            </div>

            <div className="flex flex-wrap items-center gap-4 text-xs text-muted-foreground">
              <span className="flex items-center gap-1"><span className="inline-block w-5 border-t-2 border-slate-600" /> recebido na hora</span>
              <span className="flex items-center gap-1"><span className="inline-block w-5 border-t-2 border-dashed border-slate-600" /> coletado sem sinal (enviado depois)</span>
              <span className="flex items-center gap-1"><span className="inline-block w-5 border-t-2 border-dotted border-gray-400" /> fora do veículo / sem confirmação</span>
              <span className="flex items-center gap-1"><span className="inline-flex h-3 w-3 items-center justify-center rounded-sm bg-blue-900 text-[8px] font-bold text-white">P</span> estacionado</span>
              <span className="flex items-center gap-1"><span className="h-2 w-2 rounded-full bg-green-600" /> início</span>
              <span className="flex items-center gap-1"><span className="h-2 w-2 rounded-full bg-red-600" /> fim</span>
              {ultimo && (
                <a
                  className="ml-auto inline-flex items-center gap-1 text-primary hover:underline"
                  href={`https://www.openstreetmap.org/?mlat=${ultimo.latitude}&mlon=${ultimo.longitude}#map=16/${ultimo.latitude}/${ultimo.longitude}`}
                  target="_blank" rel="noreferrer"
                >
                  Última posição ({format(new Date(ultimo.device_time), "HH:mm")}) no mapa <ExternalLink className="h-3 w-3" />
                </a>
              )}
            </div>
          </>
        )}

        {vehicleId && alertasAbertos.length > 0 && (
          <div id="trajeto-alertas" className="space-y-2 scroll-mt-4">
            <p className="text-sm font-medium flex items-center gap-1.5">
              <AlertTriangle className="h-4 w-4 text-amber-600" /> Trechos para conferir ({alertasAbertos.length})
            </p>
            {alertasAbertos.map((a) => (
              <div key={a.id} className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm dark:bg-amber-950/20">
                <p className="flex items-start gap-1.5">
                  {a.tipo === "beacon_sem_sinal" ? <Bluetooth className="h-4 w-4 mt-0.5 flex-shrink-0" /> : <AlertTriangle className="h-4 w-4 mt-0.5 flex-shrink-0 text-amber-600" />}
                  <span>{a.mensagem}</span>
                </p>
                <p className="mt-1 text-xs text-muted-foreground">
                  {format(new Date(a.criado_em), "dd/MM HH:mm")}
                  {a.de && a.ate && a.de !== a.ate
                    ? ` · trecho ${format(new Date(a.de), "HH:mm")}–${format(new Date(a.ate), new Date(a.ate).toDateString() === new Date(a.de).toDateString() ? "HH:mm" : "dd/MM HH:mm")}`
                    : ""}
                </p>
                <div className="mt-2 flex flex-wrap gap-2">
                  {a.tipo === "sem_resposta" && (
                    <>
                      <Button size="sm" variant="outline" disabled={resolver.isPending}
                        onClick={() => resolver.mutate({ id: a.id, resolucao: "confirmada" })}>
                        <Check className="h-3.5 w-3.5 mr-1" /> Estava dirigindo (conta KM)
                      </Button>
                      <Button size="sm" variant="outline" disabled={resolver.isPending}
                        onClick={() => resolver.mutate({ id: a.id, resolucao: "pessoal" })}>
                        <User className="h-3.5 w-3.5 mr-1" /> Não estava no veículo
                      </Button>
                    </>
                  )}
                  <Button size="sm" variant="ghost" disabled={resolver.isPending}
                    onClick={() => resolver.mutate({ id: a.id, resolucao: "ciente" })}>
                    Ciente
                  </Button>
                </div>
              </div>
            ))}
          </div>
        )}

        {vehicleId && eventos.length > 0 && (
          <details className="text-sm">
            <summary className="cursor-pointer font-medium flex items-center gap-1.5">
              <ParkingSquare className="h-4 w-4" /> Paradas e vínculo do motorista ({eventos.length})
            </summary>
            <ul className="mt-2 space-y-1 text-xs text-muted-foreground">
              {eventos.map((e) => (
                <li key={e.id} className="flex gap-2">
                  <span className="font-mono">{format(new Date(e.ocorrido_em), "HH:mm")}</span>
                  <span>{EVENTO[e.tipo] ?? e.tipo}</span>
                </li>
              ))}
            </ul>
          </details>
        )}
      </CardContent>
    </Card>
  );
}
