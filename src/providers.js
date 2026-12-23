/**
 * Provider adapters for OpenAI (and OpenAI-compatible APIs), Google Gemini,
 * Anthropic Claude, and Ollama.
 * Zero external dependencies.
 */

import { AiError, parseNdjsonStream, parseSseStream, sanitizeJson } from './resilience.js';

/**
 * Remove one or more trailing slashes from a URL string.
 * @param {string} url
 * @returns {string}
 */
function stripTrailingSlash(url) {
  return String(url || '').replace(/\/+$/, '');
}

/**
 * Safely parse a JSON string, returning a fallback value on empty or invalid input.
 * @param {unknown} str
 * @param {any} [fallback={}]
 * @returns {any}
 */
function safeJsonParse(str, fallback = {}) {
  if (typeof str !== 'string') return str ?? fallback;
  const trimmed = str.trim();
  if (!trimmed) return fallback;
  try {
    return sanitizeJson(JSON.parse(trimmed));
  } catch {
    return fallback;
  }
}

/**
 * Normalize provider token usage counts into a consistent `{ inputTokens, outputTokens, totalTokens }` object.
 * @param {number} [inputTokens=0]
 * @param {number} [outputTokens=0]
 * @param {number} [totalTokens]
 * @returns {{ inputTokens: number, outputTokens: number, totalTokens: number }}
 */
function normalizeUsage(inputTokens = 0, outputTokens = 0, totalTokens) {
  const input = Number(inputTokens) || 0;
  const output = Number(outputTokens) || 0;
  const total = totalTokens !== undefined ? Number(totalTokens) || 0 : input + output;
  return { inputTokens: input, outputTokens: output, totalTokens: total };
}

/**
 * Generate a synthetic tool call identifier when a provider omits one.
 * @param {string} prefix
 * @param {number} index
 * @returns {string}
 */
function generateToolCallId(prefix, index) {
  return `${prefix}_${Date.now().toString(36)}_${index}`;
}

/* -------------------------------------------------------------------------- */
/* OpenAI (and OpenAI-compatible endpoints)                                   */
/* -------------------------------------------------------------------------- */

/**
 * Convert SDK chat messages and optional system prompt into OpenAI Chat Completions message format.
 * @param {Array<object>} messages
 * @param {string} [system]
 * @returns {Array<object>}
 */
function toOpenAiMessages(messages, system) {
  const out = [];
  if (system) {
    out.push({ role: 'system', content: system });
  }
  for (const msg of messages) {
    if (msg.role === 'assistant' && Array.isArray(msg.toolCalls) && msg.toolCalls.length > 0) {
      out.push({
        role: 'assistant',
        content: msg.content || null,
        tool_calls: msg.toolCalls.map((tc) => ({
          id: tc.id,
          type: 'function',
          function: {
            name: tc.name,
            arguments: typeof tc.arguments === 'string' ? tc.arguments : JSON.stringify(tc.arguments ?? {}),
          },
        })),
      });
    } else if (msg.role === 'tool') {
      out.push({
        role: 'tool',
        tool_call_id: msg.toolCallId,
        name: msg.name,
        content: typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content ?? ''),
      });
    } else {
      out.push({ role: msg.role, content: msg.content ?? '' });
    }
  }
  return out;
}

/**
 * Provider adapter for OpenAI and OpenAI-compatible Chat Completions and Embeddings APIs.
 */
