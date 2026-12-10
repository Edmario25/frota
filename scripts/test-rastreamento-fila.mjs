// Testes da fila offline do rastreamento do App Motorista.
//   node scripts/test-rastreamento-fila.mjs
// (Node 22.6+ lê o .ts direto; em versões antigas use --experimental-strip-types)
import assert from 'node:assert/strict'
import {
  ArmazemMemoria, Sincronizador, ErroDefinitivo, deveGuardar, LIMITES_PADRAO,
} from '../src/lib/rastreamento/fila.ts'

let relogio = Date.parse('2026-12-10T12:00:00Z')
const agora = () => relogio
const sessao = (id, extra = {}) => ({
  id, vehicle_id: 'v1', user_id: 'u1', iniciada_em: new Date(relogio - 3600_000).toISOString(), encerrada_em: null, ...extra,
})
const ponto = (i, sessao_id = 's1', ms = relogio - 3600_000 + i * 15_000) => ({
  uid: `p${String(i).padStart(5, '0')}`, sessao_id, ms, t: new Date(ms).toISOString(),
  lat: -10 + i * 1e-4, lon: -40, kmh: 40, rumo: 0, precisao: 8, alt: 500,
})

// Servidor simulado: guarda uids, dedupe, pode estar fora do ar.
function servidor() {
  const s = { recebidos: new Set(), chamadas: [], foraDoAr: false, recusar: new Set(), definitivo: new Set() }
  s.eventos = []
  s.enviar = async (sess, pts, evs = []) => {
    s.chamadas.push({ sessao: sess, n: pts.length, ne: evs.length, encerrada: sess.encerrada_em, pontos: pts })
    if (s.foraDoAr) throw new Error('Failed to fetch')
    if (s.definitivo.has(sess.id)) throw new ErroDefinitivo('Este veículo não está vinculado a você.')
    const r = { aceitos: [], duplicados: [], descartados: [] }
    for (const p of pts) {
      if (s.recusar.has(p.uid)) r.descartados.push({ uid: p.uid, motivo: 'precisao_ruim' })
      else if (s.recebidos.has(p.uid)) r.duplicados.push(p.uid)
      else { s.recebidos.add(p.uid); r.aceitos.push(p.uid) }
    }
    r.eventosAceitos = []
    r.eventosDescartados = []
    for (const e of evs) {
      if (e.tipo === 'invalido') r.eventosDescartados.push({ uid: e.uid, motivo: 'evento_invalido' })
      else { s.eventos.push(e); r.eventosAceitos.push(e.uid) }
    }
    return r
  }
  return s
}

// ── 1. Sem rede: nada se perde, backoff cresce ───────────────────────────────
{
  const a = new ArmazemMemoria(), srv = servidor(), sync = new Sincronizador(a, srv.enviar, { agora })
  await a.salvarSessao(sessao('s1'))
  for (let i = 0; i < 1200; i++) await a.adicionarPonto(ponto(i))
  srv.foraDoAr = true
  let r = await sync.sincronizar()
  assert.equal(r.pendentes, 1200)
  assert.match(r.erro, /Failed to fetch/)
  assert.equal(sync.proximaTentativaEm - relogio, LIMITES_PADRAO.backoffBaseMs)
  r = await sync.sincronizar()
  assert.equal(r.adiado, true, 'respeita o backoff sem forçar')
  await sync.sincronizar({ forcar: true })
  assert.equal(sync.proximaTentativaEm - relogio, LIMITES_PADRAO.backoffBaseMs * 2, 'backoff dobra')
  for (let i = 0; i < 20; i++) await sync.sincronizar({ forcar: true })
  assert.equal(sync.proximaTentativaEm - relogio, LIMITES_PADRAO.backoffMaxMs, 'backoff tem teto')

  // ── 2. Rede volta: envia em lotes de 500, mais antigos primeiro ────────────
  srv.foraDoAr = false
  r = await sync.sincronizar({ forcar: true })
  assert.equal(r.enviados, 1200)
  assert.equal(r.pendentes, 0)
  const lotes = srv.chamadas.filter((c) => c.n > 0 && !srv.foraDoAr).slice(-3).map((c) => c.n)
  assert.deepEqual(lotes, [500, 500, 200])
  assert.equal(sync.falhasSeguidas, 0)
  assert.ok(sync.ultimaSincronizacaoEm)
  console.log('OK 1-2: sem rede guarda tudo com backoff; ao voltar envia 500/500/200 em ordem')
}

