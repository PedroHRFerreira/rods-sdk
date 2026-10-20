import fs from 'node:fs/promises';
import path from 'node:path';
import { PONYTAIL_FULL, PONYTAIL_LITE, type PonytailMode } from './ponytail-content.js';

export const PONYTAIL_START = '<!-- rods:ponytail:start -->';
export const PONYTAIL_END = '<!-- rods:ponytail:end -->';
const BLOCK = /(?:\n|^)<!-- rods:ponytail:start -->\n([\s\S]*?)<!-- rods:ponytail:end -->(?:\n|$)/g;

function managedBlock(text: string): RegExpMatchArray | undefined {
  const matches = [...text.matchAll(BLOCK)];
  if (matches.length > 1 || (text.includes(PONYTAIL_START) || text.includes(PONYTAIL_END)) && matches.length !== 1) {
    throw new Error('Malformed or duplicate Rods Ponytail block; preserve the file and repair its delimiters first');
  }
  return matches[0];
}

export function renderPonytailBlock(mode: PonytailMode): string {
  return mode === 'off' ? '' : `\n${PONYTAIL_START}\n${mode === 'full' ? PONYTAIL_FULL : PONYTAIL_LITE}\n${PONYTAIL_END}\n`;
}

export function updatePonytailBlock(text: string, mode: PonytailMode): string {
  const match = managedBlock(text);
  return match ? text.slice(0, match.index) + renderPonytailBlock(mode) + text.slice(match.index! + match[0].length) : text + renderPonytailBlock(mode);
}

async function readInstructions(file: string): Promise<string> {
  try {
    const stat = await fs.lstat(file);
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error(`Refusing to rewrite non-regular instruction file: ${file}`);
    return await fs.readFile(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return '';
    throw error;
  }
}

export async function syncPonytailInstructions(root: string, target: 'codex' | 'claude', mode: PonytailMode) {
  const file = path.join(root, target === 'codex' ? 'AGENTS.md' : 'CLAUDE.md');
  const before = await readInstructions(file);
  const after = updatePonytailBlock(before, mode);
  if (before === after) return { path: file, status: 'skipped' as const };
  await fs.writeFile(file, after);
  return { path: file, status: before ? 'overwritten' as const : 'created' as const };
}

export async function validatePonytailProjection(root: string, target: 'codex' | 'claude', mode: PonytailMode): Promise<void> {
  const file = path.join(root, target === 'codex' ? 'AGENTS.md' : 'CLAUDE.md');
  updatePonytailBlock(await readInstructions(file), mode);
}

// Empty only our marked bodies while a CLI loads project instructions. Restore
// through the surviving delimiters so agent edits outside the block are kept.
export async function withoutInteractivePonytail<T>(root: string, action: () => Promise<T>): Promise<T> {
  const saved: Array<{ file: string; body: string }> = [];
  try {
    for (const name of ['AGENTS.md', 'CLAUDE.md']) {
      const file = path.join(root, name);
      const text = await readInstructions(file);
      const match = managedBlock(text);
      if (!match) continue;
      const body = match[1]!;
      saved.push({ file, body });
      await fs.writeFile(file, text.slice(0, match.index) + match[0].replace(body, '') + text.slice(match.index! + match[0].length));
    }
    return await action();
  } finally {
    const errors: string[] = [];
    for (const { file, body } of saved) {
      try {
        const text = await readInstructions(file);
        const match = managedBlock(text);
        if (!match || match[1] !== '') throw new Error('agent removed or modified the reserved block');
        const restored = match[0].replace(PONYTAIL_END, body + PONYTAIL_END);
        await fs.writeFile(file, text.slice(0, match.index) + restored + text.slice(match.index! + match[0].length));
      } catch (error) { errors.push(`${file}: ${error instanceof Error ? error.message : String(error)}`); }
    }
    if (errors.length) throw new Error(`Could not restore Ponytail instructions; worktree preserved: ${errors.join('; ')}`);
  }
}
