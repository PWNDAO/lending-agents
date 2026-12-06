# One image, two services. Default: the x402 gateway (scripts/x402-gateway.mjs), which holds no private keys.
# SERVICE_SCRIPT=lender-agent.mjs SERVICE_ARGS=--execute runs the lender agent instead (needs AUTO_LENDER_* keys).
# The first stage builds the lending and borrowing app (borrower-app/), which the gateway serves at /ui.
# Env: see the header of each script and .env.example.
FROM node:22-slim AS borrower-app
WORKDIR /app
COPY borrower-app/package.json borrower-app/package-lock.json borrower-app/
RUN cd borrower-app && npm ci --no-audit --no-fund
COPY deployments deployments
COPY borrower-kit/abi.json borrower-kit/abi.json
COPY scripts/lib/loan-math.mjs scripts/lib/lend-terms.mjs scripts/lib/proposal-712.mjs scripts/lib/
COPY borrower-app borrower-app
RUN cd borrower-app && npm run build

FROM node:22-slim
WORKDIR /app
COPY scripts/package.json scripts/package-lock.json scripts/
RUN cd scripts && npm ci --omit=dev --no-audit --no-fund
COPY deployments deployments
COPY borrower-kit/abi.json borrower-kit/abi.json
COPY scripts scripts
COPY --from=borrower-app /app/borrower-app/build borrower-app/build
ENV NODE_ENV=production
EXPOSE 8402
USER node
CMD node scripts/${SERVICE_SCRIPT:-x402-gateway.mjs} ${SERVICE_ARGS}