export const openaiProvider = {
  name: 'openai',
  defaultBaseUrl: 'https://api.openai.com/v1',
  defaultModel: 'gpt-4o-mini',
  defaultEmbeddingModel: 'text-embedding-3-small',

  /**
   * Build an OpenAI Chat Completions HTTP request payload.
   * @param {object} config
   * @param {object} params
   * @returns {{ url: string, headers: Record<string, string>, body: object, model: string }}
   */
  buildChatRequest(config, params) {
    const baseUrl = stripTrailingSlash(config.baseUrl || this.defaultBaseUrl);
    const model = params.model || config.model || this.defaultModel;
    const body = {
      model,
      messages: toOpenAiMessages(params.messages, params.system),
    };

    if (params.temperature !== undefined) body.temperature = params.temperature;
    if (params.maxTokens !== undefined) body.max_tokens = params.maxTokens;
    if (params.jsonMode) body.response_format = { type: 'json_object' };
    if (params.tools && params.tools.length > 0) {
      body.tools = params.tools.map((t) => ({
        type: 'function',
        function: {
          name: t.name,
          description: t.description || '',
          parameters: t.parameters || { type: 'object', properties: {} },
        },
      }));
    }
    if (params.stream) {
      body.stream = true;
      body.stream_options = { include_usage: true };
    }

    const headers = {
      'Content-Type': 'application/json',
      ...(config.apiKey ? { Authorization: `Bearer ${config.apiKey}` } : {}),
      ...(config.headers || {}),
    };

    return {
      url: `${baseUrl}/chat/completions`,
      headers,
      body,
      model,
    };
  },

  /**
   * Parse an OpenAI Chat Completions JSON response into text, tool calls, finish reason, and usage.
   * @param {object} json
   * @returns {{ text: string, toolCalls: Array<object>, finishReason: string, usage: object }}
   */
  parseChatResponse(json) {
    const choice = json?.choices?.[0];
    const message = choice?.message || {};
    const toolCalls = Array.isArray(message.tool_calls)
      ? message.tool_calls.map((tc, idx) => ({
          id: tc.id || generateToolCallId('call', idx),
          name: tc.function?.name || '',
          arguments: safeJsonParse(tc.function?.arguments, {}),
        }))
      : [];

    return {
      text: typeof message.content === 'string' ? message.content : '',
      toolCalls,
      finishReason: choice?.finish_reason || 'stop',
      usage: normalizeUsage(
        json?.usage?.prompt_tokens,
        json?.usage?.completion_tokens,
        json?.usage?.total_tokens
      ),
    };
  },

  /**
   * Parse an OpenAI SSE chat completion stream into delta, tool_call, and done events.
   * @param {ReadableStream<Uint8Array> | AsyncIterable<Uint8Array | string>} stream
   * @param {AbortSignal} [signal]
   * @returns {AsyncGenerator<object>}
   */
  async *parseStream(stream, signal) {
    const toolBuilders = new Map();
    let usage = normalizeUsage(0, 0, 0);

    for await (const evt of parseSseStream(stream, signal)) {
      if (!evt.data || evt.data === '[DONE]') continue;
      let chunk;
      try {
        chunk = JSON.parse(evt.data);
      } catch {
        continue;
      }

      if (chunk.usage) {
        usage = normalizeUsage(
          chunk.usage.prompt_tokens,
          chunk.usage.completion_tokens,
          chunk.usage.total_tokens
        );
      }

      const delta = chunk?.choices?.[0]?.delta;
      if (!delta) continue;

      if (typeof delta.content === 'string' && delta.content.length > 0) {
        yield { type: 'delta', text: delta.content };
      }

      if (Array.isArray(delta.tool_calls)) {
        for (const tc of delta.tool_calls) {
          const idx = tc.index ?? 0;
          let entry = toolBuilders.get(idx);
          if (!entry) {
            entry = {
              id: tc.id || generateToolCallId('call', idx),
              name: tc.function?.name || '',
              argumentsText: '',
            };
            toolBuilders.set(idx, entry);
          } else {
            if (tc.id) entry.id = tc.id;
            if (tc.function?.name) entry.name += tc.function.name;
          }
          if (typeof tc.function?.arguments === 'string') {
            entry.argumentsText += tc.function.arguments;
          }
        }
      }
    }

    for (const [, entry] of [...toolBuilders.entries()].sort((a, b) => a[0] - b[0])) {
      yield {
        type: 'tool_call',
        toolCall: {
          id: entry.id,
          name: entry.name,
          arguments: safeJsonParse(entry.argumentsText, {}),
        },
      };
    }

    yield { type: 'done', usage };
  },

  /**
   * Build an OpenAI Embeddings HTTP request payload.
   * @param {object} config
   * @param {object} params
   * @returns {{ url: string, headers: Record<string, string>, body: object, model: string }}
   */
  buildEmbedRequest(config, params) {
    const baseUrl = stripTrailingSlash(config.baseUrl || this.defaultBaseUrl);
    const model = params.model || config.embeddingModel || this.defaultEmbeddingModel;
    const headers = {
      'Content-Type': 'application/json',
      ...(config.apiKey ? { Authorization: `Bearer ${config.apiKey}` } : {}),
      ...(config.headers || {}),
    };
    return {
      url: `${baseUrl}/embeddings`,
      headers,
      body: {
        model,
        input: params.inputs,
      },
      model,
    };
  },

  /**
   * Parse an OpenAI Embeddings JSON response into ordered embedding vectors and usage metadata.
   * @param {object} json
   * @returns {{ embeddings: Array<Array<number>>, usage: object }}
   */
  parseEmbedResponse(json) {
    const data = Array.isArray(json?.data) ? [...json.data].sort((a, b) => (a.index ?? 0) - (b.index ?? 0)) : [];
    return {
      embeddings: data.map((item) => item.embedding),
      usage: normalizeUsage(json?.usage?.prompt_tokens, 0, json?.usage?.total_tokens),
    };
  },
};

