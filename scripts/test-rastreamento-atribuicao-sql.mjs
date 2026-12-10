// Atribuição celular ↔ veículo: só 'confirmada' entra em KM, zonas e infrações;
// carona, confirmação retroativa, prazo, alertas, QR e beacon.
//   PGLITE_PATH=... node scripts/test-rastreamento-atribuicao-sql.mjs
import assert from 'node:assert/strict'
import { prepararBanco, id } from './lib-rastreamento-sql.mjs'

const { db, q, one, OBRA, MOTORISTA, OUTRO, U_MOT, U_OUTRO, VEIC, VEIC2 } = await prepararBanco({ atribuicao: true })

const ZONA = id(40)
await db.exec(`
INSERT INTO sms_zonas_velocidade(id, obra_id, nome, tipo, limite_velocidade_kmh, tolerancia_kmh, buffer_metros,
  amostras_minimas, duracao_minima_seg, modo_operacao)
VALUES ('${ZONA}', '${OBRA}', 'Acesso', 'corredor', 40, 5, 30, 2, 3, 'autuacao');
INSERT INTO sms_zona_vertices(zona_id, ordem, latitude, longitude) VALUES
  ('${ZONA}', 0, -10.000, -40.0), ('${ZONA}', 1, -9.980, -40.0);`)

const comoUsuario = async (uid, fn, admin = false) => {
  await db.exec(`SELECT set_config('test.uid', '${uid}', false); SELECT set_config('test.admin', '${admin ? 'on' : 'off'}', false); SET ROLE authenticated;`)
  try { return await fn() } finally { await db.exec('RESET ROLE;') }
}
const enviar = (sessao, pontos, eventos = []) =>
  one('SELECT frota_app_enviar_posicoes($1::jsonb, $2::jsonb, $3::jsonb) r',
    [JSON.stringify(sessao), JSON.stringify(pontos), JSON.stringify(eventos)]).then((x) => x.r)
const km = async (v = VEIC) => (await one('SELECT quilometragem_atual k FROM vehicles WHERE id = $1', [v])).k
const passagens = async () => (await one(`SELECT count(*)::int n FROM sms_checkpoint_passagens WHERE zona_id = $1`, [ZONA])).n

const agora = Date.now()
const iso = (ms) => new Date(ms).toISOString()
let seq = 0
// Trecho em linha reta para o norte: n pontos a cada `passo` ms, 0,001° (~111 m) cada.
const trecho = (n, { lat0, lon = -40.0, t0, passo = 5000, kmh = 80, atribuicao }) =>
  Array.from({ length: n }, (_, i) => ({
    uid: `p${++seq}`, t: iso(t0 + i * passo), lat: lat0 + i * 0.001, lon, kmh, precisao: 6, atribuicao,
  }))

// ── 1. Carona: estacionou, saiu no carro do colega, disse "Não" ──────────────
const S1 = id(60)
const t0 = agora - 4 * 3600_000
const s1 = { id: S1, vehicle_id: VEIC, iniciada_em: iso(t0 - 60_000) }
// Dirigindo (fora da zona, lon -40.1): 11 pontos = ~1,1 km confirmado.
const dirigindo = trecho(11, { lat0: -9.9, lon: -40.1, t0, atribuicao: 'confirmada' })
const estacionamento = dirigindo.at(-1)
// Carona: 20 pontos não confirmados DENTRO da zona a 80 km/h (no carro do colega).
const carona = trecho(20, { lat0: -10.0, t0: t0 + 600_000, atribuicao: 'nao_confirmada' })
let r = await comoUsuario(U_MOT, () => enviar(s1, [...dirigindo, ...carona], [
  { uid: 'e1', tipo: 'estacionado', t: estacionamento.t, lat: estacionamento.lat, lon: estacionamento.lon },
  { uid: 'e2', tipo: 'movimento', t: carona[0].t },
]))
assert.equal(r.aceitos.length, 31)
assert.equal(r.processamento.retido_aguardando_confirmacao, true, 'não confirmados seguram a fila')
assert.equal(await km(), 1001)
assert.equal(await passagens(), 0, 'velocidade da carona ainda não conta')

