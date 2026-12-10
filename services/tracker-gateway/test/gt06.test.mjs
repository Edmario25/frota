import { test } from 'node:test'
import assert from 'node:assert/strict'
import { crc16X25 } from '../src/crc.ts'
import { DecodificadorGt06, GT06, montarQuadro, respostaPara } from '../src/gt06.ts'

const hex = (s) => Buffer.from(s.replace(/\s+/g, ''), 'hex')

// Bloco de GPS: data UTC, satélites, lat/lon em graus×1.800.000, velocidade, flags.
function gps({ data, sat = 9, lat, lon, kmh = 0, rumo = 0, valida = true }) {
  const b = Buffer.alloc(18)
  b[0] = data.getUTCFullYear() % 100; b[1] = data.getUTCMonth() + 1; b[2] = data.getUTCDate()
  b[3] = data.getUTCHours(); b[4] = data.getUTCMinutes(); b[5] = data.getUTCSeconds()
  b[6] = 0xc0 | sat
  b.writeUInt32BE(Math.round(Math.abs(lat) * 1_800_000), 7)
  b.writeUInt32BE(Math.round(Math.abs(lon) * 1_800_000), 11)
  b[15] = kmh
  let flags = rumo & 0x3ff
  if (valida) flags |= 0x1000
  if (lat >= 0) flags |= 0x0400
  if (lon < 0) flags |= 0x0800
  b.writeUInt16BE(flags, 16)
  return b
}
const lbs = hex('02D4 0B 1A2B 00ABCD')     // MCC 724 (Brasil), MNC 11, LAC, Cell

test('CRC-ITU confere com o exemplo oficial do login (Concox)', () => {
  // 78 78 0D 01 01 23 45 67 89 01 23 45 00 01 8C DD 0D 0A
  assert.equal(crc16X25(hex('0D 01 0123456789012345 0001')), 0x8cdd)
})

test('login: lê o IMEI em BCD e responde com o mesmo serial', () => {
  const dec = new DecodificadorGt06()
  const [m] = dec.receber(hex('78 78 0D 01 0123456789012345 0001 8CDD 0D0A'))
  assert.equal(m.protocolo, GT06.LOGIN)
  assert.equal(m.imei, '123456789012345')
  // Resposta oficial do exemplo: 78 78 05 01 00 01 D9 DC 0D 0A
  assert.equal(respostaPara(m).toString('hex'), '787805010001d9dc0d0a')
})

test('0x12: posição no hemisfério sul/oeste (Brasil)', () => {
  const data = new Date(Date.UTC(2026, 11, 9, 13, 45, 30))
  const q = montarQuadro(0x12, Buffer.concat([gps({ data, lat: -9.4123456, lon: -40.5012345, kmh: 62, rumo: 275 }), lbs]), 7)
  const [m] = new DecodificadorGt06().receber(q)
  assert.equal(m.posicao.t, '2026-12-09T13:45:30.000Z')
  assert.ok(Math.abs(m.posicao.lat - -9.4123456) < 1e-6)
  assert.ok(Math.abs(m.posicao.lon - -40.5012345) < 1e-6)
  assert.equal(m.posicao.kmh, 62)
  assert.equal(m.posicao.rumo, 275)
  assert.equal(m.posicao.sat, 9)
  assert.equal(m.posicao.valida, true)
  assert.equal(respostaPara(m), null, 'posição 0x12 não exige resposta')
})

test('0x22 (J16/GT06N): ignição, flag de reenvio offline e odômetro', () => {
  const data = new Date(Date.UTC(2026, 11, 9, 8, 0, 0))
  const extra = Buffer.from([0x01, 0x00, 0x01, 0x00, 0x01, 0xe2, 0x40])  // ACC on, modo, reenvio=1, odômetro 123456 m
  const q = montarQuadro(0x22, Buffer.concat([gps({ data, lat: -10, lon: -40, kmh: 0 }), lbs, extra]), 300)
  const [m] = new DecodificadorGt06().receber(q)
  assert.equal(m.posicao.ignicao, true)
  assert.equal(m.posicao.atributos.reenvio, true)
  assert.equal(m.posicao.odometro_m, 123456)
})

test('sem fix: valida=false', () => {
  const q = montarQuadro(0x12, Buffer.concat([gps({ data: new Date(), lat: -10, lon: -40, valida: false }), lbs]), 1)
  assert.equal(new DecodificadorGt06().receber(q)[0].posicao.valida, false)
})

test('heartbeat: lê ACC e responde', () => {
  const q = montarQuadro(0x13, hex('46 06 04 0002'), 9)   // 0x46: bit1 = ACC ligado
  const [m] = new DecodificadorGt06().receber(q)
  assert.equal(m.ignicao, true)
  const r = respostaPara(m)
  assert.equal(r[3], 0x13)
  assert.equal(r.readUInt16BE(4), 9)
})

test('pedido de hora responde com a hora UTC', () => {
  const [m] = new DecodificadorGt06().receber(montarQuadro(0x8a, Buffer.alloc(0), 5))
  const r = respostaPara(m, new Date(Date.UTC(2026, 11, 9, 23, 59, 58)))
  assert.deepEqual([...r.subarray(4, 10)], [26, 12, 9, 23, 59, 58])
  // CRC da resposta válido
  assert.equal(crc16X25(r, 2, r.length - 4), r.readUInt16BE(r.length - 4))
})

test('quadros picados pelo TCP, colados, com lixo e CRC errado', () => {
  const data = new Date(Date.UTC(2026, 0, 1))
  const a = montarQuadro(0x12, Buffer.concat([gps({ data, lat: -1, lon: -1 }), lbs]), 1)
  const ruim = Buffer.from(montarQuadro(0x12, Buffer.concat([gps({ data, lat: -2, lon: -2 }), lbs]), 2)); ruim[10] ^= 0xff
  const b = montarQuadro(0x12, Buffer.concat([gps({ data, lat: -3, lon: -3 }), lbs]), 3)
  const tudo = Buffer.concat([hex('00 11 22'), a, ruim, b])
  const dec = new DecodificadorGt06()
  const msgs = []
  for (let i = 0; i < tudo.length; i += 7) msgs.push(...dec.receber(tudo.subarray(i, i + 7)))
  assert.deepEqual(msgs.map((m) => m.serial), [1, 3])
  assert.equal(dec.quadrosInvalidos, 1)
})
