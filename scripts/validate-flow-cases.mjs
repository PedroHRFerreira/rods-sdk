import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { FLOW_CASES } from '../benchmarks/flow-cases.mjs';
import { FLOW_REFERENCES, FLOW_REGRESSIONS } from '../benchmarks/flow-references.mjs';

export function acceptanceScript(scenario) {
  return `import assert from 'node:assert/strict';import fs from 'node:fs/promises';import {execFileSync}from 'node:child_process';import path from 'node:path';import{pathToFileURL}from 'node:url';const api=await import(pathToFileURL(path.resolve('module.mjs')).href);\n${scenario.tests}\n`;
}
export async function validateFlowCases() {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'rods-corpus-check-'));
  try {
    for (const scenario of FLOW_CASES) {
      const root = path.join(base, scenario.id); await fs.mkdir(root);
      for (const [file, text] of Object.entries({ 'module.mjs': scenario.source, ...scenario.extra, ...FLOW_REGRESSIONS[scenario.id] })) await fs.writeFile(path.join(root, file), text);
      const acceptance = path.join(base, scenario.id + '.mjs'); await fs.writeFile(acceptance, acceptanceScript(scenario));
      const check = () => spawnSync(process.execPath, [acceptance], { cwd: root, encoding: 'utf8', timeout: 10000 });
      if (check().status === 0) throw new Error(`Acceptance does not detect broken fixture: ${scenario.id}`);
      for (const [file, text] of Object.entries(FLOW_REFERENCES[scenario.id])) await fs.writeFile(path.join(root, file), text);
      const valid = check();
      if (valid.status !== 0) throw new Error(`Reference contradicts acceptance: ${scenario.id}: ${valid.stderr}`);
    }
  } finally { await fs.rm(base, { recursive: true, force: true }); }
}
if (process.argv[1] && path.resolve(process.argv[1]) === new URL(import.meta.url).pathname) {
  await validateFlowCases(); console.log('Six benchmark cases validated offline against broken and reference implementations; model calls=0');
}
