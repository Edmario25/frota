# Rastreamento próprio (substitui o Traccar)

Branch: `feature/rastreamento-app-offline`. Nada disso está aplicado em produção.

## Por que

1. **Custo**: o cliente não quer comprar rastreador compatível com Traccar para cada veículo.
   Agora o **celular do motorista é o rastreador** (App Motorista), e para quem quiser
   equipamento físico há suporte direto a GT06/J16 (barato) e Teltonika, sem servidor Traccar.
2. **Obra sem sinal de operadora**: GPS é satélite e funciona sem rede. O app e os
   rastreadores **guardam as posições** e enviam em lote quando o sinal volta; o
   servidor processa pela **hora do GPS**, não pela hora de chegada.

Inspiração: o modelo de apps de campo como o Simova — coleta no aparelho, armazenamento
local e sincronização posterior. Nenhum código ou protocolo deles foi usado.

## Arquitetura

```
App Motorista (celular) ──HTTPS──► RPC frota_app_enviar_posicoes ─┐
Rastreador GT06  ──TCP 5023──┐                                     │
Rastreador Teltonika ─TCP 5027┴► services/tracker-gateway ─► RPC frota_gateway_registrar_posicoes
Traccar (transição) ─► edge fn velocidade-rastreador ─► RPC frota_legado_registrar_posicoes
                                                                   ▼
                                                    public.frota_posicoes (fonte única)
                                                                   ▼
                                    frota_processar_posicoes (por veículo, em ordem de device_time)
                                       ├─ zonas de velocidade (sms_registrar_amostra_veiculo → passagem/infração)
                                       ├─ km  → vehicles.quilometragem_atual (ciclo de km pelo trigger existente)
                                       └─ horímetro (só rastreador com ignição) → vehicles.horimetro_atual
```

### Banco — `supabase/migrations/20261210000001_rastreamento_proprio_posicoes.sql`

| Objeto | Para quê |
|---|---|
| `frota_posicoes` | Todas as posições. `ponto_uid` UNIQUE deduplica reenvio. `origem` = app / gt06 / teltonika / traccar_legado. `atrasado` (gerada) = chegou > 2 min depois de medida. |
| `frota_rastreamento_sessoes` | Jornada do app. O **id nasce no celular**, então a jornada pode começar sem sinal. |
| `frota_rastreadores` | IMEI → veículo (um rastreador ativo por veículo). |
| `frota_rastreamento_estado` | Última posição usada no km e a sobra em metros/segundos. |
| `frota_app_enviar_posicoes(p_sessao, p_pontos)` | Lote do app (≤ 500). Confere que o usuário é motorista com acesso ao app e que o veículo era dele **na abertura da jornada**. Devolve `aceitos`, `duplicados` e `descartados` (com motivo). |
| `frota_gateway_registrar_posicoes` | Entrada do gateway (só service role). IMEI novo é cadastrado sem veículo. |
| `frota_legado_registrar_posicoes` | Cópia do Traccar, só registro (não mexe em km/velocidade). |
| `frota_processar_posicoes` | Motor: zonas + km + horímetro, em ordem de `device_time`. |
| `sms_registrar_amostra_veiculo` | Núcleo do motor de zonas por veículo. `sms_registrar_amostra_rastreador` (Traccar) virou um invólucro dele, com o mesmo comportamento. |
| `sms_fechar_evento_velocidade` | Agora atribui a infração ao **motorista da jornada** que cobria o instante; sem jornada, ao responsável do veículo (regra antiga). |
| `frota_limpar_posicoes(dias)` | Retenção (padrão 180 dias, mínimo 30). Agendar quando quiser. |

Regras de qualidade: precisão > 100 m é descartada na entrada; > 50 m não soma km;
> 30 m não vale para zona; salto implícito > 200 km/h não soma km; deriva de GPS
parado (< 3 km/h e < 20 m) não soma km; km só entra em inteiros e a sobra fica guardada;
salto > 5.000 km numa rodada é ignorado (mesma trava do Traccar).

