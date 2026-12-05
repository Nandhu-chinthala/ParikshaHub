# One image definition for every Node process (service, simulator, migrations). The command decides which one runs.
FROM node:22-slim AS build
WORKDIR /app
RUN apt-get update -y && apt-get install -y openssl && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json tsconfig*.json vitest*.ts ./
COPY packages ./packages
COPY apps ./apps
COPY simulators ./simulators
COPY workers ./workers
COPY prisma ./prisma
COPY scripts ./scripts
RUN npm ci
ARG VITE_API_URL=http://localhost:4001
ARG VITE_GATEWAY_URL=http://localhost:5001
ARG VITE_GATEWAY_CONTROL_KEY=dev-control-key
ENV VITE_API_URL=$VITE_API_URL VITE_GATEWAY_URL=$VITE_GATEWAY_URL VITE_GATEWAY_CONTROL_KEY=$VITE_GATEWAY_CONTROL_KEY DATABASE_URL=postgresql://build:build@localhost:5432/build
RUN npx prisma generate && npm run build:all

FROM node:22-slim AS app
WORKDIR /app
RUN apt-get update -y && apt-get install -y openssl wget && rm -rf /var/lib/apt/lists/*
ENV NODE_ENV=production
COPY --from=build /app /app
USER node
CMD ["node", "apps/application-service/dist/index.js"]

FROM nginx:1.27-alpine AS web
COPY --from=build /app/apps/frontend/dist /usr/share/nginx/html
RUN printf 'server { listen 80; root /usr/share/nginx/html; location / { try_files $uri /index.html; } }\n' > /etc/nginx/conf.d/default.conf
