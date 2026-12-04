# x402 gateway (scripts/x402-gateway.mjs) for Railway or any container host. Holds no private keys.
# Env: OPEN_ROUTER_API_KEY (required for chat), optional X402_* settings listed at the top of the gateway.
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
CMD ["node", "scripts/x402-gateway.mjs"]