**Pontos atrasados**: o app envia sempre do mais antigo para o mais novo, então um dia
inteiro sem sinal chega em ordem e é processado normalmente (passagem com `detectado_em`
= hora do GPS). Um ponto **mais antigo que o último já processado** (raro: dois aparelhos
no mesmo veículo, relógio errado) é guardado e aparece no trajeto, mas não entra em km nem
em velocidade (`processamento = 'fora_de_ordem'`).

Permissões: leitura de posições/jornadas segue `can_access_vehicle_record` (quem vê o
veículo vê o trajeto) e o motorista vê as próprias. Ninguém grava direto na tabela.
Rastreadores: leitura e escrita para admin ou `frota.editar`.

### App Motorista

- Plugin `@capacitor-community/background-geolocation@1.3.2` (MIT, mantido pela
  comunidade Capacitor, compatível com Capacitor 3–8; o app está em Capacitor 6). Ele roda
  um **serviço em primeiro plano** com notificação fixa — é o que o Android exige para
  localização com a tela apagada. Alternativas pagas (Transistorsoft) foram descartadas pelo custo.
- `src/lib/rastreamento/fila.ts` — fila e sincronização (testáveis no Node).
  Coleta: ponto a cada 50 m em movimento (no máximo 1 a cada 5 s, o que dá amostras para
  as zonas) e a cada 15 s parado; localização simulada (mock) é ignorada e avisada.
- `armazemIndexedDb.ts` — IndexedDB (sobrevive a fechar o app e reiniciar o celular;
  localStorage não comportaria). Limite 7 dias / 50 mil pontos.
- Envio em lotes de 500, a cada 30 s e ao voltar a rede, com backoff (5 s → 5 min). Só
  apaga o que o servidor confirmou. Recusa definitiva (veículo não vinculado) tira a
  jornada da fila sem travar as outras.
- `jornada.ts` — liga em **Iniciar jornada** (Início do app, veículo atribuído ao
  motorista) e desliga em **Encerrar jornada**. Retoma sozinho se o app/celular reiniciar.
- Card `RastreamentoJornadaCard`: status, pontos pendentes, última sincronização, aviso
  de economia de bateria (plugin nativo local `OtimizacaoBateriaPlugin.java`) e
  **consentimento LGPD** na primeira vez.
- APK sobe para **1.2 (versionCode 3)**.

### Web

- **Frota → Trajeto do veículo**: escolhe veículo e dia; desenha o trajeto e marca
  tracejado em laranja o que foi coletado sem sinal (com “chegaram até X h depois”).
- **Configurações → Rastreadores**: IMEI → veículo, apelido, ativo, último contato.
  A aba do Traccar ficou como “legado”.

### Gateway — `services/tracker-gateway`

Ver o README da pasta. Node 24 sem dependências, Docker pronto.
GT06/J16 na **TCP 5023**; Teltonika Codec 8/8E na **TCP 5027**; saúde em 8080 (local).
Teltonika só recebe ACK depois que o banco gravou (o aparelho reenvia se não vier);
GT06 não tem ACK de posição, então o gateway segura em memória e reenvia se o banco cair.

## Vínculo celular ↔ veículo (carona, estacionado, beacon)

Problema: o GPS é do celular. O motorista estaciona, pega carona com um colega com o
celular no bolso, e o trajeto do colega viraria KM e infração do veículo parado.

Cada ponto do app sai com uma **atribuição** (`frota_posicoes.atribuicao`):

| atribuição | quando | KM / zonas / infrações |
|---|---|---|
| `confirmada` | celular no veículo (dirigindo, check-in, "Sim", beacon presente) | contam |
| `nao_confirmada` | celular voltou a andar depois de estacionar e ninguém respondeu ainda | gravado, **não** conta até resolver |
| `pessoal` | motorista fora do veículo (a pé, carona, "Não", beacon longe) | nunca conta |

Pontos `nao_confirmada` seguram o processamento do veículo (KM/zonas vão em ordem) até
virarem `confirmada`/`pessoal` — pelo app (eventos) ou pelo gestor (alerta). Sem
resolução em `rastreamento_prazo_confirmacao_h` (padrão 24 h) eles expiram como fora do
veículo e a fila anda. Pontos antigos (sem a coluna) contam como `confirmada`.

### Regras no app (`src/lib/rastreamento/atribuicao.ts`)

