/**
 * Gateway de rastreadores da Ápice — substitui o Traccar.
 *
 * Variáveis de ambiente:
 *   SUPABASE_URL               (obrigatória)
 *   SUPABASE_SERVICE_ROLE_KEY  (obrigatória — fica só no servidor, nunca no app)
 *   PORTA_GT06=5023  PORTA_TELTONIKA=5027  PORTA_SAUDE=8080
 */
import http from "node:http";
import { criarGravacaoSupabase, FilaReenvio } from "./banco.ts";
import { novasMetricas, servidorGt06, servidorTeltonika, type Log } from "./servidor.ts";

const env = (k: string, padrao?: string) => {
  const v = process.env[k] ?? padrao;
  if (v === undefined || v === "") {
    console.error(`Variável ${k} não definida.`);
    process.exit(1);
  }
  return v;
};

const log: Log = {
  info: (msg, extra) => console.log(JSON.stringify({ t: new Date().toISOString(), nivel: "info", msg, ...extra })),
  erro: (msg, extra) => console.error(JSON.stringify({ t: new Date().toISOString(), nivel: "erro", msg, ...extra })),
};

const gravar = criarGravacaoSupabase(env("SUPABASE_URL"), env("SUPABASE_SERVICE_ROLE_KEY"));
const fila = new FilaReenvio(gravar);
const metricas = novasMetricas();

const pGt06 = Number(env("PORTA_GT06", "5023"));
const pTelt = Number(env("PORTA_TELTONIKA", "5027"));
const pSaude = Number(env("PORTA_SAUDE", "8080"));

servidorGt06(gravar, fila, log, metricas).listen(pGt06, () => log.info("GT06 ouvindo", { porta: pGt06 }));
servidorTeltonika(gravar, log, metricas).listen(pTelt, () => log.info("Teltonika ouvindo", { porta: pTelt }));

// Reenvio do que ficou retido quando o banco caiu.
setInterval(() => {
  if (fila.pendentes === 0) return;
  fila.drenar()
    .then((n) => n && log.info("Fila de reenvio drenada", { pontos: n }))
    .catch((e) => log.erro("Reenvio ainda falhando", { pendentes: fila.pendentes, erro: e.message }));
}, 10_000);

// Saúde para o Docker / Nginx: 200 se o banco respondeu por último, 503 se não.
http.createServer((req, res) => {
  const ok = metricas.ultimoErro === null || fila.pendentes === 0;
  res.writeHead(ok ? 200 : 503, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ ok, ...metricas, filaReenvio: fila.pendentes, descartadosPorLimite: fila.descartadosPorLimite }));
}).listen(pSaude, () => log.info("Saúde ouvindo", { porta: pSaude }));

for (const sinal of ["SIGINT", "SIGTERM"]) {
  process.on(sinal, () => { log.info("Encerrando", { sinal }); process.exit(0); });
}
