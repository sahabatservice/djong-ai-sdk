/**
 * Resilience primitives, typed errors, retry with exponential backoff,
 * circuit breaker, and SSE/NDJSON stream parsers.
 * Zero external dependencies. Compatible with Node.js 22+ and modern browsers.
 */

/**
 * Typed error class for AI provider, network, timeout, validation, and MCP failures.
 */
export class AiError extends Error {
  /**
   * @param {string} message
   * @param {object} [options]
   * @param {string} [options.code]
   * @param {number} [options.status]
   * @param {string} [options.provider]
   * @param {boolean} [options.retryable]
   * @param {unknown} [options.cause]
   * @param {unknown} [options.details]
   */
  constructor(message, options = {}) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'AiError';
    this.code = options.code ?? 'AI_ERROR';
    this.status = options.status ?? undefined;
    this.provider = options.provider ?? undefined;
    this.retryable = Boolean(options.retryable);
    this.details = options.details ?? undefined;
  }
}

/**
 * Three-state circuit breaker (CLOSED, OPEN, HALF_OPEN) to protect against cascading provider failures.
 */
export class CircuitBreaker {
  /**
   * @param {object} [options]
   * @param {number} [options.failureThreshold=5]
   * @param {number} [options.resetTimeoutMs=30000]
   * @param {number} [options.halfOpenMaxCalls=1]
   */
  constructor(options = {}) {
    this.failureThreshold = options.failureThreshold ?? 5;
    this.resetTimeoutMs = options.resetTimeoutMs ?? 30000;
    this.halfOpenMaxCalls = options.halfOpenMaxCalls ?? 1;

    this._state = 'CLOSED';
    this._failureCount = 0;
    this._openedAt = 0;
    this._halfOpenInFlight = 0;
  }

  /**
   * Return the current circuit breaker state, transitioning from OPEN to HALF_OPEN once the reset timeout elapses.
   * @returns {'CLOSED' | 'OPEN' | 'HALF_OPEN'}
   */
  get state() {
    if (this._state === 'OPEN' && Date.now() - this._openedAt >= this.resetTimeoutMs) {
      this._state = 'HALF_OPEN';
      this._halfOpenInFlight = 0;
    }
    return this._state;
  }

  /**
   * Return the current consecutive failure count.
   * @returns {number}
   */
  get failureCount() {
    return this._failureCount;
  }

  /**
   * Determine whether a new call is currently permitted by the circuit breaker.
   * @returns {boolean}
   */
  canExecute() {
    const current = this.state;
    if (current === 'CLOSED') {
      return true;
    }
    if (current === 'HALF_OPEN') {
      return this._halfOpenInFlight < this.halfOpenMaxCalls;
    }
    return false;
  }

  /**
   * Record a successful call, closing the circuit and resetting failure counters.
   */
  recordSuccess() {
    this._failureCount = 0;
    this._state = 'CLOSED';
    this._openedAt = 0;
    this._halfOpenInFlight = 0;
  }

  /**
   * Record a failed call and open the circuit if the failure threshold is reached or if in HALF_OPEN state.
   */
  recordFailure() {
    this._failureCount += 1;
    if (this._state === 'HALF_OPEN' || this._failureCount >= this.failureThreshold) {
      this._state = 'OPEN';
      this._openedAt = Date.now();
      this._halfOpenInFlight = 0;
    }
  }

  /**
   * Manually reset the circuit breaker back to the CLOSED state.
   */
  reset() {
    this.recordSuccess();
  }

  /**
   * @template T
   * @param {() => Promise<T>} fn
   * @param {string} [provider]
   * @returns {Promise<T>}
   */
  async execute(fn, provider) {
    if (!this.canExecute()) {
      throw new AiError('Circuit breaker is open', {
        code: 'CIRCUIT_OPEN',
        provider,
        retryable: false,
      });
    }

    const wasHalfOpen = this.state === 'HALF_OPEN';
    if (wasHalfOpen) {
      this._halfOpenInFlight += 1;
    }

    try {
      const result = await fn();
      this.recordSuccess();
      return result;
    } catch (err) {
      if (wasHalfOpen) {
        this._halfOpenInFlight = Math.max(0, this._halfOpenInFlight - 1);
      }
      if (!(err instanceof AiError && err.code === 'ABORTED')) {
        this.recordFailure();
      }
      throw err;
    }
  }
}