1. **Check-in**: botão "Iniciar jornada · PLACA" (veículo atribuído) ou **ler o QR** colado
   no veículo (qualquer veículo). Com "Exigir QR Code na saída" ligado, só o QR vale — o
   servidor também recusa o atalho.
2. **Estacionado**: sem sair de 50 m por `parada_min` (padrão 5 min) → evento
   `estacionado`, a vaga é guardada e o trajeto **pausa** (pontos `pessoal`).
3. **Voltou a andar** (≥ 15 km/h e > 50 m da vaga — a pé não dispara): pergunta
   **"Você está dirigindo o veículo PLACA?"** na tela e na notificação, com
   [Sim, continuar] e [Não, estou em outro veículo / a pé].
   - Sim → o trecho desde o início do movimento vira `confirmada` (de trás para frente).
   - Não → o trecho vira `pessoal`; o veículo continua na vaga. Não pergunta de novo até
     o celular voltar para perto (≤ 100 m) da vaga.
   - Sem resposta em `resposta_min` (padrão 10 min): se estiver a mais de
     `raio_carona_m` (padrão 300 m) da vaga → **carona presumida** (`pessoal` + alerta);
     se estiver perto → alerta **sem resposta** ao gestor e o trecho segue esperando.
4. Botão **"Estou dirigindo"** sempre que não estiver em "dirigindo": volta a contar a
   partir daquele momento (não confirma o que ficou para trás como pessoal).
5. **Encerramento automático**: estacionado por `encerrar_parado_h` (padrão 4 h) ou, se
   houver `fim_turno`, quando o veículo estacionar depois desse horário (nunca no meio de
   uma condução). Aviso 15 min antes (tela + notificação) e aviso ao reabrir o app.
6. **Activity Recognition** (Android "está em veículo / a pé"): **pendente**. Não há plugin
   mantido para Capacitor 6; exigiria plugin Java próprio com a Google Play Services
   Activity Recognition API e teste em aparelho (não há SDK Android nesta máquina). A
   velocidade do GPS (≥ 15 km/h = veículo) cumpre o papel por enquanto.

### Beacon Bluetooth (opcional, por veículo)

Cadastro em **Configurações → Rastreadores → Beacons Bluetooth dos veículos**
(`frota_veiculo_beacons`). Veículo com beacon cadastrado e ativo usa o beacon
automaticamente — não há chave geral.

- Beacon visto há ≤ 2 min → pontos `confirmada`, sem perguntar. Saindo da vaga com o
  beacon visto há ≤ 45 s → confirma na hora; entre 45 s e 2 min o trecho fica pendente
  até o próximo scan.
- Beacon sumido há > 2 min → `pessoal` (evento `beacon_perdido`), **sem perguntar**.
  Os até 2 min de tolerância depois de sair do veículo podem contar como dirigindo.
- Beacon voltou → `confirmado_beacon`, inclusive resolvendo uma pergunta pendente.
- Beacon sem sinal por 2 h, ou nunca visto com o veículo andando 10 min → volta para a
  pergunta (camada de software) e manda **um** alerta "beacon sem sinal" ao gestor.
- Bluetooth desligado/negado no celular → camada de software (pergunta), com aviso no card.

Scan com a **tela apagada e o app em segundo plano**: o Android (8.1+) só entrega scans
com filtro, então o APK traz um plugin nativo próprio, `ScannerBeacon`
(`capacitor-motorista/android/.../ScannerBeaconPlugin.java`), que monta o filtro no
Android: iBeacon por *manufacturer data* da Apple (0x004C, prefixo `02 15` + UUID +
major + minor, com máscara), Eddystone-UID por *service data* 0xFEAA (quadro 00 +
namespace + instância) e MAC pelo endereço. Modo de baixo consumo (o Android ouve
~0,5 s a cada 5 s), reiniciado a cada 10 min. O `@capacitor-community/bluetooth-le` 6.1
(MIT, compatível com Capacitor 6) fica para pedir as permissões e como reserva sem filtro
(só tela ligada) se o APK não tiver o plugin nativo. O JS confere de novo o anúncio
(UUID/major/minor e, se cadastrado, o MAC) antes de aceitar.

#### Comprar e instalar o beacon

