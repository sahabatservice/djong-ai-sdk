export type BuiltinProviderName = 'openai' | 'gemini' | 'anthropic' | 'ollama';

export interface Usage {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
}

export interface UsageTelemetryEvent extends Usage {
  provider: string;
  model: string;
  operation: 'generateText' | 'streamText' | 'embed';
  latencyMs: number;
  step: number;
}

export interface ToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

export interface ToolResult {
  toolCallId: string;
  name: string;
  result: unknown;
  isError: boolean;
}

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  toolCalls?: ToolCall[];
  toolCallId?: string;
  name?: string;
}

export interface JsonSchema {
  type?: string | string[];
  description?: string;
  properties?: Record<string, JsonSchema>;
  required?: string[];
  items?: JsonSchema;
  enum?: unknown[];
  minLength?: number;
  maxLength?: number;
  minimum?: number;
  maximum?: number;
  additionalProperties?: boolean;
  [key: string]: unknown;
}

export interface ToolExecutionContext {
  toolCallId: string;
  signal?: AbortSignal;
}

export interface ToolDefinition<TArgs = Record<string, unknown>, TResult = unknown> {
  name: string;
  description: string;
  parameters: JsonSchema;
  execute?: (args: TArgs, context: ToolExecutionContext) => TResult | Promise<TResult>;
}

export interface DefineToolConfig<TArgs = Record<string, unknown>, TResult = unknown> {
  name: string;
  description?: string;
  parameters?: JsonSchema;
  execute?: (args: TArgs, context: ToolExecutionContext) => TResult | Promise<TResult>;
}

export interface ProviderRequest {
  url: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
  model: string;
}

export interface ParsedChatResponse {
  text: string;
  toolCalls: ToolCall[];
  finishReason: string;
  usage: Usage;
}

export interface ParsedEmbedResponse {
  embeddings: number[][];
  usage: Usage;
}

export interface ProviderStreamEvent {
  type: 'delta' | 'tool_call' | 'done';
  text?: string;
  toolCall?: ToolCall;
  usage?: Usage;
}

export interface ProviderAdapter {
  name: string;
  defaultBaseUrl?: string;
  defaultModel?: string;
  defaultEmbeddingModel?: string;
  buildChatRequest(config: ProviderTargetConfig, params: Record<string, unknown>): ProviderRequest;
  parseChatResponse(json: unknown): ParsedChatResponse;
  parseStream(stream: ReadableStream<Uint8Array>, signal?: AbortSignal): AsyncGenerator<ProviderStreamEvent>;
  buildEmbedRequest(config: ProviderTargetConfig, params: { inputs: string[]; model?: string }): ProviderRequest;
  parseEmbedResponse(json: unknown): ParsedEmbedResponse;
}

export interface CircuitBreakerOptions {
  failureThreshold?: number;
  resetTimeoutMs?: number;
  halfOpenMaxCalls?: number;
}

export type CircuitState = 'CLOSED' | 'OPEN' | 'HALF_OPEN';

export class CircuitBreaker {
  failureThreshold: number;
  resetTimeoutMs: number;
  halfOpenMaxCalls: number;
  readonly state: CircuitState;
  readonly failureCount: number;
  constructor(options?: CircuitBreakerOptions);
  canExecute(): boolean;
  recordSuccess(): void;
  recordFailure(): void;
  reset(): void;
  execute<T>(fn: () => Promise<T>, provider?: string): Promise<T>;
}

export interface AiErrorOptions {
  code?: string;
  status?: number;
  provider?: string;
  retryable?: boolean;
  cause?: unknown;
  details?: unknown;
}

export class AiError extends Error {
  code: string;
  status?: number;
  provider?: string;
  retryable: boolean;
  details?: unknown;
  constructor(message: string, options?: AiErrorOptions);
}

export interface ProviderTargetConfig {
  provider: BuiltinProviderName | ProviderAdapter;
  apiKey?: string;
  model?: string;
  embeddingModel?: string;
  baseUrl?: string;
  headers?: Record<string, string>;
  anthropicVersion?: string;
  timeoutMs?: number;
  maxRetries?: number;
  retryBaseDelayMs?: number;
  circuitBreaker?: CircuitBreaker | CircuitBreakerOptions | false;
  fetch?: typeof globalThis.fetch;
}

export interface AiClientConfig extends ProviderTargetConfig {
  fallbacks?: ProviderTargetConfig[];
  onUsage?: (event: UsageTelemetryEvent) => void;
}

export interface GenerateTextOptions {
  messages?: ChatMessage[];
  prompt?: string;
  system?: string;
  tools?: ToolDefinition<any, any>[];
  maxSteps?: number;
  temperature?: number;
  maxTokens?: number;
  jsonMode?: boolean;
  model?: string;
  signal?: AbortSignal;
}

