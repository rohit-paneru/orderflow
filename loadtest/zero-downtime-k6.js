import http from 'k6/http';
import { check, sleep } from 'k6';

/**
 * Zero-Downtime Verification Load Test:
 * Run this while pushing a Git commit or triggering `kubectl rollout restart`.
 * Success criteria: 0% dropped/failed HTTP requests and p95 < 200ms.
 */
export const options = {
  stages: [
    { duration: '15s', target: 20 },
    { duration: '60s', target: 20 }, // Trigger rolling update during this window
    { duration: '15s', target: 0 },
  ],
  thresholds: {
    http_req_failed: ['rate==0.00'], // Zero dropped requests allowed
    http_req_duration: ['p(95)<200'],
  },
};

const BASE_URL = __ENV.BASE_URL || 'http://localhost:8080';

export default function () {
  const payload = JSON.stringify({
    item: 'zero-downtime-probe',
    quantity: 1,
    unitPriceUsd: 19.99,
  });

  const res = http.post(`${BASE_URL}/api/orders`, payload, {
    headers: { 'Content-Type': 'application/json' },
  });

  check(res, {
    'status is 201': (r) => r.status === 201,
  });

  sleep(0.1);
}