**Formatos aceitos**: **iBeacon** (o mais comum no Mercado Livre, ex.: módulos com chip
nRF51822) e **Eddystone-UID**. Os dois funcionam com a tela apagada.

**Não servem**: etiquetas "localizador" tipo AirTag / Find My / Google Encontre Meu
Dispositivo (UGREEN, Apple, Samsung SmartTag…). Elas trocam o endereço e o conteúdo do
anúncio o tempo todo por privacidade e não deixam configurar UUID/major/minor.

**Conferir antes de comprar**

- Bluetooth Low Energy **4.0 ou superior**, anúncio **iBeacon** (ou Eddystone-UID).
- **App de configuração** do fabricante (ex.: BeaconSET, KBeacon, Feasy Beacon) que
  permita **trocar UUID, major e minor**, o **intervalo de anúncio** e a **potência**.
  Sem isso não dá para separar um veículo do outro — pergunte ao vendedor qual app usa.
- **Bateria**: tipo e duração com o intervalo de 500–1000 ms — **CR2032** (~1–2 anos),
  **CR2477** (~2–4 anos) ou alimentação **12 V / USB** pela tomada do veículo (sem troca).
- **Caixa vedada IP65 ou melhor** para máquinas e caminhões de obra (poeira, lavagem).
  Módulos "pelados" (só a placa) precisam de caixa.
- Faixa de preço: R$ 30–80 (CR2032) / R$ 60–150 (IP65, 12 V).

**Configurar cada beacon (antes de colar no veículo)**

- **Beacons de fábrica vêm com o mesmo UUID e o mesmo major/minor** (ex.: o UUID
  `FDA50693-A4E2-4FB1-AFCF-C6EB07647825`, major 10001, minor 19641, comum no nRF51822).
  Se dois veículos ficarem iguais, o app não sabe qual é qual. Mantenha um UUID para a
  frota toda e dê a cada beacon um **major/minor único** (ex.: major 1, minor = número
  do veículo). No Eddystone, mesmo namespace e **instância única**.
- Intervalo de anúncio **500–1000 ms**; potência média (alcance ~10–20 m: cobre a cabine
  sem pegar o celular de quem está a 50 m).
- Troque a senha de configuração padrão do beacon, se o app permitir.
- Anote UUID, major, minor (e o MAC, opcional) numa etiqueta no próprio beacon.

**Onde instalar**

- Dentro da cabine, perto do motorista: atrás do painel, sob o banco do motorista ou no
  console. Evite caixas metálicas fechadas e o assoalho do lado de fora (blindam o sinal).
- Máquinas: dentro da cabine, fixado com fita dupla-face 3M VHB ou abraçadeira; nunca no
  compartimento do motor (calor).
- Um beacon por veículo; não reutilize o mesmo identificador em dois veículos.

**Como cadastrar**

1. Tenha em mãos o **UUID + major + minor** do iBeacon (MAC opcional: amarra também ao
   aparelho físico) ou o **namespace (20 hex) e a instância (12 hex)** do Eddystone-UID.
2. Na web: Configurações → Rastreadores → Beacons Bluetooth → veículo, formato,
   identificação → **Salvar beacon**.
3. Vale a partir da próxima jornada naquele veículo. No App Motorista o card mostra
   "Beacon do veículo: visto há X".
4. Teste: inicie a jornada, afaste-se 30 m a pé por 3 min — o card deve passar a "Longe do
   veículo"; volte e o status deve voltar sozinho.

### Banco — `20261210000002_rastreamento_atribuicao_veiculo.sql`

- `fleet_config.rastreamento_*`: exigir QR, parada (min), resposta (min), raio de carona
  (m), encerrar parado (h), fim do turno, prazo para conferir (h).
- `frota_posicoes.atribuicao`; `frota_rastreamento_sessoes.checkin_metodo` e
  `encerramento_motivo`.
- `frota_veiculo_beacons`, `frota_rastreamento_eventos`, `frota_rastreamento_alertas`.
- `frota_app_enviar_posicoes(p_sessao, p_pontos, p_eventos)` (a versão de 2 parâmetros sai;
  app antigo **1.2** continua funcionando porque o 3º parâmetro tem padrão).
