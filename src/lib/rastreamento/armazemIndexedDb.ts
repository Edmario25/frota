/**
 * Armazém da fila de rastreamento em IndexedDB.
 *
 * IndexedDB no WebView do Android fica no armazenamento do app: sobrevive a
 * fechar o app e a reiniciar o celular, e comporta os 50 mil pontos do limite
 * (localStorage, que o resto do app usa, para em ~5 MB).
 */
import type { ArmazemRastreamento, EventoFila, PontoFila, SessaoFila } from "./fila";
import { ArmazemMemoria } from "./fila";

const BANCO = "apice-rastreamento";
const VERSAO = 2;          // 2: eventos da jornada (vínculo com o veículo)
const PONTOS = "pontos";
const SESSOES = "sessoes";
const EVENTOS = "eventos";

function req<T>(r: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}

function fim(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

function abrir(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const r = indexedDB.open(BANCO, VERSAO);
    r.onupgradeneeded = () => {
      const db = r.result;
      if (!db.objectStoreNames.contains(PONTOS)) {
        const s = db.createObjectStore(PONTOS, { keyPath: "uid" });
        s.createIndex("ms", "ms");
        s.createIndex("sessao_id", "sessao_id");
      }
      if (!db.objectStoreNames.contains(SESSOES)) {
        db.createObjectStore(SESSOES, { keyPath: "id" });
      }
      if (!db.objectStoreNames.contains(EVENTOS)) {
        db.createObjectStore(EVENTOS, { keyPath: "uid" }).createIndex("sessao_id", "sessao_id");
      }
    };
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}

export class ArmazemIndexedDb implements ArmazemRastreamento {
  private db: Promise<IDBDatabase> = abrir();

  private async tx(lojas: string[], modo: IDBTransactionMode) {
    return (await this.db).transaction(lojas, modo);
  }

  async adicionarPonto(p: PontoFila) {
    const tx = await this.tx([PONTOS], "readwrite");
    tx.objectStore(PONTOS).put(p);
    await fim(tx);
  }

  async pontosMaisAntigos(limite: number) {
    const tx = await this.tx([PONTOS], "readonly");
    const idx = tx.objectStore(PONTOS).index("ms");
    const lista: PontoFila[] = [];
    await new Promise<void>((resolve, reject) => {
      const c = idx.openCursor();
      c.onsuccess = () => {
        const cur = c.result;
        if (!cur || lista.length >= limite) return resolve();
        lista.push(cur.value as PontoFila);
        cur.continue();
      };
      c.onerror = () => reject(c.error);
    });
    return lista;
  }

  async removerPontos(uids: string[]) {
    if (uids.length === 0) return;
    const tx = await this.tx([PONTOS], "readwrite");
    const s = tx.objectStore(PONTOS);
    for (const u of uids) s.delete(u);
    await fim(tx);
  }

  async contarPontos() {
    const tx = await this.tx([PONTOS], "readonly");
    return req(tx.objectStore(PONTOS).count());
  }

  async contarPontosDaSessao(id: string) {
    const tx = await this.tx([PONTOS], "readonly");
    return req(tx.objectStore(PONTOS).index("sessao_id").count(IDBKeyRange.only(id)));
  }

  private async apagarPorCursor(
    abrirCursor: (s: IDBObjectStore) => IDBRequest<IDBCursorWithValue | null>,
    parar?: (n: number) => boolean,
  ) {
    const tx = await this.tx([PONTOS], "readwrite");
    let n = 0;
    await new Promise<void>((resolve, reject) => {
      const c = abrirCursor(tx.objectStore(PONTOS));
      c.onsuccess = () => {
        const cur = c.result;
        if (!cur || parar?.(n)) return resolve();
        cur.delete();
        n++;
        cur.continue();
      };
      c.onerror = () => reject(c.error);
    });
    await fim(tx);
    return n;
  }

  removerPontosDaSessao(id: string) {
    return this.apagarPorCursor((s) => s.index("sessao_id").openCursor(IDBKeyRange.only(id)));
  }

  podarAntesDe(ms: number) {
    return this.apagarPorCursor((s) => s.index("ms").openCursor(IDBKeyRange.upperBound(ms, true)));
  }

  async podarExcedente(max: number) {
    const sobra = (await this.contarPontos()) - max;
    if (sobra <= 0) return 0;
    return this.apagarPorCursor((s) => s.index("ms").openCursor(), (n) => n >= sobra);
  }

  async salvarSessao(sessao: SessaoFila) {
    const tx = await this.tx([SESSOES], "readwrite");
    tx.objectStore(SESSOES).put(sessao);
    await fim(tx);
  }

  async obterSessao(id: string) {
    const tx = await this.tx([SESSOES], "readonly");
    return (await req(tx.objectStore(SESSOES).get(id))) as SessaoFila | undefined;
  }

  async listarSessoes() {
    const tx = await this.tx([SESSOES], "readonly");
    return (await req(tx.objectStore(SESSOES).getAll())) as SessaoFila[];
  }

  async removerSessao(id: string) {
    const tx = await this.tx([SESSOES], "readwrite");
    tx.objectStore(SESSOES).delete(id);
    await fim(tx);
  }

  async reatribuirPontos(sessaoId: string, de: number, ate: number, atribuicao: "confirmada" | "pessoal") {
    const tx = await this.tx([PONTOS], "readwrite");
    let n = 0;
    await new Promise<void>((resolve, reject) => {
      const c = tx.objectStore(PONTOS).index("sessao_id").openCursor(IDBKeyRange.only(sessaoId));
      c.onsuccess = () => {
        const cur = c.result;
        if (!cur) return resolve();
        const p = cur.value as PontoFila;
        if (p.atribuicao === "nao_confirmada" && p.ms >= de && p.ms <= ate) {
          cur.update({ ...p, atribuicao });
          n++;
        }
        cur.continue();
      };
      c.onerror = () => reject(c.error);
    });
    await fim(tx);
    return n;
  }

  async adicionarEvento(e: EventoFila) {
    const tx = await this.tx([EVENTOS], "readwrite");
    tx.objectStore(EVENTOS).put(e);
    await fim(tx);
  }

  async eventosDaSessao(sessaoId: string, limite: number) {
    const tx = await this.tx([EVENTOS], "readonly");
    const todos = (await req(
      tx.objectStore(EVENTOS).index("sessao_id").getAll(IDBKeyRange.only(sessaoId)),
    )) as EventoFila[];
    return todos.sort((a, b) => a.ms - b.ms).slice(0, limite);
  }

  async removerEventos(uids: string[]) {
    if (uids.length === 0) return;
    const tx = await this.tx([EVENTOS], "readwrite");
    const s = tx.objectStore(EVENTOS);
    for (const u of uids) s.delete(u);
    await fim(tx);
  }

  async contarEventosDaSessao(sessaoId: string) {
    const tx = await this.tx([EVENTOS], "readonly");
    return req(tx.objectStore(EVENTOS).index("sessao_id").count(IDBKeyRange.only(sessaoId)));
  }
}

let unico: ArmazemRastreamento | null = null;

/** Um armazém por app. Sem IndexedDB (raro), cai para memória. */
export function armazemRastreamento(): ArmazemRastreamento {
  if (!unico) {
    unico = typeof indexedDB !== "undefined" ? new ArmazemIndexedDb() : new ArmazemMemoria();
  }
  return unico;
}
