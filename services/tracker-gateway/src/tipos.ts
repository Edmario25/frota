/** Posição normalizada, no formato que frota_gateway_registrar_posicoes recebe. */
export interface Posicao {
  t: string;               // ISO, hora do GPS (UTC)
  lat: number;
  lon: number;
  kmh: number | null;
  rumo: number | null;
  alt: number | null;
  sat: number | null;
  hdop: number | null;
  valida: boolean;
  ignicao: boolean | null;
  odometro_m: number | null;
  atributos?: Record<string, unknown>;
}

export type Protocolo = "gt06" | "teltonika";
