import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import Database from 'better-sqlite3';
import { ContextDatabase } from '../src/database/database.js';
import { getDefaultConfig } from '../src/services/config.js';
import { flowReport, PricesSchema } from '../src/services/flow-report.js';
import { scanShortcuts } from '../src/services/flow-shortcuts.js';
import { cleanFlowRuns } from '../src/services/flow-clean.js';

function git(root: string, args: string[]): string { return execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }); }
async function fixture() {
  const parent = await fs.mkdtemp(path.join(os.tmpdir(), 'rods-maintenance-')); const root = path.join(parent, 'repo'); await fs.mkdir(root);
  git(root, ['init', '-b', 'main']); git(root, ['config', 'user.email', 'test@example.com']); git(root, ['config', 'user.name', 'Test']);
  await fs.writeFile(path.join(root, 'file.txt'), 'original\n'); await fs.writeFile(path.join(root, '.gitignore'), 'ignored/\n');
  git(root, ['add', '.']); git(root, ['commit', '-m', 'fixture']);
  const db = new ContextDatabase({ ...getDefaultConfig(), database: path.join(parent, 'data', 'context.db') });
  const project = db.upsertProject('fixture', root);
  return { parent, root, db, project };
}

test('reports separate missing telemetry and prices from real zero and system steps', async () => {
  const { db, project } = await fixture();
  try {
    db.createFlowRun({ id: 'report', projectId: project.id, task: 'task', mode: 'codex', tier: 'simple', status: 'running' });
    db.addFlowStep({ runId: 'report', phase: 'develop', agent: 'codex', model: 'test', status: 'completed', durationMs: 10, inputTokens: 100, outputTokens: 50, iteration: 1 });
    db.addFlowStep({ runId: 'report', phase: 'test', agent: 'system', model: 'none', status: 'passed', durationMs: 2 });
    db.addFlowStep({ runId: 'report', phase: 'review', agent: 'codex', model: 'test', status: 'failed', durationMs: 5, inputTokens: 0 });
    db.finishFlowRun('report', { status: 'failed', tier: 'simple', iterations: 1 });
    const prices = PricesSchema.parse({ currency: 'USD', rates: { codex: { test: { inputPerMillion: 1, outputPerMillion: 2 } } } });
    const result = flowReport(db.getFlowRun(project.id)!, db.listFlowSteps('report'), prices);
    assert.equal(result.totals.llmSteps, 2); assert.equal(result.totals.unavailableSteps, 1);
    assert.equal(result.totals.telemetryCoverage, 0.5); assert.equal(result.totals.estimatedCostUsd, null);
    assert.equal(result.totals.knownEstimatedCostUsd, 0.0002);
    assert.equal(result.steps[1]!.estimatedCostUsd, null); assert.equal(result.steps[1]!.isLlm, false);
    assert.equal(result.steps[2]!.iteration, null); assert.equal(result.run.adapters, null);
    assert.equal(db.getFlowRun(project.id + 100, 'report'), null);
    assert.throws(() => PricesSchema.parse({ currency: 'USD', rates: { codex: { x: { inputPerMillion: -1, outputPerMillion: 0 } } } }));
  } finally { db.close(); }
});

test('debt scan respects nested ignores and deduplicates moves while preserving duplicate markers', async () => {
  const { root, db, project } = await fixture();
  try {
    await fs.mkdir(path.join(root, 'nested'));
    await fs.writeFile(path.join(root, 'nested/.gitignore'), 'skip.ts\n');
    await fs.writeFile(path.join(root, 'nested/skip.ts'), '// shortcut: ignored, never\n');
    await fs.writeFile(path.join(root, 'a.ts'), '// shortcut: 100 entries, upgrade beyond 100\n// ponytail: missing trigger\nconst text = "// shortcut: not a comment";\n// shortcut: 100 entries, upgrade beyond 100\n');
    await fs.writeFile(path.join(root, 'binary'), Buffer.from([0, 35, 32, 115]));
    const rows = await scanShortcuts(root);
    assert.equal(rows.length, 3); assert.equal(rows.filter((row) => row.noTrigger).length, 1);
    db.reconcileFlowShortcuts(project.id, rows); db.reconcileFlowShortcuts(project.id, rows);
    assert.equal(db.listFlowShortcuts(project.id).length, 3);
    await fs.writeFile(path.join(root, 'a.ts'), '\n// shortcut: 100 entries, upgrade beyond 100\n');
    const moved = await scanShortcuts(root); db.reconcileFlowShortcuts(project.id, moved);
    const saved = db.listFlowShortcuts(project.id); assert.equal(saved.length, 1); assert.equal(saved[0]!.line, 2); assert.equal(saved[0]!.key, rows[0]!.key);
    assert.equal(db.listFlowFindings(project.id).length, 0);
  } finally { db.close(); }
});

