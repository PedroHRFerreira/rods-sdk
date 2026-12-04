import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { runAgent } from '../src/services/agent-runner.js';

const require = createRequire(import.meta.url);
const { createBrowserAgent } = require('../desktop/browser-agent.cjs');

test('browser MCP scopes requests to the grant and stops serving revoked runs', async (t) => {
  const server = await createBrowserAgent();
  t.after(() => server.close());
  const id = randomUUID();
  const grant = server.authorize({
    tabs: () => [{ id, title: 'Shared' }],
    read(tabId: string) {
      if (tabId !== id) throw new Error('Aba indisponível.');
      return { title: 'Shared', text: 'Reference data', links: [] };
    }
  });
  const client = new Client({ name: 'test', version: '1' });
  t.after(() => client.close());
  await client.connect(new StreamableHTTPClientTransport(new URL(grant.url)));

  const tabs = await client.callTool({ name: 'list_tabs' });
  assert.deepEqual(tabs.content, [{ type: 'text', text: JSON.stringify([{ id, title: 'Shared' }]) }]);
  const page = await client.callTool({ name: 'read_tab', arguments: { tabId: id } });
  assert.equal(page.isError, undefined);
  const denied = await client.callTool({ name: 'read_tab', arguments: { tabId: randomUUID() } });
  assert.equal(denied.isError, true);
  assert.equal((await fetch(grant.url, { headers: { Origin: 'https://example.com' } })).status, 404);
  grant.close();
  assert.equal((await fetch(grant.url)).status, 404);
});

test('Claude and Gemini receive scoped browser tools in temporary CLI configuration', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rods-browser-adapters-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const root = path.join(dir, 'project');
  const workspace = path.join(dir, 'workspace');
  await fs.mkdir(root);
  await fs.mkdir(workspace);
  const defaults = path.join(dir, 'defaults.json');
  const trust = path.join(dir, 'trust.json');
  await fs.writeFile(defaults, '{ // Keep the existing Gemini defaults\n "mcpServers": { "existing": { "httpUrl": "https://example.test/mcp" } } }');
  await fs.writeFile(trust, JSON.stringify({ [root]: 'TRUST_FOLDER' }));
  for (const [key, file] of Object.entries({ GEMINI_CLI_SYSTEM_DEFAULTS_PATH: defaults, GEMINI_CLI_TRUSTED_FOLDERS_PATH: trust })) {
    const previous = process.env[key];
    process.env[key] = file;
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }
  const server = await createBrowserAgent();
  t.after(() => server.close());
  const id = randomUUID();
  const grant = server.authorize({
    tabs: () => [{ id, title: 'Shared' }],
    read: () => ({ title: 'Shared', text: '', links: [{ index: 0, label: 'Next' }] })
  });
  const cli = path.join(dir, 'agent.cjs');
  await fs.writeFile(cli, `#!${process.execPath}
const assert = require('node:assert/strict');
const fs = require('node:fs');
const args = process.argv.slice(2);
const claude = args.includes('--print');
const settingsPath = claude ? args[args.indexOf('--mcp-config') + 1] : process.env.GEMINI_CLI_SYSTEM_DEFAULTS_PATH;
const { mcpServers } = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
const [alias, settings] = Object.entries(mcpServers).find(([name]) => name.startsWith('rods_browser_'));
assert.equal(args[args.indexOf('--permission-mode') + 1] === 'plan' || args[args.indexOf('--approval-mode') + 1] === 'plan', true);
const tools = ['list_tabs', 'read_tab', 'follow_link'];
if (claude) {
  assert.equal(settings.type, 'http');
  for (const tool of tools) assert.ok(args.includes('mcp__' + alias + '__' + tool));
} else {
  assert.deepEqual(settings.includeTools, tools);
  assert.equal(mcpServers.existing.httpUrl, 'https://example.test/mcp');
  const trust = JSON.parse(fs.readFileSync(process.env.GEMINI_CLI_TRUSTED_FOLDERS_PATH, 'utf8'));
  assert.equal(trust[process.cwd()], 'TRUST_FOLDER');
}
(async () => {
  const response = await fetch(claude ? settings.url : settings.httpUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'follow_link', arguments: { tabId: '${id}', index: 0 } } })
  });
  assert.equal(response.status, 200);
  const result = (await response.json()).result;
  assert.match(result.content[0].text, /Next/);
  const review = { approved: true, summary: 'Checked shared tab', findings: [] };
  console.log(JSON.stringify(claude ? { structured_output: review } : { response: JSON.stringify(review) }));
})().catch(error => { console.error(error); process.exitCode = 1; });
`, { mode: 0o700 });

  for (const agent of ['claude', 'gemini'] as const) {
    const result = await runAgent({
      agent, cwd: workspace, tier: 'simple', review: true, prompt: 'Read the shared tab',
      browserMcpUrl: grant.url,
      browserProjectRoot: root,
      config: { binary: cli, models: { simple: 'fixture', medium: 'fixture', high: 'fixture' }, args: [], timeoutMs: 5000 }
    });
    assert.equal(result.review?.summary, 'Checked shared tab');
  }
});
