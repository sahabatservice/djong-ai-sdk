/**
 * Zero-dependency HTTP JSON-RPC 2.0 Model Context Protocol (MCP) client.
 * Connects to any Streamable HTTP MCP server (including Djong `/__djong/mcp`)
 * and adapts remote MCP tools directly into `@djong/ai-sdk` tools.
 */

import { defineTool } from './client.js';
import { AiError, createTimeoutSignal, isSafeExternalUrl, parseSseStream } from './resilience.js';

/**
 * HTTP JSON-RPC 2.0 client for interacting with Streamable HTTP Model Context Protocol (MCP) servers.
 */
export class McpClient {
  /**
   * @param {string | object} urlOrConfig
   * @param {object} [options]
   */
  constructor(urlOrConfig, options = {}) {
    const cfg = typeof urlOrConfig === 'string' ? { url: urlOrConfig, ...options } : { ...urlOrConfig };
    if (!cfg.url) {
      throw new AiError('McpClient requires a server URL', { code: 'MCP_ERROR' });
    }
    this.url = cfg.url;
    this.allowPrivateUrls = cfg.allowPrivateUrls ?? true;
    if (!isSafeExternalUrl(this.url, { allowPrivateUrls: this.allowPrivateUrls })) {
      throw new AiError(`SSRF blocked: unsafe MCP server URL "${this.url}"`, { code: 'SSRF_BLOCKED' });
    }
    this.headers = { ...(cfg.headers || {}) };
    this.timeoutMs = cfg.timeoutMs ?? 30000;
    this.protocolVersion = cfg.protocolVersion || '2025-03-26';
    this.clientInfo = cfg.clientInfo || { name: '@djong/ai-sdk', version: '0.1.0' };
    this.fetchImpl = cfg.fetch ?? globalThis.fetch;

    this._nextId = 1;
    this._initialized = false;
    this._sessionId = null;
    this.serverInfo = null;
    this.capabilities = null;
  }

  /**
   * Return the current MCP session identifier assigned by the server, if any.
   * @returns {string | null}
   */
  get sessionId() {
    return this._sessionId;
  }

