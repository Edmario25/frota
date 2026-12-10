import { test } from 'node:test'
import assert from 'node:assert/strict'
import { crc16Ibm } from '../src/crc.ts'
import { decodificarAvl, DecodificadorTeltonika, respostaAvl, CODEC_8, CODEC_8E } from '../src/teltonika.ts'

const hex = (s) => Buffer.from(s.replace(/\s+/g, ''), 'hex')

// Exemplos oficiais da documentação da Teltonika (Codec 8 e Codec 8 Extended).
const EX_CODEC8 = '000000000000003608010000016B40D8EA30010000000000000000000000000000000105021503010101425E0F01F10000601A014E0000000000000000010000C7CF'
const EX_CODEC8E = '000000000000004A8E010000016B412CEE000100000000000000000000000000000000010005000100010100010011001D00010010015E2C880002000B000000003544C87A000E000000001DD7E06A00000100002994'

test('CRC-16/IBM: valor de verificação padrão', () => {
  assert.equal(crc16Ibm(Buffer.from('123456789')), 0xbb3d)
})

test('exemplo oficial Codec 8', () => {
  const p = decodificarAvl(hex(EX_CODEC8))
  assert.equal(p.codec, CODEC_8)
  assert.equal(p.registros.length, 1)
  const r = p.registros[0]
  assert.equal(r.t, '2019-06-10T10:04:46.000Z')
  assert.equal(r.atributos.io21, 3)
  assert.equal(r.atributos.io66, 0x5e0f)
  assert.equal(r.atributos.io241, 0x601a)
  assert.equal(r.valida, false, 'sem satélites/coordenada zero')
})

test('exemplo oficial Codec 8 Extended (IO com id de 2 bytes e IO variável)', () => {
  const p = decodificarAvl(hex(EX_CODEC8E))
  assert.equal(p.codec, CODEC_8E)
  const r = p.registros[0]
  assert.equal(r.t, '2019-06-10T11:36:32.000Z')
  assert.equal(r.odometro_m, 0x015e2c88)
  assert.equal(r.atributos.io17, 0x1d)
})

// Monta um pacote Codec 8 com posições reais.
function codec8(registros) {
  const corpo = [Buffer.from([CODEC_8, registros.length])]
  for (const r of registros) {
    const b = Buffer.alloc(8 + 1 + 15)
    b.writeBigUInt64BE(BigInt(r.ms), 0)
    b[8] = 0
    b.writeInt32BE(Math.round(r.lon * 1e7), 9)
    b.writeInt32BE(Math.round(r.lat * 1e7), 13)
    b.writeInt16BE(r.alt ?? 520, 17)
    b.writeUInt16BE(r.ang ?? 90, 19)
    b[21] = r.sat ?? 11
    b.writeUInt16BE(r.kmh, 22)
    // IO: evento 0, total 3; N1=1 (239 ignição); N2=1 (182 hdop×10); N4=1 (16 odômetro)
    const io = Buffer.from([0x00, 0x03, 0x01, 239, r.ign ? 1 : 0, 0x01, 182, 0x00, 0x09, 0x01, 16, 0, 0, 0, 0, 0x00])
    io.writeUInt32BE(r.odo ?? 1000, 11)
    corpo.push(b, io)
  }
  corpo.push(Buffer.from([registros.length]))
  const dados = Buffer.concat(corpo)
  const cab = Buffer.alloc(8); cab.writeUInt32BE(dados.length, 4)
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc16Ibm(dados))
  return Buffer.concat([cab, dados, crc])
}

test('Codec 8 montado: coordenadas negativas, ignição, HDOP, odômetro', () => {
  const ms = Date.UTC(2026, 11, 9, 14, 0, 0)
  const p = decodificarAvl(codec8([
    { ms, lat: -9.4123456, lon: -40.5012345, kmh: 47, ign: true, odo: 152000 },
    { ms: ms + 30000, lat: -9.41, lon: -40.5, kmh: 0, ign: false, sat: 0 },
  ]))
  const [a, b] = p.registros
  assert.equal(a.lat, -9.4123456)
  assert.equal(a.lon, -40.5012345)
  assert.equal(a.kmh, 47)
  assert.equal(a.ignicao, true)
  assert.equal(a.hdop, 0.9)
  assert.equal(a.odometro_m, 152000)
  assert.equal(a.valida, true)
  assert.equal(b.ignicao, false)
  assert.equal(b.valida, false, 'satélites 0 = sem fix')
})

test('CRC errado é recusado', () => {
  const p = codec8([{ ms: Date.now(), lat: -1, lon: -1, kmh: 1 }])
  p[p.length - 1] ^= 1
  assert.throws(() => decodificarAvl(p), /CRC/)
})

test('conexão: IMEI → AVL picado em pedaços; resposta com a quantidade', () => {
  const dec = new DecodificadorTeltonika()
  const imei = hex('000F 333536333037303432343431303133')   // "356307042441013"
  const ms = Date.UTC(2026, 11, 9)
  // Buffer offline: 40 registros de uma vez, como o FMC descarrega ao voltar o sinal.
  const regs = Array.from({ length: 40 }, (_, i) => ({ ms: ms + i * 10000, lat: -9 - i * 1e-4, lon: -40, kmh: 30, ign: true }))
  const tudo = Buffer.concat([imei, codec8(regs)])
  const ev = []
  for (let i = 0; i < tudo.length; i += 13) ev.push(...dec.receber(tudo.subarray(i, i + 13)))
  assert.equal(ev[0].tipo, 'imei')
  assert.equal(ev[0].imei, '356307042441013')
  assert.equal(ev[1].tipo, 'avl')
  assert.equal(ev[1].pacote.registros.length, 40)
  assert.equal(respostaAvl(40).toString('hex'), '00000028')
})
