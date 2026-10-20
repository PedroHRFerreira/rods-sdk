import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { AgentExecutionError, extractOutput, runAgent } from '../src/services/agent-runner.js';

test('Codex counts terminal turn usage once and preserves partial and zero counters', () => {
  const lines = [
    { type: 'item.completed', usage: { input_tokens: 9000, output_tokens: 9000 } },
    { type: 'turn.completed', usage: { input_tokens: 10, cached_input_tokens: 8, output_tokens: 3, details: { input_tokens: 999 } } },
    { type: 'turn.completed', usage: { input_tokens: 5, output_tokens: 0 } }
  ].map((value) => JSON.stringify(value)).join('\n');
  assert.deepEqual(extractOutput('codex', lines).usage, { input: 15, output: 3 });
  assert.deepEqual(extractOutput('codex', JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 0 } })).usage, { input: 0, output: null });
  assert.deepEqual(extractOutput('codex', JSON.stringify({ input_tokens: 123 })).usage, { input: null, output: null });
  assert.deepEqual(extractOutput('codex', JSON.stringify({ type: 'turn.completed', usage: { input_tokens: -1, output_tokens: 0.5 } })).usage, { input: null, output: null });
});

test('Claude selects canonical totals without adding per-model duplicates and includes cached input', () => {
  const output = JSON.stringify({ result: 'done', usage: { input_tokens: 5, cache_read_input_tokens: 10, cache_creation_input_tokens: 2, output_tokens: 3 }, modelUsage: { test: { inputTokens: 999, outputTokens: 999 } } });
  assert.deepEqual(extractOutput('claude', output).usage, { input: 17, output: 3 });
  assert.deepEqual(extractOutput('claude', JSON.stringify({ result: 'done', usage: { output_tokens: 0 } })).usage, { input: null, output: 0 });
  assert.deepEqual(extractOutput('claude', JSON.stringify({ result: 'done', modelUsage: { a: { inputTokens: 2, outputTokens: 3 }, b: { inputTokens: 4, outputTokens: 5 } } })).usage, { input: 6, output: 8 });
  const review = { approved: true, summary: 'ok', findings: [] };
  const structured = extractOutput('claude', JSON.stringify({ result: '', structured_output: review, usage: { input_tokens: 7, output_tokens: 4 } }, null, 2));
  assert.deepEqual(JSON.parse(structured.output), review); assert.equal(structured.usage.input, 7);
});

test('timeout terminates the agent process group and retains completed usage', { timeout: 15000 }, async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'rods-usage-timeout-'));
  const binary = path.join(root, 'agent'); const pidFile = path.join(root, 'pid');
  const quotedPid = `'${pidFile.replaceAll("'", "'\\''")}'`;
  await fs.writeFile(binary, `#!/bin/sh\ntrap '' TERM\nprintf '%s' "$$" > ${quotedPid}\nprintf '%s\\n' '{"type":"turn.completed","usage":{"input_tokens":8,"output_tokens":2}}'\nwhile :; do sleep 1; done\n`, { mode: 0o755 });
  const config = { binary, models: { simple: 'test', medium: 'test', high: 'test' }, args: [], timeoutMs: 3000 };
  await assert.rejects(() => runAgent({ agent: 'codex', config, tier: 'simple', cwd: root, prompt: 'work' }), (error: unknown) => error instanceof AgentExecutionError && error.message.includes('timed out') && error.result.inputTokens === 8);
  const pid = Number(await fs.readFile(pidFile, 'utf8'));
  assert.throws(() => process.kill(pid, 0), /ESRCH/);
});

test('Gemini does not invent a zero for a missing output counter', () => {
  assert.deepEqual(extractOutput('gemini', JSON.stringify({ response: 'done', stats: { models: { model: { tokens: { prompt: 7 } } } } })).usage, { input: 7, output: null });
});

test('failed CLIs and malformed reviews retain known telemetry', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'rods-usage-failure-'));
  const binary = path.join(root, 'agent');
  const script = `#!/bin/sh\nprintf '%s\\n' '{"type":"item.completed","item":{"type":"agent_message","text":"not-json"}}' '{"type":"turn.completed","usage":{"input_tokens":12,"output_tokens":4}}'\n`;
  await fs.writeFile(binary, script + 'exit 7\n', { mode: 0o755 });
  const config = { binary, models: { simple: 'test', medium: 'test', high: 'test' }, args: [], timeoutMs: 10000 };
  await assert.rejects(() => runAgent({ agent: 'codex', config, tier: 'simple', cwd: root, prompt: 'work' }), (error: unknown) => error instanceof AgentExecutionError && error.result.exitCode === 7 && error.result.inputTokens === 12 && error.result.outputTokens === 4);
  await fs.writeFile(binary, script);
  await assert.rejects(() => runAgent({ agent: 'codex', config, tier: 'simple', cwd: root, prompt: 'review', review: true }), (error: unknown) => error instanceof AgentExecutionError && error.message.includes('Invalid structured review') && error.result.inputTokens === 12);
});

test('output limit preserves completed usage and terminates the CLI', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'rods-usage-output-limit-'));
  const binary = path.join(root, 'agent');
  await fs.writeFile(binary, `#!/usr/bin/env node\nconsole.log(JSON.stringify({type:'turn.completed',usage:{input_tokens:19,output_tokens:5}}));process.stdout.write('x'.repeat(2_100_000));setInterval(()=>{},1000);\n`, { mode: 0o755 });
  const config = { binary, models: { simple: 'test', medium: 'test', high: 'test' }, args: [], timeoutMs: 10000 };
  await assert.rejects(() => runAgent({ agent: 'codex', config, tier: 'simple', cwd: root, prompt: 'work' }), (error: unknown) => error instanceof AgentExecutionError && error.message.includes('output exceeded') && error.result.inputTokens === 19 && error.result.outputTokens === 5);
});
