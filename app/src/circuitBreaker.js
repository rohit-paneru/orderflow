/**
 * SRE Resilience Primitives:
 * 1. CircuitBreaker (CLOSED -> OPEN -> HALF_OPEN state machine)
 * 2. retryWithBackoff (Exponential Backoff with Full Jitter to avoid thundering herds)
 */

export const CircuitState = Object.freeze({
  CLOSED: 'CLOSED',
  OPEN: 'OPEN',
  HALF_OPEN: 'HALF_OPEN',
});

export const CircuitStateNumeric = Object.freeze({
  CLOSED: 0,
  HALF_OPEN: 1,
  OPEN: 2,
});

export class CircuitBreakerOpenError extends Error {
  constructor(name) {
    super(`Circuit breaker "${name}" is OPEN; failing fast to protect downstream`);
    this.name = 'CircuitBreakerOpenError';
    this.statusCode = 503;
  }
}

export class CircuitBreaker {
  /**
   * @param {object} options
   * @param {string} [options.name='downstream']
   * @param {number} [options.failureThreshold=5] Consecutive failures in CLOSED before tripping OPEN.
   * @param {number} [options.resetTimeoutMs=15000] Cooldown before probing in HALF_OPEN.
   * @param {number} [options.halfOpenSuccessThreshold=2] Consecutive successes in HALF_OPEN to return CLOSED.
   * @param {() => number} [options.nowMs]
   * @param {(from: string, to: string) => void} [options.onStateChange]
   */
  constructor(options = {}) {
    this.name = options.name || 'downstream';
    this.failureThreshold = options.failureThreshold ?? 5;
    this.resetTimeoutMs = options.resetTimeoutMs ?? 15_000;
    this.halfOpenSuccessThreshold = options.halfOpenSuccessThreshold ?? 2;
    this.nowMs = options.nowMs || (() => performance.now());
    this.onStateChange = options.onStateChange || (() => {});

    this.state = CircuitState.CLOSED;
    this.consecutiveFailures = 0;
    this.halfOpenSuccesses = 0;
    this.openedAtMs = 0;
    this.halfOpenInFlight = false;
  }

  #transition(nextState) {
    if (this.state === nextState) return;
    const prev = this.state;
    this.state = nextState;
    if (nextState === CircuitState.OPEN) {
      this.openedAtMs = this.nowMs();
      this.halfOpenSuccesses = 0;
      this.halfOpenInFlight = false;
    } else if (nextState === CircuitState.HALF_OPEN) {
      this.halfOpenSuccesses = 0;
    } else if (nextState === CircuitState.CLOSED) {
      this.consecutiveFailures = 0;
      this.halfOpenSuccesses = 0;
      this.halfOpenInFlight = false;
    }
    this.onStateChange(prev, nextState);
  }

  getState() {
    if (
      this.state === CircuitState.OPEN &&
      this.nowMs() - this.openedAtMs >= this.resetTimeoutMs
    ) {
      this.#transition(CircuitState.HALF_OPEN);
    }
    return this.state;
  }

  async execute(fn) {
    const currentState = this.getState();

    if (currentState === CircuitState.OPEN) {
      throw new CircuitBreakerOpenError(this.name);
    }

    // In HALF_OPEN, serialize probe calls so a burst doesn't stampede a recovering dependency.
    if (currentState === CircuitState.HALF_OPEN) {
      if (this.halfOpenInFlight) {
        throw new CircuitBreakerOpenError(this.name);
      }
      this.halfOpenInFlight = true;
    }

    try {
      const result = await fn();
      this.#onSuccess();
      return result;
    } catch (err) {
      this.#onFailure();
      throw err;
    } finally {
      if (this.state === CircuitState.HALF_OPEN) {
        this.halfOpenInFlight = false;
      }
    }
  }

  #onSuccess() {
    if (this.state === CircuitState.HALF_OPEN) {
      this.halfOpenSuccesses += 1;
      if (this.halfOpenSuccesses >= this.halfOpenSuccessThreshold) {
        this.#transition(CircuitState.CLOSED);
      }
    } else {
      this.consecutiveFailures = 0;
    }
  }

  #onFailure() {
    if (this.state === CircuitState.HALF_OPEN) {
      this.#transition(CircuitState.OPEN);
      return;
    }

    this.consecutiveFailures += 1;
    if (this.consecutiveFailures >= this.failureThreshold) {
      this.#transition(CircuitState.OPEN);
    }
  }
}

/**
 * Exponential Backoff with Full Jitter:
 *   delay = random(0, min(maxDelayMs, baseDelayMs * 2^attempt))
 * Prevents synchronized retry storms ("thundering herd") across many pods.
 */
export async function retryWithBackoff(fn, options = {}) {
  const maxRetries = options.maxRetries ?? 2;
  const baseDelayMs = options.baseDelayMs ?? 25;
  const maxDelayMs = options.maxDelayMs ?? 500;
  const shouldRetry = options.shouldRetry || ((err) => !(err instanceof CircuitBreakerOpenError));
  const sleep = options.sleep || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const random = options.random || Math.random;

  let lastError;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      return await fn(attempt);
    } catch (err) {
      lastError = err;
      if (attempt >= maxRetries || !shouldRetry(err)) {
        throw err;
      }
      const exponentialCap = Math.min(maxDelayMs, baseDelayMs * 2 ** attempt);
      const jitteredDelayMs = Math.floor(random() * exponentialCap);
      if (jitteredDelayMs > 0) {
        await sleep(jitteredDelayMs);
      }
    }
  }
  throw lastError;
}
