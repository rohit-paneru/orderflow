import test from 'node:test';
import assert from 'node:assert/strict';
import { Counter, Gauge, Histogram, MetricsRegistry } from '../src/metrics.js';

test('Histogram maintains cumulative bucket counts required by Prometheus', () => {
  const hist = new Histogram('test_latency', 'Test latency', [0.1, 0.5, 1.0]);
  hist.observe({ route: '/api/orders' }, 0.05);
  hist.observe({ route: '/api/orders' }, 0.4);
  hist.observe({ route: '/api/orders' }, 2.0);

  const rendered = hist.render();
  assert.match(rendered, /test_latency_bucket\{le="0\.1",route="\/api\/orders"\} 1/);
  assert.match(rendered, /test_latency_bucket\{le="0\.5",route="\/api\/orders"\} 2/);
  assert.match(rendered, /test_latency_bucket\{le="1",route="\/api\/orders"\} 2/);
  assert.match(rendered, /test_latency_bucket\{le="\+Inf",route="\/api\/orders"\} 3/);
  assert.match(rendered, /test_latency_count\{route="\/api\/orders"\} 3/);
  assert.match(rendered, /test_latency_sum\{route="\/api\/orders"\} 2\.45/);
});

test('Counter and Gauge render valid Prometheus text exposition format', () => {
  const c = new Counter('demo_total', 'Demo counter');
  c.inc({ status: '200' });
  c.inc({ status: '200' }, 2);
  assert.match(c.render(), /# TYPE demo_total counter/);
  assert.match(c.render(), /demo_total\{status="200"\} 3/);

  const g = new Gauge('demo_inflight', 'Demo gauge');
  g.inc({}, 2);
  g.dec({}, 1);
  assert.match(g.render(), /demo_inflight 1/);

  const reg = new MetricsRegistry();
  const output = reg.render();
  assert.match(output, /process_resident_memory_bytes/);
  assert.match(output, /http_request_duration_seconds/);
});