/* -------------------------------------------------------------------------- */
/* Google Gemini (generateContent / streamGenerateContent)                    */
/* -------------------------------------------------------------------------- */

/**
 * Convert SDK chat messages into Google Gemini `contents` payload format.
 * @param {Array<object>} messages
 * @returns {Array<object>}
 */
function toGeminiContents(messages) {
  const contents = [];
  for (const msg of messages) {
    if (msg.role === 'system') continue;

    if (msg.role === 'assistant') {
      const parts = [];
      if (msg.content) parts.push({ text: msg.content });
      if (Array.isArray(msg.toolCalls)) {
        for (const tc of msg.toolCalls) {
          parts.push({
            functionCall: {
              name: tc.name,
              args: tc.arguments && typeof tc.arguments === 'object' ? tc.arguments : {},
            },
          });
        }
      }
      if (parts.length > 0) {
        contents.push({ role: 'model', parts });
      }
      continue;
    }

    if (msg.role === 'tool') {
      let responseObj;
      if (typeof msg.content === 'string') {
        try {
          const parsed = JSON.parse(msg.content);
          responseObj = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : { result: parsed };
        } catch {
          responseObj = { result: msg.content };
        }
      } else if (msg.content && typeof msg.content === 'object' && !Array.isArray(msg.content)) {
        responseObj = msg.content;
      } else {
        responseObj = { result: msg.content };
      }
      contents.push({
        role: 'user',
        parts: [
          {
            functionResponse: {
              name: msg.name || 'tool',
              response: responseObj,
            },
          },
        ],
      });
      continue;
    }

    contents.push({
      role: 'user',
      parts: [{ text: String(msg.content ?? '') }],
    });
  }
  return contents;
}

/**
 * Provider adapter for Google Gemini `generateContent`, `streamGenerateContent`, and `batchEmbedContents` APIs.
 */