/**
 * Determine whether an HTTP status code is retryable.
 * @param {number} status
 * @returns {boolean}
 */
export function isRetryableStatus(status) {
  return status === 408 || status === 409 || status === 429 || (status >= 500 && status <= 599);
}

/**
 * Sleep for `ms` milliseconds, aborting early if `signal` triggers.
 * @param {number} ms
 * @param {AbortSignal} [signal]
 * @returns {Promise<void>}
 */
export function sleep(ms, signal) {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new AiError('Request aborted', { code: 'ABORTED', cause: signal.reason }));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new AiError('Request aborted', { code: 'ABORTED', cause: signal?.reason }));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Execute `fn` with exponential backoff retries.
 * @template T
 * @param {(attempt: number) => Promise<T>} fn
 * @param {object} [options]
 * @param {number} [options.maxRetries=2]
 * @param {number} [options.baseDelayMs=250]
 * @param {number} [options.maxDelayMs=5000]
 * @param {boolean} [options.jitter=true]
 * @param {(error: unknown, attempt: number) => boolean} [options.shouldRetry]
 * @param {AbortSignal} [options.signal]
 * @returns {Promise<T>}
 */
export async function withRetry(fn, options = {}) {
  const maxRetries = options.maxRetries ?? 2;
  const baseDelayMs = options.baseDelayMs ?? 250;
  const maxDelayMs = options.maxDelayMs ?? 5000;
  const jitter = options.jitter ?? true;
  const signal = options.signal;
  const shouldRetry =
    options.shouldRetry ??
    ((err) => {
      if (err instanceof AiError) {
        return err.retryable && err.code !== 'ABORTED' && err.code !== 'CIRCUIT_OPEN';
      }
      return true;
    });

  let lastError;
  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    if (signal?.aborted) {
      throw new AiError('Request aborted', { code: 'ABORTED', cause: signal.reason });
    }
    try {
      return await fn(attempt);
    } catch (err) {
      lastError = err;
      if (attempt >= maxRetries || !shouldRetry(err, attempt)) {
        throw err;
      }
      const exp = Math.min(maxDelayMs, baseDelayMs * 2 ** attempt);
      const delay = jitter ? Math.round(exp * (0.5 + Math.random() * 0.5)) : exp;
      await sleep(delay, signal);
    }
  }
  throw lastError;
}

/**
 * Create a combined AbortSignal with an optional timeout.
 * @param {AbortSignal | undefined} userSignal
 * @param {number | undefined} timeoutMs
 * @returns {{ signal: AbortSignal, cleanup: () => void, didTimeout: () => boolean }}
 */
export function createTimeoutSignal(userSignal, timeoutMs) {
  const controller = new AbortController();
  let timedOut = false;
  let timer = null;

  const onUserAbort = () => {
    controller.abort(userSignal?.reason);
  };

  if (userSignal) {
    if (userSignal.aborted) {
      controller.abort(userSignal.reason);
    } else {
      userSignal.addEventListener('abort', onUserAbort, { once: true });
    }
  }

  if (typeof timeoutMs === 'number' && timeoutMs > 0 && !controller.signal.aborted) {
    timer = setTimeout(() => {
      timedOut = true;
      controller.abort(new AiError(`Request timed out after ${timeoutMs}ms`, { code: 'TIMEOUT', retryable: true }));
    }, timeoutMs);
  }

  return {
    signal: controller.signal,
    didTimeout: () => timedOut,
    cleanup: () => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      if (userSignal) {
        userSignal.removeEventListener('abort', onUserAbort);
      }
    },
  };
}

/**
 * Normalize a ReadableStream or async iterable of bytes/strings into decoded text chunks.
 * @param {ReadableStream<Uint8Array> | AsyncIterable<Uint8Array | string>} body
 * @param {AbortSignal} [signal]
 * @returns {AsyncGenerator<string>}
 */
