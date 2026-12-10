// Testes da plataforma própria de rastreamento (Fase 1) em PostgreSQL isolado.
//
//   PGLITE_PATH=<...>/node_modules/@electric-sql/pglite/dist/index.js \
//     node scripts/test-rastreamento-sql.mjs
//
// Carrega as migrations reais de zonas de velocidade e a de posições sobre um
// esquema mínimo simulado (veículos, funcionários, radar, helpers de acesso).
// Cobre: lote do app (dedupe, permissão, validação, ordem, atrasados), km,
// zonas de velocidade com pontos que chegam horas depois, gateway e legado.
import assert from 'node:assert/strict'
import { prepararBanco, id } from './lib-rastreamento-sql.mjs'

const { db, q, one, OBRA, MOTORISTA, OUTRO, U_MOT, U_OUTRO, VEIC, VEIC2, VEIC3 } =
  await prepararBanco({ atribuicao: process.env.COM_ATRIBUICAO === '1' })

// Zona: corredor norte-sul em lon -40.0, de lat -10.000 a -9.980, 40 km/h, autuação.
const ZONA = id(40)
await db.exec(`
INSERT INTO sms_zonas_velocidade(id, obra_id, nome, tipo, limite_velocidade_kmh, tolerancia_kmh, buffer_metros,
  amostras_minimas, duracao_minima_seg, modo_operacao)
VALUES ('${ZONA}', '${OBRA}', 'Acesso aerogeradores', 'corredor', 40, 5, 30, 2, 3, 'autuacao');
INSERT INTO sms_zona_vertices(zona_id, ordem, latitude, longitude) VALUES
  ('${ZONA}', 0, -10.000, -40.0), ('${ZONA}', 1, -9.980, -40.0);
`)

const comoUsuario = async (uid, fn) => {
  await db.exec(`SELECT set_config('test.uid', '${uid}', false); SELECT set_config('test.admin', 'off', false); SET ROLE authenticated;`)
  try { return await fn() } finally { await db.exec('RESET ROLE;') }
}
const enviar = (sessao, pontos) =>
  one('SELECT frota_app_enviar_posicoes($1::jsonb, $2::jsonb) r', [JSON.stringify(sessao), JSON.stringify(pontos)]).then((x) => x.r)

const agora = Date.now()
const iso = (ms) => new Date(ms).toISOString()
const SESSAO = id(50)
const inicio = agora - 5 * 3600_000                           // jornada começou há 5 h, sem sinal
const sessao = { id: SESSAO, vehicle_id: VEIC, iniciada_em: iso(inicio - 60_000), dispositivo: { so: 'android' } }

// Trecho dentro da zona: 11 pontos a cada 5 s, 0,001° de latitude (~111 m) = ~80 km/h.
const pontos = Array.from({ length: 11 }, (_, i) => ({
  uid: id(1000 + i), t: iso(inicio + i * 5000), lat: -10.0 + i * 0.001, lon: -40.0, kmh: 80, precisao: 8, rumo: 0,
}))
// Saída da zona: salto lateral de ~1,1 km em 5 s — fecha o evento e não pode virar km.
pontos.push({ uid: id(1011), t: iso(inicio + 55_000), lat: -9.990, lon: -40.01, kmh: 30, precisao: 8 })

// ── 1. Motorista vinculado envia o lote atrasado (5 h depois) ───────────────
let r = await comoUsuario(U_MOT, () => enviar(sessao, [...pontos].reverse()))   // ordem embaralhada no lote
assert.equal(r.ok, true)
assert.equal(r.aceitos.length, 12)
assert.equal(r.duplicados.length, 0)
assert.equal(r.processamento.processados, 12)
assert.equal(r.processamento.km_somados, 1, 'dez trechos de ~111 m somam 1 km inteiro')

let s = await one(`SELECT * FROM frota_rastreamento_sessoes WHERE id = $1`, [SESSAO])
assert.equal(s.pontos_recebidos, 12)
assert.equal(s.pontos_atrasados, 12)
assert.equal((await one(`SELECT count(*)::int n FROM frota_posicoes WHERE atrasado`)).n, 12)
assert.equal((await one(`SELECT quilometragem_atual k FROM vehicles WHERE id = $1`, [VEIC])).k, 1001)
const est = await one(`SELECT metros_pendentes::float m FROM frota_rastreamento_estado WHERE vehicle_id = $1`, [VEIC])
assert.ok(est.m > 100 && est.m < 130, `sobra de ~112 m fica pendente (veio ${est.m})`)

// Zona: passagem com o horário do GPS (5 h atrás) e infração gerada.
const pas = await one(`SELECT * FROM sms_checkpoint_passagens WHERE zona_id = $1`, [ZONA])
assert.ok(pas, 'passagem gravada a partir das posições do app')
assert.equal(Number(pas.velocidade_kmh), 80)
assert.equal(pas.motorista_id, MOTORISTA)
assert.ok(Math.abs(new Date(pas.detectado_em).getTime() - inicio) < 60_000, 'detectado_em é a hora do GPS, não a da chegada')
const inf = await one(`SELECT gravidade FROM sms_infracoes_velocidade WHERE passagem_id = $1`, [pas.id])
assert.equal(inf.gravidade, 'gravissima')   // 80 em limite 40 = 100% de excesso