- `frota_app_config_rastreamento(vehicle_id)`: parâmetros + placa + beacon (o app guarda
  para usar offline).
- `frota_resolver_alerta_rastreamento(alerta, 'confirmada'|'pessoal'|'ciente')`: gestor
  (admin ou `frota.editar`).
- `frota_processar_pendentes()`: reprocessa veículos com trechos que expiraram. **Agendar**
  (pg_cron a cada 15 min, como service role):
  ```sql
  select cron.schedule('frota-processar-pendentes', '*/15 * * * *',
                       $$select public.frota_processar_pendentes()$$);
  ```

## Veículo emprestado, jornadas concorrentes e veículo sem jornada

Migration `20261210000003_rastreamento_jornadas_concorrentes_avistamentos.sql`.

- **Emprestado**: o beacon identifica o veículo, não a pessoa. Quem pega o veículo
  emprestado (B) inicia a jornada lendo o **QR** ou tocando em **"Iniciar jornada neste
  veículo?"** quando o app vê o beacon (check-in `beacon`). Vale para qualquer veículo da
  frota; o atalho do veículo atribuído continua só para o responsável. **CNH vencida**
  (`employee_dados_rh.cnh_vencimento`, cadastro de RH) impede iniciar; sem data cadastrada não bloqueia.
  Pontos, KM do trecho e infrações ficam com B (a infração usa o motorista da jornada
  aberta naquele instante).
- **Duas jornadas no mesmo veículo**: a **mais nova vale**. A anterior é encerrada no
  início da nova (`encerramento_motivo = 'substituida'`), inclusive quando a anterior chega
  depois por estar offline; os pontos dela depois da troca ficam `pessoal`; o gestor recebe
  o alerta **jornada_substituida** (não quando é o mesmo motorista reabrindo); o app do
  motorista anterior recebe `sessao_substituida` na próxima sincronização, encerra a jornada
  e avisa "Outro motorista iniciou jornada no veículo".
  Limitação: pontos do anterior que o servidor já processou antes de a jornada nova chegar
  (celular de B offline) continuam contando.
- **Veículo andando sem jornada**: sem jornada aberta, o app (aberto) procura os beacons da
  frota toda (`frota_app_beacons_frota`). Ao ver um, sugere a jornada e guarda o
  avistamento com a velocidade do GPS numa fila offline (`frota_app_registrar_avistamentos`).
  Veículo a ≥ 15 km/h sem nenhuma jornada naquele momento → alerta **em_uso_sem_jornada**
  ao gestor (no máximo 1 a cada 2 h por veículo). Limitações: só detecta se o celular de
  alguém com o App Motorista estiver no veículo com o app aberto (sem jornada não há serviço
  em segundo plano); veículo sem beacon e sem rastreador físico, dirigido por quem não tem o
  app, continua invisível.
- **Web**: cada trecho do trajeto tem a cor do motorista, com legenda (nome e km de cada
  um); cinza continua sendo fora do veículo; tracejado, coletado sem sinal.

## Beacon com o app fechado e conferência de hodômetro

Migration `20261210000004_rastreamento_beacon_segundo_plano_hodometro.sql` e APK 1.4.

- **Beacon com o app fechado** (Android 8+): sem jornada aberta, o app entrega ao próprio
  Android a lista de beacons da frota (`startScan` com `PendingIntent`). O chip de Bluetooth
  procura e acorda o app (`BeaconReceiver`) só quando vê um deles, mesmo fechado e com a
  tela apagada; religa depois de reiniciar o celular. A cada minuto por veículo: pega uma
  posição com velocidade, grava o avistamento, tenta enviar na hora e mostra a notificação
  "Iniciar jornada no veículo X?" (ou "andando sem jornada"). O envio sem login usa um
  **token do aparelho** (`frota_app_avistamentos_por_token`), que só registra avistamentos,
  é revogado no logout e vale para no máximo 3 aparelhos por motorista. Sem rede, fica no
  celular e sobe no próximo avistamento ou quando o app abrir. Com jornada aberta, desliga.
  Precisa de **"Permitir localização o tempo todo"** (o app mostra o botão).
