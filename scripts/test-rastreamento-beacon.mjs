// Testes da leitura de anúncios de beacon (iBeacon, Eddystone-UID, MAC).
//   node scripts/test-rastreamento-beacon.mjs
import assert from 'node:assert/strict'
import { lerIBeacon, lerEddystone, ehOBeacon, paraBytes, filtroScan, passaNoFiltro, EDDYSTONE_UUID } from '../src/lib/rastreamento/beacon.ts'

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

// iBeacon opcionalmente amarrado ao MAC.
assert.equal(ehOBeacon(scanIb, { tipo: 'ibeacon', uuid, major: 10001, minor: 200, mac: 'AA:BB:CC:DD:EE:01' }), true)
assert.equal(ehOBeacon(scanIb, { tipo: 'ibeacon', uuid, major: 10001, minor: 200, mac: 'AA:BB:CC:DD:EE:09' }), false)
console.log('OK 4: iBeacon com MAC opcional')

// Filtro nativo (tela apagada): pacote real de um nRF51822 de fábrica.
// Anúncio completo: 02 01 06 1A FF 4C 00 02 15 <uuid> <major> <minor> C3 — o Android
// entrega em manufacturerData[76] só o que vem depois do 4C 00.
const fabrica = 'fda50693a4e24fb1afcfc6eb07647825'
const pacote = (major, minor) => ({ manufacturerData: { 76: '0215' + fabrica + major.toString(16).padStart(4, '0') + minor.toString(16).padStart(4, '0') + 'c3' } })
const cadastro = { tipo: 'ibeacon', uuid: 'FDA50693-A4E2-4FB1-AFCF-C6EB07647825', major: 1, minor: 7 }
const f = filtroScan(cadastro)
assert.equal(f.tipo, 'fabricante')
assert.equal(f.empresa, 0x004c)
assert.deepEqual(f.dados.slice(0, 2), [0x02, 0x15])
assert.equal(f.dados.length, 22)
assert.deepEqual(f.dados.slice(18), [0x00, 0x01, 0x00, 0x07], 'major/minor big-endian')
assert.ok(f.mascara.every((m) => m === 0xff), 'UUID+major+minor exigidos')
assert.equal(passaNoFiltro(pacote(1, 7), f), true)
assert.equal(passaNoFiltro(pacote(1, 8), f), false, 'beacon do veículo vizinho (mesmo UUID de fábrica) não passa')
assert.equal(passaNoFiltro(pacote(2, 7), f), false)
assert.equal(passaNoFiltro({ manufacturerData: { 89: pacote(1, 7).manufacturerData[76] } }, f), false, 'outro fabricante')
// Sem major/minor: máscara libera os 4 últimos bytes.
const soUuid = filtroScan({ tipo: 'ibeacon', uuid: cadastro.uuid })
assert.deepEqual(soUuid.mascara.slice(18), [0, 0, 0, 0])
assert.equal(passaNoFiltro(pacote(9, 9), soUuid), true)
assert.equal(filtroScan({ tipo: 'ibeacon', uuid: 'abc' }), null, 'UUID inválido não gera filtro')
// Eddystone e MAC.
const fe = filtroScan({ tipo: 'eddystone', namespace_id: ns, instance_id: inst })
assert.equal(fe.servico, EDDYSTONE_UUID)
assert.equal(fe.mascara[1], 0, 'potência livre')
assert.equal(passaNoFiltro(scanEd, fe), true)
assert.equal(passaNoFiltro({ serviceData: { [EDDYSTONE_UUID]: '00e7' + ns + '0123456789ac' } }, fe), false)
assert.deepEqual(filtroScan({ tipo: 'mac', mac: 'aabbccddee01' }), { tipo: 'endereco', mac: 'AA:BB:CC:DD:EE:01' })
console.log('OK 5: filtro nativo do Android (iBeacon 0x004C 02 15 + UUID/major/minor com máscara; Eddystone; MAC)')

console.log('TODOS OS TESTES DO BEACON PASSARAM')
