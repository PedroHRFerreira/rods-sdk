import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { ContextDatabase } from '../database/database.js';
import { IndexerService } from './indexer.js';
import { isSensitiveContext } from '../local/context.js';
import { sha256 } from '../utils/hash.js';
import { buildIgnoreFilter } from '../utils/ignore.js';
import { getConfigPath, getContextHome, resolveConfiguredPath, toPosixPath } from '../utils/paths.js';
import { getDefaultConfig, loadConfig } from './config.js';
import { initProject } from './scaffold.js';

export interface DesktopProjectOverview {
  root: string;
  git: boolean;
  skills: Array<{ name: string; path: string }>;
  index: {
    status: 'ready' | 'empty' | 'unavailable';
    files: number;
    chunks: number;
    paths: string[];
  };
}

export interface DesktopWorkspace {
  root: string;
  worktree: string;
  patchPath: string;
  baseline: string;
  storageRoot: string;
  sourceHead?: string;
  sourceBranch?: string;
}

interface FileFingerprint {
  hash: string;
  executable: boolean;
}

interface WorkspaceManifest {
  files: Record<string, FileFingerprint>;
  gitFileHash: string;
  gitConfigHash: string;
}

const GENERATED_RULES = ['/.rods/*', '!/.rods/.gitignore', '/.context-engine/'];
const PRIVATE_DIRECTORIES = new Set(['.git', '.context-engine', '.ssh', '.gnupg', '.aws', '.kube']);
const MAX_FILE_BYTES = 8 * 1024 * 1024;
const MAX_SNAPSHOT_BYTES = 256 * 1024 * 1024;
const MAX_FILES = 10000;
const ENV = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
const GIT_ENV = {
  ...ENV,
  GIT_CONFIG_GLOBAL: os.devNull,
  GIT_CONFIG_SYSTEM: os.devNull,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_LITERAL_PATHSPECS: '1',
  GIT_TERMINAL_PROMPT: '0'
};

function git(cwd: string, args: string[], input?: Buffer): string {
  return execFileSync('git', [
    '-c', `core.hooksPath=${os.devNull}`, '-c', 'core.fsmonitor=false', '-c', 'core.autocrlf=false',
    ...args
  ], {
    cwd, input, env: GIT_ENV, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024,
    stdio: ['pipe', 'pipe', 'pipe']
  });
}