console.log('OK 1: lote atrasado e embaralhado, km, zona e infração com hora do GPS')

// ── 2. Reenvio do mesmo lote (resposta perdida) não duplica ─────────────────
r = await comoUsuario(U_MOT, () => enviar(sessao, pontos))
assert.equal(r.aceitos.length, 0)
assert.equal(r.duplicados.length, 12)
assert.equal((await one(`SELECT count(*)::int n FROM frota_posicoes`)).n, 12)
assert.equal((await one(`SELECT quilometragem_atual k FROM vehicles WHERE id = $1`, [VEIC])).k, 1001, 'reenvio não soma km de novo')
console.log('OK 2: reenvio deduplicado por uid')

// ── 3. Validação: precisão ruim, futuro, fora da jornada, coordenada zero ───
r = await comoUsuario(U_MOT, () => enviar(sessao, [
  { uid: id(2001), t: iso(agora - 60_000), lat: -9.95, lon: -40, precisao: 250 },
  { uid: id(2002), t: iso(agora + 3600_000), lat: -9.95, lon: -40 },
  { uid: id(2003), t: iso(inicio - 3600_000), lat: -9.95, lon: -40 },
  { uid: id(2004), t: iso(agora - 60_000), lat: 0, lon: 0 },
  { uid: id(2005), t: 'ontem', lat: -9.95, lon: -40 },
]))
assert.deepEqual(r.descartados.map((d) => d.motivo).sort(),
  ['coordenada_invalida', 'fora_da_jornada', 'formato_invalido', 'horario_no_futuro', 'precisao_ruim'])
assert.equal(r.aceitos.length, 0)
console.log('OK 3: descartes com motivo (precisão, futuro, fora da jornada, zero, formato)')

// ── 4. Ponto mais antigo que o último processado: guardado, sem km ──────────
r = await comoUsuario(U_MOT, () => enviar(sessao, [
  { uid: id(3001), t: iso(inicio + 2_500), lat: -9.5, lon: -40.5, kmh: 50, precisao: 5 },
]))
assert.equal(r.aceitos.length, 1)
assert.equal(r.processamento.fora_de_ordem, 1)
assert.equal((await one(`SELECT processamento FROM frota_posicoes WHERE ponto_uid = $1`, [id(3001)])).processamento, 'fora_de_ordem')
assert.equal((await one(`SELECT quilometragem_atual k FROM vehicles WHERE id = $1`, [VEIC])).k, 1001)
console.log('OK 4: ponto fora de ordem guardado sem distorcer km/velocidade')

// ── 5. Permissões ───────────────────────────────────────────────────────────
// Outro motorista não abre jornada no veículo alheio nem escreve na jornada dele.
await assert.rejects(comoUsuario(U_OUTRO, () => enviar({ id: id(51), vehicle_id: VEIC, iniciada_em: iso(agora) }, [])), /não está vinculado/)
await assert.rejects(comoUsuario(U_OUTRO, () => enviar(sessao, [])), /outro motorista/)
// Sem login.
await assert.rejects(comoUsuario('', () => enviar(sessao, [])), /Sessão expirada/)
// Escrita direta e funções internas bloqueadas para o app.
await assert.rejects(comoUsuario(U_MOT, () => q(`INSERT INTO frota_posicoes(ponto_uid, origem, vehicle_id, latitude, longitude, device_time)
  VALUES ('x', 'app', '${VEIC}', 1, 1, now())`)), /permission denied/)
await assert.rejects(comoUsuario(U_MOT, () => q(`SELECT frota_gateway_registrar_posicoes('123456789012345', 'gt06', '[]')`)), /permission denied/)
await assert.rejects(comoUsuario(U_MOT, () => q(`SELECT frota_processar_posicoes('${VEIC}')`)), /permission denied/)
// Lote grande demais.
const grande = Array.from({ length: 501 }, (_, i) => ({ uid: `g${i}`, t: iso(agora - 1000), lat: -9, lon: -40 }))
await assert.rejects(comoUsuario(U_MOT, () => enviar(sessao, grande)), /acima de 500/)
// Leitura: motorista vê as próprias posições; outro motorista não vê nada.
assert.equal((await comoUsuario(U_MOT, () => one(`SELECT count(*)::int n FROM frota_posicoes`))).n, 13)
assert.equal((await comoUsuario(U_OUTRO, () => one(`SELECT count(*)::int n FROM frota_posicoes`))).n, 0)
console.log('OK 5: vínculo motorista↔veículo, jornada alheia, login, escrita direta, lote e leitura')