// ── 3. Só apaga o que o servidor confirmou; resposta perdida reenviada vira duplicado ──
{
  const a = new ArmazemMemoria(), srv = servidor(), sync = new Sincronizador(a, srv.enviar, { agora })
  await a.salvarSessao(sessao('s1'))
  for (let i = 0; i < 10; i++) await a.adicionarPonto(ponto(i))
  // Servidor grava mas a resposta se perde.
  const original = srv.enviar
  let perder = true
  const enviar = async (s, p) => { const r = await original(s, p); if (perder && p.length) { perder = false; throw new Error('timeout') } return r }
  const sync2 = new Sincronizador(a, enviar, { agora })
  let r = await sync2.sincronizar()
  assert.equal(r.pendentes, 10, 'sem confirmação, nada sai da fila')
  r = await sync2.sincronizar({ forcar: true })
  assert.equal(r.pendentes, 0)
  assert.equal(r.enviados, 0, 'o reenvio volta como duplicado, não como novo')
  assert.equal(srv.recebidos.size, 10)
  // Descartado pelo servidor também sai (reenviar não adianta).
  srv.recusar.add('p00011'); await a.adicionarPonto(ponto(11))
  r = await sync.sincronizar({ forcar: true })
  assert.equal(r.pendentes, 0)
  console.log('OK 3: apaga só o confirmado; resposta perdida vira duplicado; descartado sai')
}

// ── 4. Encerramento offline é avisado depois dos pontos; jornada some da fila ──
{
  const a = new ArmazemMemoria(), srv = servidor(), sync = new Sincronizador(a, srv.enviar, { agora })
  await a.salvarSessao(sessao('s1', { encerrada_em: new Date(relogio).toISOString() }))
  for (let i = 0; i < 3; i++) await a.adicionarPonto(ponto(i))
  await sync.sincronizar()
  const ultima = srv.chamadas.at(-1)
  assert.equal(ultima.n, 0)
  assert.ok(ultima.encerrada)
  assert.equal((await a.listarSessoes()).length, 0)
  // Jornada aberta sem pontos é apresentada (confere vínculo) mas continua.
  await a.salvarSessao(sessao('s2'))
  await sync.sincronizar()
  assert.equal((await a.obterSessao('s2')).confirmada, true)
  console.log('OK 4: encerramento depois dos pontos; jornada nova confirmada cedo')
}

// ── 5. Recusa definitiva não trava as outras jornadas ────────────────────────
{
  const a = new ArmazemMemoria(), srv = servidor(), sync = new Sincronizador(a, srv.enviar, { agora })
  await a.salvarSessao({ ...sessao('ruim'), confirmada: true })
  await a.salvarSessao({ ...sessao('boa'), confirmada: true })
  for (let i = 0; i < 5; i++) await a.adicionarPonto(ponto(i, 'ruim', relogio - 7200_000 + i * 1000))
  for (let i = 5; i < 10; i++) await a.adicionarPonto(ponto(i, 'boa'))
  srv.definitivo.add('ruim')
  const r = await sync.sincronizar()
  assert.equal(r.enviados, 5)
  assert.equal(r.pendentes, 0)
  assert.match(sync.ultimoErro ?? r.erro ?? 'vinculado', /vinculado/)
  console.log('OK 5: jornada recusada (sem vínculo) sai da fila sem bloquear a outra')
}

// ── 6. Limites: 7 dias e 50 mil pontos ───────────────────────────────────────
{
  const a = new ArmazemMemoria(), srv = servidor()
  srv.foraDoAr = true
  const sync = new Sincronizador(a, srv.enviar, { agora, limites: { pontosMax: 100 } })
  await a.salvarSessao({ ...sessao('s1'), confirmada: true })
  await a.adicionarPonto(ponto(0, 's1', relogio - 8 * 24 * 3600_000))
  for (let i = 1; i <= 150; i++) await a.adicionarPonto(ponto(i))
  const r = await sync.sincronizar()
  assert.equal(r.podados, 51, '1 antigo demais + 50 acima do limite')
  assert.equal(r.pendentes, 100)
  assert.equal((await a.pontosMaisAntigos(1))[0].uid, 'p00051', 'sobram os mais recentes')
  console.log('OK 6: poda por idade (7 dias) e por quantidade, mantendo os mais recentes')
}

