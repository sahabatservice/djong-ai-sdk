/**
 * Universal AI client with multi-step tool calling, streaming, structured JSON
 * object generation with schema validation, embeddings, fallback provider chain,
 * retries, circuit breaker, and usage telemetry.
 */

import { resolveProvider } from './providers.js';
import {
  AiError,
  CircuitBreaker,
  createTimeoutSignal,
  isRetryableStatus,
  isSafeExternalUrl,
  sanitizeJson,
  withRetry,
} from './resilience.js';

/**
 * Define a strongly structured tool for LLM function calling.
 * @param {object} config
 * @param {string} config.name
 * @param {string} [config.description]
 * @param {object} [config.parameters]
 * @param {(args: any, context: { toolCallId: string, signal?: AbortSignal }) => any | Promise<any>} [config.execute]
 */
export function defineTool(config) {
  if (!config || typeof config.name !== 'string' || !config.name.trim()) {
    throw new AiError('Tool requires a non-empty string name', { code: 'TOOL_ERROR' });
  }
  return {
    name: config.name.trim(),
    description: config.description ?? '',
    parameters: config.parameters ?? { type: 'object', properties: {} },
    execute: typeof config.execute === 'function' ? config.execute : undefined,
  };
}

/**
 * Validate a value against a JSON Schema subset (type, required, properties,
 * items, enum, minLength, maxLength, minimum, maximum, additionalProperties).
 * @param {unknown} value
 * @param {object} schema
 * @param {string} [path='$']
 * @returns {{ valid: boolean, errors: string[] }}
 */
export function validateJsonSchema(value, schema, path = '$') {
  const errors = [];
  if (!schema || typeof schema !== 'object') {
    return { valid: true, errors };
  }

  if (schema.enum && !schema.enum.includes(value)) {
    errors.push(`${path}: value must be one of ${JSON.stringify(schema.enum)}`);
    return { valid: false, errors };
  }

  if (schema.type) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    const matches = types.some((t) => {
      if (t === 'null') return value === null;
      if (t === 'array') return Array.isArray(value);
      if (t === 'object') return value !== null && typeof value === 'object' && !Array.isArray(value);
      if (t === 'integer') return typeof value === 'number' && Number.isInteger(value);
      if (t === 'number') return typeof value === 'number' && !Number.isNaN(value);
      return typeof value === t;
    });
    if (!matches) {
      errors.push(`${path}: expected type ${types.join('|')}, got ${value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value}`);
      return { valid: false, errors };
    }
  }

  if (typeof value === 'string') {
    if (typeof schema.minLength === 'number' && value.length < schema.minLength) {
      errors.push(`${path}: string length must be >= ${schema.minLength}`);
    }
    if (typeof schema.maxLength === 'number' && value.length > schema.maxLength) {
      errors.push(`${path}: string length must be <= ${schema.maxLength}`);
    }
  }

  if (typeof value === 'number') {
    if (typeof schema.minimum === 'number' && value < schema.minimum) {
      errors.push(`${path}: number must be >= ${schema.minimum}`);
    }
    if (typeof schema.maximum === 'number' && value > schema.maximum) {
      errors.push(`${path}: number must be <= ${schema.maximum}`);
    }
  }

  if (Array.isArray(value) && schema.items) {
    for (let i = 0; i < value.length; i += 1) {
      const sub = validateJsonSchema(value[i], schema.items, `${path}[${i}]`);
      errors.push(...sub.errors);
    }
  }

  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    if (Array.isArray(schema.required)) {
      for (const reqKey of schema.required) {
        if (!Object.hasOwn(value, reqKey) || value[reqKey] === undefined) {
          errors.push(`${path}.${reqKey}: missing required property`);
        }
      }
    }
    if (schema.properties && typeof schema.properties === 'object') {
      for (const [key, propSchema] of Object.entries(schema.properties)) {
        if (Object.hasOwn(value, key) && value[key] !== undefined) {
          const sub = validateJsonSchema(value[key], propSchema, `${path}.${key}`);
          errors.push(...sub.errors);
        }
      }
      if (schema.additionalProperties === false) {
        for (const key of Object.keys(value)) {
          if (!Object.hasOwn(schema.properties, key)) {
            errors.push(`${path}.${key}: additional property is not allowed`);
          }
        }
      }
    }
  }

  return { valid: errors.length === 0, errors };
}

