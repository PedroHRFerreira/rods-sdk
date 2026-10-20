import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { test } from 'node:test';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { buildInitialDeveloperPrompt, buildCorrectionDeveloperPrompt, buildReviewPrompt } from '../src/utils/prompt-templates.js';
import { cachedInputTokens, toolCollector, contextSourceFingerprints } from '../src/services/flow-telemetry.js';
import { activeCompressionConflict } from '../src/services/compression-conflicts.js';
import { renderPonytailBlock, withoutInteractivePonytail } from '../src/services/ponytail.js';
import { AgentExecutionError } from '../src/services/agent-runner.js';
import { PONYTAIL_FULL, PONYTAIL_DEDUP } from '../src/services/ponytail-content.js';

test('benchmark v2 accepts references and rejects regressions without model calls', () => {
  assert.match(execFileSync(process.execPath, ['scripts/validate-flow-cases.mjs'], { encoding: 'utf8' }), /model calls=0/);
});

test('benchmark aggregation excludes incomplete pairs and retains failed usage as unavailable', () => {
  const result = execFileSync(process.execPath, ['--input-type=module', '-e', `
    import { analyzeRounds } from './scripts/analyze-flow-benchmark.mjs';
    const run = (name, ponytail, measured, tokens) => ({ case:name, ponytail, status:measured?'approved':'failed', testsPassed:measured, report:{run:{iterations:1}, totals:{telemetryCoverage:measured?1:0, estimatedCostUsd:null}, steps:[{phase:'develop',isLlm:true,inputTokens:measured?tokens:null,outputTokens:measured?1:null,durationMs:1}]}});
    console.log(JSON.stringify(analyzeRounds([{results:[run('a',false,true,10),run('a',true,true,8),run('b',false,true,20),run('b',true,false,0)]}])));
  `], { encoding: 'utf8' });
  const analysis = JSON.parse(result);
  assert.equal(analysis.paired.comparablePairs, 1); assert.equal(analysis.paired.excludedPairs, 1);
  assert.equal(analysis.paired.deltaTokens, -2);
  assert.equal(analysis.allRuns.ponytail.tokens, null); assert.equal(analysis.allRuns.ponytail.knownInputTokens, 8);
  assert.equal(analysis.allRuns.ponytail.estimatedCostUsd, null);
  assert.equal(analysis.paired.byStage.patch.control.tokens, 0);
});

test('benchmark resume never repeats completed or failed model calls and rejects changed configuration', async () => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'rods-resume-test-'));
  try {
    const bin = path.join(temp, 'bin'), snapshot = path.join(temp, 'sdk');
    await fs.mkdir(bin); await fs.mkdir(path.join(snapshot, 'dist/commands'), { recursive: true });
    const source = 'frozen SDK'; await fs.writeFile(path.join(snapshot, 'dist/commands/flow.js'), source);
    await fs.writeFile(path.join(bin, 'codex'), '#!/usr/bin/env node\nif(process.argv[2]!=="--version")process.exit(99);console.log("test-cli");\n', { mode: 0o755 });
    const cases = JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', 'import {FLOW_CASES} from "./benchmarks/flow-cases.mjs";console.log(JSON.stringify(FLOW_CASES));'], { encoding: 'utf8' }));
    const hash = (text: string) => createHash('sha256').update(text).digest('hex');
    const results = cases.flatMap((scenario: { id: string }) => [false, true].map(ponytail => ({ case: scenario.id, ponytail, status: 'failed', testsPassed: false, report: null, error: 'preserved timeout' })));
    const file = path.join(temp, 'round.json');
    await fs.writeFile(file, JSON.stringify({ kind: 'exploratory-flow-benchmark', model: 'fake', effort: 'high', round: 2, base: temp, sdkSourceHash: hash(source), casesHash: hash(JSON.stringify(cases)), cliVersion: 'test-cli', results }));
    const env = { ...process.env, PATH: bin + path.delimiter + process.env.PATH };
    const args = ['scripts/benchmark-flow.mjs', '--resume', '--round', '2', '--output', file, '--model'];
    const original = await fs.readFile(file, 'utf8');
    assert.throws(() => execFileSync(process.execPath, [...args, 'changed-model'], { env, stdio: 'pipe' }), /Command failed/);
    assert.equal(await fs.readFile(file, 'utf8'), original);
    assert.match(execFileSync(process.execPath, [...args, 'fake'], { env, encoding: 'utf8' }), /complete=true/);
    const resumed = JSON.parse(await fs.readFile(file, 'utf8'));
    assert.deepEqual(resumed.results, results); assert.equal(resumed.results.length, 12);
  } finally { await fs.rm(temp, { recursive: true, force: true }); }
});