export const geminiProvider = {
  name: 'gemini',
  defaultBaseUrl: 'https://generativelanguage.googleapis.com/v1beta',
  defaultModel: 'gemini-2.5-flash',
  defaultEmbeddingModel: 'text-embedding-004',

  /**
   * Build a Gemini generateContent or streamGenerateContent HTTP request payload.
   * @param {object} config
   * @param {object} params
   * @returns {{ url: string, headers: Record<string, string>, body: object, model: string }}
   */
  buildChatRequest(config, params) {
    const baseUrl = stripTrailingSlash(config.baseUrl || this.defaultBaseUrl);
    const model = params.model || config.model || this.defaultModel;
    const action = params.stream ? 'streamGenerateContent?alt=sse' : 'generateContent';

    const systemTexts = [];
    if (params.system) systemTexts.push(params.system);
    for (const msg of params.messages) {
      if (msg.role === 'system' && msg.content) systemTexts.push(msg.content);
    }

    const body = {
      contents: toGeminiContents(params.messages),
    };

    if (systemTexts.length > 0) {
      body.systemInstruction = { parts: [{ text: systemTexts.join('\n') }] };
    }

    const generationConfig = {};
    if (params.temperature !== undefined) generationConfig.temperature = params.temperature;
    if (params.maxTokens !== undefined) generationConfig.maxOutputTokens = params.maxTokens;
    if (params.jsonMode) generationConfig.responseMimeType = 'application/json';
    if (Object.keys(generationConfig).length > 0) {
      body.generationConfig = generationConfig;
    }

    if (params.tools && params.tools.length > 0) {
      body.tools = [
        {
          functionDeclarations: params.tools.map((t) => ({
            name: t.name,
            description: t.description || '',
            parameters: t.parameters || { type: 'object', properties: {} },
          })),
        },
      ];
    }

    const headers = {
      'Content-Type': 'application/json',
      ...(config.apiKey ? { 'x-goog-api-key': config.apiKey } : {}),
      ...(config.headers || {}),
    };

    return {
      url: `${baseUrl}/models/${encodeURIComponent(model)}:${action}`,
      headers,
      body,
      model,
    };
  },

  /**
   * Parse a Gemini `generateContent` JSON response into text, tool calls, finish reason, and usage.
   * @param {object} json
   * @returns {{ text: string, toolCalls: Array<object>, finishReason: string, usage: object }}
   */
  parseChatResponse(json) {
    const candidate = json?.candidates?.[0];
    const parts = candidate?.content?.parts || [];
    let text = '';
    const toolCalls = [];

    for (let i = 0; i < parts.length; i += 1) {
      const part = parts[i];
      if (typeof part.text === 'string') {
        text += part.text;
      }
      if (part.functionCall) {
        toolCalls.push({
          id: part.functionCall.id || generateToolCallId('gemini_call', i),
          name: part.functionCall.name || '',
          arguments: part.functionCall.args && typeof part.functionCall.args === 'object' ? part.functionCall.args : {},
        });
      }
    }

    return {
      text,
      toolCalls,
      finishReason: candidate?.finishReason || 'STOP',
      usage: normalizeUsage(
        json?.usageMetadata?.promptTokenCount,
        json?.usageMetadata?.candidatesTokenCount,
        json?.usageMetadata?.totalTokenCount
      ),
    };
  },

  /**
   * Parse a Gemini SSE `streamGenerateContent` stream into delta, tool_call, and done events.
   * @param {ReadableStream<Uint8Array> | AsyncIterable<Uint8Array | string>} stream
   * @param {AbortSignal} [signal]
   * @returns {AsyncGenerator<object>}
   */
  async *parseStream(stream, signal) {
    let usage = normalizeUsage(0, 0, 0);
    let callIdx = 0;

    for await (const evt of parseSseStream(stream, signal)) {
      if (!evt.data || evt.data === '[DONE]') continue;
      let chunk;
      try {
        chunk = JSON.parse(evt.data);
      } catch {
        continue;
      }

      if (chunk.usageMetadata) {
        usage = normalizeUsage(
          chunk.usageMetadata.promptTokenCount,
          chunk.usageMetadata.candidatesTokenCount,
          chunk.usageMetadata.totalTokenCount
        );
      }

      const parts = chunk?.candidates?.[0]?.content?.parts || [];
      for (const part of parts) {
        if (typeof part.text === 'string' && part.text.length > 0) {
          yield { type: 'delta', text: part.text };
        }
        if (part.functionCall) {
          yield {
            type: 'tool_call',
            toolCall: {
              id: part.functionCall.id || generateToolCallId('gemini_call', callIdx++),
              name: part.functionCall.name || '',
              arguments:
                part.functionCall.args && typeof part.functionCall.args === 'object' ? part.functionCall.args : {},
            },
          };
        }
      }
    }

    yield { type: 'done', usage };
  },

  /**
   * Build a Gemini `batchEmbedContents` HTTP request payload.
   * @param {object} config
   * @param {object} params
   * @returns {{ url: string, headers: Record<string, string>, body: object, model: string }}
   */
  buildEmbedRequest(config, params) {
    const baseUrl = stripTrailingSlash(config.baseUrl || this.defaultBaseUrl);
    const model = params.model || config.embeddingModel || this.defaultEmbeddingModel;
    const modelPath = model.startsWith('models/') ? model : `models/${model}`;
    const headers = {
      'Content-Type': 'application/json',
      ...(config.apiKey ? { 'x-goog-api-key': config.apiKey } : {}),
      ...(config.headers || {}),
    };
    return {
      url: `${baseUrl}/${modelPath}:batchEmbedContents`,
      headers,
      body: {
        requests: params.inputs.map((text) => ({
          model: modelPath,
          content: { parts: [{ text }] },
        })),
      },
      model,
    };
  },

  /**
   * Parse a Gemini embeddings JSON response into embedding vectors and usage metadata.
   * @param {object} json
   * @returns {{ embeddings: Array<Array<number>>, usage: object }}
   */
  parseEmbedResponse(json) {
    if (Array.isArray(json?.embeddings)) {
      return {
        embeddings: json.embeddings.map((e) => e.values || []),
        usage: normalizeUsage(0, 0, 0),
      };
    }
    if (json?.embedding?.values) {
      return {
        embeddings: [json.embedding.values],
        usage: normalizeUsage(0, 0, 0),
      };
    }
    return { embeddings: [], usage: normalizeUsage(0, 0, 0) };
  },
};

