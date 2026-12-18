/**
 * Zero-dependency Prometheus Exposition Format (v0.0.4) Metrics Registry.
 * Supports Counter, Gauge, and Cumulative Histogram (required by PromQL histogram_quantile).
 */

function escapeLabelValue(val) {
  return String(val)
    .replace(/\\/g, '\\\\')
    .replace(/\n/g, '\\n')
    .replace(/"/g, '\\"');
}

function formatLabels(labels) {
  const keys = Object.keys(labels).sort();
  if (keys.length === 0) return '';
  const pairs = keys.map((k) => `${k}="${escapeLabelValue(labels[k])}"`);
  return `{${pairs.join(',')}}`;
}

function labelKey(labels) {
  const keys = Object.keys(labels).sort();
  return keys.map((k) => `${k}=${labels[k]}`).join('|');
}

export class Counter {
  constructor(name, help) {
    this.name = name;
    this.help = help;
    this.type = 'counter';
    this.samples = new Map();
  }

  inc(labels = {}, value = 1) {
    if (value < 0) {
      throw new Error(`Counter ${this.name} cannot be incremented by a negative value`);
    }
    const key = labelKey(labels);
    const existing = this.samples.get(key);
    if (existing) {
      existing.value += value;
    } else {
      this.samples.set(key, { labels: { ...labels }, value });
    }
  }

  render() {
    const lines = [`# HELP ${this.name} ${this.help}`, `# TYPE ${this.name} counter`];
    for (const { labels, value } of this.samples.values()) {
      lines.push(`${this.name}${formatLabels(labels)} ${value}`);
    }
    return lines.join('\n');
  }
}

export class Gauge {
  constructor(name, help) {
    this.name = name;
    this.help = help;
    this.type = 'gauge';
    this.samples = new Map();
  }

  set(labels = {}, value) {
    const key = labelKey(labels);
    this.samples.set(key, { labels: { ...labels }, value });
  }

  inc(labels = {}, value = 1) {
    const key = labelKey(labels);
    const existing = this.samples.get(key);
    this.samples.set(key, {
      labels: { ...labels },
      value: (existing ? existing.value : 0) + value,
    });
  }

  dec(labels = {}, value = 1) {
    this.inc(labels, -value);
  }

  render() {
    const lines = [`# HELP ${this.name} ${this.help}`, `# TYPE ${this.name} gauge`];
    for (const { labels, value } of this.samples.values()) {
      lines.push(`${this.name}${formatLabels(labels)} ${value}`);
    }
    return lines.join('\n');
  }
}

export class Histogram {
  constructor(name, help, buckets = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5]) {
    this.name = name;
    this.help = help;
    this.type = 'histogram';
    this.buckets = [...buckets].sort((a, b) => a - b);
    this.series = new Map();
  }

  observe(labels = {}, value) {
    const key = labelKey(labels);
    let entry = this.series.get(key);
    if (!entry) {
      entry = {
        labels: { ...labels },
        bucketCounts: new Array(this.buckets.length).fill(0),
        sum: 0,
        count: 0,
      };
      this.series.set(key, entry);
    }

    // Cumulative buckets: every bucket where value <= upperBound gets incremented.
    for (let i = 0; i < this.buckets.length; i++) {
      if (value <= this.buckets[i]) {
        entry.bucketCounts[i] += 1;
      }
    }
    entry.sum += value;
    entry.count += 1;
  }

  render() {
    const lines = [`# HELP ${this.name} ${this.help}`, `# TYPE ${this.name} histogram`];
    for (const entry of this.series.values()) {
      for (let i = 0; i < this.buckets.length; i++) {
        const bLabels = { ...entry.labels, le: String(this.buckets[i]) };
        lines.push(`${this.name}_bucket${formatLabels(bLabels)} ${entry.bucketCounts[i]}`);
      }
      const infLabels = { ...entry.labels, le: '+Inf' };
      lines.push(`${this.name}_bucket${formatLabels(infLabels)} ${entry.count}`);
      lines.push(`${this.name}_sum${formatLabels(entry.labels)} ${entry.sum}`);
      lines.push(`${this.name}_count${formatLabels(entry.labels)} ${entry.count}`);
    }
    return lines.join('\n');
  }
}

export class MetricsRegistry {
  constructor() {
    this.metrics = [];
    this.httpRequestsTotal = this.register(
      new Counter('http_requests_total', 'Total number of HTTP requests processed')
    );
    this.httpRequestDuration = this.register(
      new Histogram(
        'http_request_duration_seconds',
        'HTTP request latency distribution in seconds',
        [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5]
      )
    );
    this.httpInFlight = this.register(
      new Gauge('http_in_flight_requests', 'Current number of in-flight HTTP requests')
    );
    this.rateLimiterDecisions = this.register(
      new Counter('rate_limiter_decisions_total', 'Token bucket rate limiter decisions')
    );
    this.circuitBreakerState = this.register(
      new Gauge('circuit_breaker_state', 'Circuit breaker state (0=CLOSED, 1=HALF_OPEN, 2=OPEN)')
    );
    this.circuitBreakerTransitions = this.register(
      new Counter('circuit_breaker_transitions_total', 'Circuit breaker state transitions')
    );
    this.ordersProcessed = this.register(
      new Counter('orders_processed_total', 'Business orders processed by outcome')
    );
    this.processMemoryRss = this.register(
      new Gauge('process_resident_memory_bytes', 'Resident set size memory in bytes')
    );
    this.nodejsHeapUsed = this.register(
      new Gauge('nodejs_heap_used_bytes', 'Node.js V8 heap used in bytes')
    );
    this.processUptime = this.register(
      new Gauge('process_uptime_seconds', 'Process uptime in seconds')
    );
  }

  register(metric) {
    this.metrics.push(metric);
    return metric;
  }

  collectRuntimeMetrics() {
    const mem = process.memoryUsage();
    this.processMemoryRss.set({}, mem.rss);
    this.nodejsHeapUsed.set({}, mem.heapUsed);
    this.processUptime.set({}, Number(process.uptime().toFixed(3)));
  }

  render() {
    this.collectRuntimeMetrics();
    return this.metrics.map((m) => m.render()).join('\n\n') + '\n';
  }
}
