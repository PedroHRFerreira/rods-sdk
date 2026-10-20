import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { PONYTAIL_SKILLS } from '../dist/services/ponytail-content.js';

const root = fileURLToPath(new URL('../plugins/', import.meta.url));
const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'rods-plugin-validation-'));
const child = spawn('codex', ['app-server', '--disable', 'hooks', '--disable', 'remote_plugin'], {
  cwd: root, env: { ...process.env, CODEX_HOME: temp }, detached: process.platform !== 'win32', stdio: ['pipe', 'pipe', 'pipe']
});
const childClosed = new Promise(resolve => child.once('close', resolve));
function terminate(processHandle) {
  try { if (process.platform !== 'win32' && processHandle.pid) process.kill(-processHandle.pid, 'SIGTERM'); else processHandle.kill(); }
  catch (error) { if (error.code !== 'ESRCH') throw error; }
}
let id = 0, buffer = '', stderr = '';
const pending = new Map();
child.stderr.on('data', (data) => { stderr += data; });
child.stdout.on('data', (data) => {
  buffer += data;
  let newline;
  while ((newline = buffer.indexOf('\n')) !== -1) {
    const line = buffer.slice(0, newline); buffer = buffer.slice(newline + 1);
    let value; try { value = JSON.parse(line); } catch { continue; }
    const request = pending.get(value.id);
    if (request) { pending.delete(value.id); value.error ? request.reject(new Error(JSON.stringify(value.error))) : request.resolve(value.result); }
  }
});
function request(method, params) {
  return new Promise((resolve, reject) => {
    const requestId = ++id; pending.set(requestId, { resolve, reject });
    child.stdin.write(JSON.stringify({ id: requestId, method, params }) + '\n');
  });
}

async function validateClaude() {
  const configDir = path.join(temp, 'claude'); await fs.mkdir(configDir);
  const cli = spawn('claude', ['--bare', '--print', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--plugin-dir', path.join(root, 'rods-sdk'), '--setting-sources', ''], {
    cwd: temp, env: { ...process.env, CLAUDE_CONFIG_DIR: configDir }, detached: process.platform !== 'win32', stdio: ['pipe', 'pipe', 'pipe']
  });
  const closed = new Promise((resolve) => cli.once('close', resolve));
  let buffer = '', errors = '', timeout;
  try {
    const commands = await new Promise((resolve, reject) => {
      timeout = setTimeout(() => reject(new Error(`Claude discovery timed out: ${errors.slice(-1000)}`)), 20_000);
      cli.on('error', reject); cli.stderr.on('data', (data) => { errors += data; });
      cli.stdout.on('data', (data) => {
        buffer += data;
        let newline;
        while ((newline = buffer.indexOf('\n')) !== -1) {
          const line = buffer.slice(0, newline); buffer = buffer.slice(newline + 1);
          let value; try { value = JSON.parse(line); } catch { continue; }
          if (value.type === 'control_response' && value.response?.request_id === 'rods-plugin-validation') {
            if (value.response.subtype !== 'success') reject(new Error(JSON.stringify(value.response)));
            else resolve(value.response.response.commands);
          }
        }
      });
      // Initialize discovery only: never send a user message or a model request.
      cli.stdin.write(JSON.stringify({ type: 'control_request', request_id: 'rods-plugin-validation', request: { subtype: 'initialize' } }) + '\n');
    });
    const expected = PONYTAIL_SKILLS.map((skill) => `rods-sdk:${skill.name}`);
    if (!expected.every((name) => commands.some((command) => command.name === name))) throw new Error('Claude did not resolve every namespaced Rods skill');
    console.log(JSON.stringify({ host: 'claude', commands: expected, modelCalls: 0, isolated: true }, null, 2));
  } finally { clearTimeout(timeout); terminate(cli); await closed; }
}
const timer = setTimeout(() => { for (const promise of pending.values()) promise.reject(new Error(`Codex plugin validation timed out: ${stderr.slice(-1500)}`)); child.kill(); }, 30_000);
try {
  await request('initialize', { clientInfo: { name: 'rods-plugin-validation', version: '1.0.0' }, capabilities: { experimentalApi: true } });
  child.stdin.write(JSON.stringify({ method: 'initialized' }) + '\n');
  const marketplacePath = path.join(root, '.agents/plugins/marketplace.json');
  const detail = await request('plugin/read', { marketplacePath, pluginName: 'rods-sdk' });
  if (detail.plugin.skills.length < PONYTAIL_SKILLS.length) throw new Error(`Missing discovered Ponytail skills: ${JSON.stringify(detail.plugin.skills)}`);
  // Install only inside the disposable Codex home, never the user's plugin cache.
  await request('plugin/install', { marketplacePath, pluginName: 'rods-sdk' });
  const loaded = await request('skills/list', { cwds: [root], forceReload: true });
  const skills = loaded.data.flatMap((entry) => entry.skills).filter((skill) => skill.pluginId?.startsWith('rods-sdk@'));
  for (const expected of PONYTAIL_SKILLS) {
    if (!skills.some((skill) => skill.enabled && (skill.name === expected.name || skill.name === `rods-sdk:${expected.name}`))) throw new Error(`Missing installed skill ${expected.name}: ${JSON.stringify(skills)}`);
  }
  console.log(JSON.stringify({ host: 'codex', pluginId: detail.plugin.summary.id, skills: skills.map((skill) => ({ name: skill.name, pluginId: skill.pluginId, enabled: skill.enabled })), modelCalls: 0, isolated: true }, null, 2));
  await validateClaude();
} finally {
  clearTimeout(timer); terminate(child);
  await childClosed;
  await fs.rm(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