/* -------------------------------------------------------------------------- */
/* Anthropic Claude (/v1/messages)                                            */
/* -------------------------------------------------------------------------- */

/**
 * Convert SDK chat messages into Anthropic Messages API format, grouping consecutive tool results.
 * @param {Array<object>} messages
 * @returns {Array<object>}
 */
function toAnthropicMessages(messages) {
  const out = [];
  for (const msg of messages) {
    if (msg.role === 'system') continue;

    if (msg.role === 'assistant') {
      const content = [];
      if (msg.content) {
        content.push({ type: 'text', text: msg.content });
      }
      if (Array.isArray(msg.toolCalls)) {
        for (const tc of msg.toolCalls) {
          content.push({
            type: 'tool_use',
            id: tc.id,
            name: tc.name,
            input: tc.arguments && typeof tc.arguments === 'object' ? tc.arguments : {},
          });
        }
      }
      out.push({ role: 'assistant', content: content.length === 1 && content[0].type === 'text' ? content[0].text : content });
      continue;
    }

    if (msg.role === 'tool') {
      const block = {
        type: 'tool_result',
        tool_use_id: msg.toolCallId,
        content: typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content ?? ''),
      };
      const prev = out[out.length - 1];
      if (prev && prev.role === 'user' && Array.isArray(prev.content) && prev.content[0]?.type === 'tool_result') {
        prev.content.push(block);
      } else {
        out.push({ role: 'user', content: [block] });
      }
      continue;
    }

    out.push({ role: 'user', content: String(msg.content ?? '') });
  }
  return out;
}

/**
 * Provider adapter for the Anthropic Claude Messages API (`/v1/messages`).
 */
