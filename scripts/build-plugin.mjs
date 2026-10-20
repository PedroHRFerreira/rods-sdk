import fs from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { PONYTAIL_SKILLS, PONYTAIL_VERSION, PONYTAIL_COMMIT } from '../dist/services/ponytail-content.js';

const root = new URL('../', import.meta.url);
const pkg = JSON.parse(await fs.readFile(new URL('package.json', root), 'utf8'));
const plugin = new URL('plugins/rods-sdk/', root);
// Keep the existing RODS listing, assets and interfaces when adding generated
// Ponytail skills; a build must not replace the published plugin metadata.
const portable = JSON.parse(await fs.readFile(new URL('plugin.json', plugin), 'utf8'));
const codex = JSON.parse(await fs.readFile(new URL('.codex-plugin/plugin.json', plugin), 'utf8'));
const metadata = { name: 'rods-sdk', version: pkg.version, description: 'Project skills, repository context, and opt-in Ponytail implementation, review and debt.', author: portable.author, homepage: portable.homepage, repository: portable.repository, license: 'MIT' };
await fs.mkdir(new URL('.claude-plugin/', plugin), { recursive: true });
await fs.writeFile(new URL('plugin.json', plugin), JSON.stringify({ ...portable, ...metadata }, null, 2) + '\n');
await fs.writeFile(new URL('.claude-plugin/plugin.json', plugin), JSON.stringify(metadata, null, 2) + '\n');
// Compatibility for Codex hosts predating the portable manifest.
await fs.mkdir(new URL('.codex-plugin/', plugin), { recursive: true });
await fs.writeFile(new URL('.codex-plugin/plugin.json', plugin), JSON.stringify({ ...codex, ...metadata, skills: './skills/' }, null, 2) + '\n');
for (const skill of PONYTAIL_SKILLS) {
  const folder = new URL(`skills/${skill.name}/`, plugin);
  await fs.mkdir(folder, { recursive: true });
  const text = `---\nname: ${skill.name}\ndescription: ${JSON.stringify(skill.description)}\n---\n\n${skill.body}\n\nAdapted from DietrichGebert/ponytail v${PONYTAIL_VERSION}, commit ${PONYTAIL_COMMIT}. MIT; see ../../LICENSE.\n`;
  await fs.writeFile(new URL('SKILL.md', folder), text);
}
await fs.writeFile(new URL('provenance.json', plugin), JSON.stringify({ repository: 'https://github.com/DietrichGebert/ponytail', version: PONYTAIL_VERSION, commit: PONYTAIL_COMMIT, license: 'MIT', adapted: true }, null, 2) + '\n');
const catalogs = new URL('plugins/', root);
await fs.mkdir(new URL('.agents/plugins/', catalogs), { recursive: true });
await fs.writeFile(new URL('.agents/plugins/marketplace.json', catalogs), JSON.stringify({ name: 'rods-sdk', plugins: [{ name: 'rods-sdk', source: { source: 'local', path: './rods-sdk' }, policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' }, category: 'Productivity' }] }, null, 2) + '\n');
await fs.mkdir(new URL('.claude-plugin/', catalogs), { recursive: true });
await fs.writeFile(new URL('.claude-plugin/marketplace.json', catalogs), JSON.stringify({ name: 'rods-sdk', description: metadata.description, owner: { name: 'Rods SDK contributors' }, plugins: [{ name: 'rods-sdk', source: './rods-sdk', description: metadata.description }] }, null, 2) + '\n');
console.log(`Built ${fileURLToPath(plugin)} (${PONYTAIL_SKILLS.length} skills)`);