test('findings retention previews and excludes high severity, recent, foreign and active runs', async () => {
  const { db, project } = await fixture();
  try {
    for (const [id, status] of [['closed', 'failed'], ['active', 'running']] as const) {
      db.createFlowRun({ id, projectId: project.id, task: 'task', mode: 'codex', tier: 'simple', status });
      if (status !== 'running') db.finishFlowRun(id, { status, tier: 'simple', iterations: 1 });
    }
    for (const [runId, severity] of [['closed', 'low'], ['closed', 'high'], ['active', 'low']] as const) db.addFlowFinding({ projectId: project.id, runId, file: 'a.ts', severity, message: severity, messageNorm: severity });
    const raw = new Database(db.databasePath); raw.prepare("UPDATE flow_findings SET createdAt='2020-01-01T00:00:00.000Z'").run(); raw.close();
    const preview = db.pruneFlowFindings(project.id, '2025-01-01T00:00:00.000Z', ['low', 'medium']);
    assert.equal(preview.ids.length, 1); assert.equal(preview.deleted, 0); assert.equal(db.listFlowFindings(project.id).length, 3);
    assert.equal(db.pruneFlowFindings(project.id, '2025-01-01T00:00:00.000Z', ['low', 'medium'], true).deleted, 1);
    assert.equal(db.listFlowFindings(project.id).length, 2);
  } finally { db.close(); }
});

async function addWorktree(f: Awaited<ReturnType<typeof fixture>>, status = 'failed') {
  const id = randomUUID(); const branchName = `codex/rods-flow/${id.slice(0, 8)}`; const worktreePath = path.join(f.parent, id); const baseHead = git(f.root, ['rev-parse', 'HEAD']).trim();
  git(f.root, ['worktree', 'add', '-b', branchName, worktreePath, 'HEAD']);
  f.db.createFlowRun({ id, projectId: f.project.id, task: 'task', mode: 'codex', tier: 'simple', status, branchName, baseHead, worktreePath });
  if (status !== 'running') f.db.finishFlowRun(id, { status, tier: 'simple', iterations: 1 });
  return { id, branchName, worktreePath };
}

test('clean previews without mutation and preserves new and binary files before deletion', async () => {
  const f = await fixture();
  try {
    const run = await addWorktree(f);
    await fs.writeFile(path.join(run.worktreePath, 'file.txt'), 'changed\n');
    await fs.writeFile(path.join(run.worktreePath, 'new.bin'), Buffer.from([0, 1, 2, 255]));
    const before = git(f.root, ['worktree', 'list', '--porcelain']);
    const preview = await cleanFlowRuns(f.root, f.db, f.project.id);
    assert.equal(preview[0]!.status, 'candidate'); assert.equal(git(f.root, ['worktree', 'list', '--porcelain']), before);
    assert.equal(f.db.getFlowRun(f.project.id, run.id)!.cleanedAt, null);
    const cleaned = await cleanFlowRuns(f.root, f.db, f.project.id, true);
    assert.equal(cleaned[0]!.status, 'cleaned'); assert.ok(cleaned[0]!.patchPath);
    assert.ok(f.db.getFlowRun(f.project.id, run.id)!.cleanedAt);
    git(f.root, ['apply', '--check', cleaned[0]!.patchPath!]); git(f.root, ['apply', cleaned[0]!.patchPath!]);
    assert.deepEqual(await fs.readFile(path.join(f.root, 'new.bin')), Buffer.from([0, 1, 2, 255]));
    assert.equal(await fs.readFile(path.join(f.root, 'file.txt'), 'utf8'), 'changed\n');
    assert.equal((await cleanFlowRuns(f.root, f.db, f.project.id, true))[0]!.status, 'skipped');
  } finally { f.db.close(); }
});

test('clean skips active runs, unpreserved commits and ignored content', async () => {
  const f = await fixture();
  try {
    const active = await addWorktree(f, 'running'); const commits = await addWorktree(f); const ignored = await addWorktree(f);
    await fs.writeFile(path.join(commits.worktreePath, 'file.txt'), 'committed\n'); git(commits.worktreePath, ['commit', '-am', 'new commit']);
    await fs.mkdir(path.join(ignored.worktreePath, 'ignored')); await fs.writeFile(path.join(ignored.worktreePath, 'ignored/private.txt'), 'must survive');
    const results = await cleanFlowRuns(f.root, f.db, f.project.id, true);
    assert.equal(results.find((item) => item.id === active.id)!.status, 'skipped');
    assert.match(results.find((item) => item.id === commits.id)!.reason!, /commits/);
    assert.match(results.find((item) => item.id === ignored.id)!.reason!, /ignored/);
    assert.equal(await fs.readFile(path.join(ignored.worktreePath, 'ignored/private.txt'), 'utf8'), 'must survive');
  } finally { f.db.close(); }
});

test('failed recovery never removes a worktree or another cleanup lock', async () => {
  const f = await fixture();
  try {
    const run = await addWorktree(f);
    const recovery = path.join(path.dirname(f.db.databasePath), 'flow-recovery');
    await fs.mkdir(recovery);
    const lock = path.join(recovery, `${run.id}.lock`); await fs.mkdir(lock);
    let result = (await cleanFlowRuns(f.root, f.db, f.project.id, true))[0]!;
    assert.equal(result.status, 'failed'); assert.ok((await fs.stat(lock)).isDirectory());
    assert.ok((await fs.stat(run.worktreePath)).isDirectory());
    await fs.rmdir(lock); await fs.rmdir(recovery); await fs.writeFile(recovery, 'block recovery writes');
    result = (await cleanFlowRuns(f.root, f.db, f.project.id, true))[0]!;
    assert.equal(result.status, 'failed'); assert.ok((await fs.stat(run.worktreePath)).isDirectory());
    assert.equal(git(f.root, ['rev-parse', `refs/heads/${run.branchName}`]), git(f.root, ['rev-parse', 'HEAD']));
  } finally { f.db.close(); }
});
