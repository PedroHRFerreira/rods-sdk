import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { TextDecoder } from 'node:util';
import { isSensitiveContext } from '../local/context.js';
import { AGENT_TARGET_IDS } from './adapters.js';
import type { DesktopMaterial } from './desktop-graph.js';

export interface DesktopSkill {
  id: string;
  name: string;
  path: string;
  origin: 'project' | 'personal';
  source: string;
}

interface SkillLocation {
  directory: string;
  source: string;
}

interface SkillEntry {
  skill: DesktopSkill;
  absolute: string;
}

const defaultLocations: readonly (readonly [string, string])[] = [
  ['.ai/skills', 'RODS'],
  ['.agents/skills', 'Agents'],
  ['.codex/skills', 'Codex'],
  ['.claude/skills', 'Claude'],
  ['.gemini/skills', 'Gemini'],
  ['.opencode/skills', 'OpenCode'],
  ['.opencode/skill', 'OpenCode'],
  ['.cursor/skills', 'Cursor'],
  ['.github/skills', 'GitHub']
];
const maxSkills = 256;
const maxEntriesPerLocation = 512;
const maxSkillBytes = 48 * 1024;
const maxMaterialBytes = 64 * 1024;
const excludedDirectories = new Set(['.git', '.ssh', '.gnupg', '.aws', 'node_modules']);

function relativeTo(root: string, file: string): string {
  return path.relative(root, file).split(path.sep).join('/');
}