async function* readTextChunks(body, signal) {
  const decoder = new TextDecoder();
  if (typeof body?.getReader === 'function') {
    const reader = body.getReader();
    try {
      while (true) {
        if (signal?.aborted) {
          await reader.cancel(signal.reason).catch(() => {});
          throw new AiError('Stream aborted', { code: 'ABORTED', cause: signal.reason });
        }
        const { done, value } = await reader.read();
        if (done) break;
        if (typeof value === 'string') {
          yield value;
        } else if (value) {
          yield decoder.decode(value, { stream: true });
        }
      }
      const trailing = decoder.decode();
      if (trailing) yield trailing;
    } finally {
      reader.releaseLock();
    }
    return;
  }

  for await (const chunk of body) {
    if (signal?.aborted) {
      throw new AiError('Stream aborted', { code: 'ABORTED', cause: signal.reason });
    }
    if (typeof chunk === 'string') {
      yield chunk;
    } else if (chunk) {
      yield decoder.decode(chunk, { stream: true });
    }
  }
  const trailing = decoder.decode();
  if (trailing) yield trailing;
}

/**
 * Parse a Server-Sent Events (SSE) byte stream into structured event objects.
 * @param {ReadableStream<Uint8Array> | AsyncIterable<Uint8Array | string>} stream
 * @param {AbortSignal} [signal]
 * @returns {AsyncGenerator<{ event: string, data: string, id?: string }>}
 */
export async function* parseSseStream(stream, signal) {
  let buffer = '';
  let eventName = 'message';
  let dataLines = [];
  let eventId;

  const flushEvent = () => {
    if (dataLines.length === 0) {
      eventName = 'message';
      return null;
    }
    const payload = {
      event: eventName,
      data: dataLines.join('\n'),
      ...(eventId !== undefined ? { id: eventId } : {}),
    };
    eventName = 'message';
    dataLines = [];
    return payload;
  };

  for await (const chunk of readTextChunks(stream, signal)) {
    buffer += chunk;
    let newlineIndex = buffer.indexOf('\n');
    while (newlineIndex !== -1) {
      let line = buffer.slice(0, newlineIndex);
      buffer = buffer.slice(newlineIndex + 1);
      if (line.endsWith('\r')) {
        line = line.slice(0, -1);
      }

      if (line === '') {
        const evt = flushEvent();
        if (evt) yield evt;
      } else if (!line.startsWith(':')) {
        const colonIdx = line.indexOf(':');
        const field = colonIdx === -1 ? line : line.slice(0, colonIdx);
        let value = colonIdx === -1 ? '' : line.slice(colonIdx + 1);
        if (value.startsWith(' ')) {
          value = value.slice(1);
        }
        if (field === 'event') {
          eventName = value || 'message';
        } else if (field === 'data') {
          dataLines.push(value);
        } else if (field === 'id') {
          eventId = value;
        }
      }

      newlineIndex = buffer.indexOf('\n');
    }
  }

  if (buffer.length > 0) {
    const line = buffer.endsWith('\r') ? buffer.slice(0, -1) : buffer;
    if (line.startsWith('data:')) {
      let value = line.slice(5);
      if (value.startsWith(' ')) value = value.slice(1);
      dataLines.push(value);
    }
  }

  const finalEvent = flushEvent();
  if (finalEvent) yield finalEvent;
}

/**
 * Parse a newline-delimited JSON (NDJSON) stream into parsed JSON objects.
 * @param {ReadableStream<Uint8Array> | AsyncIterable<Uint8Array | string>} stream
 * @param {AbortSignal} [signal]
 * @returns {AsyncGenerator<any>}
 */
export async function* parseNdjsonStream(stream, signal) {
  let buffer = '';

  for await (const chunk of readTextChunks(stream, signal)) {
    buffer += chunk;
    let newlineIndex = buffer.indexOf('\n');
    while (newlineIndex !== -1) {
      const line = buffer.slice(0, newlineIndex).trim();
      buffer = buffer.slice(newlineIndex + 1);
      if (line.length > 0) {
        yield JSON.parse(line);
      }
      newlineIndex = buffer.indexOf('\n');
    }
  }

  const trailing = buffer.trim();
  if (trailing.length > 0) {
    yield JSON.parse(trailing);
  }
}