export const anthropicProvider = {
  name: 'anthropic',
  defaultBaseUrl: 'https://api.anthropic.com',
  defaultModel: 'claude-3-5-sonnet-latest',

  /**
   * Build an Anthropic Messages API HTTP request payload.
   * @param {object} config
   * @param {object} params
   * @returns {{ url: string, headers: Record<string, string>, body: object, model: string }}
   */
  buildChatRequest(config, params) {
    const baseUrl = stripTrailingSlash(config.baseUrl || this.defaultBaseUrl);
    const model = params.model || config.model || this.defaultModel;

    const systemTexts = [];
    if (params.system) systemTexts.push(params.system);
    for (const msg of params.messages) {
      if (msg.role === 'system' && msg.content) systemTexts.push(msg.content);
    }

    const body = {
      model,
      max_tokens: params.maxTokens ?? 1024,
      messages: toAnthropicMessages(params.messages),
    };

    if (systemTexts.length > 0) {
      body.system = systemTexts.join('\n');
    }
    if (params.temperature !== undefined) {
      body.temperature = params.temperature;
    }
    if (params.tools && params.tools.length > 0) {
      body.tools = params.tools.map((t) => ({
        name: t.name,
        description: t.description || '',
        input_schema: t.parameters || { type: 'object', properties: {} },
      }));
    }
    if (params.stream) {
      body.stream = true;
    }

    const headers = {
      'Content-Type': 'application/json',
      'anthropic-version': config.anthropicVersion || '2023-06-01',
      ...(config.apiKey ? { 'x-api-key': config.apiKey } : {}),
      ...(config.headers || {}),
    };

    return {
      url: `${baseUrl}/v1/messages`,
      headers,
      body,
      model,
    };
  },

  /**
   * Parse an Anthropic Messages JSON response into text, tool calls, finish reason, and usage.
   * @param {object} json
   * @returns {{ text: string, toolCalls: Array<object>, finishReason: string, usage: object }}
   */
  parseChatResponse(json) {
    const blocks = Array.isArray(json?.content) ? json.content : [];
    let text = '';
    const toolCalls = [];

    for (let i = 0; i < blocks.length; i += 1) {
      const block = blocks[i];
      if (block.type === 'text' && typeof block.text === 'string') {
        text += block.text;
      } else if (block.type === 'tool_use') {
        toolCalls.push({
          id: block.id || generateToolCallId('toolu', i),
          name: block.name || '',
          arguments: block.input && typeof block.input === 'object' ? block.input : {},
        });
      }
    }

    return {
      text,
      toolCalls,
      finishReason: json?.stop_reason || 'end_turn',
      usage: normalizeUsage(json?.usage?.input_tokens, json?.usage?.output_tokens),
    };
  },

  /**
   * Parse an Anthropic SSE stream into delta, tool_call, and done events.
   * @param {ReadableStream<Uint8Array> | AsyncIterable<Uint8Array | string>} stream
   * @param {AbortSignal} [signal]
   * @returns {AsyncGenerator<object>}
   */
  async *parseStream(stream, signal) {
    let inputTokens = 0;
    let outputTokens = 0;
    const activeTools = new Map();

    for await (const evt of parseSseStream(stream, signal)) {
      if (!evt.data) continue;
      let chunk;
      try {
        chunk = JSON.parse(evt.data);
      } catch {
        continue;
      }

      const type = chunk.type || evt.event;

      if (type === 'message_start') {
        if (chunk.message?.usage?.input_tokens !== undefined) {
          inputTokens = chunk.message.usage.input_tokens;
        }
        if (chunk.message?.usage?.output_tokens !== undefined) {
          outputTokens = chunk.message.usage.output_tokens;
        }
      } else if (type === 'content_block_start') {
        const block = chunk.content_block;
        if (block?.type === 'tool_use') {
          activeTools.set(chunk.index ?? 0, {
            id: block.id || generateToolCallId('toolu', chunk.index ?? 0),
            name: block.name || '',
            argumentsText: '',
          });
        }
      } else if (type === 'content_block_delta') {
        const delta = chunk.delta;
        if (delta?.type === 'text_delta' && typeof delta.text === 'string') {
          yield { type: 'delta', text: delta.text };
        } else if (delta?.type === 'input_json_delta' && typeof delta.partial_json === 'string') {
          const entry = activeTools.get(chunk.index ?? 0);
          if (entry) {
            entry.argumentsText += delta.partial_json;
          }
        }
      } else if (type === 'content_block_stop') {
        const idx = chunk.index ?? 0;
        const entry = activeTools.get(idx);
        if (entry) {
          activeTools.delete(idx);
          yield {
            type: 'tool_call',
            toolCall: {
              id: entry.id,
              name: entry.name,
              arguments: safeJsonParse(entry.argumentsText, {}),
            },
          };
        }
      } else if (type === 'message_delta') {
        if (chunk.usage?.output_tokens !== undefined) {
          outputTokens = chunk.usage.output_tokens;
        }
      }
    }

    yield { type: 'done', usage: normalizeUsage(inputTokens, outputTokens) };
  },

  /**
   * Throw an unsupported error because Anthropic does not offer a native embeddings endpoint.
   * @throws {AiError}
   */
  buildEmbedRequest() {
    throw new AiError('Anthropic does not provide a native embeddings endpoint', {
      code: 'PROVIDER_UNSUPPORTED',
      provider: 'anthropic',
      retryable: false,
    });
  },

  /**
   * Return an empty embeddings result placeholder for Anthropic.
   * @returns {{ embeddings: Array<Array<number>>, usage: object }}
   */
  parseEmbedResponse() {
    return { embeddings: [], usage: normalizeUsage(0, 0, 0) };
  },
};

