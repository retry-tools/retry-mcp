#!/usr/bin/env node
// The Retry MCP server: your agent calls its tools through here, and a failed call takes another route.
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { RecoveryError, formatReceipt } from './engine.mjs';
import { Gateway, loadConfig } from './gateway.mjs';

let gateway;
try {
  gateway = new Gateway(await loadConfig());
} catch (e) {
  console.error(`retry: ${e.message}`);
  process.exit(1);
}

const OWN_TOOLS = [
  {
    name: 'receipts',
    description: 'What Retry did for recent calls: which failed, why, what it changed, and whether that rescued the call.',
    inputSchema: { type: 'object', properties: { limit: { type: 'integer', minimum: 1, maximum: 50, description: 'default 10' }, all: { type: 'boolean', description: 'true to include calls that worked first time' } } },
  },
  ...(gateway.config.models.length ? [{
    name: 'ask',
    description: 'Ask a model. If it is down, refuses or gives a bad answer, Retry corrects the prompt or uses the next model. '
      + 'The last resort is a paid backup: the reply is then an x402 price, and nothing is charged until you ask again with a payment.',
    inputSchema: {
      type: 'object',
      required: ['prompt'],
      properties: {
        prompt: { type: 'string' },
        json: { type: 'boolean', description: 'true to accept only a valid JSON answer' },
        payment: { type: 'string', description: 'only after an x402 price for this same prompt: the signed x402 payment, in base64 as for a PAYMENT-SIGNATURE header. Clients that speak x402 send it in _meta["x402/payment"] instead' },
      },
    },
  }] : []),
];

const text = (value, isError = false) => ({ content: [{ type: 'text', text: value }], ...(isError && { isError }) });

/** The signed x402 payment sent with a call, if any. */
function paymentIn(args, meta) {
  if (meta?.['x402/payment']) return meta['x402/payment'];
  if (!args.payment) return undefined;
  try { return JSON.parse(Buffer.from(args.payment, 'base64').toString()); } catch { throw new Error('payment must be a signed x402 payment in base64'); }
}

/** An x402 price, laid out as x402 defines for MCP: the offer as data, and the same offer as the first text. */
const priceOf = (offer) => ({
  isError: true,
  structuredContent: offer,
  content: [
    { type: 'text', text: JSON.stringify(offer) },
    { type: 'text', text: 'Payment required: a backup model can answer this. Pay with any x402 wallet or client, then ask again with the same prompt and the payment. Nothing has been charged.' },
  ],
});

function showReceipts({ limit = 10, all = false } = {}) {
  const kept = gateway.receipts;
  const count = (outcome) => kept.filter((r) => r.outcome === outcome).length;
  const shown = kept.filter((r) => all || r.outcome !== 'first_try').slice(-limit).reverse();
  return [`${kept.length} calls: ${count('first_try')} worked first time, ${count('rescued')} rescued, ${count('failed')} failed`, ...shown.map(formatReceipt)].join('\n\n');
}

const server = new Server({ name: 'retry', version: '0.1.0' }, {
  capabilities: { tools: {} },
  instructions: 'Retry runs these tools with failover. When a call fails here, every safe route has already been tried: read the reason instead of repeating the call.',
});
server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [...await gateway.listTools(), ...OWN_TOOLS] }));
async function runTool(name, args, meta, onSettled) {
  try {
    if (name === 'receipts') return text(showReceipts(args));
    if (name === 'ask' && gateway.config.models.length) return text(await gateway.ask(args, paymentIn(args, meta), onSettled));
    if (Object.hasOwn(gateway.config.tools, name)) return await gateway.callTool(name, args);
    return text(`unknown tool: ${name}`, true);
  } catch (e) {
    if (!(e instanceof RecoveryError)) return text(String(e.message ?? e), true);
    const receipt = { type: 'text', text: formatReceipt(e.receipt) };
    if (e.offer) return priceOf(e.offer);
    // The tool's own error comes first and whole: the agent may need it to fix its call.
    const reply = e.cause?.cause;
    return { isError: true, content: [...(e.paid ? [{ type: 'text', text: e.paid }] : []), ...(reply?.isError ? reply.content ?? [] : []), receipt] };
  }
}
server.setRequestHandler(CallToolRequestSchema, async ({ params: { name, arguments: args = {}, _meta: meta } }) => {
  let settled;
  const result = await runTool(name, args, meta, (receipt) => { settled = receipt; });
  if (!settled) return result;
  // Where x402 clients look for the receipt, and as text for everyone else.
  const proof = { type: 'text', text: `Payment receipt: ${settled.transaction} on ${settled.network}` };
  return { ...result, content: [...result.content, proof], _meta: { ...result._meta, 'x402/payment-response': settled } };
});

server.onclose = async () => { await gateway.close(); process.exit(0); };
process.stdin.on('end', () => server.close());
await server.connect(new StdioServerTransport());
