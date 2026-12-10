# Gateway de rastreadores (GT06 e Teltonika)

Servidor TCP próprio que substitui o Traccar. Recebe os rastreadores físicos,
decodifica, confirma ao aparelho e grava em `frota_posicoes` pela RPC
`frota_gateway_registrar_posicoes` (Supabase, service role). Zonas de
velocidade, km e horímetro são processados no banco, igual às posições do app.

| Protocolo | Modelos | Porta |
|---|---|---|
| GT06 (Concox) | GT06, GT06N, J16 e clones | 5023 |
| Teltonika Codec 8 / 8E | FMC920, FMC130, FMB920… | 5027 |

Saúde: `http://127.0.0.1:8080/` (JSON com conexões, pontos e erros).

## Rodar

```bash
cd services/tracker-gateway
npm test                      # 16 testes, sem dependências
cp .env.example .env          # preencher (fica fora do git)
docker compose up -d --build
```

Sem Docker: `SUPABASE_URL=… SUPABASE_SERVICE_ROLE_KEY=… node src/index.ts` (Node ≥ 22.18).

## Configurar o rastreador

- **GT06/J16** (SMS): `SERVER,0,<ip-ou-dominio>,5023,0#` e `GMT,E,0,0#` (hora em UTC).
  Para guardar pontos sem sinal e reenviar: a maioria dos J16 faz por padrão
  (flag de reenvio no pacote 0x22); confira o manual do modelo.
- **Teltonika** (Configurator ou SMS): servidor `<ip-ou-dominio>`, porta `5027`,
  protocolo **TCP**, codec 8 ou 8E. Records → "Send period" e "Min records"
  conforme o plano de dados. O FMC guarda os registros na memória sem rede e
  descarrega quando volta — o gateway só confirma depois de gravar no banco.

IMEI desconhecido é cadastrado sozinho em **Configurações → Rastreadores**, sem
veículo; basta vincular. Até lá as posições dele são confirmadas e descartadas.

Detalhes, transição e desligamento do Traccar: `docs/rastreamento-proprio.md`.
