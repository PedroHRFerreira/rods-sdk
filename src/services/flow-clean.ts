import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { ContextDatabase, IFlowRun } from '../database/database.js';

function git(root: string, args: string[], env?: NodeJS.ProcessEnv): string {
  return execFileSync('git', args, { cwd: root, env: env ?? process.env, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
}

export async function saveFlowPatch(worktree: string, baseHead: string, destination: string): Promise<void> {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'rods-patch-index-'));
  try {
    const env = { ...process.env, GIT_INDEX_FILE: path.join(temp, 'index') };
    git(worktree, ['read-tree', baseHead], env);
    git(worktree, ['add', '-A'], env);
    if (git(worktree, ['ls-files', '--stage', '-z'], env).split('\0').some((line) => line.startsWith('160000 '))) throw new Error('Nested repositories or submodules are not recoverable from a binary file patch');
    const patch = git(worktree, ['diff', '--cached', '--binary', '--no-ext-diff', baseHead], env);
    await fs.mkdir(path.dirname(destination), { recursive: true });
    const pending = `${destination}.${process.pid}.tmp`;
    await fs.writeFile(pending, patch, { flag: 'wx', mode: 0o600 });
    await fs.rename(pending, destination);
  } finally { await fs.rm(temp, { recursive: true, force: true }); }
}

export interface ICleanResult { id: string; status: 'candidate' | 'skipped' | 'cleaned' | 'failed'; reason?: string; worktree: string | null; branch: string | null; patchPath: string | null; }

async function canonical(file: string): Promise<string> {
  try { return await fs.realpath(file); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return path.resolve(file); throw error; }
}

async function worktrees(root: string) {
  const records = git(root, ['worktree', 'list', '--porcelain', '-z']).split('\0\0').filter(Boolean);
  return Promise.all(records.map(async (record) => {
    const fields = record.split('\0');
    const file = fields.find((field) => field.startsWith('worktree '))?.slice(9);
    return { path: file ? await canonical(file) : undefined, branch: fields.find((field) => field.startsWith('branch '))?.slice(7), locked: fields.some((field) => field.startsWith('locked')), head: fields.find((field) => field.startsWith('HEAD '))?.slice(5) };
  }));
}

async function eligibility(root: string, run: IFlowRun): Promise<string | null> {
  if (run.cleanedAt) return 'already cleaned';
  if (run.status === 'running' || !run.finishedAt) return 'run is active or has no recorded completion';
  if (!run.branchName || !run.baseHead || !run.worktreePath) return 'legacy run lacks branch/base provenance';
  if (!/^[a-f0-9-]{36}$/i.test(run.id)) return 'run id is not a generated UUID';
  const short = run.id.slice(0, 8);
  if (![ `rods-flow/${short}`, `codex/rods-flow/${short}` ].includes(run.branchName)) return 'branch is not owned by this run';
  const entries = await worktrees(root);
  const expected = await canonical(run.worktreePath);
  const entry = entries.find((item) => item.path === expected);
  if (entry && (entry === entries[0] || entry.path === await canonical(root))) return 'refusing to remove the primary checkout';
  let branchHead: string;
  try { branchHead = git(root, ['rev-parse', '--verify', `refs/heads/${run.branchName}`]).trim(); }
  catch { return entry ? 'owned branch is missing' : 'worktree and branch are already absent'; }
  if (branchHead !== run.baseHead) return 'branch has commits not preserved by a worktree patch';
  if (!entry) {
    try { await fs.lstat(run.worktreePath); return 'unregistered path still exists; ownership cannot be proven'; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    return entries.some((item) => item.branch === `refs/heads/${run.branchName}`) ? 'branch is checked out in another worktree' : null;
  }
  if (entry.locked || entry.branch !== `refs/heads/${run.branchName}` || entry.head !== run.baseHead) return 'worktree is locked, moved or detached';
  const common = await fs.realpath(git(root, ['rev-parse', '--path-format=absolute', '--git-common-dir']).trim());
  const other = await fs.realpath(git(run.worktreePath, ['rev-parse', '--path-format=absolute', '--git-common-dir']).trim());
  if (common !== other) return 'worktree belongs to another repository';
  if (git(run.worktreePath, ['ls-files', '--stage', '-z']).split('\0').some((line) => line.startsWith('160000 '))) return 'initialized or tracked submodules need manual recovery';
  if (git(run.worktreePath, ['ls-files', '--others', '--ignored', '--exclude-standard', '-z'])) return 'ignored files are not covered by the recovery patch';
  return null;
}

export async function cleanFlowRuns(root: string, db: ContextDatabase, projectId: number, apply = false): Promise<ICleanResult[]> {
  const results: ICleanResult[] = [];
  for (const run of db.listFlowRuns(projectId)) {
    const result: ICleanResult = { id: run.id, status: 'skipped', worktree: run.worktreePath, branch: run.branchName, patchPath: run.patchPath };
    results.push(result);
    let lock: string | undefined;
    try {
      const reason = await eligibility(root, run);
      if (reason) { result.reason = reason; continue; }
      result.status = 'candidate';
      if (!apply) continue;
      const recovery = path.join(path.dirname(db.databasePath), 'flow-recovery');
      await fs.mkdir(recovery, { recursive: true });
      const lockPath = path.join(recovery, `${run.id}.lock`);
      await fs.mkdir(lockPath); // An atomic per-run cleanup lock, never removed by a second caller.
      lock = lockPath;
      const recheck = await eligibility(root, run);
      if (recheck) { result.status = 'skipped'; result.reason = recheck; continue; }
      const expected = await canonical(run.worktreePath!);
      const entry = (await worktrees(root)).find((item) => item.path === expected);
      if (entry) {
        const patchPath = path.join(recovery, `${run.id}.patch`);
        await saveFlowPatch(run.worktreePath!, run.baseHead!, patchPath);
        result.patchPath = patchPath;
        // Persist the recovery location before either resource can be removed.
        db.setFlowPatchPath(run.id, patchPath);
        const lastCheck = await eligibility(root, run);
        if (lastCheck) throw new Error(lastCheck);
        git(root, ['worktree', 'remove', '--force', run.worktreePath!]);
      }
      git(root, ['branch', '-D', run.branchName!]);
      db.markFlowCleaned(run.id, result.patchPath ?? undefined);
      result.status = 'cleaned';
    } catch (error) { result.status = 'failed'; result.reason = error instanceof Error ? error.message : String(error); }
    finally { if (lock) await fs.rmdir(lock).catch(() => {}); }
  }
  return results;
}
