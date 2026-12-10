/**
 * Beacon Bluetooth do veículo (opcional, cadastrado em Configurações →
 * Rastreadores). Com ele o app sabe se o celular está no veículo sem perguntar.
 *
 * Plugin: @capacitor-community/bluetooth-le 6.x (MIT, mantido pela comunidade
 * Capacitor, compatível com @capacitor/core 6). Escolhido porque expõe o scan
 * cru (manufacturerData/serviceData), que é o que o iBeacon e o Eddystone usam;
 * os plugins "de beacon" prontos são de Cordova ou estão parados no Capacitor 3.
 * Como o resto do app, é alcançado pela ponte global do Capacitor, sem import.
 *
 * Bateria: um único scan contínuo em SCAN_MODE_LOW_POWER (o Android já faz o
 * ciclo: ~0,5 s ouvindo a cada 5 s), reiniciado a cada 10 min porque o Android
 * rebaixa scans longos. O Android limita 5 inícios de scan por 30 s; aqui são
 * bem menos.
 *
 * Tela apagada: o Android (8.1+) só entrega scans com filtro. O Eddystone
 * anuncia o serviço 0xFEAA, que serve de filtro — por isso é o formato
 * recomendado. iBeacon e MAC não têm filtro possível neste plugin e só são
 * vistos com a tela ligada (aí o app cai para a pergunta ao motorista).
 *
 * As funções de leitura do anúncio são puras e testadas no Node
 * (scripts/test-rastreamento-beacon.mjs).
 */

export type TipoBeacon = "ibeacon" | "eddystone" | "mac";

export interface BeaconCadastrado {
  tipo: TipoBeacon;
  uuid?: string | null;
  major?: number | null;
  minor?: number | null;
  namespace_id?: string | null;
  instance_id?: string | null;
  mac?: string | null;
}

/** Resultado do scan como o plugin nativo entrega (hex sem separador). */
export interface ResultadoScan {
  device?: { deviceId?: string; name?: string };
  rssi?: number;
  manufacturerData?: Record<string, string | DataView | ArrayBuffer>;
  serviceData?: Record<string, string | DataView | ArrayBuffer>;
}

export const EDDYSTONE_UUID = "0000feaa-0000-1000-8000-00805f9b34fb";
const APPLE = 0x004c;

/** Aceita hex ("0215ab…", "02:15 ab"), DataView ou ArrayBuffer. */
export function paraBytes(v: unknown): Uint8Array | null {
  if (v == null) return null;
  if (typeof v === "string") {
    const hex = v.replace(/[^0-9a-f]/gi, "");
    if (hex.length % 2 !== 0) return null;
    const out = new Uint8Array(hex.length / 2);
    for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
    return out;
  }
  if (v instanceof ArrayBuffer) return new Uint8Array(v);
  if (ArrayBuffer.isView(v)) return new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
  return null;
}

const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
const limparHex = (s: string | null | undefined) => (s ?? "").replace(/[^0-9a-f]/gi, "").toLowerCase();

export interface IBeacon { uuid: string; major: number; minor: number }
export interface EddystoneUid { namespace: string; instance: string }

/** iBeacon: fabricante 0x004C, dados 02 15 + UUID(16) + major(2) + minor(2) + tx(1). */
export function lerIBeacon(r: ResultadoScan): IBeacon | null {
  const md = r.manufacturerData ?? {};
  for (const [chave, valor] of Object.entries(md)) {
    // A chave é o código do fabricante em decimal ("76"); alguns aparelhos mandam hex.
    const codigo = /^0x/i.test(chave) ? parseInt(chave, 16) : Number(chave);
    if (codigo !== APPLE) continue;
    const b = paraBytes(valor);
    if (!b || b.length < 22 || b[0] !== 0x02 || b[1] !== 0x15) continue;
    const u = hex(b.subarray(2, 18));
    return {
      uuid: `${u.slice(0, 8)}-${u.slice(8, 12)}-${u.slice(12, 16)}-${u.slice(16, 20)}-${u.slice(20)}`,
      major: (b[18] << 8) | b[19],
      minor: (b[20] << 8) | b[21],
    };
  }
  return null;
}

/** Eddystone-UID: serviço 0xFEAA, quadro 0x00 + tx(1) + namespace(10) + instance(6). */
export function lerEddystone(r: ResultadoScan): EddystoneUid | null {
  const sd = r.serviceData ?? {};
  for (const [chave, valor] of Object.entries(sd)) {
    const k = chave.toLowerCase();
    if (k !== EDDYSTONE_UUID && k !== "feaa" && k !== "0000feaa") continue;
    const b = paraBytes(valor);
    if (!b || b.length < 18 || b[0] !== 0x00) continue;
    return { namespace: hex(b.subarray(2, 12)), instance: hex(b.subarray(12, 18)) };
  }
  return null;
}