/**
 * Extract raw JSON text from a model response, stripping optional markdown code fences.
 * @param {string} raw
 * @returns {string}
 */
function extractJsonText(raw) {
  const trimmed = String(raw || '').trim();
  const fenced = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  if (fenced) return fenced[1].trim();
  return trimmed;
}

/**
 * Normalize message history and an optional standalone prompt into a shallow-cloned message array.
 * @param {{ messages?: Array<object>, prompt?: string }} options
 * @returns {Array<object>}
 */
function normalizeMessages({ messages, prompt }) {
  const list = Array.isArray(messages) ? messages.map((m) => ({ ...m })) : [];
  if (prompt !== undefined && prompt !== null) {
    list.push({ role: 'user', content: String(prompt) });
  }
  return list;
}

/**
 * Accumulate token usage counters from a step into a running total.
 * @param {{ inputTokens: number, outputTokens: number, totalTokens: number }} acc
 * @param {{ inputTokens?: number, outputTokens?: number, totalTokens?: number } | null | undefined} next
 * @returns {{ inputTokens: number, outputTokens: number, totalTokens: number }}
 */
function addUsage(acc, next) {
  if (!next) return acc;
  return {
    inputTokens: acc.inputTokens + (next.inputTokens || 0),
    outputTokens: acc.outputTokens + (next.outputTokens || 0),
    totalTokens: acc.totalTokens + (next.totalTokens || 0),
  };
}

/**
 * Resolve a provider entry and merge it with client-level defaults, circuit breaker, and fetch implementation.
 * @param {object} entry
 * @param {object} defaults
 * @returns {{ config: object, adapter: object, breaker: CircuitBreaker | null, timeoutMs: number, maxRetries: number, retryBaseDelayMs: number, fetchImpl: typeof fetch }}
 */
function normalizeTarget(entry, defaults) {
  const adapter = resolveProvider(entry.provider);
  let breaker = null;
  if (entry.circuitBreaker instanceof CircuitBreaker) {
    breaker = entry.circuitBreaker;
  } else if (entry.circuitBreaker && typeof entry.circuitBreaker === 'object') {
    breaker = new CircuitBreaker(entry.circuitBreaker);
  } else if (entry.circuitBreaker !== false && defaults.circuitBreaker instanceof CircuitBreaker) {
    breaker = defaults.circuitBreaker;
  } else if (entry.circuitBreaker !== false && defaults.circuitBreaker && typeof defaults.circuitBreaker === 'object') {
    breaker = new CircuitBreaker(defaults.circuitBreaker);
  }

  return {
    config: entry,
    adapter,
    breaker,
    timeoutMs: entry.timeoutMs ?? defaults.timeoutMs ?? 30000,
    maxRetries: entry.maxRetries ?? defaults.maxRetries ?? 2,
    retryBaseDelayMs: entry.retryBaseDelayMs ?? defaults.retryBaseDelayMs ?? 250,
    allowPrivateUrls: entry.allowPrivateUrls ?? defaults.allowPrivateUrls ?? true,
    fetchImpl: entry.fetch ?? defaults.fetch ?? globalThis.fetch,
  };
}

/**
 * Create a universal AI client instance.
 * @param {object} config
 */
