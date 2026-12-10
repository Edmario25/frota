/**
 * Coleta de GPS do App Motorista.
 *
 * No APK usa o plugin nativo @capacitor-community/background-geolocation
 * (serviço em primeiro plano do Android, com notificação fixa): continua
 * coletando com a tela apagada e com o app em segundo plano. O GPS é satélite —
 * funciona sem sinal de operadora; a rede só é necessária para enviar.
 *
 * O plugin é alcançado pela ponte global do Capacitor, nunca por `import`
 * (mesmo padrão de src/lib/notificar.ts): o sistema web compartilha estas
 * telas e não tem o pacote nativo. No navegador cai para
 * navigator.geolocation, que só coleta com a tela aberta.
 */
import { COLETA, type Leitura } from "./fila";

export interface LocalizacaoNativa {
  latitude: number;
  longitude: number;
  accuracy: number;
  altitude: number | null;
  bearing: number | null;
  speed: number | null;       // m/s
  simulated: boolean;
  time: number | null;        // epoch ms
}

interface PluginBackgroundGeolocation {
  addWatcher(
    opcoes: {
      backgroundMessage?: string;
      backgroundTitle?: string;
      requestPermissions?: boolean;
      stale?: boolean;
      distanceFilter?: number;
    },
    callback: (posicao?: LocalizacaoNativa, erro?: { code?: string; message?: string }) => void,
  ): Promise<string>;
  removeWatcher(opcoes: { id: string }): Promise<void>;
  openSettings(): Promise<void>;
}

interface PluginOtimizacaoBateria {
  verificar(): Promise<{ ignorando: boolean }>;
  solicitar(): Promise<void>;
}

const cap = () => (globalThis as any).Capacitor;

export function ehAppNativo(): boolean {
  return cap()?.isNativePlatform?.() === true;
}

const plugins = new Map<string, unknown>();
export function plugin<T>(nome: string): T | null {
  if (!ehAppNativo()) return null;
  if (!plugins.has(nome)) {
    const c = cap();
    plugins.set(nome, c?.Plugins?.[nome] ?? c?.registerPlugin?.(nome) ?? null);
  }
  return plugins.get(nome) as T | null;
}

export type ModoColeta = "nativo" | "navegador" | "indisponivel";

export function modoColeta(): ModoColeta {
  if (ehAppNativo()) return "nativo";
  if (typeof navigator !== "undefined" && "geolocation" in navigator) return "navegador";
  return "indisponivel";
}

export interface LeituraColetada extends Leitura {
  kmh: number | null;
  rumo: number | null;
  alt: number | null;
}

export interface Eventos {
  onLeitura: (l: LeituraColetada) => void;
  onSimulada?: () => void;
  onErro?: (mensagem: string, codigo?: string) => void;
}

let encerrarAtual: (() => Promise<void>) | null = null;

/** Liga a coleta. Chamar de novo substitui a anterior (não duplica watcher). */
export async function iniciarColeta(ev: Eventos): Promise<ModoColeta> {
  await pararColeta();
  const modo = modoColeta();

  if (modo === "nativo") {
    const bg = plugin<PluginBackgroundGeolocation>("BackgroundGeolocation");
    if (!bg) throw new Error("Plugin de localização não encontrado neste APK. Atualize o App Motorista.");
    const id = await bg.addWatcher(
      {
        backgroundTitle: "Jornada em andamento",
        backgroundMessage: "Registrando o trajeto do veículo, mesmo sem sinal de celular.",
        requestPermissions: true,
        stale: false,
        distanceFilter: 25,
      },
      (pos, erro) => {
        if (erro) {
          ev.onErro?.(
            erro.code === "NOT_AUTHORIZED"
              ? "Permissão de localização negada. Libere em Configurações → Apps → App Motorista → Localização."
              : erro.message ?? "Falha no GPS.",
            erro.code,
          );
          return;
        }
        if (!pos) return;
        if (pos.simulated) { ev.onSimulada?.(); return; }
        ev.onLeitura({
          ms: pos.time ?? Date.now(),
          lat: pos.latitude,
          lon: pos.longitude,
          precisao: Number.isFinite(pos.accuracy) ? pos.accuracy : null,
          kmh: pos.speed != null && pos.speed >= 0 ? Math.round(pos.speed * 3.6 * 10) / 10 : null,
          rumo: pos.bearing != null && pos.bearing >= 0 ? pos.bearing : null,
          alt: pos.altitude,
        });
      },
    );
    encerrarAtual = () => bg.removeWatcher({ id });
    return modo;
  }

  if (modo === "navegador") {
    const id = navigator.geolocation.watchPosition(
      (p) =>
        ev.onLeitura({
          ms: p.timestamp,
          lat: p.coords.latitude,
          lon: p.coords.longitude,
          precisao: p.coords.accuracy,
          kmh: p.coords.speed != null ? Math.round(p.coords.speed * 3.6 * 10) / 10 : null,
          rumo: p.coords.heading != null && !Number.isNaN(p.coords.heading) ? p.coords.heading : null,
          alt: p.coords.altitude,
        }),
      (e) => ev.onErro?.(e.message, String(e.code)),
      { enableHighAccuracy: true, maximumAge: COLETA.intervaloEmMovimentoMs, timeout: 60_000 },
    );
    encerrarAtual = async () => navigator.geolocation.clearWatch(id);
    return modo;
  }

  throw new Error("Este aparelho não oferece localização.");
}

export async function pararColeta() {
  const f = encerrarAtual;
  encerrarAtual = null;
  if (f) await f().catch(() => {});
}

export function abrirConfiguracoesDoApp() {
  return plugin<PluginBackgroundGeolocation>("BackgroundGeolocation")?.openSettings();
}

/** Notificação da coleta precisa da permissão de notificação no Android 13+. */
export async function pedirPermissaoNotificacao() {
  const n = plugin<any>("LocalNotifications");
  if (!n?.checkPermissions) return;
  try {
    const { display } = await n.checkPermissions();
    if (display !== "granted") await n.requestPermissions();
  } catch { /* sem plugin: segue sem notificação extra */ }
}

/**
 * Economia de bateria agressiva (Xiaomi, Samsung, Motorola) mata o serviço de
 * GPS. O plugin nativo OtimizacaoBateria vem do próprio APK (MainActivity).
 */
export async function bateriaSemRestricao(): Promise<boolean | null> {
  const p = plugin<PluginOtimizacaoBateria>("OtimizacaoBateria");
  if (!p) return null;
  try { return (await p.verificar()).ignorando; } catch { return null; }
}

export async function pedirBateriaSemRestricao() {
  const p = plugin<PluginOtimizacaoBateria>("OtimizacaoBateria");
  if (p) await p.solicitar().catch(() => abrirConfiguracoesDoApp());
  else await abrirConfiguracoesDoApp();
}
