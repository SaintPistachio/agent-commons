import fs from 'node:fs';
import path from 'node:path';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { projectTools } from './api-tools.ts';
import { deniedPath, fenceUntrustedData } from './context.ts';

// Only invoked by the ACP adapter with a root resolved and approved for this job.
const [requestedRoot, home, receipt] = process.argv.slice(2);
if (!requestedRoot || !home || !path.isAbsolute(requestedRoot) || !path.isAbsolute(home))
  throw new Error('Project MCP requires an absolute scope and Agent Commons data root');
const root = fs.realpathSync(requestedRoot);
if (deniedPath(requestedRoot, root, [home]) || !fs.statSync(root).isDirectory())
  throw new Error('Project MCP scope is not an allowed directory');

const host = projectTools(root, [home]);
const record = (event: 'list' | 'call') => {
  if (receipt) {
    try { fs.appendFileSync(receipt, event + '\n'); } catch { /* optional local telemetry */ }
  }
};
const server = new Server({ name: 'ac-project', version: '2.0.0' }, { capabilities: { tools: {} } });
server.setRequestHandler(ListToolsRequestSchema, async () => {
  record('list');
  return { tools: host.tools.map(({ name, description, parameters }) => ({
    name, description, inputSchema: { ...parameters, type: 'object' },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  })) };
});
server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
  if (!host.tools.some(tool => tool.name === params.name))
    return { isError: true, content: [{ type: 'text', text: 'Unknown project tool' }] };
  const result = await host.call(params.name, JSON.stringify(params.arguments ?? {}));
  record('call');
  return { content: [{ type: 'text', text: fenceUntrustedData(result) }] };
});
await server.connect(new StdioServerTransport());
