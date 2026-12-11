FROM node:22-alpine
WORKDIR /app
COPY package.json ./
COPY config ./config
COPY src ./src
COPY public ./public
ENV NODE_ENV=production
# Versión de la imagen y defecto simulado (para Argo Rollouts: v1, v2 y una v2.1 defectuosa).
ARG APP_VERSION=1.0.0
ARG FAULT_RATE=0
ENV APP_VERSION=$APP_VERSION FAULT_RATE=$FAULT_RATE
EXPOSE 3000 4001 4002 4003
CMD ["node", "src/gateway/server.js"]
