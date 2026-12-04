import { configureDesktopExecution, readDesktopExecution } from '../services/desktop-execution.js';
import { indexDesktopProject, listDesktopProject, setupDesktopProject } from '../services/desktop-project.js';

import { listDesktopSkills } from '../services/desktop-library.js';

try {
  const [, , operation, root, payload] = process.argv;
  if (!root || !['setup', 'list', 'configure', 'index'].includes(operation)) throw new Error('Operação de projeto inválida.');
  if (operation === 'configure') {
    process.stdout.write(JSON.stringify(await configureDesktopExecution(root, JSON.parse(payload))));
  } else {
    const inspect = operation === 'setup' ? setupDesktopProject : operation === 'index' ? indexDesktopProject : listDesktopProject;
    const project = await inspect(root);
    process.stdout.write(JSON.stringify({
      ...project, skills: await listDesktopSkills(root), execution: await readDesktopExecution(root)
    }));
  }
} catch (error) {
  process.stderr.write(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