r = await comoUsuario(U_MOT, () => enviar(s1, [], [{ uid: 'e3', tipo: 'negado', t: iso(t0 + 800_000), de: carona[0].t, ate: carona.at(-1).t }]))
assert.equal(r.reatribuidos, 20)
assert.equal(r.processamento.pessoais, 20)
assert.equal(await km(), 1001, 'carona não soma km no veículo')
assert.equal(await passagens(), 0, 'carona a 80 km/h na zona não vira infração do veículo')
const est = await one(`SELECT ultima_latitude::float lat, ultima_longitude::float lon FROM frota_rastreamento_estado WHERE vehicle_id = $1`, [VEIC])
assert.ok(Math.abs(est.lat - estacionamento.lat) < 1e-9 && Math.abs(est.lon - estacionamento.lon) < 1e-9, 'veículo continua no ponto de estacionamento')

// Volta e dirige o veículo a partir do estacionamento: soma só o trecho novo.
r = await comoUsuario(U_MOT, () => enviar(s1, trecho(11, { lat0: estacionamento.lat, lon: -40.1, t0: t0 + 1_800_000, atribuicao: 'confirmada' })))
assert.equal(await km(), 1002, 'retomada mede a partir do estacionamento, não do fim da carona')
// Reenvio do mesmo evento não reaplica.
r = await comoUsuario(U_MOT, () => enviar(s1, [], [{ uid: 'e3', tipo: 'negado', t: iso(t0 + 800_000), de: carona[0].t, ate: carona.at(-1).t }]))
assert.deepEqual(r.eventos_aceitos, ['e3'])
assert.equal(r.reatribuidos, 0)
console.log('OK 1: carona (Não) fica fora do KM e das zonas; veículo fica no estacionamento')

// ── 2. Confirmação retroativa ("Sim") entra na ordem certa ──────────────────
const S2 = id(61)
const t2 = agora - 2 * 3600_000
const s2 = { id: S2, vehicle_id: VEIC, iniciada_em: iso(t2 - 60_000) }
await comoUsuario(U_MOT, () => enviar(s2, trecho(2, { lat0: -10.03, t0: t2, atribuicao: 'confirmada', kmh: 20 })))
const kmAntes = await km()
// Sai do estacionamento não confirmado, entra na zona a 80 km/h...
const naoConf = trecho(15, { lat0: -10.001, t0: t2 + 400_000, atribuicao: 'nao_confirmada' })
// ...e pontos confirmados depois (motorista respondeu Sim só aqui) ficam esperando.
const depois = trecho(5, { lat0: -10.001 + 15 * 0.001, t0: t2 + 400_000 + 75_000, atribuicao: 'confirmada', kmh: 30 })
r = await comoUsuario(U_MOT, () => enviar(s2, [...naoConf, ...depois]))
assert.equal(r.processamento.retido_aguardando_confirmacao, true)
assert.equal(r.processamento.processados, 0, 'confirmados depois do trecho pendente esperam')
assert.equal(await passagens(), 0)
r = await comoUsuario(U_MOT, () => enviar(s2, [], [{ uid: 'e10', tipo: 'confirmado', t: iso(t2 + 500_000), de: naoConf[0].t, ate: naoConf.at(-1).t }]))
assert.equal(r.reatribuidos, 15)
assert.equal(r.processamento.processados, 20)
assert.equal(await passagens(), 1, 'excesso no trecho confirmado depois vira passagem')
const pas = await one(`SELECT motorista_id, detectado_em FROM sms_checkpoint_passagens WHERE zona_id = $1`, [ZONA])
assert.equal(pas.motorista_id, MOTORISTA)
assert.ok(new Date(pas.detectado_em).getTime() < t2 + 500_000, 'com a hora do GPS do trecho')
assert.ok((await km()) - kmAntes >= 2, 'o trecho confirmado entrou no KM')
console.log('OK 2: "Sim" confirma retroativamente, na ordem, para KM e zonas')

