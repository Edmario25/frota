// Ponta a ponta por TCP de verdade, com o banco simulado.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import net from 'node:net'
import { once } from 'node:events'
import { servidorGt06, servidorTeltonika, novasMetricas } from '../src/servidor.ts'
import { FilaReenvio } from '../src/banco.ts'
import { crc16Ibm } from '../src/crc.ts'
import { montarQuadro } from '../src/gt06.ts'

const log = { info() {}, erro() {} }
const hex = (s) => Buffer.from(s.replace(/\s+/g, ''), 'hex')
const espera = (ms) => new Promise((r) => setTimeout(r, ms))

function bancoFalso() {
  const b = { chamadas: [], fora: false }
  b.gravar = async (imei, protocolo, pontos) => {
    if (b.fora) throw new Error('banco fora do ar')
    b.chamadas.push({ imei, protocolo, n: pontos.length, pontos })
    return { ok: true, vinculado: true, novos: pontos.length }
  }
  return b
}

async function subir(srv) {
  srv.listen(0)
  await once(srv, 'listening')
  return srv.address().port
}

function avl(n) {
  const regs = []
  for (let i = 0; i < n; i++) {
    const b = Buffer.alloc(24 + 6)
    b.writeBigUInt64BE(BigInt(Date.UTC(2026, 11, 9) + i * 1000), 0)
    b.writeInt32BE(-405000000, 9); b.writeInt32BE(-94000000, 13); b[21] = 8; b.writeUInt16BE(40, 22)
    // IO vazio: evento 0, total 0, N1..N8 = 0
    regs.push(b)
  }
  const dados = Buffer.concat([Buffer.from([8, n]), ...regs, Buffer.from([n])])
  const cab = Buffer.alloc(8); cab.writeUInt32BE(dados.length, 4)
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc16Ibm(dados))
  return Buffer.concat([cab, dados, crc])
}

test('Teltonika: ACK só depois do banco; banco fora = sem ACK e conexão fechada', async (t) => {
  const banco = bancoFalso(), m = novasMetricas()
  const srv = servidorTeltonika(banco.gravar, log, m)
  const porta = await subir(srv)
  t.after(() => srv.close())

  const c = net.connect(porta)
  c.on('error', () => {})
  t.after(() => c.destroy())
  const recebido = []
  c.on('data', (d) => recebido.push(...d))
  c.write(hex('000F 333536333037303432343431303133'))
  await espera(50)
  assert.deepEqual(recebido, [1], 'IMEI aceito')
  c.write(avl(25))
  await espera(100)
  assert.deepEqual(recebido.slice(1), [0, 0, 0, 25], 'ACK com 25 registros')
  assert.equal(banco.chamadas.at(-1).n, 25)

  banco.fora = true
  c.write(avl(3))
  await once(c, 'close')
  assert.equal(recebido.length, 5, 'nenhum ACK novo: o rastreador vai reenviar')
  srv.close()
})

test('GT06: login, posições agrupadas e fila de reenvio quando o banco cai', async (t) => {
  const banco = bancoFalso(), m = novasMetricas(), fila = new FilaReenvio(banco.gravar)
  const srv = servidorGt06(banco.gravar, fila, log, m)
  const porta = await subir(srv)
  t.after(() => srv.close())

  const c = net.connect(porta)
  c.on('error', () => {})
  t.after(() => c.destroy())
  const recebido = []
  c.on('data', (d) => recebido.push(...d))
  c.write(hex('78 78 0D 01 0353419031234567 0001') )  // sem CRC: deve ser ignorado
  c.write(montarQuadro(0x01, hex('0353419031234567'), 1))
  await espera(50)
  assert.equal(Buffer.from(recebido).toString('hex').slice(0, 8), '78780501', 'login respondido')

  const gps = (i) => {
    const b = Buffer.alloc(18 + 8)
    const d = new Date(Date.UTC(2026, 11, 9, 10, 0, i))
    b.set([26, 12, 9, 10, 0, i], 0); b[6] = 0xc8
    b.writeUInt32BE(Math.round(9.4 * 1_800_000), 7); b.writeUInt32BE(Math.round(40.5 * 1_800_000), 11)
    b[15] = 50; b.writeUInt16BE(0x1000 | 0x0800 | 90, 16)
    return montarQuadro(0x12, b, 10 + i)
  }
  for (let i = 0; i < 5; i++) c.write(gps(i))
  await espera(1300)
  const lote = banco.chamadas.find((x) => x.n === 5)
  assert.ok(lote, 'cinco posições num lote só')
  assert.equal(lote.imei, '353419031234567')
  assert.ok(lote.pontos[0].lat < 0 && lote.pontos[0].lon < 0, 'sul e oeste')

  banco.fora = true
  for (let i = 5; i < 8; i++) c.write(gps(i))
  await espera(1300)
  assert.equal(fila.pendentes, 3, 'banco fora: posições retidas no gateway')
  banco.fora = false
  assert.equal(await fila.drenar(), 3)
  assert.equal(fila.pendentes, 0)
  c.destroy()
  srv.close()
})
