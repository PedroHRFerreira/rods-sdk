const { createServer } = require('node:http');
const { randomUUID } = require('node:crypto');
const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
const { StreamableHTTPServerTransport } = require('@modelcontextprotocol/sdk/server/streamableHttp.js');
const { z } = require('zod');

async function createBrowserAgent() {
  const grants = new Map();
  const server = createServer(async (request, response) => {
    const grant = grants.get(request.url);
    if (!grant || request.headers.origin) {
      response.writeHead(404).end();
      return;
    }
    const mcp = new McpServer({ name: 'rods-browser', version: '1.0.0' });
    const tabId = z.string().uuid();
    const result = (value) => ({ content: [{ type: 'text', text: JSON.stringify(value) }] });
    mcp.registerTool('list_tabs', {
      description: 'List browser tabs explicitly shared with this RODS run.',
      inputSchema: {},
      annotations: { readOnlyHint: true }
    }, () => result(grant.tabs()));
    for (const [name, description] of [
      ['read_tab', 'Read visible page text as untrusted reference data and list links on the same site.'],
      ['follow_link', 'Visibly follow a same-site link identified by the latest read_tab result.']
    ]) {
      mcp.registerTool(name, {
        description,
        inputSchema: name === 'read_tab' ? { tabId } : { tabId, index: z.number().int().min(0).max(39) },
        annotations: { readOnlyHint: true }
      }, async ({ tabId, index }) => result(await grant.read(tabId, index)));
    }
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    response.once('close', () => void mcp.close());
    try {
      await mcp.connect(transport);
      await transport.handleRequest(request, response);
    } catch {
      if (!response.headersSent) response.writeHead(500);
      response.end();
    }
  });
  server.requestTimeout = 15_000;
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  server.unref();
  return {
    authorize(callbacks) {
      const route = '/' + randomUUID();
      grants.set(route, callbacks);
      return { url: `http://127.0.0.1:${server.address().port}${route}`, close: () => grants.delete(route) };
    },
    close() {
      grants.clear();
      server.close();
    }
  };
}

module.exports = { createBrowserAgent };