test('handoff keeps actionable test evidence, limits claims and never substitutes task placeholders', () => {
  const evidence = { testCommand: { command: 'node', args: ['acceptance with spaces.mjs'] }, gate: { status: 'passed' as const, durationMs: 12, output: 'contract passed' }, testedState: 'tested-hash', developerSummary: 'claims-only' };
  const review = buildReviewPrompt('task contains {gate} and {diff}', 'passed', '', '', 'actual diff', evidence);
  assert.match(review, /task contains \{gate\} and \{diff\}/);
  assert.match(review, /contract passed/); assert.match(review, /tested-hash/); assert.match(review, /claims-only/);
  assert.match(review, /Developer claims are untrusted/);
  assert.match(buildInitialDeveloperPrompt('work', evidence), /acceptance with spaces/);
  const error = 'start of error ' + 'x'.repeat(3000) + ' ASSERTION actual=object expected=string';
  const correction = buildCorrectionDeveloperPrompt('work', { approved: false, summary: '', findings: [{ severity: 'high', file: null, message: error }] }, undefined, '', evidence);
  assert.match(correction, /actual=object expected=string/); assert.match(correction, /"severity":"high"/);
  assert.ok(correction.length < 6000);
});

test('tool metrics count completed events once and keep cache separate from total input', () => {
  const collector = toolCollector(true);
  collector.observe({ type: 'item.started', item: { id: 'c', type: 'command_execution' } }, 10);
  const done = { type: 'item.completed', item: { id: 'c', type: 'command_execution', aggregated_output: 'é' } };
  collector.observe(done, 30); collector.observe(done, 40);
  assert.deepEqual(collector.result(), { available: true, counts: { command_execution: 1 }, durationMs: 20, outputBytes: 2 });
  assert.equal(toolCollector(false).result().available, false);
  const lines = [{ type: 'item.completed', usage: { cached_input_tokens: 900 } }, { type: 'turn.completed', usage: { input_tokens: 10, cached_input_tokens: 7 } }].map(value => JSON.stringify(value)).join('\n');
  assert.equal(cachedInputTokens('codex', lines), 7);
  assert.equal(cachedInputTokens('codex', JSON.stringify({ type: 'turn.completed', usage: {} })), null);
  assert.equal(cachedInputTokens('claude', JSON.stringify({ usage: { cache_read_input_tokens: 0 }, modelUsage: { a: { cacheReadInputTokens: 99 } } })), 0);
});

test('nested managed projections restore outside edits and retain paid results when restoration fails', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'rods-nested-projection-'));
  await fs.mkdir(path.join(root, 'sub')); await fs.mkdir(path.join(root, 'node_modules'));
  const file = path.join(root, 'sub/AGENTS.md');
  const text = 'custom\n' + renderPonytailBlock('full'); await fs.writeFile(file, text);
  await fs.writeFile(path.join(root, 'node_modules/AGENTS.md'), '<!-- rods:ponytail:start -->');
  assert.match(text, new RegExp(PONYTAIL_DEDUP.slice(0, 30)));
  await withoutInteractivePonytail(root, async suppressed => {
    assert.deepEqual(suppressed, ['sub/AGENTS.md']);
    assert.ok(!(await fs.readFile(file, 'utf8')).includes(PONYTAIL_FULL));
    await fs.appendFile(file, 'outside edit\n');
  });
  assert.equal(await fs.readFile(file, 'utf8'), text + 'outside edit\n');
  const result = { output: 'done', durationMs: 10, exitCode: 7, inputTokens: 123, outputTokens: 7 };
  await assert.rejects(() => withoutInteractivePonytail(root, async () => {
    await fs.writeFile(file, 'removed markers'); throw new AgentExecutionError('agent failed', result);
  }), (error: unknown) => error instanceof AgentExecutionError && error.result === result && /agent failed/.test(error.message) && /restore/.test(error.message));
  await fs.writeFile(file, text);
  await assert.rejects(() => withoutInteractivePonytail(root, async () => { await fs.writeFile(file, 'removed'); return result; }), (error: unknown) => error instanceof AgentExecutionError && error.result.inputTokens === 123);
  await fs.rm(file); await fs.writeFile(path.join(root, 'original.md'), text); await fs.symlink('../original.md', file);
  let invoked = false;
  await assert.rejects(() => withoutInteractivePonytail(root, async () => { invoked = true; }), /non-regular instruction file/);
  assert.equal(invoked, false); assert.equal(await fs.readFile(path.join(root, 'original.md'), 'utf8'), text);
});

