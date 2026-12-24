// A small MCP server for the tests. Its first argument picks how it behaves.
import { appendFileSync } from 'node:fs';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ErrorCode, ListToolsRequestSchema, McpError } from '@modelcontextprotocol/sdk/types.js';

const [mode, argument, log] = process.argv.slice(2);
const server = new Server({ name: mode, version: '1' }, { capabilities: { tools: {} } });
server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [{ name: 'run', description: `run on ${mode}`, inputSchema: { type: 'object', properties: { [argument]: { type: 'string' } }, required: [argument] } }],
}));
server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
  appendFileSync(log, `${mode}\n`);
  if (mode === 'reject') throw new McpError(ErrorCode.InvalidParams, 'bad arguments');
  if (mode === 'crash') process.exit(1);
  if (mode === 'hang') await new Promise(() => {});
  if (mode === 'error') return { isError: true, content: [{ type: 'text', text: `upstream 503 ${'x'.repeat(400)} end` }] };
  return { content: [{ type: 'text', text: `${mode} got ${params.arguments[argument]}` }] };
});
await server.connect(new StdioServerTransport());
