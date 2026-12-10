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
 * Tela apagada: o Android (8.1+) só entrega scans COM FILTRO. O bluetooth-le
 * só filtra por serviço, o que não serve para iBeacon. Por isso o scan é feito
 * pelo plugin nativo do próprio APK, `ScannerBeacon`
 * (android/.../ScannerBeaconPlugin.java), com o filtro de cada formato:
 *   iBeacon   → manufacturer data Apple 0x004C, 02 15 + UUID [+ major + minor]
 *   Eddystone → service data 0xFEAA, quadro 00 + namespace + instância
 *   MAC       → endereço
 * Assim iBeacon e Eddystone funcionam com a tela apagada e o app em segundo
 * plano. O bluetooth-le fica para pedir as permissões e como reserva (scan sem
 * filtro, só com a tela ligada) se o APK não tiver o plugin nativo.
 *
 * Bateria: um único scan contínuo em SCAN_MODE_LOW_POWER (o Android já faz o
 * ciclo: ~0,5 s ouvindo a cada 5 s), reiniciado a cada 10 min. O Android
 * limita 5 inícios de scan por 30 s; aqui são bem menos.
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
  /** No iBeacon é opcional: se preenchido, também precisa bater. */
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
    const mac = limparHex(b.mac);
    if (mac.length === 12 && limparHex(r.device?.deviceId) !== mac) return false;
    return true;
  }
  const ed = lerEddystone(r);
  return !!ed && ed.namespace === limparHex(b.namespace_id) && ed.instance === limparHex(b.instance_id);
}

/**
 * Filtro de scan do Android para o beacon (o mesmo que ScannerBeaconPlugin.java
 * monta): bytes esperados e máscara (0xFF = precisa bater, 0x00 = livre).
 * Exposto para teste; o nativo recebe só o cadastro.
 */
export function filtroScan(b: BeaconCadastrado):
  | { tipo: "fabricante"; empresa: number; dados: number[]; mascara: number[] }
  | { tipo: "servico"; servico: string; dados: number[]; mascara: number[] }
  | { tipo: "endereco"; mac: string }
  | null {
  if (b.tipo === "ibeacon") {
    const u = paraBytes(limparHex(b.uuid));
    if (!u || u.length !== 16) return null;
    const dados = [0x02, 0x15, ...u, 0, 0, 0, 0];
    const mascara = [0xff, 0xff, ...new Array(16).fill(0xff), 0, 0, 0, 0];
    if (b.major != null) { dados[18] = (b.major >> 8) & 0xff; dados[19] = b.major & 0xff; mascara[18] = mascara[19] = 0xff; }
    if (b.minor != null) { dados[20] = (b.minor >> 8) & 0xff; dados[21] = b.minor & 0xff; mascara[20] = mascara[21] = 0xff; }
    return { tipo: "fabricante", empresa: APPLE, dados, mascara };
  }
  if (b.tipo === "eddystone") {
    const ns = paraBytes(limparHex(b.namespace_id)), inst = paraBytes(limparHex(b.instance_id));
    if (!ns || ns.length !== 10 || !inst || inst.length !== 6) return null;
    return {
      tipo: "servico", servico: EDDYSTONE_UUID,
      dados: [0x00, 0, ...ns, ...inst],
      mascara: [0xff, 0, ...new Array(16).fill(0xff)],
    };
  }
  const mac = limparHex(b.mac);
  return mac.length === 12 ? { tipo: "endereco", mac: mac.toUpperCase().match(/.{2}/g)!.join(":") } : null;
}