// ── 3. Sem resposta: alerta ao gestor; motorista não resolve; gestor resolve ──
const S3 = id(62)
const t3 = agora - 3600_000
const s3 = { id: S3, vehicle_id: VEIC, iniciada_em: iso(t3 - 60_000) }
const pend = trecho(12, { lat0: -9.981, t0: t3, atribuicao: 'nao_confirmada', kmh: 40 })   // começa onde o veículo ficou
r = await comoUsuario(U_MOT, () => enviar(s3, pend, [{ uid: 'e20', tipo: 'sem_resposta', t: iso(t3 + 600_000), de: pend[0].t }]))
const alerta = await one(`SELECT * FROM frota_rastreamento_alertas WHERE sessao_id = $1`, [S3])
assert.equal(alerta.tipo, 'sem_resposta')
assert.equal(alerta.resolvido_em, null)
await assert.rejects(comoUsuario(U_MOT, () => q(`SELECT frota_resolver_alerta_rastreamento($1, 'confirmada')`, [alerta.id])), /Sem permissão/)
const kmA = await km()
r = await comoUsuario(U_OUTRO, () => one(`SELECT frota_resolver_alerta_rastreamento($1, 'confirmada') r`, [alerta.id]), true).then((x) => x.r)
assert.equal(r.pontos_alterados, 12)
assert.equal((await km()) - kmA, 1, 'gestor confirmou: ~1,2 km entram')
assert.ok((await one(`SELECT resolvido_em FROM frota_rastreamento_alertas WHERE id = $1`, [alerta.id])).resolvido_em)
// Gestor (leitura) vê o alerta; outro motorista não.
assert.equal((await comoUsuario(U_OUTRO, () => one(`SELECT count(*)::int n FROM frota_rastreamento_alertas`))).n, 0)
console.log('OK 3: sem resposta gera alerta; só gestor resolve; resolução entra no KM')

// ── 4. Carona presumida e prazo de expiração ────────────────────────────────
const S4 = id(63)
const t4 = agora - 1800_000
const s4 = { id: S4, vehicle_id: VEIC, iniciada_em: iso(t4 - 60_000) }
const pend4 = trecho(5, { lat0: -9.6, lon: -40.3, t0: t4, atribuicao: 'nao_confirmada' })
r = await comoUsuario(U_MOT, () => enviar(s4, pend4, [{ uid: 'e30', tipo: 'carona_presumida', t: iso(t4 + 300_000), de: pend4[0].t, ate: pend4.at(-1).t }]))
assert.equal(r.reatribuidos, 5)
assert.equal((await one(`SELECT count(*)::int n FROM frota_rastreamento_alertas WHERE tipo = 'carona_presumida'`)).n, 1)
// Trecho nunca resolvido: depois do prazo expira e libera a fila.
const pend5 = trecho(3, { lat0: -9.5, lon: -40.3, t0: t4 + 600_000, atribuicao: 'nao_confirmada' })
const conf5 = trecho(3, { lat0: -9.49, lon: -40.3, t0: t4 + 700_000, atribuicao: 'confirmada' })
r = await comoUsuario(U_MOT, () => enviar(s4, [...pend5, ...conf5]))
assert.equal(r.processamento.retido_aguardando_confirmacao, true)
await db.exec(`UPDATE frota_posicoes SET recebido_em = now() - interval '25 hours' WHERE ponto_uid IN (${pend5.map((p) => `'${p.uid}'`).join(',')})`)
await db.exec('SET ROLE service_role;')
await q('SELECT frota_processar_pendentes()')
await db.exec('RESET ROLE;')
assert.equal((await one(`SELECT count(*)::int n FROM frota_posicoes WHERE processamento = 'nao_confirmada_expirada'`)).n, 3)
assert.equal((await one(`SELECT count(*)::int n FROM frota_posicoes WHERE processado_em IS NULL`)).n, 0, 'fila liberada')
console.log('OK 4: carona presumida com alerta; trecho sem resolução expira após o prazo')

