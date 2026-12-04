import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { AGENT_TARGET_IDS, loadGovernanceConfig } from './adapters.js';

const model = z.string().trim().max(100).regex(/^(?:[a-z0-9][a-z0-9._:/@-]*)?$/i).optional();

const executionSettings = z.object({
  enabled: z.boolean(),
  models: z.object({
    codex: model,
    claude: model,
    gemini: model
  })
});

export async function readDesktopExecution(root: string) {
  const config = await loadGovernanceConfig(root);
  return {
    enabled: config.escalation?.enabled === true && config.escalation.mode === 'execute',
    models: Object.fromEntries(AGENT_TARGET_IDS.map((agent) => [
      agent, config.targets[agent].execution?.models.simple ?? ''
    ]))
  };
}

export async function configureDesktopExecution(root: string, input: unknown) {
  const { enabled, models } = executionSettings.parse(input);
  const directory = path.join(root, '.ai');
  const configPath = path.join(directory, 'config.json');
  if (!(await fs.lstat(directory)).isDirectory() || !(await fs.lstat(configPath)).isFile()) {
    throw new Error('As regras do projeto precisam estar em um arquivo local .ai/config.json.');
  }
  const original = await fs.readFile(configPath, 'utf8');
  const config = JSON.parse(original);
  config.escalation = { ...config.escalation, enabled: true, mode: enabled ? 'execute' : 'advisory' };
  config.targets ??= {};
  for (const agent of AGENT_TARGET_IDS) {
    const model = models[agent];
    if (!model) continue;
    const target = config.targets[agent] ?? {};
    const execution = target.execution ?? {};
    const previous = execution.models ?? {};
    config.targets[agent] = {
      ...target, enabled: true, execution: {
        ...execution,
        models: { simple: model, medium: previous.medium || model, high: previous.high || model }
      }
    };
  }
  const temp = path.join(directory, `.config-${randomUUID()}.tmp`);
  await fs.writeFile(temp, JSON.stringify(config, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  try {
    if (await fs.readFile(configPath, 'utf8') !== original) throw new Error('As regras mudaram durante a edição. Reabra as configurações e tente novamente.');
    await fs.rename(temp, configPath);
  } finally {
    await fs.rm(temp, { force: true });
  }
  return readDesktopExecution(root);
}
