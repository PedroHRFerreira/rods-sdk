import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { IShortcut } from '../database/database.js';
import { sha256 } from '../utils/hash.js';
import { buildIgnoreFilter } from '../utils/ignore.js';

export async function scanShortcuts(root: string): Promise<IShortcut[]> {
  const output = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '-z'], { cwd: root, encoding: 'utf8', maxBuffer: 20 * 1024 * 1024 });
  const ignore = buildIgnoreFilter(root);
  const rows: IShortcut[] = [];
  const occurrences = new Map<string, number>();
  // Reconcile only after this entire scan resolves. A read failure must never
  // make unvisited files look like deleted debt.
  for (const file of [...new Set(output.split('\0').filter(Boolean))]) {
    const absolute = path.resolve(root, file);
    const relative = path.relative(root, absolute);
    if (relative.startsWith(`..${path.sep}`) || relative === '..' || path.isAbsolute(relative)) throw new Error(`Unsafe Git path: ${file}`);
    if (ignore.shouldIgnore(absolute)) continue;
    let bytes: Buffer;
    try {
      const stat = await fs.lstat(absolute);
      if (!stat.isFile() || stat.isSymbolicLink()) continue;
      bytes = await fs.readFile(absolute);
    } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue; throw error; }
    if (bytes.includes(0)) continue;
    for (const [index, line] of bytes.toString('utf8').split(/\r?\n/).entries()) {
      const match = line.match(/^\s*(?:\/\/|#|\/\*+|\*|<!--)\s*(shortcut|ponytail):\s*(.+?)(?:\s*\*\/|\s*-->)?\s*$/);
      if (!match || /^(?:keyboard|keybinding)\b/i.test(match[2]!)) continue;
      const comment = match[2]!.trim();
      const comma = comment.indexOf(',');
      const ceiling = (comma === -1 ? comment : comment.slice(0, comma)).trim();
      const upgrade = comma === -1 ? null : comment.slice(comma + 1).trim() || null;
      const identity = `${file}\0${match[1]}\0${comment}`;
      const occurrence = occurrences.get(identity) ?? 0;
      occurrences.set(identity, occurrence + 1);
      rows.push({ key: sha256(`${identity}\0${occurrence}`), file: file.split(path.sep).join('/'), line: index + 1, marker: match[1]!, comment, ceiling, upgrade, noTrigger: !upgrade });
    }
  }
  return rows;
}