// ── 5. Check-in por QR e parâmetro "exigir QR" ──────────────────────────────
// OUTRO não é responsável pelo VEIC, mas leu o QR do veículo.
r = await comoUsuario(U_OUTRO, () => enviar({ id: id(70), vehicle_id: VEIC, iniciada_em: iso(agora), checkin: 'qr' }, []))
assert.equal(r.ok, true)
assert.equal((await one(`SELECT checkin_metodo FROM frota_rastreamento_sessoes WHERE id = $1`, [id(70)])).checkin_metodo, 'qr')
await assert.rejects(comoUsuario(U_OUTRO, () => enviar({ id: id(71), vehicle_id: id(999), iniciada_em: iso(agora), checkin: 'qr' }, [])), /não encontrado/)
await db.exec(`UPDATE fleet_config SET rastreamento_exigir_qr = true`)
await assert.rejects(comoUsuario(U_OUTRO, () => enviar({ id: id(72), vehicle_id: VEIC2, iniciada_em: iso(agora) }, [])), /exige ler o QR/)
await db.exec(`UPDATE fleet_config SET rastreamento_exigir_qr = false`)
r = await comoUsuario(U_OUTRO, () => enviar({ id: id(72), vehicle_id: VEIC2, iniciada_em: iso(agora) }, []))
assert.equal(r.ok, true, 'atalho do veículo atribuído volta a valer')
console.log('OK 5: check-in por QR em veículo de outro; "exigir QR" bloqueia o atalho')

// ── 6. Beacon e configuração para o app ─────────────────────────────────────
await assert.rejects(q(`INSERT INTO frota_veiculo_beacons(vehicle_id, tipo) VALUES ('${VEIC}', 'ibeacon')`), /frota_beacon_identificacao/)
await q(`INSERT INTO frota_veiculo_beacons(vehicle_id, tipo, uuid, major, minor) VALUES ('${VEIC}', 'ibeacon', 'FDA50693-A4E2-4FB1-AFCF-C6EB07647825', 10, 7)`)
const cfg = await comoUsuario(U_OUTRO, () => one(`SELECT frota_app_config_rastreamento($1) r`, [VEIC])).then((x) => x.r)
assert.equal(cfg.veiculo.placa, 'AAA1A11')
assert.equal(cfg.veiculo.responsavel, false)
assert.equal(cfg.beacon.uuid, 'fda50693-a4e2-4fb1-afcf-c6eb07647825')
assert.equal(cfg.beacon.major, 10)
assert.equal(cfg.parada_min, 5)
assert.equal(cfg.raio_carona_m, 300)
// Motorista não cadastra beacon.
await assert.rejects(comoUsuario(U_MOT, () => q(`INSERT INTO frota_veiculo_beacons(vehicle_id, tipo, mac) VALUES ('${VEIC2}', 'mac', 'AA:BB:CC:DD:EE:FF')`)), /row-level security/)
// Beacon some → evento beacon_perdido vira pessoal; beacon_sem_sinal alerta.
const S6 = id(64)
const s6 = { id: S6, vehicle_id: VEIC, iniciada_em: iso(agora - 600_000) }
const p6 = trecho(3, { lat0: -9.3, lon: -40.4, t0: agora - 500_000, atribuicao: 'nao_confirmada' })
r = await comoUsuario(U_MOT, () => enviar(s6, p6, [
  { uid: 'e40', tipo: 'beacon_perdido', t: p6[2].t, de: p6[0].t, ate: p6[2].t },
  { uid: 'e41', tipo: 'beacon_sem_sinal', t: p6[2].t },
  { uid: 'e42', tipo: 'invalido', t: p6[2].t },
]))
assert.equal(r.reatribuidos, 3)
assert.deepEqual(r.eventos_descartados.map((e) => e.uid), ['e42'])
assert.equal((await one(`SELECT count(*)::int n FROM frota_rastreamento_alertas WHERE tipo = 'beacon_sem_sinal'`)).n, 1)
console.log('OK 6: beacon (cadastro, config no app, ausência e alerta de sem sinal)')

