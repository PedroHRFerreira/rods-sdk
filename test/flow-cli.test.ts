import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { renderPonytailBlock } from '../src/services/ponytail.js';
import { PONYTAIL_FULL, PONYTAIL_REVIEW } from '../src/services/ponytail-content.js';

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function git(root: string, args: string[]): string {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8' });
}

async function flowFixture(): Promise<{ root: string; contextHome: string }> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'rods-flow-cli-'));
  const contextHome = await fs.mkdtemp(path.join(os.tmpdir(), 'rods-flow-context-'));
  const agent = path.join(root, 'fake-agent');
  await fs.writeFile(agent, `#!/bin/sh
sleep 0.2
if [ "$1" = "exec" ]; then
  printf 'changed by flow\n' > flow-change.txt
  printf '%s\n' '{"type":"item.completed","item":{"type":"agent_message","text":"implementation complete"}}'
  printf '%s\n' '{"type":"turn.completed","usage":{"input_tokens":7,"output_tokens":3}}'
else
  printf '%s\n' '{"result":"{\\"approved\\":true,\\"summary\\":\\"approved\\",\\"findings\\":[]}","usage":{"input_tokens":5,"output_tokens":2}}'
fi
`);
  await fs.chmod(agent, 0o755);
  await fs.mkdir(path.join(root, '.ai'), { recursive: true });
  const execution = { binary: agent, models: { simple: 'fake', medium: 'fake', high: 'fake' }, args: [], timeoutMs: 5000 };
  await fs.writeFile(path.join(root, '.ai', 'config.json'), `${JSON.stringify({
    version: 3,
    project: 'flow-cli-fixture',
    escalation: { enabled: true, mode: 'execute' },
    targets: { codex: { enabled: true, execution }, claude: { enabled: true, execution } },
    workflow: { mode: 'codex+claude', maxIterations: 1, failOnSeverity: 'high', reviewContext: false }
  }, null, 2)}\n`);
  await fs.writeFile(path.join(root, 'flow-change.txt'), 'original\n');
  git(root, ['init', '-b', 'main']);
  git(root, ['config', 'user.email', 'test@example.com']);
  git(root, ['config', 'user.name', 'Test']);
  git(root, ['add', '.']);
  git(root, ['commit', '-m', 'fixture']);
  return { root, contextHome };
}

