import assert from 'node:assert/strict';
import { fork, spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import type { FlowCheckpoint } from '../src/commands/desktop-legacy-flow.js';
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

async function efficiencyFixture(options: { gateFails?: boolean; gateChanges?: boolean; changes?: boolean; corrupt?: boolean; reviewChanges?: boolean } = {}) {
  const fixture = await flowFixture();
  const capture = path.join(fixture.contextHome, 'efficiency-calls.json');
  const file = path.join(fixture.root, '.ai/config.json'); const config = JSON.parse(await fs.readFile(file, 'utf8'));
  config.workflow.maxIterations = options.gateChanges ? 1 : 4;
  config.workflow.testCommand = { command: process.execPath, args: ['-e', options.gateChanges ? 'require("node:fs").appendFileSync("flow-change.txt","changed by gate")' : options.gateFails ? 'console.error("same assertion failure");process.exit(1)' : 'console.log("gate-proof: callers and contracts")'], timeoutMs: 1000 };
  config.adapters = { ponytail: { enabled: true, interactiveMode: 'full' } };
  await fs.writeFile(file, JSON.stringify(config)); await fs.mkdir(path.join(fixture.root, 'nested'));
  for (const name of ['AGENTS.md', 'nested/CLAUDE.md']) await fs.writeFile(path.join(fixture.root, name), 'custom instructions\n' + renderPonytailBlock('full'));
  await fs.writeFile(path.join(fixture.root, 'fake-agent'), `#!/usr/bin/env node
const fs=require('node:fs');const review=process.argv[2]!=='exec';const prompt=review?process.argv.at(-1):fs.readFileSync(0,'utf8');const capture=${JSON.stringify(capture)};
const calls=fs.existsSync(capture)?JSON.parse(fs.readFileSync(capture)):[];calls.push({review,prompt});fs.writeFileSync(capture,JSON.stringify(calls));
if(fs.readFileSync('nested/CLAUDE.md','utf8').includes('# Ponytail, lazy senior dev mode'))throw Error('Nested instructions leaked');
if(!review){${options.changes ? "fs.writeFileSync('flow-change.txt','change '+calls.length);" : ''}${options.corrupt ? "fs.writeFileSync('AGENTS.md','removed markers');" : ''}
console.log(JSON.stringify({type:'item.completed',item:{id:'tool',type:'command_execution',aggregated_output:'tool-secret-not-persisted',duration_ms:2}}));
console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'Changed implementation; focused checks passed; limits disclosed'}}));
console.log(JSON.stringify({type:'turn.completed',usage:{input_tokens:7,output_tokens:3,cached_input_tokens:5}}));${options.corrupt ? 'process.exit(7);' : ''}}
else{${options.reviewChanges ? "fs.writeFileSync('flow-change.txt','changed by reviewer');" : ''}console.log(JSON.stringify({result:JSON.stringify({approved:true,summary:'verified',findings:[]}),usage:{input_tokens:5,output_tokens:2,cache_read_input_tokens:3}}));}
`);
  git(fixture.root, ['add', '.']); git(fixture.root, ['commit', '-m', 'Efficiency regression fixture']);
  const report = () => JSON.parse(execFileSync(process.execPath, ['--import','tsx',path.join(packageRoot,'src/cli.ts'),'flow','report','--root',fixture.root,'--json'], { cwd: packageRoot, env: { ...process.env, CONTEXT_ENGINE_HOME: fixture.contextHome }, encoding: 'utf8' }));
  return { ...fixture, capture, report };
}

test('flow hands off actual gate evidence and persists private tool/cache diagnostics', async () => {
  const fixture = await efficiencyFixture({ changes: true });
  const result = await runFlow({ ...fixture, json: true }); assert.equal(result.code, 0, result.stderr);
  const calls = JSON.parse(await fs.readFile(fixture.capture, 'utf8'));
  assert.equal(calls.length, 2);
  assert.match(calls[0].prompt, /"testCommand"/);
  assert.match(calls[1].prompt, /gate-proof: callers and contracts/);
  assert.match(calls[1].prompt, /focused checks passed/);
  assert.match(calls[1].prompt, /"testedState":"[a-f0-9]{64}"/);
  assert.match(calls[0].prompt, /temporary Git diffs are bookkeeping/);
  assert.match(await fs.readFile(path.join(fixture.root, 'nested/CLAUDE.md'), 'utf8'), /# Ponytail, lazy senior dev mode/);
  const report = fixture.report();
  assert.equal(report.totals.cachedInputTokens, 8);
  assert.equal(report.steps[0].telemetry.tools.counts.command_execution, 1);
  assert.equal(report.steps[0].telemetry.prompt.bytes, Buffer.byteLength(calls[0].prompt));
  assert.ok(!JSON.stringify(report).includes('tool-secret-not-persisted'));
  assert.equal(report.run.adapters.ponytailSource.orchestrationVersion, 2);
});

test('unchanged failure stops early while changed patches keep their correction budget', async () => {
  for (const changes of [false, true]) {
    const fixture = await efficiencyFixture({ gateFails: true, changes });
    const result = await runFlow({ ...fixture, json: true }); assert.equal(result.code, 2, result.stderr);
    const output = JSON.parse(result.stdout);
    assert.equal(output.status, changes ? 'max_iterations' : 'stalled');
    assert.equal(output.iterations, changes ? 4 : 2);
    const calls = JSON.parse(await fs.readFile(fixture.capture, 'utf8'));
    assert.equal(calls.length, changes ? 4 : 2); assert.ok(calls.every((call: { review: boolean }) => !call.review));
    assert.match(calls[1].prompt, /same assertion failure/);
    assert.match(calls[1].prompt, /"severity":"high"/);
    await fs.access(output.patchPath); await fs.access(output.worktree);
    assert.equal(await fs.readFile(path.join(fixture.root, 'flow-change.txt'), 'utf8'), 'original\n');
  }
});

test('restoration and read-only review failures keep tokens and refuse promotion', async () => {
  for (const options of [{ corrupt: true }, { reviewChanges: true }]) {
    const fixture = await efficiencyFixture(options);
    const result = await runFlow({ ...fixture, json: true }); assert.equal(result.code, 1);
    assert.match(result.stderr, options.corrupt ? /restore Ponytail/ : /Reviewer changed/);
    const report = fixture.report(); assert.equal(report.run.status, 'failed');
    const failed = report.steps.find((step: { status: string }) => step.status === 'failed');
    assert.equal(failed.inputTokens, options.corrupt ? 7 : 8);
    assert.ok(failed.telemetry.prompt.sha256);
    await fs.access(report.run.patchPath); await fs.access(report.run.worktreePath);
    assert.equal(await fs.readFile(path.join(fixture.root, 'flow-change.txt'), 'utf8'), 'original\n');
  }
});

test('a passing test command that changes the reviewed state cannot promote its unvalidated patch', async () => {
  const fixture = await efficiencyFixture({ gateChanges: true });
  const result = await runFlow({ ...fixture, json: true }); assert.equal(result.code, 2, result.stderr);
  const output = JSON.parse(result.stdout); assert.equal(output.status, 'max_iterations');
  assert.match(output.review.findings[0].message, /test command changed/);
  const calls = JSON.parse(await fs.readFile(fixture.capture, 'utf8'));
  assert.equal(calls.length, 1); assert.equal(calls[0].review, false);
  assert.match(await fs.readFile(output.patchPath, 'utf8'), /changed by gate/);
  assert.equal(await fs.readFile(path.join(fixture.root, 'flow-change.txt'), 'utf8'), 'original\n');
});

test('desktop flow resumes from validation and carries approved changes to the next task', async () => {
  const fixture = await flowFixture();
  const workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'rods-flow-workspace-'));

  type Result = { status: string; applied: boolean; patchPath: string; usage: Array<{ phase: string }> };
  type Message =
    | { type: 'checkpoint'; state: FlowCheckpoint }
    | { type: 'result'; result?: Result }
    | { type: 'error'; message: string };

  function launch(resume?: FlowCheckpoint, priorPatches: Array<{ path: string; head: string }> = [], pauseAt?: string) {
    return new Promise<{ checkpoints: FlowCheckpoint[]; output?: Result }>((resolve, reject) => {
      const child = fork(path.join(packageRoot, 'src/commands/flow-desktop-worker.ts'), [], {
        execArgv: ['--import', 'tsx'],
        env: { ...process.env, CONTEXT_ENGINE_HOME: fixture.contextHome },
        stdio: ['ignore', 'ignore', 'ignore', 'ipc']
      });
      const checkpoints: FlowCheckpoint[] = [];
      let output: Result | undefined;
      let receivedResult = false;
      child.on('message', (message: Message) => {
        if (message.type === 'checkpoint') {
          checkpoints.push(message.state);
          child.send({ pause: message.state.phase === pauseAt });
        } else if (message.type === 'result') {
          output = message.result;
          receivedResult = true;
        } else {
          reject(new Error(message.message));
        }
      });
      child.once('error', reject);
      child.once('close', (code) => {
        if (code === 0 && receivedResult) resolve({ checkpoints, output });
        else reject(new Error(`Desktop worker terminated with code ${code}`));
      });
      child.send({ task: 'Update the fixture', root: fixture.root, workspace, resume, priorPatches });
    });
  }

  try {
    const paused = await launch(undefined, [], 'test');
    assert.deepEqual(paused.checkpoints.map(({ phase }) => phase), ['develop', 'test']);
    assert.equal(paused.output, undefined);
    assert.equal(await fs.readFile(path.join(fixture.root, 'flow-change.txt'), 'utf8'), 'original\n');

    const checkpoint = paused.checkpoints[1];
    const resumed = await launch(checkpoint);
    assert.deepEqual(resumed.checkpoints.map(({ phase }) => phase), ['test', 'review', 'apply']);
    assert.equal(resumed.output?.status, 'approved');
    assert.equal(resumed.output.applied, true);
    assert.deepEqual(resumed.output.usage.map(({ phase }) => phase), ['develop', 'review']);

    const next = await launch(undefined, [{ path: resumed.output.patchPath, head: checkpoint.originalHead }]);
    assert.equal(next.output?.status, 'approved');
    assert.equal(next.output.applied, false);
    assert.equal(await fs.readFile(path.join(fixture.root, 'flow-change.txt'), 'utf8'), 'changed by flow\n');
  } finally {
    await Promise.all([fixture.root, fixture.contextHome, workspace].map((directory) => fs.rm(directory, { recursive: true, force: true })));
  }
});
