/**
 * KM do painel ao iniciar/encerrar a jornada (conferência de hodômetro).
 *
 * O motorista digita o KM e, se quiser, tira a foto do painel. Sem sinal, a
 * foto fica guardada no celular e sobe depois; o caminho dela vai junto da
 * jornada no próximo envio. Puro (testado em scripts/test-rastreamento-km.mjs),
 * exceto `comprimirFoto`, que usa o navegador.
 */

export type ModoKmPainel = "nao" | "opcional" | "obrigatorio";
export type MomentoKm = "inicio" | "fim";

export interface Guardar {
  getItem(k: string): string | null;
  setItem(k: string, v: string): void;
  removeItem(k: string): void;
  key(i: number): string | null;
  readonly length: number;
}

export const LIMITES_KM = {
  max: 9_999_999,
  saltoSuspeito: 5_000,           // acima do último KM conhecido: confere
  fotoIdadeMaxMs: 7 * 24 * 3600_000,
};

/** Lê o que o motorista digitou ("123.456", "123456,7"). */
export function validarKm(
  texto: string,
  referencia: number | null | undefined,
): { km: number | null; erro?: string; aviso?: string } {
  const limpo = (texto ?? "").trim().replace(/\s/g, "");
  if (!limpo) return { km: null };
  // Ponto como separador de milhar ("123.456"); vírgula como decimal.
  const norm = /^\d{1,3}(\.\d{3})+(,\d)?$/.test(limpo)
    ? limpo.replace(/\./g, "").replace(",", ".")
    : limpo.replace(",", ".");
  if (!/^\d{1,7}(\.\d)?$/.test(norm)) return { km: null, erro: "Digite só os números do painel (ex.: 123456)." };
  const km = Number(norm);
  if (!(km > 0) || km > LIMITES_KM.max) return { km: null, erro: "KM fora do esperado." };
  if (referencia != null && referencia > 0) {
    if (km < referencia - 1) {
      return { km, aviso: `Menor que o último KM registrado do veículo (${Math.round(referencia).toLocaleString("pt-BR")}). Confira o painel.` };
    }
    if (km > referencia + LIMITES_KM.saltoSuspeito) {
      return { km, aviso: `Bem acima do último KM registrado (${Math.round(referencia).toLocaleString("pt-BR")}). Confira o painel.` };
    }
  }
  return { km };
}

interface FotoGuardada { d: string; em: number }
interface CaminhoGuardado { path: string; em: number }

/** Fotos do painel esperando sinal, e os caminhos das que já subiram. */
export class FotosKm {
  private readonly g: Guardar;
  constructor(g: Guardar) { this.g = g; }

  private chave(sessao: string, m: MomentoKm) { return `rastreamento_foto_km:${sessao}:${m}`; }
  private chaveCaminho(sessao: string, m: MomentoKm) { return `rastreamento_foto_km_path:${sessao}:${m}`; }

  guardar(sessao: string, m: MomentoKm, dataUrl: string, agora = Date.now()) {
    try {
      this.g.setItem(this.chave(sessao, m), JSON.stringify({ d: dataUrl, em: agora } satisfies FotoGuardada));
    } catch { /* armazenamento cheio: segue sem a foto */ }
  }

  /** Fotos ainda não enviadas desta jornada. */
  pendentes(sessao: string): { momento: MomentoKm; dataUrl: string; em: number }[] {
    const r: { momento: MomentoKm; dataUrl: string; em: number }[] = [];
    for (const m of ["inicio", "fim"] as const) {
      try {
        const v = JSON.parse(this.g.getItem(this.chave(sessao, m)) ?? "null") as FotoGuardada | null;
        if (v?.d) r.push({ momento: m, dataUrl: v.d, em: v.em });
      } catch { this.g.removeItem(this.chave(sessao, m)); }
    }
    return r;
  }

  enviada(sessao: string, m: MomentoKm, path: string, agora = Date.now()) {
    this.g.removeItem(this.chave(sessao, m));
    this.g.setItem(this.chaveCaminho(sessao, m), JSON.stringify({ path, em: agora } satisfies CaminhoGuardado));
  }

  desistir(sessao: string, m: MomentoKm) {
    this.g.removeItem(this.chave(sessao, m));
  }

  /** Caminhos para mandar junto da jornada (o servidor guarda o primeiro). */
  caminhos(sessao: string): { km_inicio_foto?: string; km_fim_foto?: string } {
    const r: { km_inicio_foto?: string; km_fim_foto?: string } = {};
    for (const m of ["inicio", "fim"] as const) {
      try {
        const v = JSON.parse(this.g.getItem(this.chaveCaminho(sessao, m)) ?? "null") as CaminhoGuardado | null;
        if (v?.path) r[m === "inicio" ? "km_inicio_foto" : "km_fim_foto"] = v.path;
      } catch { /* ignora */ }
    }
    return r;
  }

  /** Remove o que passou do prazo (fotos que nunca subiram e caminhos antigos). */
  podar(agora = Date.now()) {
    const velhas: string[] = [];
    for (let i = 0; i < this.g.length; i++) {
      const k = this.g.key(i);
      if (!k || !k.startsWith("rastreamento_foto_km")) continue;
      try {
        const v = JSON.parse(this.g.getItem(k) ?? "null") as { em?: number } | null;
        if (!v?.em || agora - v.em > LIMITES_KM.fotoIdadeMaxMs) velhas.push(k);
      } catch { velhas.push(k); }
    }
    for (const k of velhas) this.g.removeItem(k);
  }
}

/** Foto do painel reduzida (lado maior 1280 px, JPEG) como data URL. */
export async function comprimirFoto(arquivo: File, ladoMax = 1280, qualidade = 0.6): Promise<string> {
  const url = URL.createObjectURL(arquivo);
  try {
    const img = await new Promise<HTMLImageElement>((ok, erro) => {
      const i = new Image();
      i.onload = () => ok(i);
      i.onerror = () => erro(new Error("Não foi possível ler a foto."));
      i.src = url;
    });
    const escala = Math.min(1, ladoMax / Math.max(img.naturalWidth, img.naturalHeight));
    const c = document.createElement("canvas");
    c.width = Math.round(img.naturalWidth * escala);
    c.height = Math.round(img.naturalHeight * escala);
    c.getContext("2d")!.drawImage(img, 0, 0, c.width, c.height);
    return c.toDataURL("image/jpeg", qualidade);
  } finally {
    URL.revokeObjectURL(url);
  }
}
