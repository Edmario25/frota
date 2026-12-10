import { useEffect, useRef, useState } from "react";
import { Camera, X } from "lucide-react";
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from "@/components/ui/dialog";
import { comprimirFoto, validarKm, type ModoKmPainel } from "@/lib/rastreamento/kmPainel";
import type { KmInformado } from "@/lib/rastreamento/jornada";

/**
 * KM do painel ao iniciar ou encerrar a jornada, com foto opcional.
 * Funciona sem sinal: a foto fica no celular e sobe depois.
 */
export function KmPainelDialog({
  aberto, momento, placa, modo, referencia, ocupado, onConfirmar, onCancelar,
}: {
  aberto: boolean;
  momento: "inicio" | "fim";
  placa: string | null;
  modo: Exclude<ModoKmPainel, "nao">;
  referencia: number | null;
  ocupado?: boolean;
  onConfirmar: (km: KmInformado) => void;
  onCancelar: () => void;
}) {
  const [texto, setTexto] = useState("");
  const [foto, setFoto] = useState<string | null>(null);
  const [erroFoto, setErroFoto] = useState<string | null>(null);
  const arquivo = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (aberto) { setTexto(""); setFoto(null); setErroFoto(null); }
  }, [aberto]);

  const v = validarKm(texto, referencia);
  const podeConfirmar = !v.erro && (v.km != null || modo === "opcional");

  const aoEscolher = async (f: File | undefined) => {
    if (!f) return;
    try {
      setFoto(await comprimirFoto(f));
      setErroFoto(null);
    } catch (e: any) {
      setErroFoto(e?.message ?? "Não foi possível usar a foto.");
    }
  };

  return (
    <Dialog open={aberto} onOpenChange={(o) => { if (!o && !ocupado) onCancelar(); }}>
      <DialogContent className="max-w-sm">
        <DialogHeader>
          <DialogTitle>{momento === "inicio" ? "KM do painel ao sair" : "KM do painel ao encerrar"}</DialogTitle>
          <DialogDescription>
            {placa ? `Veículo ${placa}. ` : ""}Digite o número do hodômetro{modo === "opcional" ? " (opcional)" : ""}.
            A foto do painel é opcional e sobe quando houver sinal.
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-3">
          <input
            autoFocus
            inputMode="decimal"
            placeholder="Ex.: 123456"
            value={texto}
            onChange={(e) => setTexto(e.target.value)}
            className="w-full rounded-xl border border-slate-300 px-3 py-3 text-2xl font-semibold tracking-wider text-center dark:bg-slate-900"
          />
          {v.erro && <p className="text-xs text-red-600">{v.erro}</p>}
          {!v.erro && v.aviso && <p className="text-xs text-amber-700">{v.aviso}</p>}
          {referencia != null && referencia > 0 && !v.aviso && !v.erro && (
            <p className="text-xs text-slate-500">Último KM registrado: {Math.round(referencia).toLocaleString("pt-BR")}</p>
          )}

          <input
            ref={arquivo}
            type="file"
            accept="image/*"
            capture="environment"
            className="hidden"
            onChange={(e) => { void aoEscolher(e.target.files?.[0]); e.target.value = ""; }}
          />
          {foto ? (
            <div className="relative">
              <img src={foto} alt="Foto do painel" className="w-full max-h-48 rounded-xl object-cover" />
              <button
                onClick={() => setFoto(null)}
                className="absolute right-2 top-2 rounded-full bg-black/60 p-1 text-white"
                aria-label="Remover foto"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
          ) : (
            <button
              onClick={() => arquivo.current?.click()}
              className="w-full flex items-center justify-center gap-2 rounded-xl border border-dashed border-slate-300 py-3 text-sm text-slate-600"
            >
              <Camera className="h-4 w-4" /> Foto do painel (opcional)
            </button>
          )}
          {erroFoto && <p className="text-xs text-red-600">{erroFoto}</p>}
        </div>

        <DialogFooter className="flex-row gap-2">
          <button onClick={onCancelar} disabled={ocupado} className="flex-1 rounded-xl border py-2.5 text-sm">
            Voltar
          </button>
          <button
            onClick={() => onConfirmar({ km: v.erro ? null : v.km, foto })}
            disabled={!podeConfirmar || ocupado}
            className="flex-1 rounded-xl bg-blue-600 py-2.5 text-sm font-semibold text-white disabled:opacity-50"
          >
            {momento === "inicio" ? "Iniciar jornada" : "Encerrar jornada"}
          </button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
