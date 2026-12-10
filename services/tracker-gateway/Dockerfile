# Gateway de rastreadores — sem dependências npm: Node 24 executa o TypeScript
# direto (type stripping nativo).
FROM node:24-alpine
WORKDIR /app
COPY package.json ./
COPY src ./src
ENV NODE_ENV=production PORTA_GT06=5023 PORTA_TELTONIKA=5027 PORTA_SAUDE=8080
EXPOSE 5023 5027 8080
USER node
HEALTHCHECK --interval=30s --timeout=5s --retries=3 \
  CMD wget -qO- http://127.0.0.1:8080/ >/dev/null || exit 1
CMD ["node", "src/index.ts"]
