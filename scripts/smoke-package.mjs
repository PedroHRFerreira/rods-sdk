import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';

const prefix = process.argv[2];
if (!prefix) throw new Error('Usage: node scripts/smoke-package.mjs <temporary npm installation prefix>');
const installed = path.resolve(prefix, 'node_modules/@pedrohrferreira/rods-sdk');
const cli = path.join(installed, 'dist/cli.js');
const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'rods-package-smoke-'));
const root = path.join(temp, 'project'); const codexHome = path.join(temp, 'codex');
await fs.mkdir(root); await fs.mkdir(codexHome);
const env = { ...process.env, CODEX_HOME: codexHome, CONTEXT_ENGINE_HOME: path.join(temp, 'context') };
const rods = (args) => execFileSync(process.execPath, [cli, ...args], { cwd: root, env, encoding: 'utf8', stdio: ['ignore','pipe','pipe'] });
const git = (args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore','pipe','pipe'] });
try {
  rods(['init', root]);
  const agentsPath = path.join(root, 'AGENTS.md'); const original = await fs.readFile(agentsPath, 'utf8');
  const configPath = path.join(root, '.ai/config.json');
  let config = JSON.parse(await fs.readFile(configPath, 'utf8'));
  assert.equal(config.adapters.ponytail.enabled, false); assert.equal(config.adapters.ponytail.interactiveMode, 'off');
  const fake = path.join(root, 'fake-agent');
  await fs.writeFile(fake, `#!/usr/bin/env node
const fs=require('node:fs'); const args=process.argv.slice(2); const review=args.includes('--output-schema'); const prompt=fs.readFileSync(0,'utf8');
if(fs.readFileSync('AGENTS.md','utf8').includes('# Ponytail, lazy senior dev mode')) throw new Error('Permanent instructions leaked into flow');
if(review) { console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:JSON.stringify({approved:true,summary:'ok',findings:[]})}})); }
else { const active=prompt.includes('# Ponytail, lazy senior dev mode'); if(active&&prompt.split('# Ponytail, lazy senior dev mode').length!==2) throw new Error('Duplicate injection'); fs.writeFileSync('smoke.txt',active?'enabled':'disabled'); if(active) fs.writeFileSync('debt.ts','// shortcut: 10 entries, upgrade beyond 10\\n'); console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'done'}})); }
console.log(JSON.stringify({type:'turn.completed',usage:{input_tokens:10,output_tokens:2}}));
`, { mode: 0o755 });
  config.escalation.mode = 'execute';
  config.targets.codex.execution = { binary: fake, models: { simple: 'fake', medium: 'fake', high: 'fake' }, args: [], timeoutMs: 10000 };
  await fs.writeFile(configPath, JSON.stringify(config));
  git(['init','-b','main']); git(['config','user.email','smoke@localhost']); git(['config','user.name','Package smoke']); git(['add','.']); git(['commit','-m','Smoke fixture']);
  const control = JSON.parse(rods(['flow','run','Update smoke fixture','--json'])); assert.equal(control.status, 'approved');
  assert.equal(await fs.readFile(path.join(root,'smoke.txt'),'utf8'),'disabled');
  rods(['adapter','enable','ponytail','--interactive']); rods(['adapter','sync','--target','codex']);
  assert.ok((await fs.readFile(agentsPath,'utf8')).includes('# Ponytail, lazy senior dev mode'));
  rods(['ponytail','lite']); assert.ok((await fs.readFile(agentsPath,'utf8')).includes('# Ponytail lite'));
  rods(['ponytail','full']); git(['add','.']); git(['commit','-m','Enable Ponytail smoke']);
  const treatment = JSON.parse(rods(['flow','run','Update smoke fixture with shortcut','--json'])); assert.equal(treatment.status,'approved');
  assert.equal(await fs.readFile(path.join(root,'smoke.txt'),'utf8'),'enabled');
  const report = JSON.parse(rods(['flow','report','--json'])); assert.equal(report.totals.completeSteps,2); assert.equal(report.totals.knownInputTokens,20);
  const shortcuts = JSON.parse(rods(['flow','findings','--source','shortcut','--json'])); assert.equal(shortcuts.shortcuts.length,1);
  const prune = JSON.parse(rods(['flow','findings','prune','--dry-run','--json'])); assert.equal(prune.deleted,0);
  const clean = JSON.parse(rods(['flow','clean','--dry-run','--json'])); assert.equal(clean.dryRun,true);
  rods(['ponytail','off']); assert.equal(await fs.readFile(agentsPath,'utf8'),original);
  for (const file of ['plugin.json','.claude-plugin/plugin.json','.codex-plugin/plugin.json','LICENSE','skills/ponytail/SKILL.md','skills/ponytail-review/SKILL.md','skills/ponytail-debt/SKILL.md']) await fs.access(path.join(installed,'plugins/rods-sdk',file));
  await fs.access(path.join(installed,'plugins/.agents/plugins/marketplace.json'));
  await fs.access(path.join(installed,'plugins/.claude-plugin/marketplace.json'));
  const requireInstalled = createRequire(path.join(installed, 'package.json'));
  const { Client } = requireInstalled('@modelcontextprotocol/sdk/client/index.js');
  const { StdioClientTransport } = requireInstalled('@modelcontextprotocol/sdk/client/stdio.js');
  const client = new Client({ name: 'rods-package-smoke', version: '1.0.0' });
  try {
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [path.join(installed, 'dist/mcp/server.js')], cwd: root, env, stderr: 'pipe' }));
    const tools = await client.listTools();
    for (const name of ['ingest', 'search', 'read']) assert.ok(tools.tools.some(tool => tool.name === name));
    const source = path.join(root, 'mcp-smoke.txt'); await fs.writeFile(source, 'rodsSmokeNeedle024\n');
    const indexed = await client.callTool({ name: 'ingest', arguments: { path: source, projectRoot: root, scope: 'package-smoke' } });
    assert.notEqual(indexed.isError, true);
    const found = await client.callTool({ name: 'search', arguments: { query: 'rodsSmokeNeedle024', scope: 'package-smoke' } });
    const chunk = JSON.parse(found.content.find(item => item.type === 'text').text).results[0]; assert.ok(chunk?.id);
    const read = await client.callTool({ name: 'read', arguments: { chunkId: chunk.id } });
    assert.match(read.content.find(item => item.type === 'text').text, /rodsSmokeNeedle024/);
  } finally { await client.close(); }
  console.log(JSON.stringify({ installed, smoke: 'passed', realModelCalls: 0, adapters: ['disabled','enabled','interactive lite/full/off'], commands: ['flow run','flow report','flow findings','flow findings prune','flow clean'], pluginFiles: 'present', mcp: 'stdio ingest/search/read passed' }, null, 2));
} catch (error) { console.error(`Smoke fixture preserved: ${temp}`); throw error; }