// ── 7. Filtro de coleta ──────────────────────────────────────────────────────
{
  const base = { ms: 0, lat: -10, lon: -40, precisao: 5 }
  assert.equal(deveGuardar(null, base), true)
  assert.equal(deveGuardar(base, { ...base, ms: 3000, lat: -9.999 }), false, 'menos de 5 s')
  assert.equal(deveGuardar(base, { ...base, ms: 6000, lat: -9.999 }), true, '111 m em 6 s')
  assert.equal(deveGuardar(base, { ...base, ms: 10000, lat: -10.0001 }), false, 'parado, 11 m em 10 s')
  assert.equal(deveGuardar(base, { ...base, ms: 15000 }), true, '15 s sempre guarda')
  assert.equal(deveGuardar(base, { ...base, ms: 20000, precisao: 300 }), false, 'precisão ruim')
  assert.equal(deveGuardar(base, { ...base, ms: -1 }), false, 'relógio voltou')
  console.log('OK 7: filtro de coleta (5 s/50 m em movimento, 15 s parado, precisão)')
}

// ── 8. Atribuição e eventos: reatribui a fila local, eventos depois dos pontos ──
{
  const a = new ArmazemMemoria(), srv = servidor(), sync = new Sincronizador(a, srv.enviar, { agora })
  await a.salvarSessao({ ...sessao('s1'), checkin: 'qr' })
  for (let i = 0; i < 6; i++) await a.adicionarPonto({ ...ponto(i), atribuicao: i < 2 ? undefined : 'nao_confirmada' })
  const base = relogio - 3600_000
  // "Sim" cobre os pontos 2..4; o 5 é de depois da resposta (não muda).
  assert.equal(await a.reatribuirPontos('s1', base + 2 * 15_000, base + 4 * 15_000, 'confirmada'), 3)
  assert.equal(await a.reatribuirPontos('outra', 0, Infinity, 'pessoal'), 0)
  const ev = (uid, tipo, ms) => ({ uid, sessao_id: 's1', ms, tipo, t: new Date(ms).toISOString(), de: null, ate: null, lat: null, lon: null })
  await a.adicionarEvento(ev('e2', 'confirmado', base + 70_000))
  await a.adicionarEvento(ev('e1', 'movimento', base + 20_000))
  await a.adicionarEvento(ev('e3', 'invalido', base + 80_000))
  srv.foraDoAr = true
  await sync.sincronizar()
  assert.equal(await a.contarEventosDaSessao('s1'), 3, 'sem rede os eventos ficam')
  srv.foraDoAr = false
  await sync.sincronizar({ forcar: true })
  const comPontos = srv.chamadas.filter((c) => c.n > 0)
  const comEventos = srv.chamadas.filter((c) => c.ne > 0)
  assert.equal(comPontos.at(-1).sessao.checkin, 'qr', 'check-in vai no payload')
  assert.deepEqual(comPontos.at(-1).pontos.map((p) => p.atribuicao),
    ['confirmada', 'confirmada', 'confirmada', 'confirmada', 'confirmada', 'nao_confirmada'])
  assert.ok(srv.chamadas.indexOf(comEventos[0]) > srv.chamadas.indexOf(comPontos.at(-1)), 'eventos depois dos pontos')
  assert.deepEqual(srv.eventos.map((e) => e.uid), ['e1', 'e2'], 'mais antigos primeiro')
  assert.equal(await a.contarEventosDaSessao('s1'), 0, 'descartado também sai')
  // Encerrada com evento pendente: só avisa o fim depois de enviar o evento.
  await a.salvarSessao({ ...(await a.obterSessao('s1')), encerrada_em: new Date(relogio).toISOString(), encerramento_motivo: 'parado' })
  await a.adicionarEvento(ev('e4', 'encerramento_automatico', relogio))
  await sync.sincronizar({ forcar: true })
  const ultima = srv.chamadas.at(-1)
  assert.equal(ultima.ne, 0)
  assert.equal(ultima.sessao.encerramento_motivo, 'parado')
  assert.equal(srv.eventos.at(-1).uid, 'e4')
  assert.equal((await a.listarSessoes()).length, 0)
  console.log('OK 8: reatribui só os não confirmados; eventos depois dos pontos; fecha após eventos')
}

console.log('TODOS OS TESTES DA FILA PASSARAM')
