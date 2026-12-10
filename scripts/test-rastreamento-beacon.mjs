// Testes da leitura de anúncios de beacon (iBeacon, Eddystone-UID, MAC).
//   node scripts/test-rastreamento-beacon.mjs
import assert from 'node:assert/strict'
import { lerIBeacon, lerEddystone, ehOBeacon, paraBytes, EDDYSTONE_UUID } from '../src/lib/rastreamento/beacon.ts'

// iBeacon como o plugin Android entrega: chave decimal do fabricante, hex contínuo.
const uuid = 'fda50693-a4e2-4fb1-afcf-c6eb07647825'
const ib = '0215' + uuid.replace(/-/g, '') + '2711' + '00c8' + 'c5'   // major 10001, minor 200
const scanIb = { device: { deviceId: 'AA:BB:CC:DD:EE:01' }, rssi: -70, manufacturerData: { 76: ib } }
assert.deepEqual(lerIBeacon(scanIb), { uuid, major: 10001, minor: 200 })
assert.equal(ehOBeacon(scanIb, { tipo: 'ibeacon', uuid: uuid.toUpperCase(), major: 10001, minor: 200 }), true)
assert.equal(ehOBeacon(scanIb, { tipo: 'ibeacon', uuid, major: null, minor: null }), true, 'major/minor opcionais')
assert.equal(ehOBeacon(scanIb, { tipo: 'ibeacon', uuid, major: 10001, minor: 201 }), false, 'outro minor = outro veículo')
assert.equal(ehOBeacon(scanIb, { tipo: 'ibeacon', uuid: uuid.replace('f', 'e'), major: 10001, minor: 200 }), false)
// Outro fabricante com bytes parecidos não conta; DataView também é aceito.
assert.equal(lerIBeacon({ manufacturerData: { 89: ib } }), null)
const bytes = paraBytes(ib)
assert.deepEqual(lerIBeacon({ manufacturerData: { '0x004C': new DataView(bytes.buffer) } }), { uuid, major: 10001, minor: 200 })
assert.equal(lerIBeacon({ manufacturerData: { 76: '0215abcd' } }), null, 'anúncio curto')
console.log('OK 1: iBeacon (hex do plugin, DataView, UUID/major/minor, fabricante errado)')

// Eddystone-UID: serviço FEAA, quadro 00, tx, namespace(10), instance(6).
const ns = 'edd1ebeac04e5defa017', inst = '0123456789ab'
const scanEd = { device: { deviceId: 'AA:BB:CC:DD:EE:02' }, serviceData: { [EDDYSTONE_UUID]: '00e7' + ns + inst + '0000' } }
assert.deepEqual(lerEddystone(scanEd), { namespace: ns, instance: inst })
assert.equal(ehOBeacon(scanEd, { tipo: 'eddystone', namespace_id: ns.toUpperCase(), instance_id: inst }), true)
assert.equal(ehOBeacon(scanEd, { tipo: 'eddystone', namespace_id: ns, instance_id: '0123456789ac' }), false)
assert.equal(lerEddystone({ serviceData: { [EDDYSTONE_UUID]: '10e70368747470' } }), null, 'quadro URL não é UID')
assert.equal(ehOBeacon(scanEd, { tipo: 'ibeacon', uuid }), false)
console.log('OK 2: Eddystone-UID (namespace/instance, quadro URL ignorado)')

// MAC (qualquer beacon, só pelo endereço).
assert.equal(ehOBeacon(scanIb, { tipo: 'mac', mac: 'aa:bb:cc:dd:ee:01' }), true)
assert.equal(ehOBeacon(scanIb, { tipo: 'mac', mac: 'AABBCCDDEE01' }), true)
assert.equal(ehOBeacon(scanIb, { tipo: 'mac', mac: 'AA:BB:CC:DD:EE:02' }), false)
assert.equal(ehOBeacon({ rssi: -60 }, { tipo: 'mac', mac: '' }), false, 'cadastro vazio nunca casa')
console.log('OK 3: MAC (com ou sem separador)')

console.log('TODOS OS TESTES DO BEACON PASSARAM')
