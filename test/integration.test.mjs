// Runs the real MCP over stdio, as an agent would, in front of real downstream servers that misbehave.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const here = (p) => fileURLToPath(new URL(p, import.meta.url));

async function start(t, { models, env } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'retry-mcp-'));
  const log = join(dir, 'calls.log');
  writeFileSync(log, '');
  const server = (mode, argument = 'q') => ({ command: process.execPath, args: [here('downstream.mjs'), mode, argument, log] });
  const pair = (first, options) => ({ timeoutMs: 1500, ...options, routes: [{ server: first, tool: 'run' }, { server: 'good', tool: 'run', rename: { q: 'text' } }] });
  writeFileSync(join(dir, 'retry.json'), JSON.stringify({
    servers: { crash: server('crash'), hang: server('hang'), error: server('error'), reject: server('reject'), good: server('good', 'text'), missing: { command: join(dir, 'no-such-program') } },
    tools: {
      crash: pair('crash', { safeToRepeat: true }), hang: pair('hang', { safeToRepeat: true }), error: pair('error', { safeToRepeat: true }),
      missing: pair('missing'), pay: pair('hang'), payError: pair('error'), payReject: pair('reject'),
    },
    models,
  }));
  const client = new Client({ name: 'test', version: '1' });
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: [here('../src/index.mjs')],
    env: { PATH: process.env.PATH, RETRY_CONFIG: join(dir, 'retry.json'), RETRY_RECEIPTS: join(dir, 'receipts.jsonl'), ...env },
  }));
  t.after(() => client.close());
  const call = (name, args = { q: 'hi' }) => client.callTool({ name, arguments: args });
  return { client, call, calls: () => readFileSync(log, 'utf8').trim().split('\n'), saved: () => readFileSync(join(dir, 'receipts.jsonl'), 'utf8').trim().split('\n').map(JSON.parse) };
}

test('reroutes crashed, hung, failing and missing servers', async (t) => {
  const { call, saved } = await start(t);
  for (const name of ['crash', 'hang', 'error', 'missing']) {
    const result = await call(name);
    assert.equal(result.isError, undefined, JSON.stringify(result));
    assert.equal(result.content[0].text, 'good got hi', name);
  }
  assert.deepEqual(saved().map((r) => [r.step, r.outcome, r.attempts[0].failure.kind]), [
    ['crash', 'rescued', 'unavailable'], ['hang', 'rescued', 'timeout'], ['error', 'rescued', 'tool_error'], ['missing', 'rescued', 'unavailable'],
  ]);
  const { content } = await call('receipts', {});
  assert.match(content[0].text, /^4 calls: 0 worked first time, 4 rescued, 0 failed/);
});

test('a tool not marked safe to repeat is sent once', async (t) => {
  const { call, calls } = await start(t);
  const result = await call('pay');
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /may already have happened/);
  assert.deepEqual(calls(), ['hang']);
});

test('lists tools with the agent-facing argument names, even when the first route is down', async (t) => {
  const { client } = await start(t);
  const { tools } = await client.listTools();
  assert.deepEqual(tools.find((x) => x.name === 'missing').inputSchema.required, ['q']);
  assert.ok(tools.some((x) => x.name === 'ask'), 'ask is there by default');
});

test('an unrepeatable tool hands back its whole error, and is not sent elsewhere', async (t) => {
  const { call, calls } = await start(t);
  const result = await call('payError');
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /^upstream 503 x+ end$/);
  assert.match(result.content[1].text, /not safe to repeat/);
  assert.deepEqual(calls(), ['error']);
});

test('a call the server turned away is rerouted even when it is not safe to repeat', async (t) => {
  const { call } = await start(t);
  assert.equal((await call('payReject')).content[0].text, 'good got hi');
});

test('ask switches model when one is overloaded, then corrects the prompt when the answer is wrong', async (t) => {
  const asked = [];
  const api = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    asked.push([body.model, body.messages[0].content]);
    const reply = (status, value) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(value)); };
    if (body.model === 'one') return reply(529, { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } });
    const text = asked.length === 2 ? 'Sure, here you go' : '{"ok":true}';
    return reply(200, { id: 'm', type: 'message', role: 'assistant', model: body.model, stop_reason: 'end_turn', content: [{ type: 'text', text }], usage: { input_tokens: 1, output_tokens: 1 } });
  });
  await new Promise((done) => { api.listen(0, '127.0.0.1', done); });
  t.after(() => api.close());
  const { call, saved } = await start(t, { models: ['one', 'two'], env: { ANTHROPIC_API_KEY: 'test', ANTHROPIC_BASE_URL: `http://127.0.0.1:${api.address().port}` } });
  const result = await call('ask', { prompt: 'Give me JSON', json: true });
  assert.equal(result.content[0].text, '{"ok":true}');
  assert.deepEqual(asked.map(([model]) => model), ['one', 'two', 'two']);
  assert.match(asked[2][1], /^Give me JSON\n\nYour last answer was rejected/);
  assert.deepEqual(saved()[0].attempts.map((a) => a.change?.what), ['model', 'input', undefined]);
});

