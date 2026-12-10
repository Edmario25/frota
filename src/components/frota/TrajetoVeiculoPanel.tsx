import { useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { format } from "date-fns";
import { Route, CloudOff, ExternalLink } from "lucide-react";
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
}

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
 * aparecem tracejados em laranja.
 */
export function TrajetoVeiculoPanel({ vehicles }: { vehicles: { id: string; placa: string }[] }) {
  const [vehicleId, setVehicleId] = useState<string>("");
  const [dia, setDia] = useState(format(new Date(), "yyyy-MM-dd"));

  const { data: posicoes = [], isLoading, error } = useQuery({
    queryKey: ["frota_posicoes", vehicleId, dia],
    enabled: !!vehicleId,
    queryFn: async () => {
      const inicio = new Date(`${dia}T00:00:00`);
      const fim = new Date(inicio.getTime() + 24 * 3600_000);
      const { data, error } = await (supabase as any)
        .from("frota_posicoes")
        .select("id, origem, latitude, longitude, velocidade_kmh, device_time, recebido_em, atrasado, processamento, sessao_id")
        .eq("vehicle_id", vehicleId)
        .gte("device_time", inicio.toISOString())
        .lt("device_time", fim.toISOString())
        .order("device_time", { ascending: true })
        .limit(LIMITE);
      if (error) throw error;
      return (data ?? []) as Posicao[];
    },
  });

  const resumo = useMemo(() => {
    if (posicoes.length === 0) return null;
    let metros = 0;
    for (let i = 1; i < posicoes.length; i++) {
      const d = distanciaM(posicoes[i - 1], posicoes[i]);
      const dt = (Date.parse(posicoes[i].device_time) - Date.parse(posicoes[i - 1].device_time)) / 1000;
      if (dt > 0 && (d / dt) * 3.6 <= 200) metros += d;
    }
    const atrasados = posicoes.filter((p) => p.atrasado).length;
    const maxKmh = Math.max(0, ...posicoes.map((p) => Number(p.velocidade_kmh ?? 0)));
    const origens = [...new Set(posicoes.map((p) => p.origem))];
    const maiorAtraso = Math.max(0, ...posicoes.map((p) => Date.parse(p.recebido_em) - Date.parse(p.device_time)));
    return { km: metros / 1000, atrasados, maxKmh, origens, maiorAtrasoH: maiorAtraso / 3600_000 };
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
    const segmentos: { d: string; atrasado: boolean }[] = [];
    for (let i = 1; i < posicoes.length; i++) {
      const atrasado = posicoes[i].atrasado;
      const ultimo = segmentos[segmentos.length - 1];
      if (ultimo && ultimo.atrasado === atrasado) ultimo.d += ` L${xy(posicoes[i])}`;
      else segmentos.push({ d: `M${xy(posicoes[i - 1])} L${xy(posicoes[i])}`, atrasado });
    }
    const [x0, y0] = pt(posicoes[0]);
    const [x1, y1] = pt(posicoes[posicoes.length - 1]);
    return { segmentos, inicio: [x0, y0], fim: [x1, y1] };
  }, [posicoes]);

  const ultimo = posicoes[posicoes.length - 1];

  return (
    <Card className="mt-6">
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
                    stroke={s.atrasado ? "#ea580c" : "#2563eb"} strokeWidth={2.5}
                    strokeDasharray={s.atrasado ? "6 4" : undefined} strokeLinejoin="round" strokeLinecap="round" />
                ))}
                <circle cx={desenho.inicio[0]} cy={desenho.inicio[1]} r={5} fill="#16a34a" />
                <circle cx={desenho.fim[0]} cy={desenho.fim[1]} r={5} fill="#dc2626" />
              </svg>
            )}

            <div className="flex flex-wrap items-center gap-4 text-xs text-muted-foreground">
              <span className="flex items-center gap-1"><span className="inline-block w-5 border-t-2 border-blue-600" /> recebido na hora</span>
              <span className="flex items-center gap-1"><span className="inline-block w-5 border-t-2 border-dashed border-orange-600" /> coletado sem sinal (enviado depois)</span>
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
      </CardContent>
    </Card>
  );
}