async function runFlow(input: { root: string; contextHome: string; json: boolean }): Promise<{ stdout: string; stderr: string; progressWhileRunning: boolean; reviewWhileRunning: boolean; code: number | null }> {
  const args = ['--import', 'tsx', path.join(packageRoot, 'src/cli.ts'), 'flow', 'run', 'Update the fixture', '--mode', 'codex+claude', '--root', input.root];
  if (input.json) args.push('--json');
  const child = spawn(process.execPath, args, { cwd: packageRoot, env: { ...process.env, CONTEXT_ENGINE_HOME: input.contextHome }, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = ''; let stderr = ''; let progressWhileRunning = false; let reviewWhileRunning = false;
  child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => { stdout += chunk; });
  child.stderr.on('data', (chunk: string) => {
    stderr += chunk;
    if (child.exitCode === null && stderr.includes('codex está desenvolvendo')) progressWhileRunning = true;
    if (child.exitCode === null && stderr.includes('claude revisou → aprovado')) reviewWhileRunning = true;
  });
  const code = await new Promise<number | null>((resolve, reject) => { child.once('error', reject); child.once('close', resolve); });
  return { stdout, stderr, progressWhileRunning, reviewWhileRunning, code };
}

test('flow CLI streams live progress and keeps JSON stdout clean while auto-applying approval', async () => {
  const fixture = await flowFixture();
  const result = await runFlow({ ...fixture, json: true });
  assert.equal(result.code, 0);
  assert.equal(result.progressWhileRunning, true);
  assert.equal(result.reviewWhileRunning, true);
  assert.match(result.stderr, /\[iteração 1\/1\] codex está desenvolvendo…/);
  assert.match(result.stderr, /\[iteração 1\/1\] claude revisou → aprovado/);
  assert.doesNotMatch(result.stdout, /iteração|desenvolvendo|revisou/);
  const output = JSON.parse(result.stdout) as { status: string; applied: boolean; worktree: string | null; branch: string | null };
  assert.deepEqual({ status: output.status, applied: output.applied, worktree: output.worktree, branch: output.branch }, { status: 'approved', applied: true, worktree: null, branch: null });
  assert.equal(await fs.readFile(path.join(fixture.root, 'flow-change.txt'), 'utf8'), 'changed by flow\n');
  assert.equal(git(fixture.root, ['worktree', 'list', '--porcelain']).split('\n').filter((line) => line.startsWith('worktree ')).length, 1);
});

test('flow CLI text mode prints narrative summaries before technical steps', async () => {
  const fixture = await flowFixture();
  const result = await runFlow({ ...fixture, json: false });
  assert.equal(result.code, 0);
  assert.equal(result.progressWhileRunning, true);
  assert.equal(result.reviewWhileRunning, true);
  assert.match(result.stdout, /run=.* status=approved .* iterations=1/);
  assert.match(result.stdout, /  1: codex desenvolveu → claude revisou → aprovado/);
  assert.match(result.stdout, /step=develop agent=codex/);
  assert.match(result.stdout, /step=review agent=claude/);
  assert.ok(result.stdout.indexOf('1: codex desenvolveu') < result.stdout.indexOf('step=develop'));
});

test('flow removes the temporary worktree when database initialization fails', async () => {
  const fixture = await flowFixture();
  const invalidHome = path.join(fixture.root, 'not-a-directory');
  await fs.writeFile(invalidHome, 'file');
  const result = await runFlow({ root: fixture.root, contextHome: invalidHome, json: false });
  assert.notEqual(result.code, 0);
  assert.equal(git(fixture.root, ['worktree', 'list', '--porcelain']).split('\n').filter((line) => line.startsWith('worktree ')).length, 1);
});

test('Ponytail flow injects each role once across corrections, suppresses permanent blocks and persists iterations and debt', async () => {
  const fixture = await flowFixture();
  const captures = path.join(fixture.contextHome, 'calls.json');
  const configPath = path.join(fixture.root, '.ai/config.json');
  const config = JSON.parse(await fs.readFile(configPath, 'utf8'));
  config.adapters = { ponytail: { enabled: true, interactiveMode: 'full' } };
  config.workflow.maxIterations = 2;
  await fs.writeFile(configPath, JSON.stringify(config));
  const instructions = 'Custom rules\n' + renderPonytailBlock('full');
  for (const name of ['AGENTS.md', 'CLAUDE.md']) await fs.writeFile(path.join(fixture.root, name), instructions);
  await fs.writeFile(path.join(fixture.root, 'fake-agent'), `#!/usr/bin/env node
const fs=require('node:fs');
const capture=${JSON.stringify(captures)};
const args=process.argv.slice(2); const review=args[0]!=='exec';
const prompt=review?args.at(-1):fs.readFileSync(0,'utf8');
const calls=fs.existsSync(capture)?JSON.parse(fs.readFileSync(capture,'utf8')):[];
calls.push({review,prompt,agents:fs.readFileSync('AGENTS.md','utf8'),claude:fs.readFileSync('CLAUDE.md','utf8')});
fs.writeFileSync(capture,JSON.stringify(calls));
if(!review) { fs.writeFileSync('flow-change.txt','changed by ponytail\\n'); fs.writeFileSync('shortcut.ts','// shortcut: 100 items, upgrade beyond 100\\n'); console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'done'}})); console.log(JSON.stringify({type:'turn.completed',usage:{input_tokens:11,output_tokens:4}})); }
else { const approved=calls.filter(x=>x.review).length>1; console.log(JSON.stringify({result:JSON.stringify({approved,summary:approved?'ok':'correct',findings:approved?[]:[{severity:'low',message:'Correct the implementation',file:'flow-change.txt'}]}),usage:{input_tokens:9,output_tokens:3}})); }
`);
  git(fixture.root, ['add', '.']); git(fixture.root, ['commit', '-m', 'Enable interactive Ponytail fixture']);
  const result = await runFlow({ ...fixture, json: true });
  assert.equal(result.code, 0, result.stderr);
  const calls = JSON.parse(await fs.readFile(captures, 'utf8')) as Array<{ review: boolean; prompt: string; agents: string; claude: string }>;
  assert.equal(calls.length, 4);
  for (const call of calls) {
    assert.ok(!call.agents.includes(PONYTAIL_FULL)); assert.ok(!call.claude.includes(PONYTAIL_FULL));
    const expected = call.review ? PONYTAIL_REVIEW : PONYTAIL_FULL;
    assert.equal(call.prompt.split(expected).length, 2);
    if (call.review) assert.ok(!call.prompt.includes(PONYTAIL_FULL));
  }
  assert.equal(await fs.readFile(path.join(fixture.root, 'AGENTS.md'), 'utf8'), instructions);
  const env = { ...process.env, CONTEXT_ENGINE_HOME: fixture.contextHome };
  const report = JSON.parse(execFileSync(process.execPath, ['--import','tsx',path.join(packageRoot,'src/cli.ts'),'flow','report','--root',fixture.root,'--json'], { cwd: packageRoot, env, encoding: 'utf8' }));
  assert.equal(report.totals.iterations, 2); assert.equal(report.totals.completeSteps, 4);
  assert.deepEqual(report.steps.map((step: { iteration: number }) => step.iteration), [1,1,1,2,2,2]);
  const ledger = JSON.parse(execFileSync(process.execPath, ['--import','tsx',path.join(packageRoot,'src/cli.ts'),'flow','findings','--source','shortcut','--root',fixture.root,'--json'], { cwd: packageRoot, env, encoding: 'utf8' }));
  assert.equal(ledger.shortcuts.length, 1); assert.equal(ledger.shortcuts[0].noTrigger, false);
  const prune = JSON.parse(execFileSync(process.execPath, ['--import','tsx',path.join(packageRoot,'src/cli.ts'),'flow','findings','prune','--root',fixture.root,'--dry-run','--json'], { cwd: packageRoot, env, encoding: 'utf8' }));
  assert.equal(prune.dryRun, true); assert.equal(prune.deleted, 0);
});

test('flow rejects active Caveman overlap before making a worktree while interactive doctor only warns', async () => {
  const fixture = await flowFixture(); const configPath = path.join(fixture.root, '.ai/config.json');
  const config = JSON.parse(await fs.readFile(configPath, 'utf8'));
  config.adapters = { ponytail: { enabled: true }, caveman: { enabled: true } };
  await fs.writeFile(configPath, JSON.stringify(config));
  const before = git(fixture.root, ['worktree', 'list', '--porcelain']);
  const result = await runFlow({ ...fixture, json: true });
  assert.equal(result.code, 1); assert.match(result.stderr, /preflight refused/);
  assert.equal(git(fixture.root, ['worktree', 'list', '--porcelain']), before);
  const bin = path.join(fixture.contextHome, 'bin'); await fs.mkdir(bin);
  await fs.writeFile(path.join(bin, 'caveman-shrink'), '#!/bin/sh\nprintf "caveman test\\n"\n', { mode: 0o755 });
  const doctor = execFileSync(process.execPath, ['--import','tsx',path.join(packageRoot,'src/cli.ts'),'adapter','doctor','--target','codex',fixture.root], { cwd: packageRoot, env: { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}`, CODEX_HOME: fixture.contextHome }, encoding: 'utf8', stdio: ['ignore','pipe','pipe'] });
  assert.match(doctor, /conflict="ponytail overlaps with enabled caveman"/);
});