test('starts with no retry.json and no keys', async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'retry-env-'));
  const tools = async (env) => {
    const client = new Client({ name: 'test', version: '1' });
    t.after(() => client.close());
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [here('../src/index.mjs')], cwd, stderr: 'ignore', env: { PATH: process.env.PATH, RETRY_RECEIPTS: join(cwd, 'receipts.jsonl'), ...env } }));
    return (await client.listTools()).tools.map((x) => x.name);
  };
  assert.deepEqual(await tools({}), ['receipts', 'ask']);
  await assert.rejects(tools({ RETRY_CONFIG: join(cwd, 'missing.json') }), 'a named config that is missing must not be ignored');
});

/** A stand-in for Retry's API: quotes a new price each time, and answers a payment with `paid`. */
async function backupApi(t, paid) {
  const seen = [];
  const api = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const payment = req.headers['payment-signature'];
    seen.push({ body: JSON.parse(raw), payment: payment && JSON.parse(Buffer.from(payment, 'base64')) });
    if (payment) return paid(res);
    const offer = { x402Version: 2, resource: { url: 'http://gateway.test/' }, accepts: [{ scheme: 'exact', network: 'test', amount: '2000', asset: 'usd', payTo: 'shop', maxTimeoutSeconds: 60, extra: { nonce: seen.length } }] };
    return res.writeHead(402, { 'payment-required': Buffer.from(JSON.stringify(offer)).toString('base64') }).end(JSON.stringify({ model: 'backup-1' }));
  });
  await new Promise((done) => { api.listen(0, '127.0.0.1', done); });
  t.after(() => { api.closeAllConnections(); api.close(); });
  return { seen, env: { RETRY_API_URL: `http://127.0.0.1:${api.address().port}` } };
}
const signed = (offer) => ({ x402Version: 2, accepted: offer.accepts[0], payload: { signature: 'any wallet' } });

test('a paid backup is offered as a standard x402 price, and any payment for it is passed on once', async (t) => {
  const receipt = { success: true, transaction: 'tx1', network: 'test', payer: 'me' };
  const { seen, env } = await backupApi(t, (res) => res.writeHead(200, { 'payment-response': Buffer.from(JSON.stringify(receipt)).toString('base64') }).end(JSON.stringify({ text: 'paid answer' })));
  const { client, call } = await start(t, { models: ['retry/auto'], env });
  const ask = (args, payment) => client.callTool({ name: 'ask', arguments: args, ...(payment && { _meta: { 'x402/payment': payment } }) });

  const offered = await ask({ prompt: 'hi', json: false });
  assert.equal(offered.isError, true);
  assert.equal(offered.structuredContent.x402Version, 2);
  assert.deepEqual(JSON.parse(offered.content[0].text), offered.structuredContent);

  const payment = signed(offered.structuredContent);
  const answer = await ask({ prompt: 'hi' }, payment);
  assert.equal(answer.content[0].text, 'paid answer');
  assert.deepEqual(answer._meta['x402/payment-response'], receipt);
  assert.match(answer.content[1].text, /tx1/);
  assert.deepEqual(seen[1], { body: { prompt: 'hi', model: 'backup-1' }, payment });

  // The same payment again, or one for another prompt, gets a new price and goes nowhere.
  assert.equal((await ask({ prompt: 'hi' }, payment)).structuredContent.x402Version, 2);
  const other = await ask({ prompt: 'first' });
  assert.equal((await ask({ prompt: 'second' }, signed(other.structuredContent))).structuredContent.x402Version, 2);
  assert.equal(seen.filter((s) => s.payment).length, 1);

  // An agent whose client doesn't speak x402 can hand the payment over as an argument.
  const again = signed((await ask({ prompt: 'hi' })).structuredContent);
  assert.equal((await call('ask', { prompt: 'hi', payment: Buffer.from(JSON.stringify(again)).toString('base64') })).content[0].text, 'paid answer');
  assert.match((await call('ask', { prompt: 'hi', payment: 'junk' })).content[0].text, /must be a signed x402 payment/);
});

test('after a payment is sent, a failure never asks for another one', async (t) => {
  for (const [paid, says] of [[(res) => res.destroy(), /may already have happened/], [(res) => res.writeHead(402).end(JSON.stringify({ error: { kind: 'access', message: 'the payment was refused' }, charged: false })), /not charged/]]) {
    const { seen, env } = await backupApi(t, paid);
    const { client } = await start(t, { models: ['retry/auto'], env });
    const offered = await client.callTool({ name: 'ask', arguments: { prompt: 'hi' } });
    const result = await client.callTool({ name: 'ask', arguments: { prompt: 'hi' }, _meta: { 'x402/payment': signed(offered.structuredContent) } });
    assert.equal(result.isError, true);
    assert.equal(result.structuredContent, undefined);
    assert.doesNotMatch(JSON.stringify(result), /accepts/);
    assert.match(result.content[0].text, says);
    assert.equal(seen.filter((s) => s.payment).length, 1);
  }
});

test('a paid answer that is not JSON is still handed over', async (t) => {
  const { seen, env } = await backupApi(t, (res) => res.end(JSON.stringify({ text: 'not json' })));
  const { client } = await start(t, { models: ['retry/auto'], env });
  const args = { prompt: 'hi', json: true };
  const offered = await client.callTool({ name: 'ask', arguments: args });
  const result = await client.callTool({ name: 'ask', arguments: args, _meta: { 'x402/payment': signed(offered.structuredContent) } });
  assert.equal(result.content[0].text, 'not json');
  assert.equal(seen[1].body.prompt, seen[0].body.prompt, 'the paid request matches the quoted one');
});
