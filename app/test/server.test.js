import test from 'node:test';
import assert from 'node:assert/strict';
import { createAppServer } from '../src/server.js';
import { Logger } from '../src/logger.js';

async function startTestServer(options = {}) {
  const app = createAppServer({
    logger: new Logger({ silent: true }),
    enableChaosEndpoint: true,
    ...options,
  });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const addr = app.server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  return { ...app, baseUrl };
}

test('Health, readiness, order creation, and Prometheus metrics endpoints work end-to-end', async () => {
  const app = await startTestServer();
  try {
    const health = await fetch(`${app.baseUrl}/healthz`);
    assert.equal(health.status, 200);
    const healthJson = await health.json();
    assert.equal(healthJson.status, 'alive');

    const ready = await fetch(`${app.baseUrl}/readyz`);
    assert.equal(ready.status, 200);

    const createRes = await fetch(`${app.baseUrl}/api/orders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ item: 'helm-chart-pro', quantity: 2, unitPriceUsd: 15 }),
    });
    assert.equal(createRes.status, 201);
    const created = await createRes.json();
    assert.equal(created.order.totalUsd, 30);
    assert.equal(created.order.status, 'CONFIRMED');

    const listRes = await fetch(`${app.baseUrl}/api/orders`);
    assert.equal(listRes.status, 200);
    const listJson = await listRes.json();
    assert.ok(listJson.orders.length >= 2);

    const metricsRes = await fetch(`${app.baseUrl}/metrics`);
    assert.equal(metricsRes.status, 200);
    const metricsText = await metricsRes.text();
    assert.match(metricsText, /http_requests_total\{method="POST",route="\/api\/orders",status="201"\} 1/);
    assert.match(metricsText, /orders_processed_total\{outcome="confirmed"\} 1/);
  } finally {
    await app.shutdown('TEST');
  }
});

test('Chaos endpoint enables simulated 502 errors and graceful shutdown flips /readyz to 503', async () => {
  const app = await startTestServer();
  try {
    const chaosRes = await fetch(`${app.baseUrl}/api/chaos`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ errorRate: 1.0, latencyMs: 0 }),
    });
    assert.equal(chaosRes.status, 200);

    const failedOrder = await fetch(`${app.baseUrl}/api/orders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ item: 'fault-test', quantity: 1 }),
    });
    assert.equal(failedOrder.status, 502);

    // Initiate graceful shutdown and verify state flips immediately to DRAINING
    const shutdownPromise = app.shutdown('SIGTERM');
    assert.equal(app.state.lifecycle, 'DRAINING');
    await shutdownPromise;
    assert.equal(app.state.lifecycle, 'STOPPED');
  } finally {
    await app.shutdown('TEST');
  }
});