// ── 6. Troca de responsável durante a jornada offline ───────────────────────
// A jornada já existe: pontos atrasados continuam valendo e a infração vai
// para quem estava dirigindo, não para o novo responsável.
await db.exec(`UPDATE vehicles SET responsavel_id = '${OUTRO}' WHERE id = '${VEIC}'`)
const base = inicio + 120_000
r = await comoUsuario(U_MOT, () => enviar({ ...sessao, encerrada_em: iso(base + 60_000) }, Array.from({ length: 5 }, (_, i) => ({
  uid: id(4000 + i), t: iso(base + i * 5000), lat: -10.0 + i * 0.001, lon: -40.0, kmh: 70, precisao: 6,
})).concat([{ uid: id(4005), t: iso(base + 30_000), lat: -10.0, lon: -40.02, kmh: 0, precisao: 6 }])))
assert.equal(r.aceitos.length, 6)
const pas2 = await q(`SELECT motorista_id FROM sms_checkpoint_passagens WHERE zona_id = $1 ORDER BY detectado_em`, [ZONA])
assert.equal(pas2.length, 2)
assert.equal(pas2[1].motorista_id, MOTORISTA)
s = await one(`SELECT encerrada_em FROM frota_rastreamento_sessoes WHERE id = $1`, [SESSAO])
assert.ok(s.encerrada_em, 'encerramento enviado offline é registrado')
// Depois de encerrada, ponto além da jornada é descartado.
r = await comoUsuario(U_MOT, () => enviar(sessao, [{ uid: id(4100), t: iso(agora - 1000), lat: -9.9, lon: -40 }]))
assert.equal(r.descartados[0].motivo, 'fora_da_jornada')
await db.exec(`UPDATE vehicles SET responsavel_id = '${MOTORISTA}' WHERE id = '${VEIC}'`)
console.log('OK 6: troca de responsável offline, motorista da jornada na infração, encerramento')

// ── 7. Gateway: IMEI novo, vínculo, ignição → km e horímetro ────────────────
await db.exec(`SET ROLE service_role;`)
const gw = (imei, pts) => one(`SELECT frota_gateway_registrar_posicoes($1, 'teltonika', $2::jsonb, '10.0.0.5') r`, [imei, JSON.stringify(pts)]).then((x) => x.r)
r = await gw('356307042441013', [{ t: iso(agora - 600_000), lat: -9.5, lon: -40.5, kmh: 0 }])
assert.equal(r.vinculado, false, 'IMEI desconhecido é cadastrado sem veículo')
await db.exec(`RESET ROLE; UPDATE frota_rastreadores SET vehicle_id = '${VEIC2}' WHERE imei = '356307042441013'; SET ROLE service_role;`)
// 1 h de motor ligado, um ponto por minuto, andando ~1,1 km por minuto (66 km/h).
const tg = agora - 3 * 3600_000
const pts = Array.from({ length: 61 }, (_, i) => ({ t: iso(tg + i * 60_000), lat: -9.5 + i * 0.01, lon: -40.5, kmh: 66, sat: 9, ignicao: true }))
pts.push({ t: iso(tg + 61 * 60_000), lat: -9.5, lon: -40.5, valida: false })
r = await gw('356307042441013', pts)
assert.equal(r.novos, 61)
assert.equal(r.descartados, 1, 'fix inválido do rastreador é descartado')
r = await gw('356307042441013', pts.slice(0, 10))
assert.equal(r.duplicados, 10, 'reenvio do rastreador (buffer offline) não duplica')
await db.exec('RESET ROLE;')
const v2 = await one(`SELECT quilometragem_atual k, horimetro_atual::float h FROM vehicles WHERE id = $1`, [VEIC2])
assert.ok(v2.k >= 5066 && v2.k <= 5068, `~66,7 km somados (veio ${v2.k - 5000})`)
assert.equal(v2.h, 101, '1 h de ignição ligada vira horímetro')
console.log('OK 7: gateway — cadastro automático, vínculo, km, horímetro, dedupe e fix inválido')

// ── 8. Cópia do Traccar: registra, não mexe em km ───────────────────────────
await db.exec(`SET ROLE service_role;`)
r = await one(`SELECT frota_legado_registrar_posicoes(77, $1::jsonb) r`, [JSON.stringify([
  { lat: -9.1, lng: -40.1, kmh: 90, t: iso(agora - 120_000) }, { lat: -9.2, lng: -40.1, kmh: 90, t: iso(agora - 60_000) }])]).then((x) => x.r)
assert.equal(r.novos, 2)
await db.exec('RESET ROLE;')
assert.equal((await one(`SELECT quilometragem_atual k FROM vehicles WHERE id = $1`, [VEIC3])).k, 200)
assert.equal((await one(`SELECT count(*)::int n FROM frota_posicoes WHERE origem = 'traccar_legado' AND processamento = 'legado'`)).n, 2)
// O caminho antigo do Traccar continua funcionando sobre o núcleo novo.
r = await one(`SELECT sms_registrar_amostra_rastreador(77, -10.0, -40.0, 30, now()) r`).then((x) => x.r)
assert.equal(r.decisao, 'dentro_do_limite')
r = await one(`SELECT sms_registrar_amostra_rastreador(999, -10.0, -40.0, 30, now()) r`).then((x) => x.r)
assert.equal(r.decisao, 'veiculo_nao_vinculado')
console.log('OK 8: legado do Traccar só registra; caminho antigo de zonas intacto')

await db.close()
console.log('TODOS OS TESTES DE RASTREAMENTO PASSARAM')
