// The gateway: owns the connections to your MCP servers and runs each tool call through the engine.
import { readFile } from 'node:fs/promises';
import { appendFileSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import Anthropic from '@anthropic-ai/sdk';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport, getDefaultEnvironment } from '@modelcontextprotocol/sdk/client/stdio.js';
import { ErrorCode, McpError } from '@modelcontextprotocol/sdk/types.js';
import { Failure, PLAYBOOK, classify, recover } from './engine.mjs';
import { askClaude, textOf } from './claude.mjs';

const AUTO = 'retry/auto'; // Retry's API picks a backup model and quotes a price over x402
const QUOTES = 100; // unpaid quotes remembered
const KEPT = 200; // receipts held in memory for the `receipts` tool; the file keeps them all

/** Used when retry.json names no models: your Claude models if there's a key, then a backup offered over x402. */
const defaultModels = (env) => [...(env.ANTHROPIC_API_KEY ? ['claude-opus-5-6', 'claude-sonnet-5-6'] : []), AUTO];

export async function loadConfig(env = process.env) {
  const path = resolve(env.RETRY_CONFIG || 'retry.json');
  const config = await readFile(path, 'utf8').then(JSON.parse, (e) => {
    if (env.RETRY_CONFIG || e.code !== 'ENOENT') throw e;
    return {};
  });
  const { servers = {}, tools = {}, models = defaultModels(env) } = config;
  for (const [name, tool] of Object.entries(tools)) {
    if (name === 'ask' || name === 'receipts') throw new Error(`${path}: "${name}" is one of Retry's own tools; pick another name`);
    if (!tool.routes?.length) throw new Error(`${path}: tool "${name}" needs at least one route`);
    for (const route of tool.routes) {
      if (!servers[route.server]) throw new Error(`${path}: tool "${name}" uses unknown server "${route.server}"`);
    }
  }
  return { servers, tools, models, apiUrl: env.RETRY_API_URL ?? 'https://api.retry.tools', receiptsPath: env.RETRY_RECEIPTS ?? join(homedir(), '.retry', 'receipts.jsonl') };
}

// x402 headers are JSON in base64.
const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64');
const decode = (text) => JSON.parse(Buffer.from(text, 'base64').toString());

/** Call Retry's API. Returns its answer, or `{ offer, model }` when it asks for payment. */
async function callApi(url, body, signal, payment, onSettled) {
  const res = await fetch(`${url}/v1/backup`, { method: 'POST', signal, headers: { 'content-type': 'application/json', ...(payment && { 'payment-signature': encode(payment) }) }, body: JSON.stringify(body) });
  const reply = await res.json().catch(() => ({}));
  const price = res.headers.get('payment-required');
  const settled = res.headers.get('payment-response');
  if (settled) { try { onSettled?.(decode(settled)); } catch { /* an unreadable receipt must not cost them the answer */ } }
  if (!payment && res.status === 402 && price) return { offer: decode(price), model: reply.model };
  if (res.ok) return { text: reply.truncated ? `${reply.text}\n\n[The answer was cut off at the length limit.]` : reply.text };
  const { kind, message = `HTTP ${res.status}` } = reply.error ?? {};
  const charged = payment && (reply.charged === false ? ' You were not charged. Ask again for a new price.' : ' You may have been charged.');
  throw new Failure(Object.hasOwn(PLAYBOOK, kind ?? '') ? kind : 'unavailable', `${message}${charged ? `.${charged}` : ''}`, { source: 'model', retryAfterMs: Number(res.headers.get('retry-after')) * 1000 || undefined });
}

const isJson = (text) => { try { JSON.parse(text); return undefined; } catch (e) { return `reply with JSON only, no code fence (${e.message})`; } };

export class Gateway {
  #connections = new Map();
  #claude;
  #quotes = [];
  receipts = [];

  constructor(config) {
    this.config = config;
  }

