// Testes da máquina de estados do vínculo celular ↔ veículo (App Motorista).
//   node scripts/test-rastreamento-atribuicao.mjs
import assert from 'node:assert/strict'
import {
  novoContexto, processarLeitura, processarTick, responder, beaconVisto, retomarManual,
  prazoFimTurno, CONFIG_PADRAO,
} from '../src/lib/rastreamento/atribuicao.ts'

const T0 = Date.parse('2026-12-10T08:00:00Z')
const MIN = 60_000
const minutoDoDia = (ms) => { const d = new Date(ms); return d.getUTCHours() * 60 + d.getUTCMinutes() }

// 1 grau de latitude ≈ 111 km → 0.0009° ≈ 100 m
const M = 0.0009 / 100

/** Simula o app: aplica as ações como a jornada faria (fila local + eventos). */
function simulador(cfg = {}) {
  let n = 0
  const s = {
    cfg: { ...CONFIG_PADRAO, ...cfg },
    ctx: novoContexto(T0),
    pontos: [], eventos: [], perguntas: 0, fechadas: 0, avisos: [], encerrou: null,
    lat: -10, lon: -40, ms: T0,
  }
  const op = { uid: () => `e${++n}`, minutoDoDia }
  const aplicar = (r) => {
    s.ctx = r.ctx
    for (const a of r.acoes) {
      if (a.tipo === 'evento') s.eventos.push(a.evento)
      else if (a.tipo === 'reatribuir') {
        for (const p of s.pontos) if (p.atribuicao === 'nao_confirmada' && p.ms >= a.de && p.ms <= a.ate) p.atribuicao = a.atribuicao
      } else if (a.tipo === 'perguntar') s.perguntas++
      else if (a.tipo === 'fechar_pergunta') s.fechadas++
      else if (a.tipo === 'avisar_encerramento') s.avisos.push(a.motivo)
      else if (a.tipo === 'encerrar') s.encerrou = a.motivo
    }
    return r
  }
  s.ler = (kmh, metros = 0) => {
    s.lat += metros * M
    const r = aplicar(processarLeitura(s.ctx, { ms: s.ms, lat: s.lat, lon: s.lon, kmh }, s.cfg, op))
    s.pontos.push({ ms: s.ms, atribuicao: r.atribuicao })
    return r.atribuicao
  }
  /** Anda `min` minutos a `kmh`, um ponto a cada 15 s. */
  s.andar = (min, kmh) => {
    const passos = Math.round(min * 4)
    const out = []
    for (let i = 0; i < passos; i++) { s.ms += 15_000; out.push(s.ler(kmh, (kmh / 3.6) * 15)) }
    return out
  }
  /** Fica parado `min` minutos: o GPS não emite, só o relógio de 30 s. */
  s.parar = (min) => { for (let i = 0; i < min * 2; i++) { s.ms += 30_000; aplicar(processarTick(s.ctx, s.ms, s.cfg, op)) } }
  s.tick = () => aplicar(processarTick(s.ctx, s.ms, s.cfg, op))
  s.responder = (r) => aplicar(responder(s.ctx, r, s.ms, s.cfg, op))
  s.beacon = () => aplicar(beaconVisto(s.ctx, s.ms, s.cfg, op))
  s.retomar = () => aplicar(retomarManual(s.ctx, s.ms, s.cfg, op))
  s.tipos = () => s.eventos.map((e) => e.tipo)
  s.conta = (a) => s.pontos.filter((p) => p.atribuicao === a).length
  return s
}

// ── 1. Dirigindo → estacionado (parada_min) ──────────────────────────────────
{
  const s = simulador()
  assert.deepEqual([...new Set(s.andar(10, 50))], ['confirmada'])
  s.parar(4)
  assert.equal(s.ctx.estado, 'dirigindo', '4 min parado ainda não é estacionado')
  s.parar(2)
  assert.equal(s.ctx.estado, 'estacionado')
  assert.deepEqual(s.tipos(), ['estacionado'])
  assert.ok(s.ctx.vaga, 'guarda a vaga')
  // Andando a pé perto do veículo: pausado, não pergunta.
  assert.deepEqual([...new Set(s.andar(3, 4))], ['pessoal'])
  assert.equal(s.perguntas, 0)
  console.log('OK 1: para 5 min → estacionado (vaga guardada); a pé não pergunta')
}

