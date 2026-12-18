import crypto from 'node:crypto';
import {
  CircuitBreaker,
  CircuitStateNumeric,
  retryWithBackoff,
} from './circuitBreaker.js';

/**
 * OrderService simulates an order-processing microservice backed by an in-memory store
 * and a simulated downstream payment gateway protected by a CircuitBreaker + Retry.
 * Supports controlled chaos injection so SREs can verify >1% error alerts and rollbacks.
 */
export class OrderService {
  constructor(options = {}) {
    this.metrics = options.metrics;
    this.logger = options.logger;
    this.chaos = {
      errorRate: Number(options.chaosErrorRate ?? process.env.CHAOS_ERROR_RATE ?? 0),
      latencyMs: Number(options.chaosLatencyMs ?? process.env.CHAOS_LATENCY_MS ?? 0),
    };
    this.orders = [
      {
        id: 'ord-seed-1001',
        item: 'k8s-observability-pack',
        quantity: 1,
        totalUsd: 49.0,
        status: 'CONFIRMED',
        createdAt: '2026-01-01T00:00:00.000Z',
      },
    ];

    this.paymentBreaker = new CircuitBreaker({
      name: 'payment-gateway',
      failureThreshold: options.failureThreshold ?? 5,
      resetTimeoutMs: options.resetTimeoutMs ?? 10_000,
      halfOpenSuccessThreshold: options.halfOpenSuccessThreshold ?? 2,
      onStateChange: (from, to) => {
        if (this.metrics) {
          this.metrics.circuitBreakerState.set(
            { dependency: 'payment-gateway' },
            CircuitStateNumeric[to]
          );
          this.metrics.circuitBreakerTransitions.inc({ from, to });
        }
        if (this.logger) {
          this.logger.warn('circuit_breaker_transition', {
            dependency: 'payment-gateway',
            from,
            to,
          });
        }
      },
    });

    if (this.metrics) {
      this.metrics.circuitBreakerState.set(
        { dependency: 'payment-gateway' },
        CircuitStateNumeric.CLOSED
      );
    }
  }

  getChaosConfig() {
    return { ...this.chaos };
  }

  setChaosConfig({ errorRate, latencyMs }) {
    if (errorRate !== undefined) {
      const rate = Number(errorRate);
      if (Number.isNaN(rate) || rate < 0 || rate > 1) {
        throw new Error('errorRate must be between 0 and 1');
      }
      this.chaos.errorRate = rate;
    }
    if (latencyMs !== undefined) {
      const ms = Number(latencyMs);
      if (Number.isNaN(ms) || ms < 0 || ms > 30_000) {
        throw new Error('latencyMs must be between 0 and 30000');
      }
      this.chaos.latencyMs = ms;
    }
    return this.getChaosConfig();
  }

  listOrders() {
    return [...this.orders];
  }

  async #authorizePayment(amountUsd) {
    if (this.chaos.latencyMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, this.chaos.latencyMs));
    }
    if (this.chaos.errorRate > 0 && Math.random() < this.chaos.errorRate) {
      const err = new Error('Downstream payment gateway returned 502 Bad Gateway');
      err.statusCode = 502;
      throw err;
    }
    return {
      authCode: crypto.randomBytes(4).toString('hex').toUpperCase(),
      authorizedUsd: amountUsd,
    };
  }

  async createOrder(payload) {
    if (!payload || typeof payload.item !== 'string' || payload.item.trim() === '') {
      const err = new Error('Field "item" must be a non-empty string');
      err.statusCode = 400;
      throw err;
    }
    const quantity = Number(payload.quantity ?? 1);
    const unitPriceUsd = Number(payload.unitPriceUsd ?? 25);
    if (!Number.isInteger(quantity) || quantity <= 0 || quantity > 1000) {
      const err = new Error('Field "quantity" must be an integer between 1 and 1000');
      err.statusCode = 400;
      throw err;
    }
    if (Number.isNaN(unitPriceUsd) || unitPriceUsd <= 0) {
      const err = new Error('Field "unitPriceUsd" must be > 0');
      err.statusCode = 400;
      throw err;
    }

    const totalUsd = Number((quantity * unitPriceUsd).toFixed(2));

    try {
      const payment = await retryWithBackoff(
        () => this.paymentBreaker.execute(() => this.#authorizePayment(totalUsd)),
        { maxRetries: 1, baseDelayMs: 15, maxDelayMs: 100 }
      );

      const order = {
        id: `ord-${crypto.randomUUID().slice(0, 8)}`,
        item: payload.item.trim(),
        quantity,
        totalUsd,
        authCode: payment.authCode,
        status: 'CONFIRMED',
        createdAt: new Date().toISOString(),
      };

      // Keep memory bounded in long-running demo clusters
      if (this.orders.length >= 1000) {
        this.orders.shift();
      }
      this.orders.push(order);

      if (this.metrics) {
        this.metrics.ordersProcessed.inc({ outcome: 'confirmed' });
      }
      return order;
    } catch (err) {
      if (this.metrics) {
        this.metrics.ordersProcessed.inc({ outcome: 'failed' });
      }
      throw err;
    }
  }
}
