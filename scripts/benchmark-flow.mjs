import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { FLOW_CASES, FLOW_CASES_VERSION } from '../benchmarks/flow-cases.mjs';
import { acceptanceScript, validateFlowCases } from './validate-flow-cases.mjs';

const packageRoot = fileURLToPath(new URL('../', import.meta.url));
const args = process.argv.slice(2);
function option(name, fallback) { const i = args.indexOf(name); if (i === -1) return fallback; if (!args[i + 1] || args[i + 1].startsWith('--')) throw new Error(`${name} requires a value`); return args[i + 1]; }
const model = option('--model');
if (!model) throw new Error('Supply --model with an explicitly configured Codex model; no model is selected automatically.');
const effort = option('--effort', 'high');
if (!['minimal','low','medium','high','xhigh'].includes(effort)) throw new Error('Invalid --effort');
const round = Number(option('--round', '1'));
if (!Number.isSafeInteger(round) || round < 1) throw new Error('--round must be a positive integer');
const destination = path.resolve(option('--output', 'docs/benchmarks/flow-results-v2.json'));
const resume = args.includes('--resume');
let previous;
if (resume) previous = JSON.parse(await fs.readFile(destination, 'utf8'));
else { try { await fs.access(destination); throw new Error(`Refusing to overwrite benchmark evidence: ${destination}`); } catch (error) { if (error.code !== 'ENOENT') throw error; } }
await validateFlowCases();
const prices = option('--prices');
const base = previous?.base ?? await fs.mkdtemp(path.join(os.tmpdir(), 'rods-flow-benchmark-'));
// Freeze executable SDK files before the first call. Editing/building the source
// checkout during a long benchmark must not change later treatment runs.
const snapshot = path.join(base, 'sdk');
if (!resume) {
  await fs.mkdir(snapshot);
  for (const folder of ['dist', 'templates', 'plugins']) await fs.cp(path.join(packageRoot, folder), path.join(snapshot, folder), { recursive: true });
  await fs.copyFile(path.join(packageRoot, 'package.json'), path.join(snapshot, 'package.json'));
  await fs.symlink(path.join(packageRoot, 'node_modules'), path.join(snapshot, 'node_modules'), 'dir');
}
const cliPath = path.join(snapshot, 'dist/cli.js');
const cliVersion = execFileSync('codex', ['--version'], { encoding: 'utf8', stdio: ['ignore','pipe','pipe'] }).trim();
const pkg = JSON.parse(await fs.readFile(path.join(packageRoot, 'package.json'), 'utf8'));
const git = (root, values) => execFileSync('git', values, { cwd: root, encoding: 'utf8', stdio: ['ignore','pipe','pipe'] }).trim();
const sha = (text) => createHash('sha256').update(text).digest('hex');
if (previous && (previous.kind !== 'exploratory-flow-benchmark' || previous.model !== model || previous.effort !== effort || previous.round !== round || previous.casesHash !== sha(JSON.stringify(FLOW_CASES)) || previous.sdkSourceHash !== sha(await fs.readFile(path.join(snapshot, 'dist/commands/flow.js'))) || previous.cliVersion !== cliVersion)) throw new Error('Resume requires the same corpus, model, effort, round, CLI and frozen SDK.');
const output = previous ?? {
  kind: 'exploratory-flow-benchmark', casesVersion: FLOW_CASES_VERSION, sdkVersion: pkg.version,
  sdkSourceHash: sha(await fs.readFile(path.join(packageRoot, 'dist/commands/flow.js'))),
  casesHash: sha(JSON.stringify(FLOW_CASES)), snapshot,
  model, effort, cliVersion, round, maxIterations: 3, base, startedAt: new Date().toISOString(),
  isolation: { plugins: false, hooks: false, hostSkillDiscovery: false, userConfig: false, isolatedCodexHome: true, context: 'independent per run', interactive: 'off' },
  results: [], limitations: ['One round per case; no statistical significance claim.', 'Same configured model for developer and reviewer.', 'No cost estimate without supplied prices; missing telemetry is never zero.']
};
if (resume) {
  output.resumedAt = [...(output.resumedAt ?? []), new Date().toISOString()];
  if (output.blocked) { output.interruptions = [...(output.interruptions ?? []), { at: output.finishedAt, reason: output.blocked }]; delete output.blocked; }
  delete output.finishedAt; delete output.pairs; output.complete = false;
}
await fs.mkdir(path.dirname(destination), { recursive: true });
const persist = () => fs.writeFile(destination, JSON.stringify(output, null, 2) + '\n');
await persist();
function run(command, values, options) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, values, { ...options, stdio: ['ignore','pipe','pipe'] });
    let stdout='', stderr='';
    child.stdout.on('data', (data) => { stdout += data; }); child.stderr.on('data', (data) => { stderr += data; });
    child.on('error', reject); child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}