// ── 2. Voltou a andar → pergunta; "Sim" confirma o trecho de trás para frente ─
{
  const s = simulador()
  s.andar(5, 40); s.parar(6)
  const antes = s.pontos.length
  const r = s.andar(3, 40)
  assert.equal(s.ctx.estado, 'movendo_nao_confirmado')
  assert.equal(s.perguntas, 1, 'pergunta uma vez só')
  assert.ok(r.every((a) => a === 'nao_confirmada'))
  s.responder('sim')
  assert.equal(s.ctx.estado, 'dirigindo')
  assert.ok(s.pontos.slice(antes).every((p) => p.atribuicao === 'confirmada'), 'trecho confirmado na fila local')
  const ev = s.eventos.at(-1)
  assert.equal(ev.tipo, 'confirmado')
  assert.equal(ev.de, s.pontos[antes].ms, 'confirma desde o primeiro ponto do movimento')
  assert.equal(s.fechadas, 1)
  assert.equal(s.andar(1, 40)[0], 'confirmada')
  console.log('OK 2: movimento após estacionar pergunta; Sim confirma o trecho pendente')
}

// ── 3. "Não" (carona): pontos pessoais, veículo fica na vaga ────────────────
{
  const s = simulador()
  s.andar(5, 40); s.parar(6)
  const vaga = { ...s.ctx.vaga }
  s.andar(2, 40)
  s.responder('nao')
  assert.equal(s.ctx.estado, 'pessoal')
  assert.equal(s.conta('nao_confirmada'), 0)
  assert.deepEqual(s.ctx.vaga, vaga, 'veículo continua na vaga')
  assert.equal(s.eventos.at(-1).tipo, 'negado')
  // Continua de carona: não pergunta de novo.
  s.andar(20, 60); s.parar(10); s.andar(10, 60)
  assert.equal(s.perguntas, 1)
  assert.equal(s.conta('confirmada') > 0 && s.pontos.slice(-40).every((p) => p.atribuicao === 'pessoal'), true)
  // Resposta atrasada (notificação velha) não muda nada.
  const n = s.eventos.length
  s.responder('sim')
  assert.equal(s.eventos.length, n)
  console.log('OK 3: Não = carona; pontos pessoais, sem perguntar de novo; resposta velha ignorada')
}

// ── 4. Volta para perto da vaga e sai dirigindo: pergunta de novo ────────────
{
  const s = simulador()
  s.andar(5, 40); s.parar(6)
  s.andar(2, 40); s.responder('nao')        // saiu de carona ~1,3 km
  s.andar(2, 40)
  // Volta: reposiciona perto da vaga e para.
  s.lat = s.ctx.vaga.lat + 30 * M
  s.ms += 30 * MIN
  s.ler(0)
  assert.equal(s.ctx.estado, 'estacionado', 'voltou para perto do veículo')
  s.andar(1, 40)
  assert.equal(s.ctx.estado, 'movendo_nao_confirmado')
  assert.equal(s.perguntas, 2)
  console.log('OK 4: de volta à vaga, novo movimento pergunta de novo')
}