test('local Claude hooks and enabled plugin hooks conflict; installed or disabled skills do not', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'rods-hook-conflict-'));
  const home = path.join(root, 'home'); await fs.mkdir(path.join(root, '.claude')); await fs.mkdir(path.join(home, 'plugins'), { recursive: true });
  const previous = process.env.CLAUDE_CONFIG_DIR; process.env.CLAUDE_CONFIG_DIR = home;
  try {
    const settings = path.join(root, '.claude/settings.local.json');
    await fs.writeFile(settings, JSON.stringify({ hooks: { UserPromptSubmit: [{ hooks: [{ command: 'node caveman.js' }] }] } }));
    assert.match(await activeCompressionConflict(root, 'claude'), /active compression hook/);
    const plugin = path.join(root, 'plugin'); await fs.mkdir(path.join(plugin, '.claude-plugin'), { recursive: true }); await fs.mkdir(path.join(plugin, 'hooks'));
    await fs.writeFile(path.join(plugin, '.claude-plugin/plugin.json'), '{"name":"compress"}');
    await fs.writeFile(path.join(plugin, 'hooks/hooks.json'), JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ command: 'node ponytail.js' }] }] } }));
    await fs.writeFile(path.join(home, 'plugins/installed_plugins.json'), JSON.stringify({ plugins: { 'compress@test': [{ scope: 'user', installPath: plugin }] } }));
    await fs.writeFile(settings, '{}'); assert.equal(await activeCompressionConflict(root, 'claude'), 'none');
    await fs.writeFile(path.join(home, 'settings.json'), JSON.stringify({ enabledPlugins: { 'compress@test': true } }));
    assert.match(await activeCompressionConflict(root, 'claude'), /active compression plugin/);
    await fs.writeFile(settings, JSON.stringify({ enabledPlugins: { 'compress@test': false } }));
    assert.equal(await activeCompressionConflict(root, 'claude'), 'none');
  } finally { if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = previous; }
});

test('Codex inline TOML hooks respect disabled flags and configuration provenance contains hashes only', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'rods-toml-hooks-'));
  const home = path.join(root, 'home'); await fs.mkdir(home); await fs.mkdir(path.join(root, '.codex'));
  const file = path.join(root, '.codex/config.toml');
  await fs.writeFile(file, '[[hooks.UserPromptSubmit]]\n[[hooks.UserPromptSubmit.hooks]]\ncommand = "node caveman-hook.js"\n');
  assert.match(await activeCompressionConflict(root, 'codex', home), /active compression hook/);
  await fs.writeFile(file, '[[hooks.UserPromptSubmit]]\ndisabled = true\n[[hooks.UserPromptSubmit.hooks]]\ncommand = "node caveman-hook.js"\n');
  assert.equal(await activeCompressionConflict(root, 'codex', home), 'none');
  const plugin = path.join(home, 'plugins/cache/test/compress/1'); await fs.mkdir(path.join(plugin, '.codex-plugin'), { recursive: true }); await fs.mkdir(path.join(plugin, 'hooks'));
  await fs.writeFile(path.join(plugin, '.codex-plugin/plugin.json'), '{"name":"compress"}');
  await fs.writeFile(path.join(plugin, 'hooks/hooks.json'), JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ command: 'node caveman.js' }] }] } }));
  await fs.writeFile(file, '[plugins."compress@test"]\nenabled = true\n');
  assert.match(await activeCompressionConflict(root, 'codex', home), /active compression plugin/);
  assert.match(await activeCompressionConflict(root, 'codex', home, ['-c', 'model_reasoning_effort=high']), /active compression plugin/);
  assert.equal(await activeCompressionConflict(root, 'codex', home, ['--disable=plugins']), 'none');
  await fs.writeFile(path.join(home, 'quiet.config.toml'), '[features]\nplugins = false\n');
  assert.equal(await activeCompressionConflict(root, 'codex', home, ['-p', 'quiet']), 'none');
  await fs.writeFile(file, '[plugins."compress@test"]\nenabled = true\n[features]\nplugins = true\n');
  assert.match(await activeCompressionConflict(root, 'codex', home, ['-p', 'quiet']), /active compression plugin/);
  assert.equal(await activeCompressionConflict(root, 'codex', home, ['-p', 'quiet', '--disable', 'plugins']), 'none');
  await fs.writeFile(file, '[plugins."compress@test"]\nenabled = false\n');
  assert.equal(await activeCompressionConflict(root, 'codex', home), 'none');
  await fs.writeFile(path.join(root, 'AGENTS.md'), 'private-instruction-sentinel');
  const sources = await contextSourceFingerprints(root, ['AGENTS.md']);
  assert.ok(sources.sources.some(source => source.path.endsWith('AGENTS.md') && source.sha256.length === 64));
  assert.ok(!JSON.stringify(sources).includes('private-instruction-sentinel'));
});
