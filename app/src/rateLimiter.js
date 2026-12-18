/**
 * Token Bucket Rate Limiter with lazy continuous refill and bounded LRU eviction.
 *
 * Uses a monotonic clock (default: performance.now) so NTP/wall-clock adjustments
 * never cause negative elapsed times or token jumps.
 */

export class TokenBucketRateLimiter {
  /**
   * @param {object} options
   * @param {number} [options.capacity=30] Maximum burst tokens per key.
   * @param {number} [options.refillRatePerSec=10] Tokens added per second.
   * @param {number} [options.maxKeys=10000] Upper bound on tracked keys to prevent OOM.
   * @param {() => number} [options.nowMs] Monotonic clock returning milliseconds.
   */
  constructor(options = {}) {
    this.capacity = options.capacity ?? 30;
    this.refillRatePerSec = options.refillRatePerSec ?? 10;
    this.maxKeys = options.maxKeys ?? 10_000;
    this.nowMs = options.nowMs || (() => performance.now());

    if (this.capacity <= 0) throw new Error('capacity must be > 0');
    if (this.refillRatePerSec <= 0) throw new Error('refillRatePerSec must be > 0');

    // JavaScript Map preserves insertion order, enabling O(1) LRU eviction on get/delete/set.
    this.buckets = new Map();
  }

  /**
   * Attempt to consume `cost` tokens for `key`.
   * @param {string} key Client identifier (e.g., IP or API key)
   * @param {number} [cost=1]
   * @returns {{ allowed: boolean, remaining: number, limit: number, retryAfterSec: number }}
   */
  consume(key, cost = 1) {
    const now = this.nowMs();
    let bucket = this.buckets.get(key);

    if (!bucket) {
      if (this.buckets.size >= this.maxKeys) {
        // Evict least-recently-used key (oldest insertion in Map)
        const oldestKey = this.buckets.keys().next().value;
        this.buckets.delete(oldestKey);
      }
      bucket = { tokens: this.capacity, lastRefillMs: now };
    } else {
      // Refresh LRU position
      this.buckets.delete(key);
      const elapsedSec = Math.max(0, (now - bucket.lastRefillMs) / 1000);
      bucket.tokens = Math.min(this.capacity, bucket.tokens + elapsedSec * this.refillRatePerSec);
      bucket.lastRefillMs = now;
    }

    this.buckets.set(key, bucket);

    if (bucket.tokens >= cost) {
      bucket.tokens -= cost;
      return {
        allowed: true,
        remaining: Math.floor(bucket.tokens),
        limit: this.capacity,
        retryAfterSec: 0,
      };
    }

    const deficit = cost - bucket.tokens;
    const retryAfterSec = Math.ceil(deficit / this.refillRatePerSec);
    return {
      allowed: false,
      remaining: 0,
      limit: this.capacity,
      retryAfterSec: Math.max(1, retryAfterSec),
    };
  }
}
