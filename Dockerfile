# One image, two services. Default: the x402 gateway (scripts/x402-gateway.mjs), which holds no private keys.
# SERVICE_SCRIPT=lender-agent.mjs SERVICE_ARGS=--execute runs the lender agent instead (needs AUTO_LENDER_* keys).
# Env: see the header of each script and .env.example.
FROM node:22-slim
WORKDIR /app
COPY scripts/package.json scripts/package-lock.json scripts/
RUN cd scripts && npm ci --omit=dev --no-audit --no-fund
COPY deployments deployments
COPY borrower-kit/abi.json borrower-kit/abi.json
COPY scripts scripts
ENV NODE_ENV=production
EXPOSE 8402
USER node
CMD node scripts/${SERVICE_SCRIPT:-x402-gateway.mjs} ${SERVICE_ARGS}
