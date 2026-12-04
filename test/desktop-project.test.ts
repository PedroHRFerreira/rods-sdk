import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { ContextDatabase } from '../src/database/database.js';
import { getDefaultConfig } from '../src/services/config.js';
import {
  applyDesktopWorkspace, cleanupDesktopWorkspace, desktopWorkspacePatch,
  indexDesktopProject, listDesktopProject, prepareDesktopWorkspace, preserveDesktopWorkspacePatch, setupDesktopProject
} from '../src/services/desktop-project.js';
import { sha256 } from '../src/utils/hash.js';

async function fixture(context: { after(cleanup: () => Promise<void>): void }) {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'rods-project-test-'));
  context.after(() => fs.rm(base, { recursive: true, force: true }));
  const root = path.join(base, 'folder "one"');
  await fs.mkdir(root);
  return { base, root, workspace: path.join(base, 'runs') };
}

function git(root: string, ...args: string[]) {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

test('scaffolds a non-Git folder without replacing its rules or versioning local context', async (t) => {
  const { root } = await fixture(t);
  await fs.writeFile(path.join(root, 'AGENTS.md'), '# Local rules\n');
  await fs.writeFile(path.join(root, '.gitignore'), '/existing\n');
  const project = await setupDesktopProject(root);
  assert.equal(project.git, false);
  assert.ok(project.skills.some(({ name }) => name === 'context-search-first'));
  assert.equal(await fs.readFile(path.join(root, 'AGENTS.md'), 'utf8'), '# Local rules\n');
  await assert.rejects(fs.lstat(path.join(root, '.git')), { code: 'ENOENT' });
  const config = JSON.parse(await fs.readFile(path.join(root, '.ai/config.json'), 'utf8'));
  assert.equal(config.project, 'folder _one_');

  const ignore = await fs.readFile(path.join(root, '.gitignore'), 'utf8');
  await setupDesktopProject(root);
  assert.equal(await fs.readFile(path.join(root, '.gitignore'), 'utf8'), ignore);
  git(root, 'init', '--quiet');
  assert.equal(git(root, 'check-ignore', '.context-engine/db/context.db', '.rods/run.json'),
    '.context-engine/db/context.db\n.rods/run.json');
  assert.throws(() => git(root, 'check-ignore', 'AGENTS.md', '.ai/skills/context-search-first/SKILL.md', '.rods/.gitignore'));
});

test('scaffold detects symlink ancestors before writing project rules', async (t) => {
  const { base, root } = await fixture(t);
  const shared = path.join(base, 'shared');
  await fs.mkdir(shared);
  await fs.symlink(shared, path.join(root, '.ai'), 'dir');
  await assert.rejects(setupDesktopProject(root), /link de arquivo/);
  assert.deepEqual(await fs.readdir(shared), []);
  await assert.rejects(fs.lstat(path.join(root, 'AGENTS.md')), { code: 'ENOENT' });
});

test('reports actual project index paths and excludes names of sensitive files', async (t) => {
  const { base, root } = await fixture(t);
  const home = process.env.CONTEXT_ENGINE_HOME;
  process.env.CONTEXT_ENGINE_HOME = path.join(base, 'context');
  t.after(() => {
    if (home === undefined) delete process.env.CONTEXT_ENGINE_HOME;
    else process.env.CONTEXT_ENGINE_HOME = home;
  });
  const db = new ContextDatabase(getDefaultConfig(), { baseDir: root });
  try {
    const project = db.upsertProject('fixture', root);
    for (const file of ['README.md', '.env', 'src/index.ts']) {
      const absolute = path.join(root, file);
      db.replaceChunksForPath(absolute, [{
        projectId: project.id, path: absolute, scope: 'general', kind: 'file', language: 'text',
        startLine: 1, endLine: 1, hash: file, content: 'fixture'
      }]);
    }
  } finally { db.close(); }
  const { index } = await listDesktopProject(root);
  assert.equal(index.status, 'ready');
  assert.deepEqual(index.paths, ['README.md', 'src/index.ts']);
  assert.equal(index.chunks, 3);
});

test('desktop indexing uses the SDK index without reading private project files', async (t) => {
  const { base, root } = await fixture(t);
  const home = process.env.CONTEXT_ENGINE_HOME;
  process.env.CONTEXT_ENGINE_HOME = path.join(base, 'context');
  t.after(() => {
    if (home === undefined) delete process.env.CONTEXT_ENGINE_HOME;
    else process.env.CONTEXT_ENGINE_HOME = home;
  });
  await fs.mkdir(path.join(root, '.codex', 'sessions'), { recursive: true });
  await fs.writeFile(path.join(root, 'README.md'), 'Interface de exemplo para indexar.');
  await fs.writeFile(path.join(root, '.env'), 'local setting');
  await fs.writeFile(path.join(root, '.codex/auth.json'), '{}');
  await fs.writeFile(path.join(root, '.codex/sessions/demo.jsonl'), 'local conversation');
  await fs.writeFile(path.join(root, 'example.txt'), '-----BEGIN RSA PRIVATE KEY-----');
  await fs.symlink(path.join(root, '.env'), path.join(root, 'linked.txt'));
  const { index } = await indexDesktopProject(root);
  assert.equal(index.status, 'ready');
  assert.deepEqual(index.paths, ['README.md']);
});

test('a private snapshot promotes an approved patch without creating Git in the project', async (t) => {
  const { base, root } = await fixture(t);
  await setupDesktopProject(root);
  await fs.writeFile(path.join(root, 'index.html'), 'before\n');
  await fs.writeFile(path.join(root, 'deleted.txt'), 'remove\n');
  await fs.writeFile(path.join(root, '.env'), 'local runtime');
  await fs.writeFile(path.join(root, '.rods/run.json'), 'local context');
  await fs.mkdir(path.join(root, 'node_modules'));
  await fs.writeFile(path.join(root, 'node_modules/unused'), 'dependency');
  await fs.symlink(path.join(root, '.env'), path.join(root, 'linked.txt'));

  // A private storage root can share a parent with the project.
  const run = await prepareDesktopWorkspace(root, base, 'success');
  for (const ignored of ['.env', 'linked.txt', '.rods/run.json', 'node_modules']) {
    await assert.rejects(fs.lstat(path.join(run.worktree, ignored)), { code: 'ENOENT' });
  }
  assert.equal(await fs.readFile(path.join(run.worktree, 'index.html'), 'utf8'), 'before\n');
  await fs.writeFile(path.join(run.worktree, 'index.html'), 'after\n');
  await fs.writeFile(path.join(run.worktree, 'new.txt'), 'new\n');
  await fs.rm(path.join(run.worktree, 'deleted.txt'));
  await fs.writeFile(path.join(root, 'unrelated.txt'), 'keep\n');
  const patch = await desktopWorkspacePatch(run);
  assert.match(patch, /after/);
  assert.equal(await desktopWorkspacePatch(run), patch);
  const result = await applyDesktopWorkspace(run);
  assert.equal(result.applied, true);
  assert.equal(await fs.readFile(path.join(root, 'index.html'), 'utf8'), 'after\n');
  assert.equal(await fs.readFile(path.join(root, 'new.txt'), 'utf8'), 'new\n');
  assert.equal(await fs.readFile(path.join(root, 'unrelated.txt'), 'utf8'), 'keep\n');
  await assert.rejects(fs.lstat(path.join(root, 'deleted.txt')), { code: 'ENOENT' });
  await assert.rejects(fs.lstat(path.join(root, '.git')), { code: 'ENOENT' });
  await cleanupDesktopWorkspace(run);
  assert.equal(await fs.readFile(result.patchPath, 'utf8'), patch);
  await assert.rejects(fs.lstat(run.worktree), { code: 'ENOENT' });
});

test('the review boundary rejects sensitive additions even if an agent staged them', async (t) => {
  const { root, workspace } = await fixture(t);
  const run = await prepareDesktopWorkspace(root, workspace, 'sensitive');
  const secret = '-----BEGIN PRIVATE KEY-----';
  await fs.writeFile(path.join(run.worktree, 'ordinary.txt'), secret);
  git(run.worktree, 'add', 'ordinary.txt');
  await assert.rejects(desktopWorkspacePatch(run), /conteúdo sensível/);
  await assert.rejects(applyDesktopWorkspace(run), /conteúdo sensível/);
  await assert.rejects(fs.lstat(path.join(root, 'ordinary.txt')), { code: 'ENOENT' });
});

test('promotion preserves conflicting local changes and rejects a changed Git branch', async (t) => {
  const { root, workspace } = await fixture(t);
  await fs.writeFile(path.join(root, 'index.html'), 'before\n');
  git(root, 'init', '--quiet', '--initial-branch=main');
  git(root, 'add', 'index.html');
  git(root, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '--quiet', '-m', 'fixture');

  const run = await prepareDesktopWorkspace(root, workspace, 'conflict');
  await fs.writeFile(path.join(run.worktree, 'index.html'), 'agent\n');
  await fs.writeFile(path.join(root, 'index.html'), 'user\n');
  await assert.rejects(applyDesktopWorkspace(run), /arquivo de destino mudou/);
  assert.equal(await fs.readFile(path.join(root, 'index.html'), 'utf8'), 'user\n');
  assert.match(await fs.readFile(run.patchPath, 'utf8'), /agent/);
  git(root, 'checkout', '-b', 'changed');
  await assert.rejects(applyDesktopWorkspace(run), /branch ou o HEAD mudou/);
});

test('a changed patch cannot apply using a previous approval digest', async (t) => {
  const { root, workspace } = await fixture(t);
  const run = await prepareDesktopWorkspace(root, workspace, 'digest');
  const output = path.join(run.worktree, 'output.txt');
  await fs.writeFile(output, 'approved\n');
  const approved = sha256(await desktopWorkspacePatch(run));
  await preserveDesktopWorkspacePatch(run);
  await fs.writeFile(output, 'different\n');
  await assert.rejects(applyDesktopWorkspace(run, approved), /patch aprovado/);
  await assert.rejects(fs.lstat(path.join(root, 'output.txt')), { code: 'ENOENT' });
  assert.match(await fs.readFile(run.patchPath, 'utf8'), /approved/);
  await fs.writeFile(output, 'approved\n');
  assert.equal((await applyDesktopWorkspace(run, approved)).applied, true);
});
