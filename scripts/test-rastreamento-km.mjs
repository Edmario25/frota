// Testes do KM do painel (validação e fotos guardadas sem sinal).
//   node scripts/test-rastreamento-km.mjs
import assert from 'node:assert/strict'
import { validarKm, FotosKm, LIMITES_KM } from '../src/lib/rastreamento/kmPainel.ts'

const armazenamento = () => {
  const m = new Map()
  return {
    getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k),
    key: (i) => [...m.keys()][i] ?? null, get length() { return m.size }, _m: m,
  }
}

// ── 1. Validação do KM digitado ─────────────────────────────────────────────
{
  assert.deepEqual(validarKm('', 1000), { km: null })
  assert.equal(validarKm('123456', null).km, 123456)
  assert.equal(validarKm('123.456', null).km, 123456, 'ponto de milhar')
  assert.equal(validarKm('1.234.567', null).km, 1234567)
  assert.equal(validarKm('123456,7', null).km, 123456.7, 'vírgula decimal')
  assert.equal(validarKm(' 50 000 ', null).km, 50000)
  assert.ok(validarKm('12a', null).erro)
  assert.ok(validarKm('0', null).erro)
  assert.ok(validarKm('123456,78', null).erro, 'uma casa decimal no máximo')
  const menor = validarKm('49000', 50000)
  assert.equal(menor.km, 49000)
  assert.match(menor.aviso, /Menor que o último KM registrado do veículo \(50\.000\)/)
  assert.match(validarKm('60000', 50000).aviso, /Bem acima/)
  assert.equal(validarKm('50120', 50000).aviso, undefined)
  assert.equal(validarKm('49999,5', 50000).aviso, undefined, 'tolera 1 km para baixo')
  console.log('OK 1: KM do painel (milhar, decimal, inválido, aviso de menor/salto)')
}

// ── 2. Fotos guardadas sem sinal ────────────────────────────────────────────
{
  const g = armazenamento(), f = new FotosKm(g), T = 1_700_000_000_000
  f.guardar('s1', 'inicio', 'data:image/jpeg;base64,AAA', T)
  f.guardar('s1', 'fim', 'data:image/jpeg;base64,BBB', T)
  assert.deepEqual(f.pendentes('s1').map((p) => p.momento), ['inicio', 'fim'])
  assert.deepEqual(f.caminhos('s1'), {})
  f.enviada('s1', 'inicio', 'u/s1-inicio.jpg', T)
  assert.deepEqual(f.pendentes('s1').map((p) => p.momento), ['fim'])
  assert.deepEqual(f.caminhos('s1'), { km_inicio_foto: 'u/s1-inicio.jpg' })
  assert.deepEqual(new FotosKm(g).caminhos('s1'), { km_inicio_foto: 'u/s1-inicio.jpg' }, 'sobrevive a reabrir o app')
  f.desistir('s1', 'fim')
  assert.deepEqual(f.pendentes('s1'), [])
  // Lixo e coisas velhas saem; o resto do armazenamento não é tocado.
  g.setItem('rastreamento_foto_km:s2:inicio', '{quebrado')
  g.setItem('outra_chave', 'x')
  f.guardar('s3', 'fim', 'data:x', T + LIMITES_KM.fotoIdadeMaxMs)
  f.podar(T + LIMITES_KM.fotoIdadeMaxMs + 1000)
  assert.deepEqual([...g._m.keys()].sort(), ['outra_chave', 'rastreamento_foto_km:s3:fim'])
  // Armazenamento cheio não quebra.
  const cheio = { ...armazenamento(), setItem: () => { throw new Error('QuotaExceeded') } }
  new FotosKm(cheio).guardar('s4', 'inicio', 'data:x')
  console.log('OK 2: fotos do painel guardadas sem sinal (envio, caminho, poda, cheio)')
}

console.log('TODOS OS TESTES DE KM PASSARAM')
