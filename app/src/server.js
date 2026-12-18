import crypto from 'node:crypto';
import http from 'node:http';
import { pathToFileURL } from 'node:url';
import { Logger } from './logger.js';
import { MetricsRegistry } from './metrics.js';
import { OrderService } from './orderService.js';
import { TokenBucketRateLimiter } from './rateLimiter.js';

const MAX_BODY_BYTES = 64 * 1024;

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        const err = new Error('Request payload exceeds 64KB limit');
        err.statusCode = 413;
        reject(err);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (chunks.length === 0) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        const err = new Error('Malformed JSON request body');
        err.statusCode = 400;
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, statusCode, body, extraHeaders = {}) {
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
    ...extraHeaders,
  });
  res.end(payload);
}

function normalizeRoute(pathname) {
  if (
    pathname === '/healthz' ||
    pathname === '/readyz' ||
    pathname === '/metrics' ||
    pathname === '/api/orders' ||
    pathname === '/api/chaos'
  ) {
    return pathname;
  }
  return '/other';
}

export function createAppServer(options = {}) {
  const logger = options.logger || new Logger();
  const metrics = options.metrics || new MetricsRegistry();
  const orderService = options.orderService || new OrderService({ metrics, logger });
  const rateLimiter =
    options.rateLimiter ||
    new TokenBucketRateLimiter({
      capacity: Number(process.env.RATE_LIMIT_CAPACITY ?? 100),
      refillRatePerSec: Number(process.env.RATE_LIMIT_REFILL_PER_SEC ?? 50),
    });

  const enableChaosEndpoint =
    options.enableChaosEndpoint ?? process.env.ENABLE_CHAOS === 'true';
  const drainTimeoutMs = options.drainTimeoutMs ?? Number(process.env.DRAIN_TIMEOUT_MS ?? 15_000);

  const state = {
    lifecycle: 'READY', // READY -> DRAINING -> STOPPED
    inFlight: 0,
    version: process.env.APP_VERSION || '1.0.0',
    gitSha: process.env.GIT_SHA || 'local',
  };

  let drainResolvers = [];

  const server = http.createServer(async (req, res) => {
    const startNs = process.hrtime.bigint();
    const requestId = req.headers['x-request-id'] || crypto.randomUUID();
    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    const route = normalizeRoute(url.pathname);
    const method = req.method || 'GET';

    // During graceful shutdown, instruct clients/proxies not to reuse keep-alive sockets.
    if (state.lifecycle === 'DRAINING') {
      res.setHeader('Connection', 'close');
    }
    res.setHeader('X-Request-Id', String(requestId));

    state.inFlight += 1;
    metrics.httpInFlight.set({}, state.inFlight);

    res.on('finish', () => {
      state.inFlight = Math.max(0, state.inFlight - 1);
      metrics.httpInFlight.set({}, state.inFlight);

      const durationSec = Number(process.hrtime.bigint() - startNs) / 1e9;
      if (route !== '/metrics' && route !== '/healthz' && route !== '/readyz') {
        metrics.httpRequestsTotal.inc({
          method,
          route,
          status: String(res.statusCode),
        });
        metrics.httpRequestDuration.observe({ method, route }, durationSec);
        logger.info('http_request', {
          requestId,
          method,
          route,
          status: res.statusCode,
          durationMs: Number((durationSec * 1000).toFixed(2)),
        });
      }

      if (state.lifecycle === 'DRAINING' && state.inFlight === 0) {
        const resolvers = drainResolvers;
        drainResolvers = [];
        resolvers.forEach((fn) => fn());
      }
    });

    try {
      // Kubernetes Liveness Probe
      if (method === 'GET' && url.pathname === '/healthz') {
        return sendJson(res, 200, {
          status: 'alive',
          version: state.version,
          gitSha: state.gitSha,
        });
      }

      // Kubernetes Readiness Probe: fails immediately on SIGTERM drain
      if (method === 'GET' && url.pathname === '/readyz') {
        if (state.lifecycle !== 'READY') {
          return sendJson(res, 503, {
            status: 'draining',
            inFlight: state.inFlight,
          });
        }
        return sendJson(res, 200, {
          status: 'ready',
          circuitBreaker: orderService.paymentBreaker.getState(),
        });
      }

      // Prometheus Scrape Endpoint
      if (method === 'GET' && url.pathname === '/metrics') {
        const body = metrics.render();
        res.writeHead(200, {
          'Content-Type': 'text/plain; version=0.0.4; charset=utf-8',
          'Content-Length': Buffer.byteLength(body),
        });
        res.end(body);
        return;
      }

      // Rate-limit API endpoints per client IP
      if (url.pathname.startsWith('/api/')) {
        const forwardedFor = req.headers['x-forwarded-for'];
        const clientIp =
          (typeof forwardedFor === 'string' && forwardedFor.split(',')[0].trim()) ||
          req.socket.remoteAddress ||
          'unknown';

        const decision = rateLimiter.consume(clientIp, 1);
        metrics.rateLimiterDecisions.inc({
          decision: decision.allowed ? 'allowed' : 'rejected',
        });

        const rlHeaders = {
          'X-RateLimit-Limit': String(decision.limit),
          'X-RateLimit-Remaining': String(decision.remaining),
        };

        if (!decision.allowed) {
          return sendJson(
            res,
            429,
            { error: 'Too Many Requests', retryAfterSec: decision.retryAfterSec },
            { ...rlHeaders, 'Retry-After': String(decision.retryAfterSec) }
          );
        }

        if (method === 'GET' && url.pathname === '/api/orders') {
          return sendJson(
            res,
            200,
            {
              version: state.version,
              gitSha: state.gitSha,
              orders: orderService.listOrders(),
            },
            rlHeaders
          );
        }

        if (method === 'POST' && url.pathname === '/api/orders') {
          const body = await readJsonBody(req);
          const order = await orderService.createOrder(body);
          return sendJson(res, 201, { order }, rlHeaders);
        }

        if (url.pathname === '/api/chaos') {
          if (!enableChaosEndpoint) {
            return sendJson(res, 403, { error: 'Chaos endpoint disabled in this environment' });
          }
          if (method === 'GET') {
            return sendJson(res, 200, { chaos: orderService.getChaosConfig() }, rlHeaders);
          }
          if (method === 'POST') {
            const body = await readJsonBody(req);
            const updated = orderService.setChaosConfig(body);
            logger.warn('chaos_config_updated', updated);
            return sendJson(res, 200, { chaos: updated }, rlHeaders);
          }
        }
      }

      return sendJson(res, 404, { error: 'Not Found', path: url.pathname });
    } catch (err) {
      const statusCode = err.statusCode || 500;
      logger.error('request_error', {
        requestId,
        method,
        route,
        statusCode,
        error: err.message,
      });
      if (!res.headersSent) {
        sendJson(res, statusCode, { error: err.message, requestId });
      }
    }
  });

  async function shutdown(signal = 'SIGTERM') {
    if (state.lifecycle !== 'READY') return;
    state.lifecycle = 'DRAINING';
    logger.info('graceful_shutdown_started', { signal, inFlight: state.inFlight });

    const closePromise = new Promise((resolve) => {
      server.close(() => resolve());
    });

    if (state.inFlight > 0) {
      await Promise.race([
        new Promise((resolve) => drainResolvers.push(resolve)),
        new Promise((resolve) => setTimeout(resolve, drainTimeoutMs)),
      ]);
    }

    await closePromise;
    state.lifecycle = 'STOPPED';
    logger.info('graceful_shutdown_completed', { remainingInFlight: state.inFlight });
  }

  return { server, state, orderService, metrics, shutdown };
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMain) {
  const port = Number(process.env.PORT ?? 8080);
  const host = process.env.HOST || '0.0.0.0';
  const { server, shutdown } = createAppServer();

  server.listen(port, host, () => {
    console.log(
      JSON.stringify({
        timestamp: new Date().toISOString(),
        level: 'info',
        service: process.env.SERVICE_NAME || 'orderflow-service',
        msg: 'server_listening',
        host,
        port,
      })
    );
  });

  for (const sig of ['SIGTERM', 'SIGINT']) {
    process.on(sig, async () => {
      await shutdown(sig);
      process.exit(0);
    });
  }
}
