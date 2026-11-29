# AeroGuard AI — production image (Next.js standalone, ZERO cold-start SLM)
#
# Build:  docker build -t aeroguard-ai .
# Run:    docker run -p 3000:3000 \
#           -e AUTH_SECRET="$(openssl rand -base64 48)" \
#           -e AERO_LOCAL_SLM=on \
#           aeroguard-ai
#
# REQUIRED: AUTH_SECRET — the app FAILS CLOSED in production without it
# (sessions + field encryption are derived from it). Never ship the default.
#
# The on-device SLM + embedder are PRE-FETCHED into the image at build time
# and loaded offline at runtime (TRANSFORMERS_OFFLINE=1): the container boots
# with the weights already on disk — no HF download, no cold-start spike,
# exactly the persistent-container advantage documented in the README's
# deployment matrix. (Vercel keeps runtime downloads instead — see README.)

# ---------- deps ----------
FROM node:22-slim AS deps
WORKDIR /app
RUN apt-get update -y && apt-get install -y --no-install-recommends openssl ca-certificates && rm -rf /var/lib/apt/lists/*
COPY package.json ./
COPY prisma ./prisma
RUN npm install --no-audit --no-fund

# ---------- build ----------
FROM node:22-slim AS builder
WORKDIR /app
RUN apt-get update -y && apt-get install -y --no-install-recommends openssl ca-certificates && rm -rf /var/lib/apt/lists/*
COPY --from=deps /app/node_modules ./node_modules
COPY . .
ENV NEXT_TELEMETRY_DISABLED=1
RUN npm run build
# pre-fetch the on-device models into the image (verified by the script:
# non-zero exit if the ONNX weights are missing → the build fails loudly)
RUN AERO_MODEL_CACHE=/app/.cache/aero-models node scripts/prefetch-models.mjs

# ---------- runtime ----------
FROM node:22-slim AS runner
WORKDIR /app
RUN apt-get update -y && apt-get install -y --no-install-recommends openssl ca-certificates && rm -rf /var/lib/apt/lists/*
ENV NODE_ENV=production \
    NEXT_TELEMETRY_DISABLED=1 \
    PORT=3000 \
    HOSTNAME=0.0.0.0 \
    # on-device SLM tier: weights live in the image, loaded fully OFFLINE
    AERO_MODEL_CACHE=/app/.cache/aero-models \
    TRANSFORMERS_OFFLINE=1

COPY --from=builder /app/.next/standalone ./
COPY --from=builder /app/.next/static ./.next/static
COPY --from=builder /app/public ./public
COPY --from=builder /app/db ./db
COPY --from=builder /app/.cache/aero-models ./.cache/aero-models

EXPOSE 3000
CMD ["node", "server.js"]
