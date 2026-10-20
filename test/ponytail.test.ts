import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { execFileSync } from 'node:child_process';
import { enableAdapter, loadGovernanceConfig, ponytailConflict, setPonytailMode, syncAdapters } from '../src/services/adapters.js';
import { PONYTAIL_FULL, PONYTAIL_LITE, PONYTAIL_SKILLS } from '../src/services/ponytail-content.js';
import { PONYTAIL_START, PONYTAIL_END, renderPonytailBlock, updatePonytailBlock, withoutInteractivePonytail } from '../src/services/ponytail.js';

async function fixture() { const root = await fs.mkdtemp(path.join(os.tmpdir(), 'rods-ponytail-')); const codexHome = await fs.mkdtemp(path.join(os.tmpdir(), 'rods-ponytail-home-')); return { root, codexHome }; }

test('Ponytail is opt-in and interactive transitions preserve project content and flow state', async () => {
  const { root, codexHome } = await fixture();
  assert.equal((await loadGovernanceConfig(root)).adapters.ponytail.enabled, false);
  await fs.writeFile(path.join(root, 'AGENTS.md'), '# Custom\nKeep this byte for byte.');
  await assert.rejects(() => setPonytailMode(root, 'lite'), /Enable the adapter/);
  await enableAdapter(root, 'ponytail');
  await syncAdapters(root, 'codex', { codexHome });
  assert.equal(await fs.readFile(path.join(root, 'AGENTS.md'), 'utf8'), '# Custom\nKeep this byte for byte.');
  await enableAdapter(root, 'ponytail', { interactive: true });
  await syncAdapters(root, 'codex', { codexHome });
  let text = await fs.readFile(path.join(root, 'AGENTS.md'), 'utf8');
  assert.ok(text.includes(PONYTAIL_FULL));
  await setPonytailMode(root, 'lite');
  text = await fs.readFile(path.join(root, 'AGENTS.md'), 'utf8');
  assert.ok(text.includes(PONYTAIL_LITE)); assert.ok(!text.includes(PONYTAIL_FULL));
  await setPonytailMode(root, 'full'); await setPonytailMode(root, 'full');
  text = await fs.readFile(path.join(root, 'AGENTS.md'), 'utf8');
  assert.equal(text.split(PONYTAIL_START).length, 2);
  await setPonytailMode(root, 'off'); await setPonytailMode(root, 'off');
  assert.equal(await fs.readFile(path.join(root, 'AGENTS.md'), 'utf8'), '# Custom\nKeep this byte for byte.');
  assert.equal((await loadGovernanceConfig(root)).adapters.ponytail.enabled, true);
});

test('Claude sync keeps managed blocks and custom text through repeated projections', async () => {
  const { root } = await fixture();
  await fs.writeFile(path.join(root, 'CLAUDE.md'), 'Custom Claude rules\n');
  await enableAdapter(root, 'ponytail', { interactive: true });
  await syncAdapters(root, 'claude'); await syncAdapters(root, 'claude');
  const full = await fs.readFile(path.join(root, 'CLAUDE.md'), 'utf8');
  assert.ok(full.startsWith('Custom Claude rules\n'));
  assert.equal(full.split(PONYTAIL_START).length, 2);
  await setPonytailMode(root, 'off');
  const off = await fs.readFile(path.join(root, 'CLAUDE.md'), 'utf8');
  assert.ok(off.startsWith('Custom Claude rules\n')); assert.ok(!off.includes(PONYTAIL_START));
});