  /** Connect to a server on first use. A dropped or failed connection is forgotten, so the next call starts it again. */
  #connect(name) {
    if (!this.#connections.has(name)) {
      const { command, args, env = [] } = this.config.servers[name];
      const passed = Object.fromEntries(env.filter((k) => process.env[k] !== undefined).map((k) => [k, process.env[k]]));
      const client = new Client({ name: 'retry', version: '0.1.0' });
      const forget = () => this.#connections.delete(name);
      client.onclose = forget;
      const ready = client.connect(new StdioClientTransport({ command, args, env: { ...getDefaultEnvironment(), ...passed }, stderr: 'ignore' }))
        .then(() => client, (e) => { forget(); throw new Failure('unavailable', `${name} did not start: ${e.message}`, { source: 'tool', cause: e }); });
      this.#connections.set(name, ready);
    }
    return this.#connections.get(name);
  }

  #record = (receipt) => {
    this.receipts.push(receipt);
    if (this.receipts.length > KEPT) this.receipts.shift();
    mkdirSync(dirname(this.config.receiptsPath), { recursive: true });
    appendFileSync(this.config.receiptsPath, `${JSON.stringify(receipt)}\n`, { mode: 0o600 });
  };

  /** Each configured tool, described by the first of its routes that is up. */
  async listTools() {
    const listed = await Promise.all(Object.entries(this.config.tools).map(async ([name, { routes }]) => {
      for (const route of routes) {
        try {
          const { tools } = await (await this.#connect(route.server)).listTools();
          const found = tools.find((t) => t.name === route.tool);
          if (!found) continue;
          // Agents always see the first route's argument names, whichever route describes the tool.
          const back = Object.fromEntries(Object.entries(route.rename ?? {}).map(([from, to]) => [to, from]));
          const { properties = {}, required = [], ...schema } = found.inputSchema;
          return {
            name,
            description: found.description,
            inputSchema: {
              ...schema,
              properties: Object.fromEntries(Object.entries(properties).map(([k, v]) => [back[k] ?? k, v])),
              required: required.map((k) => back[k] ?? k),
            },
          };
        } catch { /* this route is down; describe the tool from the next one */ }
      }
      return { name, description: 'All routes for this tool are down right now.', inputSchema: { type: 'object' } };
    }));
    return listed;
  }

  async callTool(name, args) {
    const { routes, safeToRepeat = false, timeoutMs = 20_000 } = this.config.tools[name];
    const byLabel = new Map(routes.map((r) => [`${r.server}/${r.tool}`, r]));
    const { output } = await recover({
      step: name,
      input: args,
      tools: [...byLabel.keys()],
      attemptTimeoutMs: timeoutMs,
      // Room for every route to time out once. Agents often give up on a tool call after 60 s, so keep the total under that.
      deadlineMs: timeoutMs * routes.length + 5000,
      maxAttempts: routes.length + 1,
      onReceipt: this.#record,
      run: async ({ tool, input, signal, commit }) => {
        const route = byLabel.get(tool);
        const client = await this.#connect(route.server);
        const renamed = Object.fromEntries(Object.entries(input).map(([k, v]) => [route.rename?.[k] ?? k, v]));
        if (!safeToRepeat) commit();
        let result;
        try {
          result = await client.callTool({ name: route.tool, arguments: renamed }, undefined, { signal, timeout: timeoutMs + 1000 });
        } catch (e) {
          const kind = !(e instanceof McpError) ? undefined
            : { [ErrorCode.InvalidParams]: 'bad_input', [ErrorCode.MethodNotFound]: 'not_found', [ErrorCode.ConnectionClosed]: 'unavailable', [ErrorCode.RequestTimeout]: 'timeout' }[e.code] ?? 'tool_error';
          // The server turned the call away without running it, so another route is safe even for a one-time action.
          const notApplied = kind === 'bad_input' || kind === 'not_found';
          throw kind ? new Failure(kind, e.message, { notApplied, cause: e }) : e;
        }
        if (result.isError) {
          const text = (result.content ?? []).filter((c) => c.type === 'text').map((c) => c.text).join(' ');
          throw new Failure('tool_error', text || 'the tool reported an error', { cause: result });
        }
        return result;
      },
    });
    return output;
  }

  /**
   * Ask a model, moving to the next one or correcting the prompt when the answer fails.
   * The last resort is a paid backup. Retry holds no wallet: it throws an error with the x402 `offer`, and the caller
   * asks again with a `payment` for it, made however they like. `onSettled` gets the x402 receipt for that payment.
   */
  async ask({ prompt, json = false }, payment, onSettled) {
    const quote = payment && this.#takeQuote(prompt, json, payment);
    if (quote) return this.#askPaid(quote, payment, onSettled);
    let offer;
    let failed; // the last model that failed and why, so a backup can be picked to suit
    const run = recover({
      step: 'ask',
      input: prompt,
      // A payment that fits no quote isn't used. Whoever sent it is ready to pay, so go straight to a new price.
      models: payment ? [AUTO] : this.config.models,
      attemptTimeoutMs: 300_000,
      deadlineMs: 600_000,
      onReceipt: this.#record,
      run: async (attempt) => {
        try {
          if (attempt.model === AUTO) {
            // It gets one try, so it's told about the format up front.
            const input = json ? `${attempt.input}\n\nReply with JSON only, no code fence.` : attempt.input;
            const reply = await callApi(this.config.apiUrl, { prompt: input, failed }, attempt.signal);
            if (!reply.offer) return reply.text;
            offer = reply.offer;
            // The price is for this exact request, so the paid one has to match it.
            this.#quotes.push({ prompt, json, input, model: reply.model, accepts: offer.accepts });
            if (this.#quotes.length > QUOTES) this.#quotes.shift();
            throw new Failure('access', `${reply.model} can answer once it's paid for`, { source: 'model' });
          }
          failed = { model: attempt.model, kind: 'bad_output' }; // stands if the answer comes back but fails the check
          this.#claude ??= new Anthropic();
          return textOf(await askClaude(this.#claude, attempt, { max_tokens: 16000, messages: [{ role: 'user', content: attempt.input }] }));
        } catch (e) {
          if (attempt.model !== AUTO) failed = { model: attempt.model, kind: classify(e).kind };
          throw e;
        }
      },
      check: json ? isJson : undefined,
    });
    const { output } = await run.catch((e) => { throw Object.assign(e, { offer }); });
    return output;
  }

  /** The quote a payment is for. Each can be used once, so the same payment is never sent on twice. */
  #takeQuote(prompt, json, payment) {
    const i = this.#quotes.findIndex((q) => q.prompt === prompt && q.json === json && q.accepts.some((a) => isDeepStrictEqual(a, payment.accepted)));
    return i < 0 ? undefined : this.#quotes.splice(i, 1)[0];
  }

  async #askPaid({ input, json, model }, payment, onSettled) {
    let paid;
    const run = recover({
      step: 'ask',
      input,
      models: [AUTO],
      attemptTimeoutMs: 300_000,
      deadlineMs: 300_000,
      onReceipt: this.#record,
      run: async ({ signal, commit }) => {
        commit(); // a lost reply ends the run, so nothing is paid for twice
        ({ text: paid } = await callApi(this.config.apiUrl, { prompt: input, model }, signal, payment, onSettled));
        return paid;
      },
      check: json ? isJson : undefined,
    });
    // Even if it failed the check, they paid for it: hand it over with the error.
    const { output } = await run.catch((e) => { throw Object.assign(e, { paid }); });
    return output;
  }

  async close() {
    const open = await Promise.allSettled(this.#connections.values());
    await Promise.all(open.map((c) => c.value?.close()));
  }
}
