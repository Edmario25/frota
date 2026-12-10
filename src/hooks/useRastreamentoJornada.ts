import { useSyncExternalStore } from "react";
import {
  assinar, obterEstado, iniciarJornada, encerrarJornada, sincronizarAgora,
} from "@/lib/rastreamento/jornada";

/** Estado e ações da jornada de rastreamento do App Motorista. */
export function useRastreamentoJornada() {
  const estado = useSyncExternalStore(assinar, obterEstado, obterEstado);
  return {
    ...estado,
    iniciarJornada,
    encerrarJornada,
    sincronizarAgora: () => sincronizarAgora(true),
  };
}