// ── 5. Sem resposta: perto da vaga → alerta "sem resposta"; longe → carona presumida ─
{
  const s = simulador()
  s.andar(5, 40); s.parar(6)
  s.andar(0.25, 20)                // 1 ponto, ~80 m da vaga
  s.parar(10)
  assert.equal(s.tipos().at(-1), 'sem_resposta')
  assert.equal(s.ctx.estado, 'movendo_nao_confirmado', 'continua aguardando')
  s.parar(30)
  assert.equal(s.tipos().filter((t) => t === 'sem_resposta').length, 1, 'alerta uma vez')
  // Responde depois do alerta: ainda confirma.
  s.responder('sim')
  assert.equal(s.tipos().at(-1), 'confirmado')
  assert.equal(s.conta('nao_confirmada'), 0)

  const c = simulador()
  c.andar(5, 40); c.parar(6)
  c.andar(12, 50)                  // 10 km longe da vaga, sem responder
  assert.equal(c.ctx.estado, 'pessoal')
  assert.ok(c.tipos().includes('carona_presumida'))
  assert.equal(c.conta('nao_confirmada'), 0, 'trecho virou pessoal')
  assert.equal(c.fechadas, 1, 'pergunta fechada')
  const ev = c.eventos.find((e) => e.tipo === 'carona_presumida')
  assert.ok(ev.de < ev.ate)
  console.log('OK 5: sem resposta perto = alerta ao gestor; longe (> 300 m) = carona presumida')
}

// ── 6. "Estou dirigindo" manual ──────────────────────────────────────────────
{
  const s = simulador()
  s.andar(5, 40); s.parar(6); s.andar(2, 40); s.responder('nao')
  s.andar(1, 40)
  s.retomar()
  assert.equal(s.ctx.estado, 'dirigindo')
  const ev = s.eventos.at(-1)
  assert.equal(ev.tipo, 'retomada_manual')
  assert.equal(ev.de, s.ms, 'pessoal não é confirmado para trás')
  assert.equal(s.andar(1, 40)[0], 'confirmada')
  console.log('OK 6: "Estou dirigindo" volta a contar a partir de agora')
}

// ── 7. Encerramento automático: parado por Y horas e fim de turno ────────────
{
  const s = simulador({ encerrar_parado_h: 1 })
  s.andar(5, 40); s.parar(6)
  s.parar(40)
  assert.deepEqual(s.avisos, ['parado'], 'avisa 15 min antes')
  assert.equal(s.encerrou, null)
  s.parar(20)
  assert.equal(s.encerrou, 'parado')
  assert.equal(s.tipos().at(-1), 'encerramento_automatico')
  assert.equal(s.eventos.at(-1).detalhes.motivo, 'parado')
  const n = s.eventos.length; s.parar(5); s.andar(1, 40)
  assert.equal(s.eventos.length, n, 'depois de encerrada não gera mais nada')

  // Fim de turno às 09:00 (UTC no teste); jornada começou 08:00.
  assert.equal(prazoFimTurno(T0 + 5_000, '09:00', minutoDoDia), T0 + 60 * MIN)
  assert.equal(prazoFimTurno(T0, '07:00', minutoDoDia), T0 + 23 * 60 * MIN, 'turno de amanhã')
  assert.equal(prazoFimTurno(T0, null, minutoDoDia), null)
  const t = simulador({ fim_turno: '09:00', encerrar_parado_h: 0 })
  t.andar(70, 40)                  // dirigindo além do fim do turno: não encerra no meio
  assert.deepEqual(t.avisos, ['fim_turno'])
  assert.equal(t.encerrou, null)
  t.parar(6)                       // estacionou depois do turno → encerra
  assert.equal(t.encerrou, 'fim_turno')
  console.log('OK 7: encerra após Y h parado ou no fim do turno (nunca dirigindo), com aviso')
}

