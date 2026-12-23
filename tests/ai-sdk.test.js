import assert from 'node:assert/strict';
import http from 'node:http';
import { after, before, describe, it } from 'node:test';

import {
  AiError,
  CircuitBreaker,
  McpClient,
  createAI,
  defineTool,
  isSafeExternalUrl,
  resolveProvider,
  sanitizeJson,
  validateJsonSchema,
} from '../src/index.js';

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
    });
    req.on('end', () => {
      try {
        resolve(raw ? JSON.parse(raw) : {});
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

describe('@djong/ai-sdk end-to-end suite', () => {
  let server;
  let baseUrl;
  let routeState;

  before(async () => {
    routeState = {
      flakyAttempts: 0,
      jsonAttempts: 0,
      mcpCalls: [],
    };

    server = http.createServer(async (req, res) => {
      const url = new URL(req.url, 'http://127.0.0.1');
      const body = await readJsonBody(req);

      // 1. OpenAI chat completions (non-stream, stream, tools, json retry, mcp tool flow)
      if (url.pathname === '/openai/v1/chat/completions') {
        if (req.headers['x-force-fail'] === '500') {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'Primary overloaded' } }));
          return;
        }

        if (req.headers['x-flaky'] === '1') {
          routeState.flakyAttempts += 1;
          if (routeState.flakyAttempts < 2) {
            res.writeHead(503, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: { message: 'Temporary unavailable' } }));
            return;
          }
        }

        if (req.headers['x-json-retry'] === '1') {
          routeState.jsonAttempts += 1;
          const content =
            routeState.jsonAttempts === 1
              ? 'not valid json at all'
              : routeState.jsonAttempts === 2
                ? JSON.stringify({ name: 'Djong' }) // missing required `version`
                : '```json\n{"name":"Djong","version":1,"tags":["edge","zero-dep"]}\n```';
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }],
              usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
            })
          );
          return;
        }

        if (req.headers['x-infinite-tool'] === '1') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              choices: [
                {
                  message: {
                    role: 'assistant',
                    content: '',
                    tool_calls: [
                      {
                        id: 'loop_call',
                        type: 'function',
                        function: { name: 'add', arguments: JSON.stringify({ a: 1, b: 1 }) },
                      },
                    ],
                  },
                  finish_reason: 'tool_calls',
                },
              ],
              usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 },
            })
          );
          return;
        }

        // Streaming OpenAI response
        if (body.stream) {
          res.writeHead(200, { 'Content-Type': 'text/event-stream' });
          const hasToolResult = body.messages.some((m) => m.role === 'tool');
          if (body.tools && body.tools.length > 0 && !hasToolResult) {
            const chunks = [
              {
                choices: [
                  {
                    delta: {
                      tool_calls: [
                        { index: 0, id: 'call_stream_1', type: 'function', function: { name: 'add', arguments: '{"a":' } },
                      ],
                    },
                  },
                ],
              },
              {
                choices: [
                  {
                    delta: {
                      tool_calls: [{ index: 0, function: { arguments: '4,"b":6}' } }],
                    },
                  },
                ],
              },
              { choices: [], usage: { prompt_tokens: 12, completion_tokens: 8, total_tokens: 20 } },
            ];
            for (const c of chunks) {
              res.write(`data: ${JSON.stringify(c)}\n\n`);
            }
            res.write('data: [DONE]\n\n');
            res.end();
            return;
          }

          const finalWords = hasToolResult ? ['Sum ', 'is ', '10.'] : ['Hello ', 'from ', 'OpenAI!'];
          for (const w of finalWords) {
            res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: w } }] })}\n\n`);
          }
          res.write(
            `data: ${JSON.stringify({
              choices: [],
              usage: { prompt_tokens: 15, completion_tokens: 6, total_tokens: 21 },
            })}\n\n`
          );
          res.write('data: [DONE]\n\n');
          res.end();
          return;
        }

        // Non-streaming OpenAI with tools (supports multi-step + MCP tools)
        const toolResults = body.messages.filter((m) => m.role === 'tool');
        if (body.tools && body.tools.length > 0 && toolResults.length === 0) {
          const firstTool = body.tools[0].function.name;
          const args =
            firstTool === 'get_order_status'
              ? { orderId: 'ORD-42' }
              : { a: 7, b: 5 };
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              choices: [
                {
                  message: {
                    role: 'assistant',
                    content: null,
                    tool_calls: [
                      {
                        id: 'call_1',
                        type: 'function',
                        function: { name: firstTool, arguments: JSON.stringify(args) },
                      },
                    ],
                  },
                  finish_reason: 'tool_calls',
                },
              ],
              usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 },
            })
          );
          return;
        }

        const lastToolMsg = toolResults[toolResults.length - 1];
        const replyText = lastToolMsg
          ? `Tool result was: ${lastToolMsg.content}`
          : `OpenAI echo: ${body.messages[body.messages.length - 1]?.content}`;

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            choices: [{ message: { role: 'assistant', content: replyText }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 },
          })
        );
        return;
      }

      // 2. OpenAI embeddings
      if (url.pathname === '/openai/v1/embeddings') {
        const inputs = Array.isArray(body.input) ? body.input : [body.input];
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            data: inputs.map((_, index) => ({ index, embedding: [0.1 * (index + 1), 0.2, 0.3] })),
            usage: { prompt_tokens: 8, total_tokens: 8 },
          })
        );
        return;
      }

      // 3. Google Gemini generateContent / streamGenerateContent / batchEmbedContents
      if (url.pathname.startsWith('/gemini/v1beta/models/')) {
        if (url.pathname.endsWith(':streamGenerateContent')) {
          res.writeHead(200, { 'Content-Type': 'text/event-stream' });
          res.write(
            `data: ${JSON.stringify({
              candidates: [{ content: { role: 'model', parts: [{ text: 'Gemini ' }] } }],
            })}\n\n`
          );
          res.write(
            `data: ${JSON.stringify({
              candidates: [{ content: { role: 'model', parts: [{ text: 'stream!' }] }, finishReason: 'STOP' }],
              usageMetadata: { promptTokenCount: 9, candidatesTokenCount: 4, totalTokenCount: 13 },
            })}\n\n`
          );
          res.end();
          return;
        }

        if (url.pathname.endsWith(':batchEmbedContents')) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              embeddings: body.requests.map((_, i) => ({ values: [0.5 + i, 0.25] })),
            })
          );
          return;
        }

        if (url.pathname.endsWith(':generateContent')) {
          assert.equal(req.headers['x-goog-api-key'], 'gem-key');
          const hasFuncResponse = body.contents.some((c) => c.parts?.some((p) => p.functionResponse));
          if (body.tools && !hasFuncResponse) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(
              JSON.stringify({
                candidates: [
                  {
                    content: {
                      role: 'model',
                      parts: [{ functionCall: { name: 'multiply', args: { x: 3, y: 9 } } }],
                    },
                    finishReason: 'STOP',
                  },
                ],
                usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 6, totalTokenCount: 16 },
              })
            );
            return;
          }

          const answer = hasFuncResponse
            ? `Gemini got ${JSON.stringify(body.contents[body.contents.length - 1].parts[0].functionResponse.response)}`
            : `Gemini reply to ${body.contents[0].parts[0].text}`;

          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              candidates: [{ content: { role: 'model', parts: [{ text: answer }] }, finishReason: 'STOP' }],
              usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 5, totalTokenCount: 17 },
            })
          );
          return;
        }
      }

      // 4. Anthropic Messages API
      if (url.pathname === '/anthropic/v1/messages') {
        assert.equal(req.headers['x-api-key'], 'ant-key');
        assert.equal(req.headers['anthropic-version'], '2023-06-01');

        if (body.stream) {
          res.writeHead(200, { 'Content-Type': 'text/event-stream' });
          res.write(
            `event: message_start\ndata: ${JSON.stringify({
              type: 'message_start',
              message: { usage: { input_tokens: 14, output_tokens: 0 } },
            })}\n\n`
          );
          res.write(
            `event: content_block_delta\ndata: ${JSON.stringify({
              type: 'content_block_delta',
              index: 0,
              delta: { type: 'text_delta', text: 'Claude ' },
            })}\n\n`
          );
          res.write(
            `event: content_block_delta\ndata: ${JSON.stringify({
              type: 'content_block_delta',
              index: 0,
              delta: { type: 'text_delta', text: 'streams.' },
            })}\n\n`
          );
          res.write(
            `event: message_delta\ndata: ${JSON.stringify({
              type: 'message_delta',
              usage: { output_tokens: 7 },
            })}\n\n`
          );
          res.write(`event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`);
          res.end();
          return;
        }

        const hasToolResult = body.messages.some(
          (m) => Array.isArray(m.content) && m.content.some((b) => b.type === 'tool_result')
        );
        if (body.tools && !hasToolResult) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              content: [{ type: 'tool_use', id: 'toolu_1', name: 'weather', input: { city: 'Jakarta' } }],
              stop_reason: 'tool_use',
              usage: { input_tokens: 20, output_tokens: 12 },
            })
          );
          return;
        }

        const reply = hasToolResult
          ? `Claude weather: ${body.messages[body.messages.length - 1].content[0].content}`
          : `Claude says hi (${body.system || 'no-sys'})`;

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            content: [{ type: 'text', text: reply }],
            stop_reason: 'end_turn',
            usage: { input_tokens: 18, output_tokens: 9 },
          })
        );
        return;
      }

      // 5. Ollama /api/chat and /api/embed
      if (url.pathname === '/ollama/api/chat') {
        if (body.stream) {
          res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
          res.write(`${JSON.stringify({ message: { role: 'assistant', content: 'Local ' }, done: false })}\n`);
          res.write(
            `${JSON.stringify({
              message: { role: 'assistant', content: 'Ollama!' },
              done: true,
              prompt_eval_count: 10,
              eval_count: 4,
            })}\n`
          );
          res.end();
          return;
        }

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            message: { role: 'assistant', content: `Ollama: ${body.messages[body.messages.length - 1].content}` },
            done: true,
            done_reason: 'stop',
            prompt_eval_count: 8,
            eval_count: 6,
          })
        );
        return;
      }

      if (url.pathname === '/ollama/api/embed') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            embeddings: body.input.map((_, i) => [1.0 + i, 2.0]),
            prompt_eval_count: 5,
          })
        );
        return;
      }

      // 6. Djong MCP JSON-RPC 2.0 endpoint (/__djong/mcp)
      if (url.pathname === '/__djong/mcp') {
        if (body.method === 'initialize') {
          res.writeHead(200, {
            'Content-Type': 'application/json',
            'Mcp-Session-Id': 'sess_djong_123',
          });
          res.end(
            JSON.stringify({
              jsonrpc: '2.0',
              id: body.id,
              result: {
                protocolVersion: '2025-03-26',
                capabilities: { tools: {} },
                serverInfo: { name: 'djong-mcp-mock', version: '1.0.0' },
              },
            })
          );
          return;
        }

        if (body.method === 'notifications/initialized') {
          res.writeHead(202);
          res.end();
          return;
        }

        if (body.method === 'tools/list') {
          assert.equal(req.headers['mcp-session-id'], 'sess_djong_123');
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              jsonrpc: '2.0',
              id: body.id,
              result: {
                tools: [
                  {
                    name: 'get_order_status',
                    description: 'Look up an order status by ID',
                    inputSchema: {
                      type: 'object',
                      properties: { orderId: { type: 'string' } },
                      required: ['orderId'],
                    },
                  },
                ],
              },
            })
          );
          return;
        }

        if (body.method === 'tools/call') {
          routeState.mcpCalls.push(body.params);
          // Test SSE response format for MCP Streamable HTTP
          res.writeHead(200, { 'Content-Type': 'text/event-stream' });
          res.write(
            `event: message\ndata: ${JSON.stringify({
              jsonrpc: '2.0',
              id: body.id,
              result: {
                content: [{ type: 'text', text: `Order ${body.params.arguments.orderId} is SHIPPED` }],
                isError: false,
              },
            })}\n\n`
          );
          res.end();
          return;
        }
      }

      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Not found' }));
    });

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  after(async () => {
    await new Promise((resolve) => server.close(resolve));
  });

  it('OpenAI adapter: generateText, streamText, and embed', async () => {
    const usageEvents = [];
    const ai = createAI({
      provider: 'openai',
      apiKey: 'sk-test',
      baseUrl: `${baseUrl}/openai/v1`,
      model: 'gpt-4o-mini',
      onUsage: (e) => usageEvents.push(e),
    });

    const res = await ai.generateText({ prompt: 'Hello' });
    assert.equal(res.text, 'OpenAI echo: Hello');
    assert.equal(res.usage.totalTokens, 18);
    assert.equal(res.provider, 'openai');

    const deltas = [];
    let doneEvt;
    for await (const evt of ai.streamText({ prompt: 'Stream me' })) {
      if (evt.type === 'delta') deltas.push(evt.text);
      if (evt.type === 'done') doneEvt = evt;
    }
    assert.equal(deltas.join(''), 'Hello from OpenAI!');
    assert.equal(doneEvt.usage.totalTokens, 21);

    const emb = await ai.embed({ input: ['a', 'b'] });
    assert.equal(emb.embeddings.length, 2);
    assert.deepEqual(emb.embedding, [0.1, 0.2, 0.3]);
    assert.equal(usageEvents.length, 3);
  });

  it('Google Gemini adapter: generateText, tool calling, streamText, and embed', async () => {
    const ai = createAI({
      provider: 'gemini',
      apiKey: 'gem-key',
      baseUrl: `${baseUrl}/gemini/v1beta`,
      model: 'gemini-2.5-flash',
    });

    const plain = await ai.generateText({ prompt: 'ping', system: 'Be brief' });
    assert.equal(plain.text, 'Gemini reply to ping');
    assert.equal(plain.usage.totalTokens, 17);

    const multiply = defineTool({
      name: 'multiply',
      description: 'Multiply two numbers',
      parameters: {
        type: 'object',
        properties: { x: { type: 'number' }, y: { type: 'number' } },
        required: ['x', 'y'],
      },
      execute: ({ x, y }) => ({ product: x * y }),
    });

    const withTool = await ai.generateText({ prompt: '3 * 9?', tools: [multiply] });
    assert.equal(withTool.steps, 2);
    assert.match(withTool.text, /"product":27/);

    let streamed = '';
    for await (const evt of ai.streamText({ prompt: 'stream' })) {
      if (evt.type === 'delta') streamed += evt.text;
    }
    assert.equal(streamed, 'Gemini stream!');

    const emb = await ai.embed({ input: ['doc1', 'doc2'] });
    assert.deepEqual(emb.embeddings, [
      [0.5, 0.25],
      [1.5, 0.25],
    ]);
  });

  it('Anthropic adapter: generateText, tool calling, streamText, and unsupported embed', async () => {
    const ai = createAI({
      provider: 'anthropic',
      apiKey: 'ant-key',
      baseUrl: `${baseUrl}/anthropic`,
      model: 'claude-3-5-sonnet-latest',
    });

    const plain = await ai.generateText({ prompt: 'Hi', system: 'sys-ok' });
    assert.equal(plain.text, 'Claude says hi (sys-ok)');

    const weather = defineTool({
      name: 'weather',
      description: 'Get city weather',
      parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] },
      execute: ({ city }) => `${city}: 31C sunny`,
    });

    const withTool = await ai.generateText({ prompt: 'Weather in Jakarta?', tools: [weather] });
    assert.equal(withTool.steps, 2);
    assert.equal(withTool.text, 'Claude weather: Jakarta: 31C sunny');

    let streamed = '';
    let done;
    for await (const evt of ai.streamText({ prompt: 'stream' })) {
      if (evt.type === 'delta') streamed += evt.text;
      if (evt.type === 'done') done = evt;
    }
    assert.equal(streamed, 'Claude streams.');
    assert.equal(done.usage.inputTokens, 14);
    assert.equal(done.usage.outputTokens, 7);

    await assert.rejects(() => ai.embed({ input: 'test' }), (err) => {
      assert.ok(err instanceof AiError);
      assert.equal(err.code, 'PROVIDER_UNSUPPORTED');
      return true;
    });
  });

  it('Ollama adapter: generateText, NDJSON streamText, and embed', async () => {
    const ai = createAI({
      provider: 'ollama',
      baseUrl: `${baseUrl}/ollama`,
      model: 'llama3.2',
    });

    const res = await ai.generateText({ prompt: 'hello local' });
    assert.equal(res.text, 'Ollama: hello local');
    assert.equal(res.usage.totalTokens, 14);

    let streamed = '';
    for await (const evt of ai.streamText({ prompt: 'stream' })) {
      if (evt.type === 'delta') streamed += evt.text;
    }
    assert.equal(streamed, 'Local Ollama!');

    const emb = await ai.embed({ input: ['x', 'y'] });
    assert.deepEqual(emb.embeddings, [
      [1, 2],
      [2, 2],
    ]);
  });

  it('Multi-step tool calling in streamText and maxSteps guard in generateText', async () => {
    const add = defineTool({
      name: 'add',
      description: 'Add two numbers',
      parameters: { type: 'object', properties: { a: { type: 'number' }, b: { type: 'number' } } },
      execute: ({ a, b }) => a + b,
    });

    const ai = createAI({
      provider: 'openai',
      apiKey: 'sk-test',
      baseUrl: `${baseUrl}/openai/v1`,
    });

    const events = [];
    for await (const evt of ai.streamText({ prompt: 'Add 4 and 6', tools: [add] })) {
      events.push(evt);
    }
    assert.ok(events.some((e) => e.type === 'tool_call' && e.toolCall.name === 'add'));
    assert.ok(events.some((e) => e.type === 'tool_result' && e.result === 10));
    const doneEvt = events.find((e) => e.type === 'done');
    assert.equal(doneEvt.text, 'Sum is 10.');
    assert.equal(doneEvt.steps, 2);

    const loopAi = createAI({
      provider: 'openai',
      apiKey: 'sk-test',
      baseUrl: `${baseUrl}/openai/v1`,
      headers: { 'x-infinite-tool': '1' },
    });

    await assert.rejects(() => loopAi.generateText({ prompt: 'loop', tools: [add], maxSteps: 2 }), (err) => {
      assert.ok(err instanceof AiError);
      assert.equal(err.code, 'MAX_STEPS_EXCEEDED');
      return true;
    });
  });

  it('generateObject validates schema and retries on invalid JSON or missing required fields', async () => {
    routeState.jsonAttempts = 0;
    const ai = createAI({
      provider: 'openai',
      apiKey: 'sk-test',
      baseUrl: `${baseUrl}/openai/v1`,
      headers: { 'x-json-retry': '1' },
    });

    const schema = {
      type: 'object',
      required: ['name', 'version'],
      properties: {
        name: { type: 'string', minLength: 2 },
        version: { type: 'integer', minimum: 1 },
        tags: { type: 'array', items: { type: 'string' } },
      },
      additionalProperties: false,
    };

    const res = await ai.generateObject({
      prompt: 'Describe Djong',
      schema,
      maxRetries: 3,
    });

    assert.equal(res.attempts, 3);
    assert.deepEqual(res.object, { name: 'Djong', version: 1, tags: ['edge', 'zero-dep'] });

    const invalidCheck = validateJsonSchema({ name: 'D', version: 'bad', extra: true }, schema);
    assert.equal(invalidCheck.valid, false);
    assert.ok(invalidCheck.errors.length >= 3);
  });

  it('Retries transient 503 errors and fails over to fallback provider on primary failure', async () => {
    routeState.flakyAttempts = 0;
    const retryAi = createAI({
      provider: 'openai',
      apiKey: 'sk-test',
      baseUrl: `${baseUrl}/openai/v1`,
      headers: { 'x-flaky': '1' },
      maxRetries: 2,
      retryBaseDelayMs: 10,
    });
    const retryRes = await retryAi.generateText({ prompt: 'recovered' });
    assert.equal(retryRes.text, 'OpenAI echo: recovered');
    assert.equal(routeState.flakyAttempts, 2);

    const failoverAi = createAI({
      provider: 'openai',
      apiKey: 'sk-test',
      baseUrl: `${baseUrl}/openai/v1`,
      headers: { 'x-force-fail': '500' },
      maxRetries: 0,
      fallbacks: [
        {
          provider: 'ollama',
          baseUrl: `${baseUrl}/ollama`,
          model: 'llama3.2',
        },
      ],
    });

    const res = await failoverAi.generateText({ prompt: 'failover works' });
    assert.equal(res.provider, 'ollama');
    assert.equal(res.text, 'Ollama: failover works');
  });

  it('CircuitBreaker transitions CLOSED -> OPEN -> HALF_OPEN -> CLOSED', async () => {
    const breaker = new CircuitBreaker({ failureThreshold: 2, resetTimeoutMs: 40 });
    assert.equal(breaker.state, 'CLOSED');

    await assert.rejects(() => breaker.execute(async () => { throw new Error('boom1'); }));
    assert.equal(breaker.state, 'CLOSED');

    await assert.rejects(() => breaker.execute(async () => { throw new Error('boom2'); }));
    assert.equal(breaker.state, 'OPEN');

    await assert.rejects(
      () => breaker.execute(async () => 'should not run', 'openai'),
      (err) => err instanceof AiError && err.code === 'CIRCUIT_OPEN'
    );

    await new Promise((r) => setTimeout(r, 50));
    assert.equal(breaker.state, 'HALF_OPEN');

    const ok = await breaker.execute(async () => 'recovered');
    assert.equal(ok, 'recovered');
    assert.equal(breaker.state, 'CLOSED');
  });

  it('McpClient connects to /__djong/mcp and toAiTools() integrates end-to-end with createAI', async () => {
    routeState.mcpCalls = [];
    const mcp = new McpClient(`${baseUrl}/__djong/mcp`);

    const init = await mcp.initialize();
    assert.equal(init.serverInfo.name, 'djong-mcp-mock');
    assert.equal(mcp.sessionId, 'sess_djong_123');

    const remoteTools = await mcp.listTools();
    assert.equal(remoteTools.length, 1);
    assert.equal(remoteTools[0].name, 'get_order_status');

    const aiTools = await mcp.toAiTools();
    assert.equal(aiTools.length, 1);

    const ai = createAI({
      provider: 'openai',
      apiKey: 'sk-test',
      baseUrl: `${baseUrl}/openai/v1`,
    });

    const result = await ai.generateText({
      prompt: 'Check status for order ORD-42',
      tools: aiTools,
    });

    assert.equal(result.steps, 2);
    assert.equal(routeState.mcpCalls.length, 1);
    assert.deepEqual(routeState.mcpCalls[0], {
      name: 'get_order_status',
      arguments: { orderId: 'ORD-42' },
    });
    assert.equal(result.text, 'Tool result was: Order ORD-42 is SHIPPED');
  });

  it('SSRF guard and prototype-pollution hardening', async () => {
    assert.equal(isSafeExternalUrl('https://api.openai.com/v1'), true);
    assert.equal(isSafeExternalUrl('http://[::ffff:127.0.0.1]/admin'), false);
    assert.equal(isSafeExternalUrl('http://0.0.0.0/'), false);
    assert.equal(isSafeExternalUrl('http://169.254.169.254/latest/meta-data/'), false);
    assert.equal(isSafeExternalUrl('http://metadata.google.internal/'), false);
    assert.equal(isSafeExternalUrl('file:///etc/passwd'), false);
    assert.equal(isSafeExternalUrl('gopher://127.0.0.1:6379/'), false);

    // Cloud metadata & non-http(s) schemes are always blocked in createAI and McpClient
    const ssrfAi = createAI({ provider: 'openai', baseUrl: 'http://169.254.169.254/latest' });
    await assert.rejects(() => ssrfAi.generateText({ prompt: 'hi' }), (err) => err instanceof AiError && err.code === 'SSRF_BLOCKED');

    const strictAi = createAI({
      provider: 'openai',
      baseUrl: 'http://[::ffff:127.0.0.1]:8080/v1',
      allowPrivateUrls: false,
    });
    await assert.rejects(() => strictAi.generateText({ prompt: 'hi' }), (err) => err instanceof AiError && err.code === 'SSRF_BLOCKED');

    assert.throws(() => new McpClient('file:///etc/passwd'), (err) => err instanceof AiError && err.code === 'SSRF_BLOCKED');
    assert.throws(() => new McpClient('http://169.254.169.254/mcp'), (err) => err instanceof AiError && err.code === 'SSRF_BLOCKED');

    // Prototype-pollution guards
    assert.throws(() => resolveProvider('constructor'), (err) => err instanceof AiError && err.code === 'PROVIDER_UNSUPPORTED');
    const clean = sanitizeJson(JSON.parse('{"ok":true,"__proto__":{"polluted":true},"constructor":"bad"}'));
    assert.equal(clean.ok, true);
    assert.equal(Object.hasOwn(clean, '__proto__'), false);
    assert.equal(Object.hasOwn(clean, 'constructor'), false);
    assert.equal(({}).polluted, undefined);
  });
});
