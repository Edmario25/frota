# Colocar no ar o rastreamento próprio (10/12/2026)

Branch `feature/rastreamento-app-offline`. O Traccar continua ligado; nada aqui o desliga.

Arquivos desta pasta, na ordem:

| Arquivo | O que faz | Muda o banco? |
|---|---|---|
| `01-pre-checagem.sql` | Confere se o banco está pronto | Não |
| `02-aplicar.sql` | As 4 migrations, o histórico e os agendamentos, numa transação | **Sim** |
| `03-verificacao.sql` | Confere o que foi criado | Não |
| `04-agendamentos.sql` | Só se o pg_cron estava desligado | Sim (agendamentos) |

O `02-aplicar.sql` é gerado por `node scripts/gerar-deploy-rastreamento.mjs` a partir de
`supabase/migrations/20261210000001..4`. O pacote inteiro foi testado de ponta a ponta com
`node scripts/test-deploy-rastreamento.mjs`.

## a) Backup (antes de tudo)

Na VPS, por SSH (troque `supabase-db` pelo nome do container do banco, se for outro:
`docker ps --format '{{.Names}}' | grep db`):

```bash
mkdir -p ~/backups
docker exec supabase-db pg_dump -U postgres -d postgres -Fc > ~/backups/antes-rastreamento-2026-12-10.dump
ls -lh ~/backups/antes-rastreamento-2026-12-10.dump
```

O arquivo precisa ter tamanho parecido com os backups anteriores (não pode ser 0 nem poucos KB).
Se você já tem uma rotina de backup, rode-a agora e confira que terminou.

## b) Pré-checagem

No Supabase Studio da VPS → **SQL Editor** → cole o conteúdo de `01-pre-checagem.sql` → **Run**.

- Todas as linhas `ok` → siga.
- Linha 11 (`pg_cron`) com `atenção` → pode seguir; depois do passo c rode o `04-agendamentos.sql`.
- Linha `coluna employee_dados_rh.cnh_vencimento` com `atenção` → pode seguir (só não bloqueia CNH vencida).
- As linhas 6 e 7 mostram **uma coluna por linha**; um `PARE` ali diz exatamente qual coluna falta.
- Linha 2 com "sem tabela de histórico" é normal se as migrations sempre foram pelo SQL Editor.
- Qualquer `PARE` → não siga; mande o resultado.

## c) Aplicar

SQL Editor → cole o `02-aplicar.sql` **inteiro** → **Run**. Ele roda numa transação: ou entra
tudo, ou nada. Leva poucos segundos. Mensagem esperada: `Success. No rows returned`.

Se der erro, nada foi aplicado — mande a mensagem de erro.

## d) Verificação

SQL Editor → `03-verificacao.sql` → **Run**. Esperado:

- linhas 1 a 6 e 8 com `ok` (tabelas, RLS, funções, view, configurações, histórico, bucket);
- linha 7 (`agendamentos`) com `ok` e `frota_conferir_hodometro (17 * * * *), frota_processar_pendentes (*/15 * * * *)`.
  Se vier `atenção`, rode o `04-agendamentos.sql` e repita a verificação;
- linhas 9 e 10 são informativas: a 10 mostra quantos veículos o Traccar atualizou na última hora
  (deve continuar igual a antes). A 9 começa em zero e passa a contar quando a função
  `velocidade-rastreador` nova estiver publicada (passo e) e quando o APK 1.4 estiver em uso.

## e) Função `velocidade-rastreador` (Edge Function)

No Supabase auto-hospedado, as funções ficam na pasta `volumes/functions` do docker do
Supabase. Da pasta do projeto no seu computador (troque usuário, IP e o caminho do Supabase na VPS):

```bash
scp -r supabase/functions/velocidade-rastreador usuario@IP-DA-VPS:/caminho/do/supabase/docker/volumes/functions/
```

Na VPS:

```bash
cd /caminho/do/supabase/docker
docker compose restart functions
docker compose logs --tail=50 functions
```

Nos logs não pode aparecer erro de import/boot. A versão nova só acrescenta a cópia das
posições do Traccar para `frota_posicoes`; o resto continua igual.

## f) APK 1.4 do App Motorista

Num computador com Android Studio:

1. `git fetch && git checkout feature/rastreamento-app-offline`
2. `cd capacitor-motorista && npm install && npm run build && npx cap sync android`
3. Android Studio → abrir `capacitor-motorista/android` → **Build → Generate Signed App Bundle / APK → APK → release**, com a chave que você já usa (`capacitor-motorista/release/LEIA-ME.md`).
4. Confira versão **1.4 (versionCode 5)**. Instale num celular de teste antes de distribuir.

Teste mínimo no celular: iniciar jornada (pede o KM do painel), andar um pouco, encerrar; sem
jornada, chegar perto de um veículo com beacon (aparece "Iniciar jornada neste veículo?");
com o app fechado, a notificação do beacon (depois de "Permitir localização o tempo todo").

## g) Sistema web

As telas novas (trajeto com cor por motorista, alertas, configurações de KM do painel,
tolerância e beacons) só aparecem depois do deploy do frontend web. Faça o deploy da branch
como de costume (build do Vite + imagem Docker/Nginx). Sem esse deploy, o banco novo funciona
normalmente com o sistema web atual.

## h) Se algo der errado

- **Erro no passo c**: nada foi aplicado (transação). Mande o erro.
- **Problema depois de aplicado**: o mais seguro é restaurar o backup do passo a. Atenção: isso
  desfaz também tudo o que foi gravado no sistema depois do backup.

  ```bash
  docker exec -i supabase-db pg_restore -U postgres -d postgres --clean --if-exists < ~/backups/antes-rastreamento-2026-12-10.dump
  ```

- Para só parar os agendamentos novos (sem restaurar nada):

  ```sql
  SELECT cron.unschedule('frota_processar_pendentes');
  SELECT cron.unschedule('frota_conferir_hodometro');
  ```

- A função `velocidade-rastreador` antiga pode voltar copiando a versão da branch `main`
  para `volumes/functions` e reiniciando o container `functions`.
