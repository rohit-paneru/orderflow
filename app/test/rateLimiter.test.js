import test from 'node:test';
import assert from 'node:assert/strict';
import { TokenBucketRateLimiter } from '../src/rateLimiter.js';

test('TokenBucketRateLimiter allows burst up to capacity and rejects when empty', () => {
  let now = 1000;
  const limiter = new TokenBucketRateLimiter({
    capacity: 3,
    refillRatePerSec: 1,
    nowMs: () => now,
  });

  assert.equal(limiter.consume('10.0.0.1').allowed, true);
  assert.equal(limiter.consume('10.0.0.1').allowed, true);
  const third = limiter.consume('10.0.0.1');
  assert.equal(third.allowed, true);
  assert.equal(third.remaining, 0);

  const fourth = limiter.consume('10.0.0.1');
  assert.equal(fourth.allowed, false);
  assert.equal(fourth.retryAfterSec, 1);
});

test('TokenBucketRateLimiter refills proportionally using monotonic clock', () => {
  let now = 0;
  const limiter = new TokenBucketRateLimiter({
    capacity: 4,
    refillRatePerSec: 2, // 1 token per 500ms
    nowMs: () => now,
  });

  for (let i = 0; i < 4; i++) {
    assert.equal(limiter.consume('client-a').allowed, true);
  }
  assert.equal(limiter.consume('client-a').allowed, false);

  now += 1500; // +3 tokens refilled
  assert.equal(limiter.consume('client-a').allowed, true);
  assert.equal(limiter.consume('client-a').allowed, true);
  assert.equal(limiter.consume('client-a').allowed, true);
  assert.equal(limiter.consume('client-a').allowed, false);
});

test('TokenBucketRateLimiter evicts least-recently-used keys at maxKeys cap', () => {
  let now = 0;
  const limiter = new TokenBucketRateLimiter({
    capacity: 2,
    refillRatePerSec: 1,
    maxKeys: 2,
    nowMs: () => now,
  });

  limiter.consume('k1');
  limiter.consume('k2');
  // Touch k1 so k2 becomes least-recently-used
  limiter.consume('k1');
  // Adding k3 must evict k2
  limiter.consume('k3');

  assert.equal(limiter.buckets.has('k1'), true);
  assert.equal(limiter.buckets.has('k2'), false);
  assert.equal(limiter.buckets.has('k3'), true);
});