function isWithin(root: string, file: string): boolean {
  const relative = path.relative(root, file);
  return Boolean(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

async function hasCanonicalPath(root: string, file: string): Promise<boolean> {
  if (!isWithin(root, file) || relativeTo(root, file).split('/').some((part) => excludedDirectories.has(part.toLowerCase()))) {
    return false;
  }
  const canonical = await fs.realpath(file).catch(() => null);
  return canonical !== null && path.relative(file, canonical) === '';
}

async function readKnownText(root: string, file: string, limit: number): Promise<string | null> {
  if (!await hasCanonicalPath(root, file)) return null;
  const stat = await fs.lstat(file).catch(() => null);
  if (!stat?.isFile() || stat.size > limit) return null;
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
  const handle = await fs.open(file, flags).catch(() => null);
  if (!handle) return null;
  try {
    const opened = await handle.stat();
    if (!opened.isFile() || opened.dev !== stat.dev || opened.ino !== stat.ino || opened.size > limit) return null;
    const buffer = Buffer.alloc(limit + 1);
    let received = 0;
    while (received < buffer.length) {
      const { bytesRead } = await handle.read(buffer, received, buffer.length - received, received);
      if (!bytesRead) break;
      received += bytesRead;
    }
    if (received > limit || !await hasCanonicalPath(root, file)) return null;
    const latest = await fs.lstat(file).catch(() => null);
    if (!latest?.isFile() || latest.dev !== opened.dev || latest.ino !== opened.ino) return null;
    const bytes = buffer.subarray(0, received);
    if (bytes.includes(0)) return null;
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return null;
  } finally {
    await handle.close();
  }
}

async function projectLocations(project: string): Promise<SkillLocation[]> {
  const locations = defaultLocations.map(([directory, source]) => ({ directory: path.join(project, directory), source }));
  const raw = await readKnownText(project, path.join(project, '.ai', 'config.json'), 256 * 1024);
  if (!raw) return locations;
  try {
    const config: { targets?: Partial<Record<string, { skillsDir?: unknown }>> } = JSON.parse(raw);
    for (const agent of AGENT_TARGET_IDS) {
      const custom = config.targets?.[agent]?.skillsDir;
      if (typeof custom !== 'string' || !custom.trim()) continue;
      const directory = path.resolve(project, custom);
      if (isWithin(project, directory)) locations.push({ directory, source: agent });
    }
  } catch {
    // A malformed optional config still permits discovery in the established skill directories.
  }
  return locations;
}

function personalLocations(home: string): SkillLocation[] {
  const locations = [
    ...defaultLocations,
    ['.config/opencode/skills', 'OpenCode'],
    ['.config/opencode/skill', 'OpenCode']
  ].map(([directory, source]) => ({ directory: path.join(home, directory), source }));
  if (process.env.CODEX_HOME) {
    const directory = path.resolve(process.env.CODEX_HOME, 'skills');
    if (isWithin(home, directory)) locations.push({ directory, source: 'Codex' });
  }
  return locations;
}

async function findSkills(root: string, origin: DesktopSkill['origin'], locations: SkillLocation[]): Promise<SkillEntry[]> {
  const found = new Map<string, SkillEntry>();
  for (const { directory, source } of locations) {
    if (found.size >= maxSkills) break;
    if (!await hasCanonicalPath(root, directory)) continue;
    let inspected = 0;

    async function scan(folder: string, depth: number): Promise<void> {
      const file = path.join(folder, 'SKILL.md');
      const stats = await fs.lstat(file).catch(() => null);
      if (stats?.isFile() && await hasCanonicalPath(root, file)) {
        const relative = relativeTo(root, file);
        if (!found.has(relative) && !isSensitiveContext({ path: relative, content: '' })) {
          const id = createHash('sha256').update(`${origin}:${relative}`).digest('hex');
          const name = path.basename(folder).slice(0, 120);
          const display = origin === 'project' ? relative : `~/${relative}`;
          found.set(relative, { skill: { id, name, path: display, origin, source }, absolute: file });
        }
        return;
      }
      if (depth === 0) return;

      const children = await fs.opendir(folder).catch(() => null);
      if (!children) return;
      for await (const child of children) {
        if (found.size >= maxSkills || inspected >= maxEntriesPerLocation) break;
        inspected++;
        if (!child.isDirectory() || child.name.startsWith('.')) continue;
        const subfolder = path.join(folder, child.name);
        if (await hasCanonicalPath(root, subfolder)) await scan(subfolder, depth - 1);
      }
    }

    await scan(directory, 3);
  }
  return [...found.values()].sort((a, b) => a.skill.name.localeCompare(b.skill.name) || a.skill.path.localeCompare(b.skill.path));
}

async function discover(root: string) {
  const project = await fs.realpath(path.resolve(root));
  const home = await fs.realpath(os.homedir()).catch(() => null);
  const [projectSkills, personalSkills] = await Promise.all([
    projectLocations(project).then((locations) => findSkills(project, 'project', locations)),
    home ? findSkills(home, 'personal', personalLocations(home)) : []
  ]);
  return { project, home, entries: [...projectSkills, ...personalSkills] };
}

export async function listDesktopSkills(root: string): Promise<DesktopSkill[]> {
  const { entries } = await discover(root);
  return entries.map(({ skill }) => skill);
}

export async function resolveDesktopMaterials(
  root: string,
  materials?: readonly DesktopMaterial[]
): Promise<{ text: string; paths: string[] }> {
  if (!materials?.length) return { text: '', paths: [] };
  const snippets: string[] = [];
  const paths: string[] = [];
  let totalBytes = 0;
  const collection = materials.some((material) => material.kind === 'skill')
    ? await discover(root)
    : null;
  const skills = new Map(collection?.entries.map((entry) => [entry.skill.id, entry]));
  for (const material of materials) {
    let content = material.text;
    let heading = material.kind === 'reminder' ? 'Lembrete' : 'Contexto';
    let source = '';
    if (material.kind === 'skill') {
      const entry = skills.get(material.skillId);
      if (!entry) throw new Error(`A skill anexada “${material.title}” não está disponível na biblioteca.`);
      const directory = entry.skill.origin === 'project' ? collection?.project : collection?.home;
      content = directory ? (await readKnownText(directory, entry.absolute, maxSkillBytes)) ?? undefined : undefined;
      source = entry.skill.path;
      heading = 'Skill';
    }
    if (!content?.trim()) throw new Error(`Não foi possível ler o material “${material.title}”.`);
    const snippet = `### ${heading}: ${material.title}${source ? ` (${source})` : ''}\n${content}`;
    if (isSensitiveContext({ path: source, content: snippet })) {
      throw new Error('Um material do cartão contém conteúdo sensível.');
    }
    totalBytes += Buffer.byteLength(snippet) + 2;
    if (totalBytes > maxMaterialBytes) throw new Error('Os materiais do cartão excedem o limite de contexto.');
    snippets.push(snippet);
    if (source && !paths.includes(source)) paths.push(source);
  }
  return { text: snippets.join('\n\n'), paths };
}
