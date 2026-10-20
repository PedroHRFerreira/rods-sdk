import path from 'node:path';
import type { Command } from 'commander';
import { loadGovernanceConfig, ponytailConflict, setPonytailMode } from '../services/adapters.js';
import type { PonytailMode } from '../services/ponytail-content.js';

export function registerPonytailCommand(program: Command): void {
  program.command('ponytail').argument('<mode>', 'interactive intensity: lite, full or off')
    .option('--root <path>', 'project root', '.').option('--json')
    .description('Change only permanent interactive Ponytail instructions; flow and skills remain independent')
    .action(async (mode: string, options: { root: string; json?: boolean }) => {
      if (!['lite', 'full', 'off'].includes(mode)) throw new Error('Ponytail mode must be lite, full or off');
      const root = path.resolve(options.root);
      const result = await setPonytailMode(root, mode as PonytailMode);
      const warning = await ponytailConflict(root, await loadGovernanceConfig(root));
      const output = { ...result, warning: warning === 'none' ? null : warning, notice: 'Start a new session to discard instructions already loaded in context.' };
      if (options.json) console.log(JSON.stringify(output));
      else {
        console.log(`interactive=${mode} flow=unchanged skills=available`);
        for (const file of result.files) console.log(`file=${file.path} status=${file.status}`);
        if (output.warning) console.error(`warning=${output.warning}`);
        console.log(output.notice);
      }
    });
}
