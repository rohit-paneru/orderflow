# Multi-stage hardened Dockerfile:
# - Stage 1 ("builder"): runs unit/integration tests and isolates runtime files
# - Stage 2 ("runtime"): minimal Alpine + non-root UID 10001 + immutable OCI metadata

FROM node:20.11.1-alpine3.19 AS builder

WORKDIR /build
COPY package.json ./
COPY src ./src
COPY test ./test

# Run test suite inside build stage as an extra safety net
RUN node --test test

# -----------------------------------------------------------------------------

FROM node:20.11.1-alpine3.19 AS runtime

ARG APP_VERSION=1.0.0
ARG GIT_SHA=dev

LABEL org.opencontainers.image.title="orderflow-service" \
      org.opencontainers.image.description="Zero-downtime GitOps SRE microservice" \
      org.opencontainers.image.version="${APP_VERSION}" \
      org.opencontainers.image.revision="${GIT_SHA}"

# Create dedicated non-root user/group (principle of least privilege)
RUN addgroup -g 10001 -S appgroup \
 && adduser -u 10001 -S appuser -G appgroup

WORKDIR /app

COPY --from=builder --chown=appuser:appgroup /build/package.json ./package.json
COPY --from=builder --chown=appuser:appgroup /build/src ./src

ENV NODE_ENV=production \
    PORT=8080 \
    APP_VERSION=${APP_VERSION} \
    GIT_SHA=${GIT_SHA}

USER 10001:10001

EXPOSE 8080

HEALTHCHECK --interval=15s --timeout=3s --start-period=5s --retries=3 \
  CMD wget -qO- http://127.0.0.1:8080/healthz >/dev/null || exit 1

CMD ["node", "src/server.js"]
