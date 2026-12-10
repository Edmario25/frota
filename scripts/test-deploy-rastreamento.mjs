// Testa o pacote deploy/rastreamento-2026-12-10 de ponta a ponta no PGlite,
// partindo do esquema anterior (sem as migrations do rastreamento).
//   PGLITE_PATH=... node scripts/test-deploy-rastreamento.mjs
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { prepararBanco } from './lib-rastreamento-sql.mjs'

const arq = (n) => readFile(new URL(`../deploy/rastreamento-2026-12-10/${n}`, import.meta.url), 'utf8')
const situacoes = (linhas) => Object.fromEntries(linhas.map((l) => [l.ordem, l.situacao]))

// ── 1. Pré-checagem → aplicar (duas vezes) → verificação ─────────────────────
{
  const { db, q, one } = await prepararBanco({ base: true })
  await db.exec(`CREATE SCHEMA supabase_migrations;
    CREATE TABLE supabase_migrations.schema_migrations(version text PRIMARY KEY, statements text[], name text);
    INSERT INTO supabase_migrations.schema_migrations(version, name) VALUES ('20261106000002', 'alojamento');`)

  let pre = await q(await arq('01-pre-checagem.sql'))
  let s = situacoes(pre)
  for (const l of pre.filter((l) => [1, 3, 4, 5, 6, 7, 8, 10].includes(l.ordem))) {
    assert.equal(l.situacao, 'ok', `pré-checagem ${l.ordem} ${l.item}: ${l.detalhe}`)
  }
  assert.equal(pre.filter((l) => l.ordem === 6 || l.ordem === 7).length, 15, 'uma linha por coluna')
  assert.equal(pre.find((l) => l.ordem === 2).detalhe, '20261106000002')
  assert.equal(s[9], 'PARE', 'PGlite não tem Storage')      // no Supabase real fica ok
  assert.equal(s[11], 'atenção', 'PGlite não tem pg_cron')

  await db.exec(await arq('02-aplicar.sql'))
  await db.exec(await arq('02-aplicar.sql'))                  // rodar de novo não quebra
  assert.equal((await one(`SELECT count(*)::int n FROM supabase_migrations.schema_migrations WHERE version LIKE '2026121000000%'`)).n, 4)
  assert.equal((await one(`SELECT name FROM supabase_migrations.schema_migrations WHERE version = '20261210000004'`)).name,
    'rastreamento_beacon_segundo_plano_hodometro')

  // Depois de aplicado, a pré-checagem acusa (não rodar de novo às cegas).
  pre = await q(await arq('01-pre-checagem.sql'))
  assert.equal(situacoes(pre)[1], 'PARE')
  assert.match(pre.find((l) => l.ordem === 1).detalhe, /20261210000001,20261210000002,20261210000003,20261210000004/)

  let ver = await q(await arq('03-verificacao.sql'))
  s = situacoes(ver)
  for (const n of [1, 2, 3, 4, 5, 6, 8, 9, 10]) assert.equal(s[n], 'ok', `verificação ${n}: ${ver.find((l) => l.ordem === n)?.detalhe}`)
  assert.equal(s[7], 'atenção')

  // 04-agendamentos com um pg_cron simulado (o PGlite não tem a extensão).
  await db.exec(`CREATE SCHEMA cron;
    CREATE TABLE cron.job(jobid serial, jobname text UNIQUE, schedule text, command text);
    INSERT INTO cron.job(jobname, schedule, command) VALUES ('alertas_frota_diario', '0 10 * * *', 'SELECT 1'),
                                                            ('frota-processar-pendentes', '*/5 * * * *', 'SELECT 2');
    CREATE FUNCTION cron.schedule(n text, s text, c text) RETURNS bigint LANGUAGE sql AS
      $$ INSERT INTO cron.job(jobname, schedule, command) VALUES (n, s, c) RETURNING jobid::bigint $$;
    CREATE FUNCTION cron.unschedule(n text) RETURNS boolean LANGUAGE plpgsql AS
      $$ BEGIN DELETE FROM cron.job WHERE jobname = n; IF NOT FOUND THEN RAISE EXCEPTION 'job % não existe', n; END IF; RETURN true; END $$;`)
  const ag = (await arq('04-agendamentos.sql')).replace(/^CREATE EXTENSION.*$/m, '')
  await db.exec(ag)
  await db.exec(ag)
  const jobs = await q(`SELECT jobname, schedule FROM cron.job ORDER BY jobname`)
  assert.deepEqual(jobs.map((j) => `${j.jobname} ${j.schedule}`), [
    'alertas_frota_diario 0 10 * * *',          // outros agendamentos intactos
    'frota_conferir_hodometro 17 * * * *',
    'frota_processar_pendentes */15 * * * *',
  ])
  ver = await q(await arq('03-verificacao.sql'))
  assert.equal(situacoes(ver)[7], 'ok')
  // E as funções rodam no banco resultante.
  assert.equal(Number((await one(`SELECT frota_conferir_hodometro() n`)).n), 0)
  await q(`SELECT frota_processar_pendentes()`)
  await db.close()
  console.log('OK 1: pré-checagem, aplicar (2x, histórico registrado), verificação e agendamentos de ponta a ponta')
}

// ── 1b. Coluna faltando aparece na própria linha; CNH só avisa ──────────────
{
  const { db, q } = await prepararBanco({ base: true })
  await db.exec(`ALTER TABLE employees DROP COLUMN acesso_app_motorista; DROP TABLE employee_dados_rh;`)
  const pre = await q(await arq('01-pre-checagem.sql'))
  const linha = (item) => pre.find((l) => l.item === item)
  assert.equal(linha('coluna employees.acesso_app_motorista').situacao, 'PARE')
  assert.match(linha('coluna employees.acesso_app_motorista').detalhe, /^FALTA — /)
  assert.equal(linha('coluna employee_dados_rh.cnh_vencimento').situacao, 'atenção')
  assert.equal(linha('coluna employees.nome').situacao, 'ok')
  await assert.rejects(db.exec(await arq('02-aplicar.sql')), /Faltam pré-requisitos no banco: employees.acesso_app_motorista/)
  await db.close()
  console.log('OK 1b: pré-checagem mostra cada coluna faltante; 02 recusa sem ela; sem a tabela de RH só avisa')
}

// ── 2. Faltando pré-requisito: nada é aplicado ──────────────────────────────
{
  const { db, one } = await prepararBanco({ base: true })
  await db.exec(`DROP TABLE heavy_vehicle_inspections;`)
  await assert.rejects(db.exec(await arq('02-aplicar.sql')), /Faltam pré-requisitos no banco: public.heavy_vehicle_inspections/)
  await db.exec('ROLLBACK').catch(() => {})
  assert.equal((await one(`SELECT to_regclass('public.frota_posicoes') t`)).t, null, 'transação desfeita')
  await db.close()
  console.log('OK 2: sem pré-requisito, o 02 para no início e não deixa nada pela metade')
}

console.log('TODOS OS TESTES DO PACOTE DE DEPLOY PASSARAM')
