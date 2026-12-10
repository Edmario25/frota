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

## Como aplicar (quando aprovar)

1. **Banco**: rodar a migration `20261210000001_rastreamento_proprio_posicoes.sql` no
   SQL editor (idempotente). Antes, em homologação se houver.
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
- O app começa a jornada pelo veículo atribuído (`vehicles.responsavel_id`). Check-in
  por QR do veículo ainda não existe no App Motorista (pendência).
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

# Fila offline do app (Node 22.18+).
node scripts/test-rastreamento-fila.mjs

# Gateway: CRCs, pacotes oficiais de exemplo GT06/Teltonika, TCP ponta a ponta.
cd services/tracker-gateway && npm test
```