export interface GenerateTextResult {
  text: string;
  messages: ChatMessage[];
  toolCalls: ToolCall[];
  toolResults: ToolResult[];
  usage: Usage;
  steps: number;
  provider: string;
  model: string;
  finishReason: string;
}

export type StreamTextEvent =
  | { type: 'delta'; text: string }
  | { type: 'tool_call'; toolCall: ToolCall }
  | { type: 'tool_result'; toolCallId: string; name: string; result: unknown }
  | { type: 'done'; text: string; usage: Usage; provider: string; model: string; steps: number };

export interface GenerateObjectOptions {
  messages?: ChatMessage[];
  prompt?: string;
  system?: string;
  schema: JsonSchema;
  maxRetries?: number;
  temperature?: number;
  maxTokens?: number;
  model?: string;
  signal?: AbortSignal;
}

export interface GenerateObjectResult<T = unknown> {
  object: T;
  rawText: string;
  usage: Usage;
  provider: string;
  model: string;
  attempts: number;
}

export interface EmbedOptions {
  input: string | string[];
  model?: string;
  signal?: AbortSignal;
}

export interface EmbedResult {
  embeddings: number[][];
  embedding: number[];
  usage: Usage;
  provider: string;
  model: string;
}

export interface AiClient {
  generateText(options?: GenerateTextOptions): Promise<GenerateTextResult>;
  streamText(options?: GenerateTextOptions): AsyncGenerator<StreamTextEvent>;
  generateObject<T = unknown>(options: GenerateObjectOptions): Promise<GenerateObjectResult<T>>;
  embed(options: EmbedOptions): Promise<EmbedResult>;
}

export interface McpClientOptions {
  url?: string;
  headers?: Record<string, string>;
  timeoutMs?: number;
  protocolVersion?: string;
  clientInfo?: { name: string; version: string };
  fetch?: typeof globalThis.fetch;
}

export interface McpToolSchema {
  name: string;
  description?: string;
  inputSchema?: JsonSchema;
}

export interface McpToolCallResult {
  content: Array<{ type: string; text?: string; [key: string]: unknown }>;
  text: string;
  structuredContent?: unknown;
  isError: boolean;
  raw: unknown;
}

export class McpClient {
  url: string;
  headers: Record<string, string>;
  timeoutMs: number;
  protocolVersion: string;
  clientInfo: { name: string; version: string };
  serverInfo: Record<string, unknown> | null;
  capabilities: Record<string, unknown> | null;
  readonly sessionId: string | null;

  constructor(urlOrConfig: string | (McpClientOptions & { url: string }), options?: McpClientOptions);
  initialize(options?: { signal?: AbortSignal }): Promise<Record<string, unknown>>;
  listTools(options?: { cursor?: string; signal?: AbortSignal }): Promise<McpToolSchema[]>;
  callTool(
    name: string,
    args?: Record<string, unknown>,
    options?: { signal?: AbortSignal }
  ): Promise<McpToolCallResult>;
  toAiTools(options?: {
    prefix?: string;
    filter?: (tool: McpToolSchema) => boolean;
    signal?: AbortSignal;
  }): Promise<ToolDefinition[]>;
}

export interface RetryOptions {
  maxRetries?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  jitter?: boolean;
  shouldRetry?: (error: unknown, attempt: number) => boolean;
  signal?: AbortSignal;
}

export function createAI(config: AiClientConfig): AiClient;
export function defineTool<TArgs = Record<string, unknown>, TResult = unknown>(
  config: DefineToolConfig<TArgs, TResult>
): ToolDefinition<TArgs, TResult>;
export function validateJsonSchema(
  value: unknown,
  schema: JsonSchema,
  path?: string
): { valid: boolean; errors: string[] };
export function withRetry<T>(fn: (attempt: number) => Promise<T>, options?: RetryOptions): Promise<T>;
export function parseSseStream(
  stream: ReadableStream<Uint8Array> | AsyncIterable<Uint8Array | string>,
  signal?: AbortSignal
): AsyncGenerator<{ event: string; data: string; id?: string }>;
export function parseNdjsonStream(
  stream: ReadableStream<Uint8Array> | AsyncIterable<Uint8Array | string>,
  signal?: AbortSignal
): AsyncGenerator<unknown>;
export function resolveProvider(provider: BuiltinProviderName | ProviderAdapter): ProviderAdapter;

export const openaiProvider: ProviderAdapter;
export const geminiProvider: ProviderAdapter;
export const anthropicProvider: ProviderAdapter;
export const ollamaProvider: ProviderAdapter;
export const providers: Record<BuiltinProviderName, ProviderAdapter>;