/** O anúncio é do beacon cadastrado para o veículo? */
export function ehOBeacon(r: ResultadoScan, b: BeaconCadastrado): boolean {
  if (b.tipo === "mac") {
    const mac = limparHex(b.mac);
    return mac.length === 12 && limparHex(r.device?.deviceId) === mac;
  }
  if (b.tipo === "ibeacon") {
    const ib = lerIBeacon(r);
    if (!ib || limparHex(ib.uuid) !== limparHex(b.uuid)) return false;
    if (b.major != null && ib.major !== b.major) return false;
    if (b.minor != null && ib.minor !== b.minor) return false;
    return true;
  }
  const ed = lerEddystone(r);
  return !!ed && ed.namespace === limparHex(b.namespace_id) && ed.instance === limparHex(b.instance_id);
}

// ─── Scanner (só no APK) ─────────────────────────────────────────────────────

export type StatusBeacon = "desligado" | "procurando" | "indisponivel";

interface PluginBle {
  initialize(o?: { androidNeverForLocation?: boolean }): Promise<void>;
  isEnabled(): Promise<{ value: boolean }>;
  requestLEScan(o: { services?: string[]; allowDuplicates?: boolean; scanMode?: number }): Promise<void>;
  stopLEScan(): Promise<void>;
  addListener(evento: string, f: (r: any) => void): Promise<{ remove: () => Promise<void> }>;
}

function pluginBle(): PluginBle | null {
  const c = (globalThis as any).Capacitor;
  if (c?.isNativePlatform?.() !== true) return null;
  return c?.Plugins?.BluetoothLe ?? c?.registerPlugin?.("BluetoothLe") ?? null;
}

const SCAN_MODE_LOW_POWER = 0;
const REINICIAR_MS = 10 * 60_000;
const AVISO_MIN_MS = 10_000;   // repassa no máximo 1 avistamento a cada 10 s

export class ScannerBeacon {
  status: StatusBeacon = "desligado";
  erro: string | null = null;
  private ouvinte: { remove: () => Promise<void> } | null = null;
  private relogio: ReturnType<typeof setInterval> | null = null;
  private ultimoAviso = 0;
  private readonly beacon: BeaconCadastrado;
  private readonly aoVer: (ms: number, rssi: number | null) => void;
  private readonly aoMudar: (s: StatusBeacon, erro: string | null) => void;

  constructor(
    beacon: BeaconCadastrado,
    aoVer: (ms: number, rssi: number | null) => void,
    aoMudar: (s: StatusBeacon, erro: string | null) => void = () => {},
  ) {
    this.beacon = beacon;
    this.aoVer = aoVer;
    this.aoMudar = aoMudar;
  }

  private mudar(s: StatusBeacon, erro: string | null = null) {
    this.status = s;
    this.erro = erro;
    this.aoMudar(s, erro);
  }

  /** Liga o scan. Devolve false se o Bluetooth não puder ser usado. */
  async iniciar(): Promise<boolean> {
    const ble = pluginBle();
    if (!ble) { this.mudar("indisponivel", "Bluetooth só funciona no APK."); return false; }
    try {
      await ble.initialize({ androidNeverForLocation: false });
      if (!(await ble.isEnabled()).value) {
        this.mudar("indisponivel", "Bluetooth desligado. Ligue para o app reconhecer o veículo.");
        return false;
      }
      this.ouvinte = await ble.addListener("onScanResult", (r: ResultadoScan) => {
        if (!ehOBeacon(r, this.beacon)) return;
        const agora = Date.now();
        if (agora - this.ultimoAviso < AVISO_MIN_MS) return;
        this.ultimoAviso = agora;
        this.aoVer(agora, typeof r.rssi === "number" ? r.rssi : null);
      });
      await this.ligarScan(ble);
      this.relogio = setInterval(() => { void this.reiniciarScan(ble); }, REINICIAR_MS);
      this.mudar("procurando");
      return true;
    } catch (e: any) {
      await this.parar();
      this.mudar("indisponivel", e?.message ?? "Permissão de Bluetooth negada.");
      return false;
    }
  }

  private ligarScan(ble: PluginBle) {
    return ble.requestLEScan({
      // Eddystone pode filtrar pelo serviço (funciona com a tela apagada).
      services: this.beacon.tipo === "eddystone" ? [EDDYSTONE_UUID] : [],
      allowDuplicates: true,
      scanMode: SCAN_MODE_LOW_POWER,
    });
  }

  private async reiniciarScan(ble: PluginBle) {
    try {
      await ble.stopLEScan();
      await this.ligarScan(ble);
    } catch (e: any) {
      this.mudar("indisponivel", e?.message ?? "O scan Bluetooth parou.");
    }
  }

  async parar() {
    if (this.relogio) { clearInterval(this.relogio); this.relogio = null; }
    const ble = pluginBle();
    await ble?.stopLEScan().catch(() => {});
    await this.ouvinte?.remove().catch(() => {});
    this.ouvinte = null;
    if (this.status !== "indisponivel") this.mudar("desligado");
  }
}