/* -------------------------------------------------------------------------- */
/* Ollama (/api/chat, /api/embed)                                             */
/* -------------------------------------------------------------------------- */

/**
 * Convert SDK chat messages and optional system prompt into Ollama `/api/chat` message format.
 * @param {Array<object>} messages
 * @param {string} [system]
 * @returns {Array<object>}
 */
function toOllamaMessages(messages, system) {
  const out = [];
  if (system) {
    out.push({ role: 'system', content: system });
  }
  for (const msg of messages) {
    if (msg.role === 'assistant' && Array.isArray(msg.toolCalls) && msg.toolCalls.length > 0) {
      out.push({
        role: 'assistant',
        content: msg.content || '',
        tool_calls: msg.toolCalls.map((tc) => ({
          function: {
            name: tc.name,
            arguments: tc.arguments && typeof tc.arguments === 'object' ? tc.arguments : {},
          },
        })),
      });
    } else if (msg.role === 'tool') {
      out.push({
        role: 'tool',
        content: typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content ?? ''),
      });
    } else {
      out.push({ role: msg.role, content: String(msg.content ?? '') });
    }
  }
  return out;
}

/**
 * Provider adapter for Ollama local or remote `/api/chat` and `/api/embed` endpoints.
 */
export const ollamaProvider = {
  name: 'ollama',
  defaultBaseUrl: 'http://localhost:11434',
  defaultModel: 'llama3.2',
  defaultEmbeddingModel: 'nomic-embed-text',

  /**
   * Build an Ollama `/api/chat` HTTP request payload.
   * @param {object} config
   * @param {object} params
   * @returns {{ url: string, headers: Record<string, string>, body: object, model: string }}
   */
  buildChatRequest(config, params) {
    const baseUrl = stripTrailingSlash(config.baseUrl || this.defaultBaseUrl);
    const model = params.model || config.model || this.defaultModel;

    const body = {
      model,
      messages: toOllamaMessages(params.messages, params.system),
      stream: Boolean(params.stream),
    };

    const options = {};
    if (params.temperature !== undefined) options.temperature = params.temperature;
    if (params.maxTokens !== undefined) options.num_predict = params.maxTokens;
    if (Object.keys(options).length > 0) body.options = options;

    if (params.jsonMode) body.format = 'json';
    if (params.tools && params.tools.length > 0) {
      body.tools = params.tools.map((t) => ({
        type: 'function',
        function: {
          name: t.name,
          description: t.description || '',
          parameters: t.parameters || { type: 'object', properties: {} },
        },
      }));
    }

    const headers = {
      'Content-Type': 'application/json',
      ...(config.apiKey ? { Authorization: `Bearer ${config.apiKey}` } : {}),
      ...(config.headers || {}),
    };

    return {
      url: `${baseUrl}/api/chat`,
      headers,
      body,
      model,
    };
  },

  /**
   * Parse an Ollama `/api/chat` JSON response into text, tool calls, finish reason, and usage.
   * @param {object} json
   * @returns {{ text: string, toolCalls: Array<object>, finishReason: string, usage: object }}
   */
  parseChatResponse(json) {
    const message = json?.message || {};
    const toolCalls = Array.isArray(message.tool_calls)
      ? message.tool_calls.map((tc, idx) => ({
          id: tc.id || generateToolCallId('ollama_call', idx),
          name: tc.function?.name || '',
          arguments:
            typeof tc.function?.arguments === 'string'
              ? safeJsonParse(tc.function.arguments, {})
              : tc.function?.arguments || {},
        }))
      : [];

    return {
      text: typeof message.content === 'string' ? message.content : '',
      toolCalls,
      finishReason: json?.done_reason || 'stop',
      usage: normalizeUsage(json?.prompt_eval_count, json?.eval_count),
    };
  },

  /**
   * Parse an Ollama NDJSON chat stream into delta, tool_call, and done events.
   * @param {ReadableStream<Uint8Array> | AsyncIterable<Uint8Array | string>} stream
   * @param {AbortSignal} [signal]
   * @returns {AsyncGenerator<object>}
   */
  async *parseStream(stream, signal) {
    let usage = normalizeUsage(0, 0, 0);
    let callIdx = 0;

    for await (const chunk of parseNdjsonStream(stream, signal)) {
      const msg = chunk?.message;
      if (typeof msg?.content === 'string' && msg.content.length > 0) {
        yield { type: 'delta', text: msg.content };
      }
      if (Array.isArray(msg?.tool_calls)) {
        for (const tc of msg.tool_calls) {
          yield {
            type: 'tool_call',
            toolCall: {
              id: tc.id || generateToolCallId('ollama_call', callIdx++),
              name: tc.function?.name || '',
              arguments:
                typeof tc.function?.arguments === 'string'
                  ? safeJsonParse(tc.function.arguments, {})
                  : tc.function?.arguments || {},
            },
          };
        }
      }
      if (chunk?.done) {
        usage = normalizeUsage(chunk.prompt_eval_count, chunk.eval_count);
      }
    }

    yield { type: 'done', usage };
  },

  /**
   * Build an Ollama `/api/embed` HTTP request payload.
   * @param {object} config
   * @param {object} params
   * @returns {{ url: string, headers: Record<string, string>, body: object, model: string }}
   */
  buildEmbedRequest(config, params) {
    const baseUrl = stripTrailingSlash(config.baseUrl || this.defaultBaseUrl);
    const model = params.model || config.embeddingModel || this.defaultEmbeddingModel;
    const headers = {
      'Content-Type': 'application/json',
      ...(config.apiKey ? { Authorization: `Bearer ${config.apiKey}` } : {}),
      ...(config.headers || {}),
    };
    return {
      url: `${baseUrl}/api/embed`,
      headers,
      body: {
        model,
        input: params.inputs,
      },
      model,
    };
  },

  /**
   * Parse an Ollama `/api/embed` JSON response into embedding vectors and usage metadata.
   * @param {object} json
   * @returns {{ embeddings: Array<Array<number>>, usage: object }}
   */
  parseEmbedResponse(json) {
    const embeddings = Array.isArray(json?.embeddings)
      ? json.embeddings
      : Array.isArray(json?.embedding)
        ? [json.embedding]
        : [];
    return {
      embeddings,
      usage: normalizeUsage(json?.prompt_eval_count, 0, json?.prompt_eval_count),
    };
  },
};

export const providers = {
  openai: openaiProvider,
  gemini: geminiProvider,
  anthropic: anthropicProvider,
  ollama: ollamaProvider,
};

/**
 * Resolve a provider adapter by name or custom adapter object.
 * @param {string | object} provider
 * @returns {object}
 */
export function resolveProvider(provider) {
  if (typeof provider === 'string') {
    const key = provider.toLowerCase();
    const adapter = Object.hasOwn(providers, key) ? providers[key] : null;
    if (!adapter) {
      throw new AiError(`Unsupported provider: ${provider}`, {
        code: 'PROVIDER_UNSUPPORTED',
        provider,
        retryable: false,
      });
    }
    return adapter;
  }
  if (provider && typeof provider === 'object' && typeof provider.buildChatRequest === 'function') {
    return provider;
  }
  throw new AiError('Invalid provider configuration', {
    code: 'PROVIDER_UNSUPPORTED',
    retryable: false,
  });
}