// ── 7. Veículo emprestado: B pega o veículo de A, jornadas concorrentes ─────
await q('UPDATE fleet_config SET rastreamento_exigir_qr = false')
const VEMP = id(133)
await q(`INSERT INTO vehicles(id, placa, responsavel_id, quilometragem_atual) VALUES ('${VEMP}', 'EMP7E77', '${MOTORISTA}', 3000)`)
const SA = id(170), SB = id(171), SA2 = id(172)
const tA = agora - 3 * 3600_000, tB = tA + 1800_000
// A (responsável) abre a jornada pelo atalho e dirige.
r = await comoUsuario(U_MOT, () => enviar({ id: SA, vehicle_id: VEMP, iniciada_em: iso(tA) },
  trecho(6, { lat0: -8.5, lon: -41, t0: tA + 60_000, atribuicao: 'confirmada' })))
assert.equal(r.sessao_substituida, false)
// B sem o veículo atribuído: o atalho é recusado; com CNH vencida, nem o QR vale.
await assert.rejects(comoUsuario(U_OUTRO, () => enviar({ id: SB, vehicle_id: VEMP, iniciada_em: iso(tB) }, [])), /não está vinculado/)
await q(`UPDATE employees SET cnh_vencimento = current_date - 1 WHERE id = '${OUTRO}'`)
await assert.rejects(comoUsuario(U_OUTRO, () => enviar({ id: SB, vehicle_id: VEMP, iniciada_em: iso(tB), checkin: 'qr' }, [])), /CNH venceu/)
await q(`UPDATE employees SET cnh_vencimento = current_date + 300 WHERE id = '${OUTRO}'`)
// B lê o QR (A esqueceu a jornada aberta): a de A encerra no início da de B, com alerta.
const kmEmp0 = await km(VEMP)
r = await comoUsuario(U_OUTRO, () => enviar({ id: SB, vehicle_id: VEMP, iniciada_em: iso(tB), checkin: 'qr' },
  trecho(11, { lat0: -8.5 + 5 * 0.001, lon: -41, t0: tB + 60_000, atribuicao: 'confirmada', kmh: 40 })))
assert.equal(r.aceitos.length, 11)
const sa = await one(`SELECT encerrada_em, encerramento_motivo FROM frota_rastreamento_sessoes WHERE id = $1`, [SA])
assert.equal(sa.encerramento_motivo, 'substituida')
assert.equal(new Date(sa.encerrada_em).getTime(), tB)
const alSub = await q(`SELECT employee_id, mensagem FROM frota_rastreamento_alertas WHERE tipo = 'jornada_substituida' AND vehicle_id = $1`, [VEMP])
assert.equal(alSub.length, 1)
assert.equal(alSub[0].employee_id, MOTORISTA)
assert.match(alSub[0].mensagem, /EMP7E77: Outro iniciou jornada/)
// Pontos de B: condutor B, contam KM.
const condutor = await q(`SELECT DISTINCT employee_id FROM frota_posicoes WHERE sessao_id = $1`, [SB])
assert.deepEqual(condutor.map((c) => c.employee_id), [OUTRO])
assert.equal(await km(VEMP), kmEmp0 + 1, 'km do trecho de B soma no veículo')
// O celular de A continua mandando (offline) depois da troca: grava, mas fora do veículo, e o app é avisado.
r = await comoUsuario(U_MOT, () => enviar({ id: SA, vehicle_id: VEMP, iniciada_em: iso(tA) },
  trecho(5, { lat0: -8.0, lon: -41, t0: tB + 120_000, atribuicao: 'confirmada' })))
