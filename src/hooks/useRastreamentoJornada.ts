import { useSyncExternalStore } from "react";
import {
  assinar, obterEstado, iniciarJornada, encerrarJornada, sincronizarAgora,
  responderPergunta, retomarDirigindo, buscarConfigRastreamento, dispensarAvisoEncerramento, dispensarSugestao,
  permitirBeaconAppFechado, type KmInformado,
} from "@/lib/rastreamento/jornada";

/** Estado e ações da jornada de rastreamento do App Motorista. */
export function useRastreamentoJornada() {
  const estado = useSyncExternalStore(assinar, obterEstado, obterEstado);
  return {
    ...estado,
    iniciarJornada,
    encerrarJornada: (km?: KmInformado | null) => encerrarJornada(undefined, km),
    sincronizarAgora: () => sincronizarAgora(true),
    responderPergunta,
    retomarDirigindo,
    buscarConfigRastreamento,
    dispensarAvisoEncerramento,
    dispensarSugestao,
    permitirBeaconAppFechado,
  };
}
