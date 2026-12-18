import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CircuitBreaker,
  CircuitBreakerOpenError,
  CircuitState,
  retryWithBackoff,
} from '../src/circuitBreaker.js';

test('CircuitBreaker trips OPEN after threshold and recovers through HALF_OPEN', async () => {
  let now = 0;
  const transitions = [];
  const cb = new CircuitBreaker({
    name: 'payments',
    failureThreshold: 2,
    resetTimeoutMs: 5000,
    halfOpenSuccessThreshold: 2,
    nowMs: () => now,
    onStateChange: (from, to) => transitions.push(`${from}->${to}`),
  });

  assert.equal(cb.getState(), CircuitState.CLOSED);

  await assert.rejects(() => cb.execute(async () => { throw new Error('boom1'); }));
  assert.equal(cb.getState(), CircuitState.CLOSED);

  await assert.rejects(() => cb.execute(async () => { throw new Error('boom2'); }));
  assert.equal(cb.getState(), CircuitState.OPEN);

  // Fails fast while OPEN
  await assert.rejects(
    () => cb.execute(async () => 'should-not-run'),
    CircuitBreakerOpenError
  );

  // Advance past cooldown -> HALF_OPEN
  now += 5000;
  assert.equal(cb.getState(), CircuitState.HALF_OPEN);

  assert.equal(await cb.execute(async () => 'ok1'), 'ok1');
  assert.equal(cb.getState(), CircuitState.HALF_OPEN);

  assert.equal(await cb.execute(async () => 'ok2'), 'ok2');
  assert.equal(cb.getState(), CircuitState.CLOSED);

  assert.deepEqual(transitions, [
    'CLOSED->OPEN',
    'OPEN->HALF_OPEN',
    'HALF_OPEN->CLOSED',
  ]);
});

test('CircuitBreaker re-opens immediately if HALF_OPEN probe fails', async () => {
  let now = 0;
  const cb = new CircuitBreaker({
    failureThreshold: 1,
    resetTimeoutMs: 1000,
    halfOpenSuccessThreshold: 2,
    nowMs: () => now,
  });

  await assert.rejects(() => cb.execute(async () => { throw new Error('down'); }));
  assert.equal(cb.getState(), CircuitState.OPEN);

  now += 1000;
  assert.equal(cb.getState(), CircuitState.HALF_OPEN);

  await assert.rejects(() => cb.execute(async () => { throw new Error('still down'); }));
  assert.equal(cb.getState(), CircuitState.OPEN);
});

test('retryWithBackoff retries with full jitter and stops on CircuitBreakerOpenError', async () => {
  const slept = [];
  let attempts = 0;

  const result = await retryWithBackoff(
    async () => {
      attempts += 1;
      if (attempts < 3) throw new Error('transient');
      return 'recovered';
    },
    {
      maxRetries: 3,
      baseDelayMs: 10,
      maxDelayMs: 100,
      random: () => 0.5,
      sleep: async (ms) => slept.push(ms),
    }
  );

  assert.equal(result, 'recovered');
  assert.equal(attempts, 3);
  // attempt 0: floor(0.5 * 10) = 5; attempt 1: floor(0.5 * 20) = 10
  assert.deepEqual(slept, [5, 10]);

  let openAttempts = 0;
  await assert.rejects(
    () =>
      retryWithBackoff(
        async () => {
          openAttempts += 1;
          throw new CircuitBreakerOpenError('payments');
        },
        { maxRetries: 3 }
      ),
    CircuitBreakerOpenError
  );
  assert.equal(openAttempts, 1);
});
