/**
 * Resilience primitives, typed errors, retry with exponential backoff,
 * circuit breaker, and SSE/NDJSON stream parsers.
 * Zero external dependencies. Compatible with Node.js 22+ and modern browsers.
 */

const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/**
 * Recursively strips prototype-pollution keys (`__proto__`, `constructor`, `prototype`)
 * from parsed JSON values.
 * @param {unknown} value
 * @returns {any}
 */
export function sanitizeJson(value) {
  if (Array.isArray(value)) {
    return value.map(sanitizeJson);
  }
  if (value && typeof value === 'object') {
    const clean = {};
    for (const [k, v] of Object.entries(value)) {
      if (DANGEROUS_KEYS.has(k)) continue;
      clean[k] = sanitizeJson(v);
    }
    return clean;
  }
  return value;
}

function parseIPv4(ip) {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  const nums = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (n < 0 || n > 255) return null;
    nums.push(n);
  }
  return nums;
}

function parseIPv6Groups(ip) {
  const zoneIdx = ip.indexOf('%');
  const clean = (zoneIdx === -1 ? ip : ip.slice(0, zoneIdx)).toLowerCase();
  let working = clean;

  const lastColon = working.lastIndexOf(':');
  if (lastColon !== -1 && working.slice(lastColon + 1).includes('.')) {
    const octets = parseIPv4(working.slice(lastColon + 1));
    if (!octets) return null;
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    working = `${working.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const doubleColonParts = working.split('::');
  if (doubleColonParts.length > 2) return null;

  const left = doubleColonParts[0] ? doubleColonParts[0].split(':') : [];
  const right = doubleColonParts.length === 2 && doubleColonParts[1] ? doubleColonParts[1].split(':') : [];
  const missing = 8 - (left.length + right.length);
  if (doubleColonParts.length === 1 && missing !== 0) return null;
  if (doubleColonParts.length === 2 && missing < 1) return null;

  const full = [...left, ...Array(Math.max(0, missing)).fill('0'), ...right];
  if (full.length !== 8) return null;

  const groups = [];
  for (const g of full) {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
    groups.push(parseInt(g, 16));
  }
  return groups;
}

function extractEmbeddedIPv4(groups) {
  const isMapped =
    groups[0] === 0 &&
    groups[1] === 0 &&
    groups[2] === 0 &&
    groups[3] === 0 &&
    groups[4] === 0 &&
    groups[5] === 0xffff;
  const isCompat =
    groups[0] === 0 &&
    groups[1] === 0 &&
    groups[2] === 0 &&
    groups[3] === 0 &&
    groups[4] === 0 &&
    groups[5] === 0;
  if (!isMapped && !isCompat) return null;
  return [(groups[6] >> 8) & 0xff, groups[6] & 0xff, (groups[7] >> 8) & 0xff, groups[7] & 0xff];
}

function isAlwaysBlockedIPv4(octets) {
  const [a, b] = octets;
  if (a === 0) return true; // 0.0.0.0/8 unspecified
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local & cloud metadata
  return false;
}

function isPrivateOrLoopbackIPv4(octets) {
  const [a, b] = octets;
  if (isAlwaysBlockedIPv4(octets)) return true;
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  return false;
}

/**
 * Validates that a target URL is safe for outbound AI/MCP HTTP requests (SSRF guard).
 * Always blocks non-http(s) schemes (`file:`, `gopher:`, etc.), cloud metadata endpoints
 * (`169.254.0.0/16`, `metadata.google.internal`), and unspecified `0.0.0.0` / `::`.
 * When `allowPrivateUrls` is `false` (default), also blocks loopback (`127.0.0.1`, `::1`,
 * `::ffff:127.0.0.1`), `localhost`, `.local`, and RFC 1918 / ULA / link-local IP ranges.
 *
 * @param {string} rawUrl
 * @param {{ allowPrivateUrls?: boolean }} [opts]
 * @returns {boolean}
 */
export function isSafeExternalUrl(rawUrl, opts = {}) {
  if (!rawUrl || typeof rawUrl !== 'string') return false;
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return false;
  }

  let host = parsed.hostname.toLowerCase();
  if (host.startsWith('[') && host.endsWith(']')) {
    host = host.slice(1, -1);
  }
  const normalizedHost = host.endsWith('.') ? host.slice(0, -1) : host;
  if (!normalizedHost) return false;

  if (normalizedHost === 'metadata.google.internal' || normalizedHost === 'metadata.goog') {
    return false;
  }

  const ipv4 = parseIPv4(normalizedHost);
  if (ipv4) {
    if (isAlwaysBlockedIPv4(ipv4)) return false;
    if (opts.allowPrivateUrls !== true && isPrivateOrLoopbackIPv4(ipv4)) return false;
    return true;
  }

  if (normalizedHost.includes(':')) {
    const groups = parseIPv6Groups(normalizedHost);
    if (!groups) return false;
    const firstSevenZero = groups.slice(0, 7).every((g) => g === 0);
    if (firstSevenZero && groups[7] === 0) return false; // :: unspecified
    if ((groups[0] & 0xffc0) === 0xfe80) return false; // fe80::/10 link-local

    const embedded = extractEmbeddedIPv4(groups);
    if (embedded) {
      if (isAlwaysBlockedIPv4(embedded)) return false;
      if (opts.allowPrivateUrls !== true && isPrivateOrLoopbackIPv4(embedded)) return false;
      return true;
    }

    if (opts.allowPrivateUrls !== true) {
      if (firstSevenZero && groups[7] === 1) return false; // ::1 loopback
      if ((groups[0] & 0xfe00) === 0xfc00) return false; // fc00::/7 ULA
    }
    return true;
  }

  if (opts.allowPrivateUrls !== true) {
    if (
      normalizedHost === 'localhost' ||
      normalizedHost.endsWith('.localhost') ||
      normalizedHost.endsWith('.local')
    ) {
      return false;
    }
  }

  return true;
}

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