// ── 8. Beacon: presente confirma sem perguntar; sumido > 2 min = pessoal ─────
{
  const s = simulador({ beacon: true })
  s.beacon()
  for (let i = 0; i < 20; i++) { s.andar(0.5, 40); s.beacon() }
  assert.equal(s.conta('confirmada'), s.pontos.length)
  for (let i = 0; i < 6; i++) { s.parar(1); s.beacon() }   // parado com o celular na cabine
  assert.equal(s.ctx.estado, 'estacionado')
  assert.ok(!s.tipos().includes('beacon_perdido'))
  // Sai do veículo e entra em outro (beacon some): sem pergunta.
  s.andar(1, 4)
  s.andar(3, 50)
  assert.equal(s.ctx.estado, 'pessoal')
  assert.equal(s.perguntas, 0, 'com beacon não pergunta')
  assert.ok(s.tipos().includes('beacon_perdido'))
  assert.equal(s.pontos.at(-1).atribuicao, 'pessoal')
  assert.ok(!s.tipos().includes('confirmado_beacon'), 'saída de carona nos 2 min de tolerância não é confirmada')
  assert.equal(s.conta('nao_confirmada'), 0, 'os pendentes da saída viraram pessoais')
  // Volta ao veículo e sai dirigindo: o beacon aparece e confirma sozinho.
  s.lat = s.ctx.vaga.lat; s.ms += 20 * MIN; s.ler(0); s.beacon()
  assert.equal(s.ctx.estado, 'estacionado', 'perto do veículo parado: sem KM até andar')
  s.ms += 15_000; s.ler(30, 125); s.beacon()
  assert.equal(s.ctx.estado, 'dirigindo')
  assert.equal(s.tipos().at(-1), 'confirmado_beacon')
  assert.equal(s.andar(0.25, 40)[0], 'confirmada')
  console.log('OK 8: beacon presente = confirmado; sumiu > 2 min = pessoal sem perguntar; voltou = confirma')
}

// ── 9. Beacon sem sinal: volta para a pergunta e alerta o gestor uma vez ─────
{
  // Visto no início, some por 2 h (bateria).
  const s = simulador({ beacon: true })
  s.beacon(); s.andar(2, 40); s.beacon()
  s.parar(6)
  s.parar(125)
  assert.equal(s.tipos().filter((t) => t === 'beacon_sem_sinal').length, 1)
  // Software assume: estava pessoal (beacon sumido) — de volta à vaga pergunta normalmente.
  s.lat = s.ctx.vaga.lat; s.ler(0)
  assert.equal(s.ctx.estado, 'estacionado')
  s.andar(1, 40)
  assert.equal(s.perguntas, 1, 'sem sinal de beacon volta a perguntar')

  // Nunca visto na jornada, veículo andando 10 min → alerta; sem beacon_perdido.
  const n = simulador({ beacon: true })
  n.andar(12, 50)
  assert.equal(n.tipos().filter((t) => t === 'beacon_sem_sinal').length, 1)
  assert.equal(n.eventos.find((e) => e.tipo === 'beacon_sem_sinal').detalhes.nunca_visto, true)
  assert.ok(!n.tipos().includes('beacon_perdido'))
  assert.equal(n.conta('confirmada'), n.pontos.length, 'sem beacon visto, o check-in vale')
  console.log('OK 9: beacon sem sinal (2 h ou nunca visto) → software + 1 alerta ao gestor')
}

// ── 10. Sem resposta e beacon aparece: confirma sem pergunta ─────────────────
{
  const s = simulador({ beacon: true })
  s.andar(5, 40); s.parar(6)        // beacon nunca visto: software
  s.andar(1, 40)
  assert.equal(s.ctx.estado, 'movendo_nao_confirmado')
  s.beacon()
  assert.equal(s.ctx.estado, 'dirigindo')
  assert.equal(s.tipos().at(-1), 'confirmado_beacon')
  assert.equal(s.conta('nao_confirmada'), 0)
  assert.equal(s.fechadas, 1)
  console.log('OK 10: pergunta pendente se resolve sozinha quando o beacon aparece')
}

// ── 11. Contexto é JSON (sobrevive a reiniciar o app) ────────────────────────
{
  const s = simulador()
  s.andar(5, 40); s.parar(6); s.andar(1, 40)
  s.ctx = JSON.parse(JSON.stringify(s.ctx))
  s.responder('sim')
  assert.equal(s.ctx.estado, 'dirigindo')
  console.log('OK 11: contexto serializável retoma a pergunta depois de reiniciar')
}

console.log('TODOS OS TESTES DA ATRIBUIÇÃO PASSARAM')