test('flow suppresses managed instructions and restores them on success and failure without discarding edits', async () => {
  const { root } = await fixture(); const file = path.join(root, 'AGENTS.md');
  const initial = 'User rules\n' + renderPonytailBlock('full');
  await fs.writeFile(file, initial);
  await withoutInteractivePonytail(root, async () => {
    const text = await fs.readFile(file, 'utf8'); assert.ok(!text.includes(PONYTAIL_FULL));
    assert.ok(text.includes(PONYTAIL_START) && text.includes(PONYTAIL_END));
    await fs.appendFile(file, 'Agent edit outside block\n');
  });
  assert.equal(await fs.readFile(file, 'utf8'), initial + 'Agent edit outside block\n');
  await assert.rejects(() => withoutInteractivePonytail(root, async () => { throw new Error('agent failed'); }), /agent failed/);
  assert.equal(await fs.readFile(file, 'utf8'), initial + 'Agent edit outside block\n');
});

test('malformed managed blocks and symlink projections fail without rewriting unrelated files', async () => {
  const { root } = await fixture();
  assert.throws(() => updatePonytailBlock(PONYTAIL_START, 'full'), /Malformed/);
  assert.throws(() => updatePonytailBlock(renderPonytailBlock('lite').repeat(2), 'off'), /duplicate/);
  const external = path.join(root, 'external.md'); await fs.writeFile(external, 'preserve');
  await fs.symlink(external, path.join(root, 'AGENTS.md')); await enableAdapter(root, 'ponytail');
  await assert.rejects(() => setPonytailMode(root, 'lite'), /non-regular/);
  assert.equal(await fs.readFile(external, 'utf8'), 'preserve');
});

test('compression detection ignores installed skills and disabled hooks but catches active commands', async () => {
  const { root, codexHome } = await fixture(); await enableAdapter(root, 'ponytail');
  const config = await loadGovernanceConfig(root);
  await fs.writeFile(path.join(root, 'AGENTS.md'), 'Available skills: caveman, ponytail');
  assert.equal(await ponytailConflict(root, config, ['codex'], codexHome), 'none');
  await fs.mkdir(path.join(root, '.codex'));
  const file = path.join(root, '.codex', 'hooks.json');
  await fs.writeFile(file, JSON.stringify({ hooks: { SessionStart: [{ disabled: true, hooks: [{ command: 'node caveman-hook.js' }] }] } }));
  assert.equal(await ponytailConflict(root, config, ['codex'], codexHome), 'none');
  await fs.writeFile(file, JSON.stringify({ hooks: { UserPromptSubmit: [{ hooks: [{ command: 'node caveman-hook.js' }] }] } }));
  assert.match(await ponytailConflict(root, config, ['codex'], codexHome), /active compression hook/);
  config.adapters.caveman.enabled = true;
  assert.match(await ponytailConflict(root, config, ['codex'], codexHome), /enabled caveman/);
});

test('plugin manifests share namespace and shipped skills contain compact bodies and attribution', async () => {
  const root = path.resolve('plugins/rods-sdk');
  for (const name of ['plugin.json', '.codex-plugin/plugin.json', '.claude-plugin/plugin.json']) {
    const manifest = JSON.parse(await fs.readFile(path.join(root, name), 'utf8'));
    assert.equal(manifest.name, 'rods-sdk'); assert.ok(!manifest.hooks);
  }
  for (const skill of PONYTAIL_SKILLS) {
    const text = await fs.readFile(path.join(root, 'skills', skill.name, 'SKILL.md'), 'utf8');
    assert.ok(text.includes(skill.body)); assert.ok(text.includes('v5.3.2'));
    assert.ok(text.includes('16352ac229eb08a9598dcae48fe9f2b342567d86'));
    assert.ok(!text.includes('disable-model-invocation: true'));
  }
  const counts = JSON.parse(execFileSync(process.execPath, ['scripts/benchmark-context.mjs'], { encoding: 'utf8' }));
  assert.equal(counts.targets.length, 2);
  for (const target of counts.targets) {
    assert.equal(target.interactive.off.permanentText.tokens, 0);
    assert.ok(target.interactive.full.permanentText.tokens > target.interactive.lite.permanentText.tokens);
    assert.ok(target.metadata.tokens > 0);
  }
});
