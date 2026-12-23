# @djong/ai-sdk

[![npm](https://img.shields.io/npm/v/%40djong%2Fai-sdk?style=flat-square&color=CB3837)](https://www.npmjs.com/package/@djong/ai-sdk)

SDK AI/LLM dan Model Context Protocol (MCP) universal tanpa dependensi eksternal untuk Node.js 22+ dan browser modern.

Dibangun sepenuhnya di atas Web API standar (`fetch`, `ReadableStream`, `AbortController`, `TextDecoder`) dengan nol dependensi runtime maupun pengembangan.

[English](README.md)

## Fitur

- **Nol dependensi eksternal**: `"dependencies": {}` di `package.json`.
- **Adapter multi-provider terpadu**:
  - OpenAI dan endpoint kompatibel OpenAI (Groq, OpenRouter, DeepSeek, Together, vLLM)
  - Google Gemini (`generateContent`, `streamGenerateContent`, `batchEmbedContents`)
  - Anthropic Claude (`/v1/messages`)
  - Ollama (`/api/chat`, `/api/embed`)
- **Primitif generasi lengkap**:
  - `generateText`: loop pemanggilan tool multi-langkah dengan batas `maxSteps`
  - `streamText`: `AsyncGenerator` yang menghasilkan event `delta`, `tool_call`, `tool_result`, dan `done`
  - `generateObject`: mode JSON dengan validasi JSON Schema bawaan serta retry korektif otomatis
  - `embed`: vektor embedding untuk input tunggal maupun batch
- **Ketahanan (resilience) bawaan**:
  - Rantai provider fallback (`fallbacks`)
  - Timeout permintaan yang dapat dikonfigurasi dan propagasi `AbortSignal`
  - Retry exponential backoff dengan jitter
  - `CircuitBreaker` (`CLOSED` -> `OPEN` -> `HALF_OPEN`)
  - Hook telemetri penggunaan token dan latensi (`onUsage`)
- **Klien MCP bawaan (`McpClient`)**:
  - Klien HTTP JSON-RPC 2.0 tanpa dependensi yang mendukung respons JSON dan Streamable HTTP SSE
  - Adapter `toAiTools()` untuk mengonversi tool MCP jarak jauh (seperti Djong `/__djong/mcp`) langsung menjadi tool `@djong/ai-sdk`

## Instalasi

Instal dari [npm](https://www.npmjs.com/package/@djong/ai-sdk):

```bash
npm install @djong/ai-sdk
```

Memerlukan Node.js >= 22.0.0 atau lingkungan browser dengan `fetch` dan `ReadableStream` bawaan.

## Penggunaan Cepat

```js
import { createAI } from '@djong/ai-sdk';

const ai = createAI({
  provider: 'openai',
  apiKey: process.env.OPENAI_API_KEY,
  model: 'gpt-4o-mini',
});

const result = await ai.generateText({
  system: 'Jawab dengan ringkas.',
  prompt: 'Jelaskan Model Context Protocol dalam dua kalimat.',
});

console.log(result.text);
console.log(result.usage);
```

## Streaming

```js
for await (const event of ai.streamText({ prompt: 'Tulis ringkasan singkat tentang HTTP/2.' })) {
  if (event.type === 'delta') {
    process.stdout.write(event.text);
  } else if (event.type === 'done') {
    console.log('\nTotal token:', event.usage.totalTokens);
  }
}
```

## Pemanggilan Tool Multi-Langkah

```js
import { createAI, defineTool } from '@djong/ai-sdk';

const getTime = defineTool({
  name: 'get_utc_time',
  description: 'Mengembalikan timestamp ISO UTC saat ini.',
  parameters: { type: 'object', properties: {} },
  execute: () => ({ utc: new Date().toISOString() }),
});

const ai = createAI({
  provider: 'gemini',
  apiKey: process.env.GEMINI_API_KEY,
  model: 'gemini-2.5-flash',
});

const res = await ai.generateText({
  prompt: 'Jam berapa sekarang dalam UTC?',
  tools: [getTime],
  maxSteps: 5,
});

console.log(res.text);
```

## Output Terstruktur (`generateObject`)

```js
const { object } = await ai.generateObject({
  prompt: 'Ringkas Node.js 22 dalam format terstruktur.',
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

## Fallback, Circuit Breaker, dan Telemetri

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
    console.log(`[${event.provider}/${event.model}] ${event.totalTokens} token (${event.latencyMs}ms)`);
  },
});
```

## Integrasi Klien MCP

Hubungkan provider LLM mana pun ke server MCP Streamable HTTP jarak jauh, seperti aplikasi Djong yang menyediakan `/__djong/mcp`:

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
  prompt: 'Periksa status pesanan ORD-42.',
  tools,
});

console.log(res.text);
```

## Pengujian

```bash
npm test
```

## Lisensi

MIT
