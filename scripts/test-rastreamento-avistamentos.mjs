// Testes do avistamento de beacon sem jornada (fila offline e sugestão).
//   node scripts/test-rastreamento-avistamentos.mjs
import assert from 'node:assert/strict'
import { FilaAvistamentos, ControleAvistamento, LIMITES_AVISTAMENTO } from '../src/lib/rastreamento/avistamentos.ts'

const memoria = () => { const m = new Map(); return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => m.set(k, v) } }
const T = Date.parse('2026-12-10T12:00:00Z')
const av = (i, ms = T + i * 1000, v = 'v1') => ({ uid: `a${i}`, vehicle_id: v, t: new Date(ms).toISOString(), ms, lat: -9, lon: -40, kmh: 30, rssi: -70 })

// ── 1. Fila: ordem, remoção do confirmado, limites ──────────────────────────
{
  const g = memoria(), f = new FilaAvistamentos(g)
  f.adicionar(av(2), T); f.adicionar(av(1), T)
  assert.deepEqual(f.pendentes().map((a) => a.uid), ['a1', 'a2'], 'mais antigos primeiro')
  f.remover(['a1'])
  assert.deepEqual(f.pendentes().map((a) => a.uid), ['a2'])
  // Sobrevive a "reiniciar o app" (mesmo armazenamento).
  assert.equal(new FilaAvistamentos(g).tamanho, 1)
  for (let i = 10; i < 10 + LIMITES_AVISTAMENTO.maxFila + 20; i++) f.adicionar(av(i), T)
  assert.equal(f.tamanho, LIMITES_AVISTAMENTO.maxFila, 'teto da fila')
  assert.equal(f.pendentes(1)[0].uid, 'a30', 'descarta os mais antigos')
  f.adicionar(av(9999, T + LIMITES_AVISTAMENTO.idadeMaxMs), T + LIMITES_AVISTAMENTO.idadeMaxMs + 3600_000)
  assert.deepEqual(f.pendentes().map((a) => a.uid), ['a9999'], 'mais velhos que 7 dias saem')
  // Armazenamento corrompido não quebra.
  const g2 = memoria(); g2.setItem('rastreamento_avistamentos', '{quebrado')
  assert.deepEqual(new FilaAvistamentos(g2).pendentes(), [])
  console.log('OK 1: fila offline de avistamentos (ordem, remoção, teto, idade, corrompido)')
}

// ── 2. Registro: 1 por veículo por minuto ───────────────────────────────────
{
  const c = new ControleAvistamento()
  assert.equal(c.visto('v1', T).registrar, true)
  assert.equal(c.visto('v1', T + 10_000).registrar, false)
  assert.equal(c.visto('v2', T + 10_000).registrar, true, 'outro veículo registra')
  assert.equal(c.visto('v1', T + 61_000).registrar, true)
  console.log('OK 2: registra 1 avistamento por veículo por minuto')
}

// ── 3. Sugestão "Iniciar jornada neste veículo?" ────────────────────────────
{
  const c = new ControleAvistamento()
  assert.equal(c.sugestao(T), null)
  c.visto('v1', T)
  c.visto('v2', T + 5_000)
  assert.equal(c.sugestao(T + 6_000), 'v2', 'o visto mais recente')
  c.adiar('v2', T + 6_000)
  assert.equal(c.sugestao(T + 7_000), 'v1', '"Agora não" passa para o outro')
  assert.equal(c.sugestao(T + 4 * 60_000), null, 'beacon não visto há 3 min: some')
  c.visto('v2', T + 10 * 60_000)
  assert.equal(c.sugestao(T + 10 * 60_000), null, 'adiado por 30 min')
  c.visto('v2', T + 37 * 60_000)
  assert.equal(c.sugestao(T + 37 * 60_000), 'v2', 'volta depois de 30 min')
  c.limpar()
  assert.equal(c.sugestao(T + 37 * 60_000), null)
  console.log('OK 3: sugestão pelo beacon mais recente, "Agora não" por 30 min, some se sair de perto')
}

console.log('TODOS OS TESTES DE AVISTAMENTO PASSARAM')