let infrastructureFailure = false;
for (const [index, scenario] of FLOW_CASES.entries()) {
  for (const enabled of (index + round - 1) % 2 ? [true, false] : [false, true]) {
    // A failed or partially measured run is evidence too: never charge it again.
    if (output.results.some(result => result.case === scenario.id && result.ponytail === enabled)) continue;
    const name = `${scenario.id}-${enabled ? 'ponytail' : 'control'}`;
    const root = path.join(base, name); const contextHome = path.join(base, `${name}-context`);
    await fs.mkdir(path.join(root, '.ai'), { recursive: true });
    const acceptance = acceptanceScript(scenario);
    const acceptancePath = path.join(base, `${name}-acceptance.mjs`); await fs.writeFile(acceptancePath, acceptance);
    const execution = { binary: 'codex', models: { simple: model, medium: model, high: model }, timeoutMs: 300_000,
      args: ['--ignore-user-config','--disable','hooks','--disable','plugins','--disable','remote_plugin','--enable','skip_host_skill_discovery','--config',`model_reasoning_effort="${effort}"`] };
    const config = { version: 3, project: name, escalation: { enabled: true, mode: 'execute' },
      targets: { codex: { enabled: true, execution } }, adapters: { rtk: { enabled: true }, caveman: { enabled: false }, ponytail: { enabled, interactiveMode: 'off' } },
      workflow: { mode: 'codex', maxIterations: 3, failOnSeverity: 'high', reviewContext: false, testCommand: { command: process.execPath, args: [acceptancePath], timeoutMs: 10_000 } } };
    await fs.writeFile(path.join(root, '.ai/config.json'), JSON.stringify(config, null, 2) + '\n');
    await fs.writeFile(path.join(root, 'module.mjs'), scenario.source);
    for (const [file, content] of Object.entries(scenario.extra ?? {})) await fs.writeFile(path.join(root, file), content);
    git(root, ['init','-b','main']); git(root,['config','user.email','benchmark@localhost']); git(root,['config','user.name','Rods benchmark']); git(root,['add','.']); git(root,['commit','-m','Frozen benchmark fixture']);
    const codexHome = path.join(base, `${name}-codex`); await fs.mkdir(codexHome);
    const auth = path.join(process.env.CODEX_HOME ?? path.join(os.homedir(), '.codex'), 'auth.json');
    try { await fs.access(auth); await fs.symlink(auth, path.join(codexHome, 'auth.json')); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    const env = { ...process.env, CODEX_HOME: codexHome, CONTEXT_ENGINE_HOME: contextHome };
    const startedAt = new Date().toISOString(); process.stdout.write(`started=${name}\n`);
    const executionResult = await run(process.execPath, [cliPath,'flow','run',scenario.task,'--root',root,'--mode','codex','--json'], { cwd: snapshot, env });
    const reportResult = await run(process.execPath, [cliPath,'flow','report','--root',root,'--json', ...(prices ? ['--prices',path.resolve(prices)] : [])], { cwd: snapshot, env });
    let report = null, flow = null;
    try { report = JSON.parse(reportResult.stdout); } catch {}
    try { flow = JSON.parse(executionResult.stdout); } catch {}
    // Regenerate the external acceptance script before the independent check.
    await fs.writeFile(acceptancePath, acceptance);
    const checkRoot = flow?.status === 'approved' ? root : report?.run.worktreePath ?? root;
    const acceptanceResult = await run(process.execPath, [acceptancePath], { cwd: checkRoot, env });
    const result = { case: scenario.id, ponytail: enabled, startedAt, finishedAt: new Date().toISOString(), fixtureHash: sha(scenario.source + JSON.stringify(scenario.extra ?? {})), acceptanceHash: sha(acceptance), exitCode: executionResult.code, status: report?.run.status ?? 'infrastructure_failed', testsPassed: acceptanceResult.code === 0, acceptanceError: acceptanceResult.code === 0 ? null : acceptanceResult.stderr.slice(-3000), report, error: executionResult.code === 0 ? null : executionResult.stderr.slice(-5000) };
    output.results.push(result); await persist();
    process.stdout.write(`finished=${name} status=${result.status} tests=${result.testsPassed} tokens=${report?.totals.telemetryCoverage === 1 ? report.totals.knownInputTokens + report.totals.knownOutputTokens : 'unavailable'}\n`);
    const errors = [result.error, ...(report?.steps ?? []).map((step) => step.error)].filter(Boolean).join('\n');
    if (/unauthorized|authentication|not supported|failed to connect|error sending request|network|quota|429|401|403|reconnecting|timed out|operation not permitted/i.test(errors)) {
      output.blocked = 'CLI infrastructure, authentication, model access or network prevented a valid run; remaining cases were not charged.';
      infrastructureFailure = true; break;
    }
  }
  if (infrastructureFailure) break;
}
output.finishedAt = new Date().toISOString();
output.complete = output.results.length === 12;
output.pairs = FLOW_CASES.map((scenario) => {
  const control = output.results.find((result) => result.case === scenario.id && !result.ponytail);
  const treatment = output.results.find((result) => result.case === scenario.id && result.ponytail);
  const comparable = !!control && !!treatment && control.report?.totals.telemetryCoverage === 1 && treatment.report?.totals.telemetryCoverage === 1;
  const tokens = (result) => result.report.totals.knownInputTokens + result.report.totals.knownOutputTokens;
  return { case: scenario.id, comparable, controlTokens: comparable ? tokens(control) : null, ponytailTokens: comparable ? tokens(treatment) : null, deltaTokens: comparable ? tokens(treatment)-tokens(control) : null, testsPreserved: !!control?.testsPassed && !!treatment?.testsPassed, controlStatus: control?.status ?? null, ponytailStatus: treatment?.status ?? null };
});
await persist(); process.stdout.write(`results=${destination} complete=${output.complete}\n`);
if (!output.complete) process.exitCode = 2;