async function exists(target: string) {
  try { return await fs.lstat(target); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

function inside(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}

function safeRelative(file: string): boolean {
  return Boolean(file) && !path.isAbsolute(file) && !/[\\\x00-\x1f\x7f]/.test(file)
    && file.split('/').every((part) => part && part !== '.' && part !== '..');
}

async function inspect(root: string, file: string) {
  if (!safeRelative(file)) throw new Error('O projeto contém um caminho inválido.');
  let current = root;
  const segments = file.split('/');
  for (const [index, segment] of segments.entries()) {
    current = path.join(current, segment);
    const entry = await exists(current);
    if (!entry) return null;
    if (entry.isSymbolicLink() || (entry.isFile() && entry.nlink > 1)) {
      throw new Error('O projeto contém um link de arquivo incompatível com esta operação.');
    }
    if (index < segments.length - 1 && !entry.isDirectory()) {
      throw new Error('Um caminho do projeto deixou de ser um diretório.');
    }
    if (index === segments.length - 1) return entry;
  }
  return null;
}

function gitRoot(root: string): boolean {
  try {
    return path.relative(root, git(root, ['rev-parse', '--show-toplevel']).trim()) === '';
  } catch {
    return false;
  }
}

async function canonicalFolder(input: string) {
  const root = await fs.realpath(path.resolve(input));
  if (!(await fs.stat(root)).isDirectory()) throw new Error('Selecione uma pasta de projeto.');
  return root;
}

async function contextDatabasePath(root: string): Promise<string> {
  const config = (await exists(getConfigPath(root)))?.isFile() ? loadConfig(root) : getDefaultConfig();
  return resolveConfiguredPath(config.database, root);
}

async function readIndex(root: string): Promise<DesktopProjectOverview['index']> {
  const empty = { status: 'empty', files: 0, chunks: 0, paths: [] } as const;
  try {
    const databasePath = await contextDatabasePath(root);
    if (!(await exists(databasePath))?.isFile()) return { ...empty, paths: [] };
    const database = new Database(databasePath, { readonly: true, fileMustExist: true });
    try {
      // Project ids may be absent on chunks ingested before a folder was registered.
      // Prefer scoped ids. Include older unassigned chunks only under this exact tree.
      const query = `FROM chunks c LEFT JOIN projects p ON p.id = c.projectId
        WHERE (p.root = @root OR p.id IS NULL)
          AND substr(c.path, 1, length(@prefix)) = @prefix`;
      const bindings = { root, prefix: root.endsWith(path.sep) ? root : root + path.sep };
      const counts = database.prepare(`SELECT COUNT(DISTINCT c.path) AS files, COUNT(*) AS chunks ${query}`)
        .get(bindings) as { files: number; chunks: number };
      const records = database.prepare(`SELECT DISTINCT c.path AS path ${query} ORDER BY c.path LIMIT 100`)
        .all(bindings) as Array<{ path: string }>;
      const paths = records.map((item) => toPosixPath(path.relative(root, item.path)))
        .filter((item) => safeRelative(item) && !privateFile(item) && !isSensitiveContext({ path: item, content: '' }));
      return { status: counts.chunks ? 'ready' : 'empty', ...counts, paths };
    } finally {
      database.close();
    }
  } catch {
    return { status: 'unavailable', files: 0, chunks: 0, paths: [] };
  }
}

export async function listDesktopProject(input: string): Promise<DesktopProjectOverview> {
  const root = await canonicalFolder(input);
  const directory = path.join(root, '.ai', 'skills');
  const skills: DesktopProjectOverview['skills'] = [];
  if ((await inspect(root, '.ai/skills'))?.isDirectory()) {
    for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
      if (!entry.isDirectory() || !safeRelative(entry.name)) continue;
      const skill = `.ai/skills/${entry.name}/SKILL.md`;
      if ((await exists(path.join(root, skill)))?.isFile()) skills.push({ name: entry.name, path: skill });
    }
  }
  skills.sort((left, right) => left.name.localeCompare(right.name));
  return { root, git: gitRoot(root), skills, index: await readIndex(root) };
}

export async function indexDesktopProject(input: string): Promise<DesktopProjectOverview> {
  const root = await canonicalFolder(input);
  await inspect(root, '.gitignore');
  const config = loadConfig(root);
  const allowed = await safeInputs(root, await readConfiguredDatabasePath(root));
  const db = new ContextDatabase(config, { baseDir: root });
  try {
    const projects = db.listProjects();
    if (!projects.some((project) => project.root === root)) {
      const name = path.basename(root);
      db.upsertProject(projects.some((project) => project.name === name)
        ? name + '-' + sha256(root).slice(0, 12)
        : name, root);
    }
    const result = await new IndexerService(db, config).ingestPath(root, {
      projectRoot: root,
      maxBytes: MAX_FILE_BYTES,
      include: (file) => allowed(toPosixPath(path.relative(root, file))),
      acceptContent: (file, content) => !isSensitiveContext({ path: file, content })
    });
    if (result.failed) throw new Error(`O índice foi atualizado, mas ${result.failed} arquivo(s) não puderam ser lidos.`);
  } finally {
    db.close();
  }
  return listDesktopProject(root);
}

function escapedGitignore(file: string): string {
  return file.replace(/[\\*?\[\] !#]/g, '\\$&');
}

async function ignoreGeneratedContext(root: string) {
  const rules = [...GENERATED_RULES];
  const appContext = getContextHome(root);
  if (appContext !== root && inside(root, appContext)) {
    rules.push('/' + escapedGitignore(toPosixPath(path.relative(root, appContext))) + '/');
  }
  let databasePath: string | undefined;
  try { databasePath = await contextDatabasePath(root); }
  catch { /* A broken Context Engine configuration is reported by the overview. */ }
  if (databasePath && inside(root, databasePath)) {
    const file = escapedGitignore(toPosixPath(path.relative(root, databasePath)));
    rules.push('/' + file, '/' + file + '-wal', '/' + file + '-shm', '/' + file + '-journal');
  }
  const ignorePath = path.join(root, '.gitignore');
  const previous = (await inspect(root, '.gitignore')) ? await fs.readFile(ignorePath, 'utf8') : '';
  const current = new Set(previous.split(/\r?\n/));
  const missing = [...new Set(rules)].filter((rule) => !current.has(rule));
  if (!missing.length) return;
  const separator = previous.endsWith('\n') || !previous ? '' : '\n';
  await fs.appendFile(ignorePath, separator + '# RODS: dados de execução e contexto locais\n' + missing.join('\n') + '\n');
}

export async function setupDesktopProject(input: string): Promise<DesktopProjectOverview> {
  const root = await canonicalFolder(input);
  await inspect(root, 'package.json');
  await inspect(root, '.gitignore');
  const projectName = path.basename(root).replace(/[^\p{L}\p{N}._ -]/gu, '_') || 'projeto';
  const preview = await initProject(root, { projectName, dryRun: true });
  for (const file of preview) await inspect(root, toPosixPath(path.relative(root, file.path)));
  // Existing governance is preserved by initProject. Validate its shape before
  // creating files so malformed metadata cannot leave a partial scaffold.
  const configFile = path.join(root, '.ai', 'config.json');
  if (await exists(configFile)) {
    const config: unknown = JSON.parse(await fs.readFile(configFile, 'utf8'));
    if (!config || typeof config !== 'object' || Array.isArray(config)) {
      throw new Error('O arquivo .ai/config.json precisa conter um objeto JSON.');
    }
  }
  await initProject(root, { projectName });
  await ignoreGeneratedContext(root);
  return listDesktopProject(root);
}

function privateFile(relative: string): boolean {
  const parts = relative.toLowerCase().split('/');
  return parts.some((part) => PRIVATE_DIRECTORIES.has(part))
    || ['auth.json', '.credentials.json', 'credentials.json', 'cookies.sqlite'].includes(parts.at(-1) ?? '')
    || parts.some((part, index) => (part === '.codex' || part === '.claude')
      && ['sessions', 'archived_sessions', 'projects', 'history.jsonl', 'logs'].includes(parts[index + 1]))
    || (parts[0] === '.rods' && relative !== '.rods/.gitignore');
}

async function safeInputs(root: string, databasePath: string | undefined) {
  const contextHome = getContextHome(root);
  const ignored = buildIgnoreFilter(root);
  return (file: string) => {
    if (!safeRelative(file) || privateFile(file) || isSensitiveContext({ path: file, content: '' })) return false;
    const absolute = path.join(root, file);
    if (contextHome !== root && inside(contextHome, absolute)) return false;
    if (databasePath && [databasePath, databasePath + '-wal', databasePath + '-shm', databasePath + '-journal'].includes(absolute)) return false;
    return !ignored.shouldIgnore(absolute);
  };
}

async function sourceFingerprint(root: string, relative: string) {
  const stat = await inspect(root, relative);
  if (!stat) return null;
  if (!stat.isFile() || stat.size > MAX_FILE_BYTES) throw new Error('Um arquivo do projeto mudou de tipo ou excedeu o limite de cópia.');
  const contents = await fs.readFile(path.join(root, relative));
  return { hash: sha256(contents), executable: Boolean(stat.mode & 0o111), contents };
}

async function readConfiguredDatabasePath(root: string): Promise<string | undefined> {
  try { return await contextDatabasePath(root); }
  catch { return undefined; }
}

function sourceGitState(root: string): Pick<DesktopWorkspace, 'sourceHead' | 'sourceBranch'> {
  if (!gitRoot(root)) return {};
  const sourceBranch = git(root, ['branch', '--show-current']).trim();
  let sourceHead: string;
  try { sourceHead = git(root, ['rev-parse', '--verify', 'HEAD']).trim(); }
  catch {
    // Git projects can be opened before their first commit.
    sourceHead = '';
  }
  return { sourceHead, sourceBranch };
}

export async function prepareDesktopWorkspace(input: string, workspace: string, runId: string): Promise<DesktopWorkspace> {
  if (!/^[A-Za-z0-9_-]{1,80}$/.test(runId)) throw new Error('Identificador de execução inválido.');
  const root = await canonicalFolder(input);
  await inspect(root, '.gitignore');
  await fs.mkdir(workspace, { recursive: true, mode: 0o700 });
  const storageRoot = await canonicalFolder(workspace);
  const directory = await fs.mkdtemp(path.join(storageRoot, `desktop-run-${runId}-`));
  const worktree = path.join(directory, 'workspace');
  const patchPath = path.join(directory, 'changes.patch');

  try {
    await fs.mkdir(worktree, { mode: 0o700 });
    const sourceGit = path.join(directory, 'git');
    git(worktree, ['init', '--quiet', '--template=', '--initial-branch=main', `--separate-git-dir=${sourceGit}`]);
    const source = sourceGitState(root);
    const excludedDirectory = inside(root, storageRoot) && storageRoot !== root ? storageRoot : directory;
    const ignoreStorage = inside(root, excludedDirectory)
      ? ['--exclude=/' + escapedGitignore(toPosixPath(path.relative(root, excludedDirectory))) + '/']
      : [];
    const files = source.sourceHead !== undefined
      ? git(root, ['ls-files', '--cached', '--others', '--exclude-standard', ...ignoreStorage, '-z'])
      : git(root, [`--git-dir=${sourceGit}`, `--work-tree=${root}`, 'ls-files', '--others', '--exclude-standard', ...ignoreStorage, '-z']);

    const allowed = await safeInputs(root, await readConfiguredDatabasePath(root));
    const fingerprints = Object.create(null) as Record<string, FileFingerprint>;
    let total = 0;
    let fileCount = 0;
    for (const file of new Set(files.split('\0'))) {
      if (!allowed(file) || inside(excludedDirectory, path.join(root, file))) continue;
      let candidate;
      try { candidate = await sourceFingerprint(root, file); }
      catch { continue; }
      if (!candidate || isSensitiveContext({ path: file, content: candidate.contents.toString('utf8') })) continue;
      total += candidate.contents.length;
      if (++fileCount > MAX_FILES || total > MAX_SNAPSHOT_BYTES) {
        throw new Error('O conteúdo versionável do projeto excede o limite da cópia de trabalho.');
      }
      const destination = path.join(worktree, file);
      await fs.mkdir(path.dirname(destination), { recursive: true });
      await fs.writeFile(destination, candidate.contents, { mode: candidate.executable ? 0o755 : 0o644 });
      fingerprints[file] = { hash: candidate.hash, executable: candidate.executable };
    }
    git(worktree, ['add', '--all', '--force', '--', '.']);
    git(worktree, ['-c', 'user.name=RODS Flow', '-c', 'user.email=flow@rods.local',
      '-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '--no-verify', '--quiet', '-m', 'RODS Flow workspace baseline']);
    const baseline = git(worktree, ['rev-parse', 'HEAD']).trim();
    const manifest: WorkspaceManifest = {
      files: fingerprints,
      gitFileHash: sha256(await fs.readFile(path.join(worktree, '.git'))),
      gitConfigHash: sha256(await fs.readFile(path.join(sourceGit, 'config')))
    };
    await fs.writeFile(path.join(directory, 'baseline.json'), JSON.stringify(manifest), { mode: 0o600 });
    return { root, worktree, patchPath, baseline, storageRoot, ...source };
  } catch (error) {
    await fs.rm(directory, { recursive: true, force: true });
    throw error;
  }
}

function workspaceDirectory(state: DesktopWorkspace): string {
  const directory = path.dirname(state.worktree);
  if (path.dirname(directory) !== state.storageRoot || !path.basename(directory).startsWith('desktop-run-')
      || path.basename(state.worktree) !== 'workspace' || state.patchPath !== path.join(directory, 'changes.patch')
      || !/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(state.baseline)
      || inside(directory, state.root)) {
    throw new Error('O diretório da execução é inválido.');
  }
  return directory;
}

async function stageSafeChanges(state: DesktopWorkspace): Promise<string[]> {
  const directory = workspaceDirectory(state);
  if (await fs.realpath(state.worktree) !== state.worktree || await fs.realpath(directory) !== directory) {
    throw new Error('A cópia de trabalho mudou de localização.');
  }

  const { worktree, baseline } = state;
  await inspect(worktree, '.gitignore');
  const manifest = JSON.parse(await fs.readFile(path.join(directory, 'baseline.json'), 'utf8')) as WorkspaceManifest;
  if (!(await inspect(worktree, '.git'))?.isFile() || !(await inspect(directory, 'git/config'))?.isFile()
      || sha256(await fs.readFile(path.join(worktree, '.git'))) !== manifest.gitFileHash
      || sha256(await fs.readFile(path.join(directory, 'git', 'config'))) !== manifest.gitConfigHash
      || await exists(path.join(directory, 'git', 'objects', 'info', 'alternates'))) {
    throw new Error('Os metadados da cópia de trabalho foram alterados.');
  }
  if (git(worktree, ['rev-parse', 'HEAD']).trim() !== baseline) {
    throw new Error('O HEAD da cópia de trabalho mudou. Entregue as alterações sem criar commits no quadro.');
  }
  // Reset only the index, keeping disk edits. A subprocess may have staged
  // files itself before returning to RODS.
  git(worktree, ['read-tree', baseline]);
  const candidates = git(worktree, ['ls-files', '--cached', '--others', '--exclude-standard', '-z']).split('\0').filter(Boolean);
  const allowed = await safeInputs(worktree, undefined);
  const index = manifest.files;
  const approvedPaths = [];
  for (const file of new Set(candidates)) {
    if (!allowed(file) && !Object.hasOwn(index, file)) {
      throw new Error('A execução produziu um arquivo protegido ou com caminho inválido.');
    }
    const candidate = await sourceFingerprint(worktree, file);
    if (candidate && isSensitiveContext({ path: file, content: candidate.contents.toString('utf8') })) {
      throw new Error('A execução produziu conteúdo sensível. Nenhuma alteração foi aplicada.');
    }
    approvedPaths.push(file);
  }
  if (approvedPaths.length) {
    git(worktree, ['add', '-A', '-f', '--pathspec-from-file=-', '--pathspec-file-nul'], Buffer.from(approvedPaths.join('\0') + '\0'));
  }
  return git(worktree, ['diff', '--cached', '--name-only', '--no-renames', '-z', baseline]).split('\0').filter(Boolean);
}

function workspaceDiff(worktree: string, baseline: string) {
  return git(worktree, ['diff', '--cached', '--binary', '--no-color', '--no-ext-diff', '--no-textconv', '--no-renames', baseline]);
}

export async function desktopWorkspacePatch(state: DesktopWorkspace): Promise<string> {
  await stageSafeChanges(state);
  return workspaceDiff(state.worktree, state.baseline);
}

async function writeWorkspacePatch(state: DesktopWorkspace, patch: string) {
  const directory = workspaceDirectory(state);
  const temp = path.join(directory, `patch-${randomUUID()}.tmp`);
  await fs.writeFile(temp, patch, { mode: 0o600, flag: 'wx' });
  try { await fs.rename(temp, state.patchPath); }
  finally { await fs.rm(temp, { force: true }); }
}

export async function preserveDesktopWorkspacePatch(state: DesktopWorkspace): Promise<string> {
  const patch = await desktopWorkspacePatch(state);
  await writeWorkspacePatch(state, patch);
  return state.patchPath;
}

export async function applyDesktopWorkspace(state: DesktopWorkspace, expectedPatchHash?: string): Promise<{ applied: boolean; patchPath: string }> {
  const directory = workspaceDirectory(state);
  const modified = await stageSafeChanges(state);
  const patch = workspaceDiff(state.worktree, state.baseline);
  if (expectedPatchHash !== undefined && sha256(patch) !== expectedPatchHash) {
    throw new Error('As alterações da cópia de trabalho já não correspondem ao patch aprovado.');
  }
  await writeWorkspacePatch(state, patch);

  if (await fs.realpath(state.root) !== state.root) throw new Error('A pasta original mudou de localização.');
  const current = sourceGitState(state.root);
  if (state.sourceHead !== current.sourceHead || state.sourceBranch !== current.sourceBranch) {
    throw new Error('A branch ou o HEAD mudou durante a execução. O patch foi preservado.');
  }
  if (!modified.length) return { applied: false, patchPath: state.patchPath };

  const manifest = JSON.parse(await fs.readFile(path.join(directory, 'baseline.json'), 'utf8')) as WorkspaceManifest;
  const baseline = manifest.files;
  await inspect(state.root, '.gitignore');
  const allowed = await safeInputs(state.root, await readConfiguredDatabasePath(state.root));
  for (const file of modified) {
    if (!allowed(file) && !Object.hasOwn(baseline, file)) throw new Error('O patch afeta um caminho protegido.');
    const currentFile = await sourceFingerprint(state.root, file);
    const original = Object.hasOwn(baseline, file) ? baseline[file] : null;
    if (currentFile?.hash !== original?.hash || currentFile?.executable !== original?.executable) {
      throw new Error('Um arquivo de destino mudou durante a execução. O patch foi preservado.');
    }
  }
  const source = [`--git-dir=${path.join(directory, 'git')}`, `--work-tree=${state.root}`];
  try {
    git(state.root, [...source, 'apply', '--check', state.patchPath]);
    git(state.root, [...source, 'apply', state.patchPath]);
  } catch {
    throw new Error('O patch não se aplica à pasta original. O patch foi preservado.');
  }
  return { applied: true, patchPath: state.patchPath };
}

export async function cleanupDesktopWorkspace(state: DesktopWorkspace): Promise<void> {
  const directory = workspaceDirectory(state);
  if (await fs.realpath(directory) !== directory) throw new Error('O diretório da execução mudou de localização.');
  await fs.rm(state.worktree, { recursive: true, force: true });
  await fs.rm(path.join(directory, 'git'), { recursive: true, force: true });
  await fs.rm(path.join(directory, 'baseline.json'), { force: true });
}
