// Testes do cadastro do beacon do veículo (formato e duplicidade).
//   node scripts/test-rastreamento-beacon-cadastro.mjs
import assert from 'node:assert/strict'
import { montarBeacon, beaconDuplicado, normalizarUuid, normalizarMac, BEACON_VAZIO } from '../src/lib/rastreamento/beaconCadastro.ts'

const UUID = 'fda50693-a4e2-4fb1-afcf-c6eb07647825'
const ib = (veic, extra = {}) => montarBeacon(veic, { ...BEACON_VAZIO, uuid: UUID, major: '10', minor: '1', ...extra })

// ── formato ──
assert.equal(normalizarUuid('FDA50693A4E24FB1AFCFC6EB07647825'), UUID)
assert.equal(normalizarUuid('fda50693-a4e2'), null)
assert.equal(normalizarMac('aa-bb-cc-dd-ee-ff'), 'AA:BB:CC:DD:EE:FF')
assert.equal(normalizarMac('aa:bb:cc'), null)

let r = ib('v1')
assert.equal(r.erro, undefined)
assert.deepEqual([r.linha.uuid, r.linha.major, r.linha.minor, r.linha.mac], [UUID, 10, 1, null])
assert.match(ib('v1', { uuid: 'xyz' }).erro, /UUID inválido/)
assert.match(ib('v1', { major: '' }).erro, /Informe o major/)
assert.match(ib('v1', { minor: '70000' }).erro, /0 a 65535/)
assert.match(ib('v1', { major: '1.5' }).erro, /0 a 65535/)
assert.match(ib('v1', { mac: '12' }).erro, /MAC inválido/)
assert.equal(ib('v1', { mac: 'aabbccddeeff' }).linha.mac, 'AA:BB:CC:DD:EE:FF')

const ed = montarBeacon('v1', { ...BEACON_VAZIO, tipo: 'eddystone', namespace_id: 'EDD1EBEAC04E5DEFA017', instance_id: '0BDB87539B67' })
assert.equal(ed.linha.namespace_id, 'edd1ebeac04e5defa017')
assert.match(montarBeacon('v1', { ...BEACON_VAZIO, tipo: 'eddystone', namespace_id: 'abc', instance_id: '0bdb87539b67' }).erro, /Namespace/)
assert.match(montarBeacon('v1', { ...BEACON_VAZIO, tipo: 'mac' }).erro, /Informe o MAC/)
console.log('OK formato: UUID, major/minor, Eddystone e MAC validados e normalizados')

// ── duplicidade ──
const existentes = [
  ib('v2').linha,
  ed.linha && { ...ed.linha, vehicle_id: 'v3' },
  montarBeacon('v4', { ...BEACON_VAZIO, tipo: 'mac', mac: '11:22:33:44:55:66' }).linha,
]
assert.equal(beaconDuplicado(ib('v1').linha, existentes)?.vehicle_id, 'v2', 'mesmo UUID+major+minor em outro veículo')
assert.equal(beaconDuplicado(ib('v1', { uuid: UUID.toUpperCase() }).linha, existentes)?.vehicle_id, 'v2', 'maiúsculas não escapam')
assert.equal(beaconDuplicado(ib('v1', { minor: '2' }).linha, existentes), null, 'minor diferente é outro beacon')
assert.equal(beaconDuplicado(ib('v2').linha, existentes), null, 'o próprio veículo não conta (edição)')
assert.equal(beaconDuplicado({ ...ed.linha, vehicle_id: 'v1' }, existentes)?.vehicle_id, 'v3')
assert.equal(beaconDuplicado(ib('v1', { minor: '9', mac: '112233445566' }).linha, existentes)?.vehicle_id, 'v4', 'MAC repetido em outro formato')
console.log('OK duplicidade: iBeacon, Eddystone e MAC em outro veículo são recusados; o próprio veículo não')

console.log('TODOS OS TESTES DO CADASTRO DE BEACON PASSARAM')
