FROM node:22-bookworm-slim AS base
RUN corepack enable && corepack prepare pnpm@9.15.9 --activate
WORKDIR /app

FROM base AS deps
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml turbo.json tsconfig.base.json ./
COPY apps/cloud-api/package.json apps/cloud-api/
COPY packages/db/package.json packages/db/
COPY packages/types/package.json packages/types/
COPY packages/validators/package.json packages/validators/
COPY packages/fiscal/package.json packages/fiscal/
RUN pnpm install --frozen-lockfile

FROM deps AS build
COPY apps/cloud-api apps/cloud-api
COPY packages packages
# Ordine di build: types → validators/fiscal → db → cloud-api (le dipendenze
# workspace vanno compilate prima, altrimenti tsc non trova i loro .d.ts).
RUN pnpm --filter @pizzaguys/types build
RUN pnpm --filter @pizzaguys/validators build
RUN pnpm --filter @pizzaguys/fiscal build
RUN pnpm --filter @pizzaguys/db build
RUN pnpm --filter @pizzaguys/cloud-api build

FROM node:22-bookworm-slim AS runner
WORKDIR /app
ENV NODE_ENV=production
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/apps/cloud-api/dist ./apps/cloud-api/dist
COPY --from=build /app/apps/cloud-api/package.json ./apps/cloud-api/
# pnpm mette le dipendenze dirette di cloud-api in apps/cloud-api/node_modules
# (link verso /app/node_modules/.pnpm): senza questa riga node non trova @fastify/cors.
COPY --from=build /app/apps/cloud-api/node_modules ./apps/cloud-api/node_modules
COPY --from=build /app/packages ./packages
EXPOSE 4000
CMD ["node", "apps/cloud-api/dist/index.js"]
