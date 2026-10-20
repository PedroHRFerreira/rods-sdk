import fs from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import path from 'node:path';
import { Tiktoken } from 'js-tiktoken/lite';
import ranks from 'js-tiktoken/ranks/o200k_base';
import { PONYTAIL_SKILLS, PONYTAIL_VERSION, PONYTAIL_COMMIT, ponytailFlowInstructions } from '../dist/services/ponytail-content.js';
import { renderPonytailBlock } from '../dist/services/ponytail.js';

const require = createRequire(import.meta.url);
const tokenizerVersion = JSON.parse(await fs.readFile(path.join(path.dirname(require.resolve('js-tiktoken')), '..', 'package.json'), 'utf8')).version;
const enc = new Tiktoken(ranks);
const measure = (text) => ({ tokens: enc.encode(text).length, characters: text.length, sha256: createHash('sha256').update(text).digest('hex') });
const plugin = new URL('../plugins/rods-sdk/', import.meta.url);
const bodies = [];
for (const skill of PONYTAIL_SKILLS) {
  const text = await fs.readFile(new URL(`skills/${skill.name}/SKILL.md`, plugin), 'utf8');
  const match = text.match(/^---\nname: ([^\n]+)\ndescription: ("[^\n]+")\n---\n\n([\s\S]*)$/);
  if (!match || match[1] !== skill.name || JSON.parse(match[2]) !== skill.description || !match[3].startsWith(skill.body)) throw new Error(`Stale or malformed plugin skill: ${skill.name}; run npm run build`);
  bodies.push({ name: skill.name, body: measure(match[3]) });
}
const targets = ['codex', 'claude'].map((target) => {
  // Model the documented name/description/path fields. Host wrappers and list
  // truncation are not observable from these files and are explicitly excluded.
  const metadataText = PONYTAIL_SKILLS.map((skill) => `${target === 'codex' ? '$' : '/'}rods-sdk:${skill.name}: ${skill.description}${target === 'codex' ? ` (file: plugins/rods-sdk/skills/${skill.name}/SKILL.md)` : ''}`).join('\n');
  const metadata = measure(metadataText);
  return { target, metadata, skillBodies: bodies, interactive: Object.fromEntries(['off', 'lite', 'full'].map((mode) => [mode, { permanentText: measure(renderPonytailBlock(mode)), metadataTokens: metadata.tokens }])) };
});
const output = {
  kind: 'offline-text-count', tokenizer: 'js-tiktoken', tokenizerVersion, encoding: 'o200k_base',
  ponytail: { version: PONYTAIL_VERSION, commit: PONYTAIL_COMMIT }, targets,
  flow: { develop: measure(ponytailFlowInstructions()), patch: measure(ponytailFlowInstructions()), review: measure(ponytailFlowInstructions(true)) },
  limitations: ['Counts exact shipped bodies/blocks and modeled discovery metadata, not host-private prompt framing.', 'Claude values are comparable text estimates using o200k_base, not Claude tokenizer or billing counts.', 'Targets are separate; do not add AGENTS.md and CLAUDE.md counts together.', 'An invoked skill can remain in session context; on-demand does not imply zero cost in later turns.']
};
const json = JSON.stringify(output, null, 2) + '\n';
const outputIndex = process.argv.indexOf('--output');
if (outputIndex !== -1) {
  if (!process.argv[outputIndex + 1]) throw new Error('--output requires a path');
  await fs.mkdir(path.dirname(process.argv[outputIndex + 1]), { recursive: true });
  await fs.writeFile(process.argv[outputIndex + 1], json);
}
process.stdout.write(json);
