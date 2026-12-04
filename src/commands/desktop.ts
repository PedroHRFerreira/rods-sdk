import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import type { Command } from 'commander';

const require = createRequire(import.meta.url);

export function registerDesktopCommand(program: Command): void {
  program
    .command('desktop')
    .description('Open the RODS Flow desktop app')
    .option('--fullscreen', 'open in fullscreen')
    .action(async ({ fullscreen }: { fullscreen?: boolean }) => {
      let executable: string;
      try {
        executable = require('electron');
      } catch (error) {
        throw new Error('Não foi possível abrir o Electron. Instale o rods-sdk com as dependências opcionais usando Node.js 22.12 ou superior.', { cause: error });
      }
      const entry = fileURLToPath(new URL('../../desktop/main.cjs', import.meta.url));
      const env = {
        ...process.env,
        RODS_DESKTOP_NODE: process.execPath,
        ...(fullscreen ? { RODS_DESKTOP_FULLSCREEN: '1' } : {})
      };
      await new Promise<void>((resolve, reject) => {
        const app = spawn(executable, [entry], { env, stdio: 'ignore', detached: true });
        app.once('error', reject);
        app.once('spawn', () => {
          app.unref();
          resolve();
        });
      });
    });
}