/** O anúncio passa no filtro? (o que o Android faz com o filtro nativo) */
export function passaNoFiltro(r: ResultadoScan, f: NonNullable<ReturnType<typeof filtroScan>>): boolean {
  const casa = (v: unknown, dados: number[], mascara: number[]) => {
    const b = paraBytes(v);
    if (!b || b.length < dados.length) return false;
    return dados.every((d, i) => (b[i] & mascara[i]) === (d & mascara[i]));
  };
  if (f.tipo === "endereco") return limparHex(r.device?.deviceId) === limparHex(f.mac);
  if (f.tipo === "fabricante") {
    return Object.entries(r.manufacturerData ?? {}).some(([k, v]) => Number(k) === f.empresa && casa(v, f.dados, f.mascara));
  }
  return Object.entries(r.serviceData ?? {}).some(([k, v]) => k.toLowerCase() === f.servico && casa(v, f.dados, f.mascara));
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

interface PluginScannerNativo {
  iniciar(o: BeaconCadastrado | { beacons: BeaconCadastrado[] }): Promise<void>;
  parar(): Promise<void>;
  addListener(evento: string, f: (r: any) => void): Promise<{ remove: () => Promise<void> }>;
}

function pluginNativo(): PluginScannerNativo | null {
  const c = (globalThis as any).Capacitor;
  if (c?.isNativePlatform?.() !== true) return null;
  // Só existe no APK 1.3+ (registrado no MainActivity).
  if (c?.isPluginAvailable && !c.isPluginAvailable("ScannerBeacon")) return null;
  return c?.Plugins?.ScannerBeacon ?? null;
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
  private ouvinteFalha: { remove: () => Promise<void> } | null = null;
  private nativo: PluginScannerNativo | null = null;
  private relogio: ReturnType<typeof setInterval> | null = null;
  private ultimoAviso = new Map<number, number>();
  private readonly beacons: BeaconCadastrado[];
  private readonly aoVer: (ms: number, rssi: number | null, beacon: BeaconCadastrado) => void;
  private readonly aoMudar: (s: StatusBeacon, erro: string | null) => void;

  /** Um beacon (o do veículo da jornada) ou vários (a frota, sem jornada). */
  constructor(
    beacons: BeaconCadastrado | BeaconCadastrado[],
    aoVer: (ms: number, rssi: number | null, beacon: BeaconCadastrado) => void,
    aoMudar: (s: StatusBeacon, erro: string | null) => void = () => {},
  ) {
    this.beacons = Array.isArray(beacons) ? beacons : [beacons];
    this.aoVer = aoVer;
    this.aoMudar = aoMudar;
  }

  private get alvoNativo() {
    return this.beacons.length === 1 ? this.beacons[0] : { beacons: this.beacons };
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
      if (this.beacons.length === 0) { this.mudar("desligado"); return false; }
      const aoResultado = (r: ResultadoScan) => {
        const i = this.beacons.findIndex((b) => ehOBeacon(r, b));
        if (i < 0) return;
        const agora = Date.now();
        if (agora - (this.ultimoAviso.get(i) ?? 0) < AVISO_MIN_MS) return;
        this.ultimoAviso.set(i, agora);
        this.aoVer(agora, typeof r.rssi === "number" ? r.rssi : null, this.beacons[i]);
      };
      this.nativo = pluginNativo();
      if (this.nativo) {
        // Scan filtrado no Android: funciona com a tela apagada (iBeacon e Eddystone).
        const n = this.nativo;
        this.ouvinte = await n.addListener("beaconVisto", (r: any) =>
          aoResultado({ device: { deviceId: r?.deviceId }, rssi: r?.rssi, manufacturerData: r?.manufacturerData, serviceData: r?.serviceData }));
        this.ouvinteFalha = await n.addListener("falhaScan", (r: any) =>
          this.mudar("indisponivel", `O scan Bluetooth falhou (código ${r?.codigo ?? "?"}).`));
        await n.iniciar(this.alvoNativo);
        this.relogio = setInterval(() => { void n.iniciar(this.alvoNativo).catch(() => {}); }, REINICIAR_MS);
      } else {
        this.ouvinte = await ble.addListener("onScanResult", aoResultado);
        await this.ligarScan(ble);
        this.relogio = setInterval(() => { void this.reiniciarScan(ble); }, REINICIAR_MS);
      }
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
      services: this.beacons.every((b) => b.tipo === "eddystone") ? [EDDYSTONE_UUID] : [],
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
    if (this.nativo) await this.nativo.parar().catch(() => {});
    else await pluginBle()?.stopLEScan().catch(() => {});
    this.nativo = null;
    await this.ouvinte?.remove().catch(() => {});
    await this.ouvinteFalha?.remove().catch(() => {});
    this.ouvinte = null;
    this.ouvinteFalha = null;
    if (this.status !== "indisponivel") this.mudar("desligado");
  }
}