export function createAI(config) {
  if (!config || !config.provider) {
    throw new AiError('createAI requires a provider configuration', { code: 'PROVIDER_UNSUPPORTED' });
  }

  const defaults = {
    timeoutMs: config.timeoutMs ?? 30000,
    maxRetries: config.maxRetries ?? 2,
    retryBaseDelayMs: config.retryBaseDelayMs ?? 250,
    circuitBreaker: config.circuitBreaker ?? false,
    allowPrivateUrls: config.allowPrivateUrls ?? true,
    fetch: config.fetch ?? globalThis.fetch,
  };

  const targets = [
    normalizeTarget(config, defaults),
    ...(Array.isArray(config.fallbacks) ? config.fallbacks.map((fb) => normalizeTarget(fb, defaults)) : []),
  ];

  const onUsage = typeof config.onUsage === 'function' ? config.onUsage : null;

  function emitUsage(info) {
    if (!onUsage) return;
    try {
      onUsage(info);
    } catch {
      // Telemetry callbacks must not break core execution.
    }
  }

  async function executeHttpRequest(target, req, signal, expectStream) {
    if (!isSafeExternalUrl(req.url, { allowPrivateUrls: target.allowPrivateUrls })) {
      throw new AiError(`SSRF blocked: unsafe endpoint URL "${req.url}"`, {
        code: 'SSRF_BLOCKED',
        provider: target.adapter.name,
        retryable: false,
      });
    }

    const fetchFn = target.fetchImpl;
    if (typeof fetchFn !== 'function') {
      throw new AiError('Global fetch is not available in this environment', {
        code: 'NETWORK_ERROR',
        provider: target.adapter.name,
      });
    }

    const executeOnce = async () => {
      const { signal: combinedSignal, cleanup, didTimeout } = createTimeoutSignal(signal, target.timeoutMs);
      try {
        const res = await fetchFn(req.url, {
          method: 'POST',
          headers: req.headers,
          body: JSON.stringify(req.body),
          signal: combinedSignal,
        });

        if (!res.ok) {
          let errText = '';
          try {
            errText = await res.text();
          } catch {
            errText = '';
          }
          throw new AiError(
            `Provider ${target.adapter.name} returned HTTP ${res.status}${errText ? `: ${errText.slice(0, 300)}` : ''}`,
            {
              code: 'HTTP_ERROR',
              status: res.status,
              provider: target.adapter.name,
              retryable: isRetryableStatus(res.status),
              details: errText,
            }
          );
        }

        if (expectStream) {
          if (!res.body) {
            throw new AiError(`Provider ${target.adapter.name} returned an empty response body`, {
              code: 'NETWORK_ERROR',
              provider: target.adapter.name,
              retryable: true,
            });
          }
          return { stream: res.body, cleanup };
        }

        const json = await res.json();
        cleanup();
        return { json };
      } catch (err) {
        cleanup();
        if (err instanceof AiError) throw err;
        if (didTimeout()) {
          throw new AiError(`Request to ${target.adapter.name} timed out after ${target.timeoutMs}ms`, {
            code: 'TIMEOUT',
            provider: target.adapter.name,
            retryable: true,
            cause: err,
          });
        }
        if (signal?.aborted || err?.name === 'AbortError') {
          throw new AiError('Request aborted', {
            code: 'ABORTED',
            provider: target.adapter.name,
            retryable: false,
            cause: err,
          });
        }
        throw new AiError(`Network error calling ${target.adapter.name}: ${err?.message || String(err)}`, {
          code: 'NETWORK_ERROR',
          provider: target.adapter.name,
          retryable: true,
          cause: err,
        });
      }
    };

    const runWithRetry = () =>
      withRetry(executeOnce, {
        maxRetries: target.maxRetries,
        baseDelayMs: target.retryBaseDelayMs,
        signal,
      });

    if (target.breaker) {
      return target.breaker.execute(runWithRetry, target.adapter.name);
    }
    return runWithRetry();
  }

  async function executeWithFallbacks(runner, signal) {
    let lastError;
    for (const target of targets) {
      if (signal?.aborted) {
        throw new AiError('Request aborted', { code: 'ABORTED', cause: signal.reason });
      }
      try {
        return await runner(target);
      } catch (err) {
        lastError = err;
        if (err instanceof AiError && err.code === 'ABORTED') {
          throw err;
        }
      }
    }
    throw lastError;
  }

  async function runToolCalls(toolCalls, toolsMap, signal) {
    const results = [];
    for (const tc of toolCalls) {
      const tool = toolsMap.get(tc.name);
      if (!tool || typeof tool.execute !== 'function') {
        results.push({
          toolCallId: tc.id,
          name: tc.name,
          result: { error: `Unknown or non-executable tool: ${tc.name}` },
          isError: true,
        });
        continue;
      }
      try {
        const output = await tool.execute(tc.arguments, { toolCallId: tc.id, signal });
        results.push({
          toolCallId: tc.id,
          name: tc.name,
          result: output,
          isError: false,
        });
      } catch (err) {
        results.push({
          toolCallId: tc.id,
          name: tc.name,
          result: { error: err?.message || String(err) },
          isError: true,
        });
      }
    }
    return results;
  }

  /**
   * Generate a text completion, executing multi-step tool calls automatically when executable tools are provided.
   * @param {object} [options={}]
   * @returns {Promise<{ text: string, messages: Array<object>, toolCalls: Array<object>, toolResults: Array<object>, usage: object, steps: number, provider: string, model: string, finishReason: string }>}
   */
  async function generateText(options = {}) {
    const conversation = normalizeMessages(options);
    const tools = Array.isArray(options.tools) ? options.tools : [];
    const toolsMap = new Map(tools.map((t) => [t.name, t]));
    const hasExecutableTools = tools.some((t) => typeof t.execute === 'function');
    const maxSteps = options.maxSteps ?? 5;

    let totalUsage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
    const allToolResults = [];
    let lastParsed = null;
    let lastProvider = null;
    let lastModel = null;
    let step = 0;

    while (step < maxSteps) {
      step += 1;
      const startedAt = Date.now();

      const { parsed, providerName, model } = await executeWithFallbacks(async (target) => {
        const req = target.adapter.buildChatRequest(target.config, {
          messages: conversation,
          system: options.system,
          tools,
          temperature: options.temperature,
          maxTokens: options.maxTokens,
          jsonMode: options.jsonMode,
          model: options.model,
          stream: false,
        });
        const { json } = await executeHttpRequest(target, req, options.signal, false);
        return {
          parsed: target.adapter.parseChatResponse(json),
          providerName: target.adapter.name,
          model: req.model,
        };
      }, options.signal);

      lastParsed = parsed;
      lastProvider = providerName;
      lastModel = model;
      totalUsage = addUsage(totalUsage, parsed.usage);

      emitUsage({
        provider: providerName,
        model,
        operation: 'generateText',
        ...parsed.usage,
        latencyMs: Date.now() - startedAt,
        step,
      });

      conversation.push({
        role: 'assistant',
        content: parsed.text,
        ...(parsed.toolCalls.length > 0 ? { toolCalls: parsed.toolCalls } : {}),
      });

      if (parsed.toolCalls.length === 0 || !hasExecutableTools) {
        return {
          text: parsed.text,
          messages: conversation,
          toolCalls: parsed.toolCalls,
          toolResults: allToolResults,
          usage: totalUsage,
          steps: step,
          provider: providerName,
          model,
          finishReason: parsed.finishReason,
        };
      }

      if (step >= maxSteps) {
        throw new AiError(`Exceeded maximum tool-calling steps (${maxSteps})`, {
          code: 'MAX_STEPS_EXCEEDED',
          provider: providerName,
          retryable: false,
        });
      }

      const stepResults = await runToolCalls(parsed.toolCalls, toolsMap, options.signal);
      for (const tr of stepResults) {
        allToolResults.push(tr);
        conversation.push({
          role: 'tool',
          toolCallId: tr.toolCallId,
          name: tr.name,
          content: typeof tr.result === 'string' ? tr.result : JSON.stringify(tr.result),
        });
      }
    }

    return {
      text: lastParsed?.text ?? '',
      messages: conversation,
      toolCalls: lastParsed?.toolCalls ?? [],
      toolResults: allToolResults,
      usage: totalUsage,
      steps: step,
      provider: lastProvider,
      model: lastModel,
      finishReason: lastParsed?.finishReason ?? 'stop',
    };
  }

  /**
   * Stream text deltas, tool calls, tool results, and final usage metadata across one or more tool-calling steps.
   * @param {object} [options={}]
   * @returns {AsyncGenerator<object>}
   */
  async function* streamText(options = {}) {
    const conversation = normalizeMessages(options);
    const tools = Array.isArray(options.tools) ? options.tools : [];
    const toolsMap = new Map(tools.map((t) => [t.name, t]));
    const hasExecutableTools = tools.some((t) => typeof t.execute === 'function');
    const maxSteps = options.maxSteps ?? 5;

    let totalUsage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
    let fullText = '';
    let step = 0;
    let lastProvider = null;
    let lastModel = null;

    while (step < maxSteps) {
      step += 1;
      const startedAt = Date.now();

      const { stream, cleanup, adapter, providerName, model } = await executeWithFallbacks(async (target) => {
        const req = target.adapter.buildChatRequest(target.config, {
          messages: conversation,
          system: options.system,
          tools,
          temperature: options.temperature,
          maxTokens: options.maxTokens,
          jsonMode: options.jsonMode,
          model: options.model,
          stream: true,
        });
        const res = await executeHttpRequest(target, req, options.signal, true);
        return {
          stream: res.stream,
          cleanup: res.cleanup,
          adapter: target.adapter,
          providerName: target.adapter.name,
          model: req.model,
        };
      }, options.signal);

      lastProvider = providerName;
      lastModel = model;
      let stepText = '';
      const stepToolCalls = [];
      let stepUsage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };

      try {
        for await (const event of adapter.parseStream(stream, options.signal)) {
          if (event.type === 'delta') {
            stepText += event.text;
            fullText += event.text;
            yield { type: 'delta', text: event.text };
          } else if (event.type === 'tool_call') {
            stepToolCalls.push(event.toolCall);
            yield { type: 'tool_call', toolCall: event.toolCall };
          } else if (event.type === 'done' && event.usage) {
            stepUsage = event.usage;
          }
        }
      } finally {
        cleanup();
      }

      totalUsage = addUsage(totalUsage, stepUsage);
      emitUsage({
        provider: providerName,
        model,
        operation: 'streamText',
        ...stepUsage,
        latencyMs: Date.now() - startedAt,
        step,
      });

      conversation.push({
        role: 'assistant',
        content: stepText,
        ...(stepToolCalls.length > 0 ? { toolCalls: stepToolCalls } : {}),
      });

      if (stepToolCalls.length === 0 || !hasExecutableTools) {
        yield {
          type: 'done',
          text: fullText,
          usage: totalUsage,
          provider: lastProvider,
          model: lastModel,
          steps: step,
        };
        return;
      }

      if (step >= maxSteps) {
        throw new AiError(`Exceeded maximum tool-calling steps (${maxSteps})`, {
          code: 'MAX_STEPS_EXCEEDED',
          provider: providerName,
          retryable: false,
        });
      }

      const stepResults = await runToolCalls(stepToolCalls, toolsMap, options.signal);
      for (const tr of stepResults) {
        conversation.push({
          role: 'tool',
          toolCallId: tr.toolCallId,
          name: tr.name,
          content: typeof tr.result === 'string' ? tr.result : JSON.stringify(tr.result),
        });
        yield {
          type: 'tool_result',
          toolCallId: tr.toolCallId,
          name: tr.name,
          result: tr.result,
        };
      }
    }
  }

  /**
   * Generate a structured JSON object validated against a JSON Schema, with automatic repair retries on invalid output.
   * @param {object} [options={}]
   * @returns {Promise<{ object: any, rawText: string, usage: object, provider: string, model: string, attempts: number }>}
   */
  async function generateObject(options = {}) {
    if (!options.schema || typeof options.schema !== 'object') {
      throw new AiError('generateObject requires a JSON schema object', { code: 'VALIDATION_ERROR' });
    }

    const maxAttempts = (options.maxRetries ?? 2) + 1;
    const schemaInstruction = [
      options.system || '',
      'Respond ONLY with a single valid JSON value matching this JSON Schema (no prose, no markdown fences):',
      JSON.stringify(options.schema),
    ]
      .filter(Boolean)
      .join('\n\n');

    const conversation = normalizeMessages(options);
    let totalUsage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
    let lastError = null;

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      const res = await generateText({
        messages: conversation,
        system: schemaInstruction,
        temperature: options.temperature ?? 0,
        maxTokens: options.maxTokens,
        signal: options.signal,
        model: options.model,
        jsonMode: true,
        maxSteps: 1,
      });

      totalUsage = addUsage(totalUsage, res.usage);
      const rawJson = extractJsonText(res.text);

      let parsed;
      try {
        parsed = sanitizeJson(JSON.parse(rawJson));
      } catch (parseErr) {
        lastError = new AiError(`Model returned invalid JSON: ${parseErr.message}`, {
          code: 'INVALID_JSON',
          provider: res.provider,
          details: res.text,
          cause: parseErr,
        });
        conversation.push({ role: 'assistant', content: res.text });
        conversation.push({
          role: 'user',
          content: `Your previous response was not valid JSON (${parseErr.message}). Return ONLY valid JSON matching the schema.`,
        });
        continue;
      }

      const validation = validateJsonSchema(parsed, options.schema);
      if (!validation.valid) {
        lastError = new AiError(`JSON output failed schema validation: ${validation.errors.join('; ')}`, {
          code: 'VALIDATION_ERROR',
          provider: res.provider,
          details: validation.errors,
        });
        conversation.push({ role: 'assistant', content: res.text });
        conversation.push({
          role: 'user',
          content: `Your JSON did not satisfy the schema: ${validation.errors.join('; ')}. Return ONLY corrected valid JSON.`,
        });
        continue;
      }

      return {
        object: parsed,
        rawText: res.text,
        usage: totalUsage,
        provider: res.provider,
        model: res.model,
        attempts: attempt,
      };
    }

    throw lastError;
  }

  /**
   * Generate vector embeddings for one or more input strings using the configured provider or fallbacks.
   * @param {object} [options={}]
   * @returns {Promise<{ embeddings: Array<Array<number>>, embedding: Array<number>, usage: object, provider: string, model: string }>}
   */
  async function embed(options = {}) {
    const inputs = Array.isArray(options.input) ? options.input.map(String) : [String(options.input ?? '')];
    const startedAt = Date.now();

    const { parsed, providerName, model } = await executeWithFallbacks(async (target) => {
      const req = target.adapter.buildEmbedRequest(target.config, {
        inputs,
        model: options.model,
      });
      const { json } = await executeHttpRequest(target, req, options.signal, false);
      return {
        parsed: target.adapter.parseEmbedResponse(json),
        providerName: target.adapter.name,
        model: req.model,
      };
    }, options.signal);

    emitUsage({
      provider: providerName,
      model,
      operation: 'embed',
      ...parsed.usage,
      latencyMs: Date.now() - startedAt,
      step: 1,
    });

    return {
      embeddings: parsed.embeddings,
      embedding: parsed.embeddings[0] || [],
      usage: parsed.usage,
      provider: providerName,
      model,
    };
  }

  return {
    generateText,
    streamText,
    generateObject,
    embed,
  };
}
