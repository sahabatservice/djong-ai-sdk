# @djong/ai-sdk

[![npm](https://img.shields.io/npm/v/%40djong%2Fai-sdk?style=flat-square&color=CB3837)](https://www.npmjs.com/package/@djong/ai-sdk)

Zero-dependency universal AI/LLM and Model Context Protocol (MCP) SDK for Node.js 22+ and modern browsers.

Built exclusively on standard Web APIs (`fetch`, `ReadableStream`, `AbortController`, `TextDecoder`) with zero runtime or development dependencies.

[Bahasa Indonesia](README.id.md)

## Features

- **Zero external dependencies**: `"dependencies": {}` in `package.json`.
- **Unified multi-provider adapters**:
  - OpenAI and OpenAI-compatible endpoints (Groq, OpenRouter, DeepSeek, Together, vLLM)
  - Google Gemini (`generateContent`, `streamGenerateContent`, `batchEmbedContents`)
  - Anthropic Claude (`/v1/messages`)
  - Ollama (`/api/chat`, `/api/embed`)
- **Complete generation primitives**:
  - `generateText`: multi-step tool-calling loop with `maxSteps` guard
  - `streamText`: `AsyncGenerator` yielding `delta`, `tool_call`, `tool_result`, and `done` events
  - `generateObject`: JSON mode with built-in JSON Schema validation and automatic corrective retries
  - `embed`: vector embeddings for single or batched inputs
- **Built-in resilience**:
  - Fallback provider chains (`fallbacks`)
  - Configurable request timeouts and `AbortSignal` propagation
  - Exponential backoff retries with jitter
  - `CircuitBreaker` (`CLOSED` -> `OPEN` -> `HALF_OPEN`)
  - Token usage and latency telemetry hook (`onUsage`)
- **Native MCP Client (`McpClient`)**:
  - Zero-dependency HTTP JSON-RPC 2.0 client supporting JSON and Streamable HTTP SSE responses
  - `toAiTools()` adapter that converts remote MCP tools (such as Djong `/__djong/mcp`) directly into `@djong/ai-sdk` tools

## Installation

Install from [npm](https://www.npmjs.com/package/@djong/ai-sdk):

```bash
npm install @djong/ai-sdk
```

Requires Node.js >= 22.0.0 or a browser environment with native `fetch` and `ReadableStream`.

## Quick Start

```js
import { createAI } from '@djong/ai-sdk';

const ai = createAI({
  provider: 'openai',
  apiKey: process.env.OPENAI_API_KEY,
  model: 'gpt-4o-mini',
});

const result = await ai.generateText({
  system: 'Be concise.',
  prompt: 'Explain the Model Context Protocol in two sentences.',
});

console.log(result.text);
console.log(result.usage);
```

## Streaming

```js
for await (const event of ai.streamText({ prompt: 'Write a short haiku about servers.' })) {
  if (event.type === 'delta') {
    process.stdout.write(event.text);
  } else if (event.type === 'done') {
    console.log('\nTokens:', event.usage.totalTokens);
  }
}
```

## Multi-Step Tool Calling

```js
import { createAI, defineTool } from '@djong/ai-sdk';

const getTime = defineTool({
  name: 'get_utc_time',
  description: 'Return the current UTC ISO timestamp.',
  parameters: { type: 'object', properties: {} },
  execute: () => ({ utc: new Date().toISOString() }),
});

const ai = createAI({
  provider: 'gemini',
  apiKey: process.env.GEMINI_API_KEY,
  model: 'gemini-2.5-flash',
});

const res = await ai.generateText({
  prompt: 'What is the current UTC time?',
  tools: [getTime],
  maxSteps: 5,
});

console.log(res.text);
```

## Structured Output (`generateObject`)

```js
const { object } = await ai.generateObject({
  prompt: 'Summarize Node.js 22 in structured form.',
  schema: {
    type: 'object',
    required: ['name', 'highlights'],
    properties: {
      name: { type: 'string' },
      highlights: { type: 'array', items: { type: 'string' } },
    },
    additionalProperties: false,
  },
  maxRetries: 2,
});

console.log(object);
```

## Fallback Chains, Circuit Breaker, and Telemetry

```js
import { CircuitBreaker, createAI } from '@djong/ai-sdk';

const ai = createAI({
  provider: 'openai',
  apiKey: process.env.OPENAI_API_KEY,
  model: 'gpt-4o-mini',
  timeoutMs: 15000,
  maxRetries: 2,
  circuitBreaker: new CircuitBreaker({ failureThreshold: 3, resetTimeoutMs: 30000 }),
  fallbacks: [
    {
      provider: 'anthropic',
      apiKey: process.env.ANTHROPIC_API_KEY,
      model: 'claude-3-5-sonnet-latest',
    },
    {
      provider: 'ollama',
      baseUrl: 'http://localhost:11434',
      model: 'llama3.2',
    },
  ],
  onUsage(event) {
    console.log(`[${event.provider}/${event.model}] ${event.totalTokens} tokens (${event.latencyMs}ms)`);
  },
});
```

## MCP Client Integration

Connect any LLM provider to a remote Streamable HTTP MCP server, such as a Djong application exposing `/__djong/mcp`:

```js
import { McpClient, createAI } from '@djong/ai-sdk';

const mcp = new McpClient('http://localhost:3000/__djong/mcp', {
  headers: { Authorization: `Bearer ${process.env.MCP_TOKEN}` },
});

const tools = await mcp.toAiTools();

const ai = createAI({
  provider: 'openai',
  apiKey: process.env.OPENAI_API_KEY,
  model: 'gpt-4o-mini',
});

const res = await ai.generateText({
  prompt: 'Check the status of order ORD-42.',
  tools,
});

console.log(res.text);
```

## Testing

```bash
npm test
```

## License

MIT