- **KM do painel**: ao iniciar e ao encerrar a jornada o app pede o hodômetro, com foto
  opcional (bucket privado `rastreamento-km`; sem sinal a foto fica no celular e sobe
  depois). Configurável: obrigatório, opcional ou não pedir. Avisa se o KM digitado for
  menor que o último conhecido ou muito acima.
- **Conferência de hodômetro** (`frota_conferir_hodometro`, pg_cron de hora em hora):
  junta as leituras de abastecimento, checklist, inspeção de pesados, manutenção e da
  jornada (`frota_leituras_hodometro`). Para cada par seguido, compara o que o hodômetro
  andou com o KM rastreado no intervalo (só trechos confirmados, dentro da mesma jornada
  ou do mesmo rastreador; o salto entre jornadas não conta). Se a diferença passar de
  max(tolerância km, tolerância % do trecho) → alerta **km_sem_jornada** "X km sem jornada
  entre ... e ...". KM que volta ou que andou mais que 130 km/h no intervalo fica como
  `hodometro_inconsistente`, sem alerta. Espera o prazo de confirmação + 6 h (mínimo 24 h)
  depois da segunda leitura, para dar tempo de chegarem jornadas gravadas sem sinal. Só
  confere leituras a partir de `rastreamento_conferir_km_desde` (data em que a migration foi
  aplicada), para não alertar o passado sem rastreamento. Histórico em
  `frota_hodometro_conferencias`.
- Limitações: precisa de testar o scan com o app fechado em celulares reais (Xiaomi e
  alguns Samsung podem matar o app mesmo assim; o consumo de bateria precisa ser medido);
  abastecimento e manutenção só têm data, então a leitura é situada ao meio-dia (ou na hora
  do lançamento, se lançado no mesmo dia); a conferência diz quantos km e entre quando, mas
  não por onde.

## Como aplicar (quando aprovar)

1. **Banco**: rodar as migrations `20261210000001_rastreamento_proprio_posicoes.sql`,
   `20261210000002_rastreamento_atribuicao_veiculo.sql` e
   `20261210000003_rastreamento_jornadas_concorrentes_avistamentos.sql` e
   `20261210000004_rastreamento_beacon_segundo_plano_hodometro.sql`, nesta ordem, no SQL editor
   (idempotentes). Antes, em homologação se houver. Depois agendar
   `frota_processar_pendentes()` (acima).
2. **Edge function** `velocidade-rastreador`: publicar a nova versão (só acrescenta a cópia
   para `frota_posicoes`; se a migration não estiver aplicada, segue funcionando sem a cópia).
3. **APK**: em uma máquina com Android Studio/SDK:
   ```bash
   cd capacitor-motorista && npm install && npm run build && npx cap sync android
   cd android && ./gradlew assembleRelease
   ```
   (precisa da chave em `release/`; ver `capacitor-motorista/release/LEIA-ME.md`).
4. **Gateway** (só se for usar rastreador físico): no servidor de produção,
   `services/tracker-gateway/.env` com `SUPABASE_URL` e `SUPABASE_SERVICE_ROLE_KEY`, e
   `docker compose up -d --build`. **Abrir no firewall/provedor as portas TCP 5023 e 5027**.
   Nginx não precisa ficar na frente (os rastreadores falam TCP puro); se quiser, use o
   módulo `stream {}` do Nginx, não o `http {}`.

## Transição e desligamento do Traccar (Fase 3)

1. Aplicar a migration e publicar a edge function: o Traccar continua mandando em km e
   velocidade e passa a copiar o trajeto para `frota_posicoes` (`traccar_legado`).
2. Subir o gateway. Apontar **um** rastreador de teste para o gateway (porta 5023/5027),
   vincular em Configurações → Rastreadores e **remover o `traccar_device_id`** desse
   veículo (senão km conta duas vezes: Traccar + gateway).
3. Validar em campo por 1–2 semanas: trajeto, km do mês, passagens nas zonas, reenvio
   depois de período sem sinal.
4. Migrar os demais rastreadores (mesmo passo 2 por veículo).
5. Quando nenhum veículo tiver `traccar_device_id`: desligar o agendamento da
   `velocidade-rastreador`, desligar o servidor Traccar. O código do Traccar
   (`traccar-proxy`, `velocidade-rastreador`, `useTraccar*`, abas) pode sair numa limpeza
   posterior — **não foi removido nesta entrega**.