assert.equal(r.sessao_substituida, true, 'app de A encerra a jornada')
assert.equal((await one(`SELECT count(*)::int n FROM frota_posicoes WHERE sessao_id = $1 AND atribuicao = 'pessoal'`, [SA])).n, 5)
assert.equal(await km(VEMP), kmEmp0 + 1, 'celular de A longe não soma km no veículo')
// Jornada de A que chega atrasada (começou antes de B): encerra no início da de B.
r = await comoUsuario(U_MOT, () => enviar({ id: SA2, vehicle_id: VEMP, iniciada_em: iso(tB - 600_000) }, []))
const sa2 = await one(`SELECT encerrada_em, encerramento_motivo FROM frota_rastreamento_sessoes WHERE id = $1`, [SA2])
assert.equal(sa2.encerramento_motivo, 'substituida')
assert.equal(new Date(sa2.encerrada_em).getTime(), tB)
assert.equal(r.sessao_substituida, true)
console.log('OK 7: empréstimo — QR de outro veículo (CNH vencida barra), mais nova encerra a anterior com alerta, B é o condutor')

// ── 8. Beacon visto com o veículo andando sem jornada ────────────────────────
const VSEM = id(134)
await q(`INSERT INTO vehicles(id, placa, responsavel_id) VALUES ('${VSEM}', 'SEM8S88', NULL)`)
const avistar = (uid, itens) => comoUsuario(uid, () => one(`SELECT frota_app_registrar_avistamentos($1::jsonb) r`, [JSON.stringify(itens)])).then((x) => x.r)
const tv = agora - 600_000
r = await avistar(U_OUTRO, [
  { uid: 'av1', vehicle_id: VSEM, t: iso(tv), lat: -9, lon: -40, kmh: 3 },           // parado: só registra
  { uid: 'av2', vehicle_id: VSEM, t: iso(tv + 60_000), lat: -9, lon: -40, kmh: 42 },  // andando: alerta
  { uid: 'av3', vehicle_id: VSEM, t: iso(tv + 120_000), kmh: 45 },                     // mesmo período: sem 2º alerta
  { uid: 'av4', vehicle_id: 'nao-uuid', t: iso(tv) },
  { uid: 'av5', vehicle_id: VEMP, t: iso(tB + 300_000), kmh: 40 },                     // veículo com jornada (B): normal
])
assert.equal(r.alertas, 1)
assert.deepEqual(r.descartados.map((d) => d.uid), ['av4'])
const alSem = await q(`SELECT vehicle_id, employee_id, mensagem FROM frota_rastreamento_alertas WHERE tipo = 'em_uso_sem_jornada'`)
assert.equal(alSem.length, 1)
assert.equal(alSem[0].vehicle_id, VSEM)
assert.match(alSem[0].mensagem, /SEM8S88 andando a 42 km\/h sem jornada/)
r = await avistar(U_OUTRO, [{ uid: 'av2', vehicle_id: VSEM, t: iso(tv + 60_000), kmh: 42 }])
assert.deepEqual(r.aceitos, ['av2'])
assert.equal(r.alertas, 0, 'reenvio não duplica')
// Lista de beacons para o app (todos os veículos com beacon ativo).
const lista = await comoUsuario(U_OUTRO, () => one(`SELECT frota_app_beacons_frota() r`)).then((x) => x.r)
assert.deepEqual(lista.map((b) => b.placa), ['AAA1A11'])
assert.equal(lista[0].uuid, 'fda50693-a4e2-4fb1-afcf-c6eb07647825')
await assert.rejects(comoUsuario(U_OUTRO, () => q(`INSERT INTO frota_beacon_avistamentos(avistamento_uid, vehicle_id, visto_em) VALUES ('x', '${VSEM}', now())`)), /permission denied|row-level/)
console.log('OK 8: beacon de veículo andando sem jornada → 1 alerta (dedupe, parado não alerta); lista de beacons')

await db.close()
console.log('TODOS OS TESTES DE ATRIBUIÇÃO PASSARAM')