  /**
   * Send a JSON-RPC 2.0 request or notification to the MCP server and parse JSON or SSE responses.
   * @param {string} method
   * @param {object} [params]
   * @param {{ notification?: boolean, signal?: AbortSignal }} [options]
   * @returns {Promise<any>}
   */
  async _rpc(method, params, { notification = false, signal } = {}) {
    if (typeof this.fetchImpl !== 'function') {
      throw new AiError('Global fetch is not available in this environment', { code: 'MCP_ERROR' });
    }

    const id = notification ? undefined : this._nextId++;
    const payload = notification
      ? { jsonrpc: '2.0', method, ...(params !== undefined ? { params } : {}) }
      : { jsonrpc: '2.0', id, method, ...(params !== undefined ? { params } : {}) };

    const headers = {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      ...(this._sessionId ? { 'Mcp-Session-Id': this._sessionId } : {}),
      ...this.headers,
    };

    const { signal: combinedSignal, cleanup, didTimeout } = createTimeoutSignal(signal, this.timeoutMs);
    try {
      const res = await this.fetchImpl(this.url, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
        signal: combinedSignal,
      });

      const sessionHeader = res.headers?.get?.('mcp-session-id');
      if (sessionHeader) {
        this._sessionId = sessionHeader;
      }

      if (notification) {
        return null;
      }

      if (!res.ok) {
        const text = await res.text().catch(() => '');
        throw new AiError(`MCP server returned HTTP ${res.status}${text ? `: ${text.slice(0, 300)}` : ''}`, {
          code: 'MCP_ERROR',
          status: res.status,
          details: text,
        });
      }

      const contentType = res.headers?.get?.('content-type') || '';
      let rpcResponse = null;

      if (contentType.includes('text/event-stream') && res.body) {
        for await (const evt of parseSseStream(res.body, combinedSignal)) {
          if (!evt.data) continue;
          let parsed;
          try {
            parsed = JSON.parse(evt.data);
          } catch {
            continue;
          }
          if (parsed && (parsed.id === id || parsed.result !== undefined || parsed.error !== undefined)) {
            rpcResponse = parsed;
            break;
          }
        }
      } else {
        rpcResponse = await res.json();
      }

      if (!rpcResponse) {
        throw new AiError(`Empty JSON-RPC response for method ${method}`, { code: 'MCP_ERROR' });
      }
      if (rpcResponse.error) {
        throw new AiError(
          `MCP RPC error (${rpcResponse.error.code}): ${rpcResponse.error.message || 'Unknown error'}`,
          {
            code: 'MCP_ERROR',
            details: rpcResponse.error,
          }
        );
      }

      return rpcResponse.result;
    } catch (err) {
      if (err instanceof AiError) throw err;
      if (didTimeout()) {
        throw new AiError(`MCP request '${method}' timed out after ${this.timeoutMs}ms`, {
          code: 'TIMEOUT',
          retryable: true,
          cause: err,
        });
      }
      throw new AiError(`MCP transport error for '${method}': ${err?.message || String(err)}`, {
        code: 'MCP_ERROR',
        cause: err,
      });
    } finally {
      cleanup();
    }
  }

  /**
   * Perform MCP initialize handshake.
   * @param {{ signal?: AbortSignal }} [options]
   */
  async initialize(options = {}) {
    const result = await this._rpc(
      'initialize',
      {
        protocolVersion: this.protocolVersion,
        capabilities: {},
        clientInfo: this.clientInfo,
      },
      { signal: options.signal }
    );

    this.serverInfo = result?.serverInfo || null;
    this.capabilities = result?.capabilities || null;
    this._initialized = true;

    // Best-effort initialized notification per MCP spec.
    await this._rpc('notifications/initialized', {}, { notification: true, signal: options.signal }).catch(() => {});

    return result;
  }

  /**
   * List available tools from the remote MCP server.
   * @param {{ cursor?: string, signal?: AbortSignal }} [options]
   */
  async listTools(options = {}) {
    if (!this._initialized) {
      await this.initialize({ signal: options.signal });
    }
    const params = options.cursor ? { cursor: options.cursor } : {};
    const result = await this._rpc('tools/list', params, { signal: options.signal });
    return Array.isArray(result?.tools) ? result.tools : [];
  }

  /**
   * Invoke a remote MCP tool by name.
   * @param {string} name
   * @param {object} [args={}]
   * @param {{ signal?: AbortSignal }} [options]
   */
  async callTool(name, args = {}, options = {}) {
    if (!this._initialized) {
      await this.initialize({ signal: options.signal });
    }
    const result = await this._rpc(
      'tools/call',
      {
        name,
        arguments: args && typeof args === 'object' ? args : {},
      },
      { signal: options.signal }
    );

    const content = Array.isArray(result?.content) ? result.content : [];
    const text = content
      .filter((c) => c && c.type === 'text' && typeof c.text === 'string')
      .map((c) => c.text)
      .join('\n');

    return {
      content,
      text,
      structuredContent: result?.structuredContent,
      isError: Boolean(result?.isError),
      raw: result,
    };
  }

  /**
   * Convert remote MCP tools into `@djong/ai-sdk` tool definitions so any LLM
   * can invoke them directly via `generateText({ tools })` or `streamText({ tools })`.
   * @param {{ prefix?: string, filter?: (tool: any) => boolean, signal?: AbortSignal }} [options]
   */
  async toAiTools(options = {}) {
    const remoteTools = await this.listTools({ signal: options.signal });
    const filtered = typeof options.filter === 'function' ? remoteTools.filter(options.filter) : remoteTools;
    const prefix = options.prefix || '';

    return filtered.map((remote) => {
      const localName = `${prefix}${remote.name}`;
      return defineTool({
        name: localName,
        description: remote.description || '',
        parameters: remote.inputSchema || { type: 'object', properties: {} },
        execute: async (args, ctx) => {
          const res = await this.callTool(remote.name, args, { signal: ctx?.signal });
          if (res.isError) {
            throw new AiError(res.text || `MCP tool '${remote.name}' returned an error`, {
              code: 'MCP_ERROR',
              details: res.raw,
            });
          }
          if (res.structuredContent !== undefined) {
            return res.structuredContent;
          }
          return res.text || res.content;
        },
      });
    });
  }
}