## Limitações conhecidas

- **Só Android**. iOS fora do escopo (o app é só Android hoje).
- O Android ainda pode encerrar o app em aparelhos com economia de bateria agressiva
  (Xiaomi/MIUI, alguns Samsung). O card pede a liberação; em último caso o motorista
  precisa abrir o app de novo — a jornada retoma sozinha, mas o intervalo fica sem pontos.
- Se o motorista forçar parada do app ou desligar o GPS, não há como coletar.
- Rastreamento pelo **navegador** (/app no Chrome) só coleta com a tela aberta.
- QR lido **sem rede e sem cache**: a jornada começa sem placa; o servidor confere o
  veículo quando sincronizar (QR inválido → jornada descartada).
- Carona presumida é definitiva para o KM: o gestor vê o alerta, mas "conta KM" só existe
  para "sem resposta" (os pontos de carona já foram processados como fora do veículo).
- Com beacon, até 2 min de caminhada depois de sair do veículo podem contar como
  dirigindo (tolerância para falhas de leitura do Bluetooth).
- O plugin nativo `ScannerBeacon` foi escrito sem compilar (não há SDK Android nesta
  máquina): o primeiro build do APK 1.4 precisa confirmar que compila e um teste em campo
  com a tela apagada.
- O relógio de 30 s (parada, prazo de resposta, encerramento) roda no WebView; com o app
  morto pela economia de bateria, as regras retomam quando o app volta.
- Activity Recognition: pendente (ver acima).
- Se o login cair (usuário sai do app), a coleta para; os pontos ficam na fila.
- Velocidade de GPS de celular não é medição aferida: as zonas devem começar em
  `observacao`, como já recomendado no módulo de velocidade.
- O GT06 sem banco disponível segura no máximo 200 mil pontos em memória; reiniciar o
  gateway nesse momento perde o que estava retido.
- Trajeto na web é um desenho simples (sem mapa de fundo) + link para o OpenStreetMap.
  Mapa interativo (Leaflet) fica como melhoria.

## Testes

```bash
# Banco (PGlite): lote do app, dedupe, permissões, descartes, fora de ordem,
# troca de responsável offline, zonas/infração com hora do GPS, km, gateway, legado.
PGLITE_PATH=<...>/node_modules/@electric-sql/pglite/dist/index.js node scripts/test-rastreamento-sql.mjs

# Atribuição no banco: carona, Sim retroativo, alertas, expiração, QR, beacon.
PGLITE_PATH=... node scripts/test-rastreamento-atribuicao-sql.mjs
# (os testes antigos também rodam com a migration nova: COM_ATRIBUICAO=1)

# Fila offline do app (Node 22.18+), máquina de estados e leitura de beacons.
node scripts/test-rastreamento-fila.mjs
node scripts/test-rastreamento-atribuicao.mjs
node scripts/test-rastreamento-beacon.mjs
node scripts/test-rastreamento-avistamentos.mjs
node scripts/test-rastreamento-km.mjs

# Gateway: CRCs, pacotes oficiais de exemplo GT06/Teltonika, TCP ponta a ponta.
cd services/tracker-gateway && npm test
```

## Tela "Rastreamento" (Frota)

Substitui a antiga "Sincronização GPS" do Traccar (`TraccarSyncPanel`, que ficou sem uso).
Para cada veículo ativo mostra: situação (em jornada / estacionado / sem jornada), motorista
da jornada aberta, última posição e há quanto tempo, aviso quando a jornada está aberta e o
celular não envia pontos há 30 min ou mais, KM do mês (`frota_km_rastreado`, só confirmado),
combustível e eficiência do mês, beacon cadastrado e alertas abertos. Os botões levam ao
painel de trajeto (dia de hoje) e aos trechos para conferir. Nada nessa tela chama o Traccar
nem altera o cadastro do veículo.

A aba "GPS / Traccar (legado)" de Configurações fica escondida; abre em `/configuracoes?traccar`.
O código do Traccar (edge functions, `traccar_device_id`) continua no projeto.
