import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { createDefaultDesktopGraph, normalizeDesktopGraph } from '../src/services/desktop-graph.js';
import { listDesktopSkills, resolveDesktopMaterials } from '../src/services/desktop-library.js';

async function setup(t: TestContext) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'rods-skill-library-'));
  const project = path.join(directory, 'project');
  const home = path.join(directory, 'home');
  await Promise.all([fs.mkdir(project), fs.mkdir(home)]);
  t.mock.method(os, 'homedir', () => home);
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  return { directory, project, home };
}

async function write(root: string, relative: string, content: string) {
  const file = path.join(root, relative);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, content);
  return file;
}

test('desktop library discovers existing project and personal skills without rewriting files', async (t) => {
  const { directory, project, home } = await setup(t);
  await write(project, '.ai/skills/review/SKILL.md', 'Project guidance');
  await write(project, '.claude/skills/design/SKILL.md', 'Project design rules');
  await write(project, 'custom/skills/verification/SKILL.md', 'Project verification rules');
  await write(directory, 'outside/not-allowed/SKILL.md', 'Outside the project and home');
  await write(home, '.agents/skills/review/SKILL.md', 'Personal guidance');
  await write(home, '.config/opencode/skills/design/SKILL.md', 'Personal design rules');
  await write(project, '.ai/config.json', JSON.stringify({
    targets: { codex: { skillsDir: 'custom/skills' }, claude: { skillsDir: '../outside' } }
  }));

  const skills = await listDesktopSkills(project);
  assert.deepEqual(skills.map(({ name, path: display, origin }) => [name, display, origin]), [
    ['design', '.claude/skills/design/SKILL.md', 'project'],
    ['review', '.ai/skills/review/SKILL.md', 'project'],
    ['verification', 'custom/skills/verification/SKILL.md', 'project'],
    ['design', '~/.config/opencode/skills/design/SKILL.md', 'personal'],
    ['review', '~/.agents/skills/review/SKILL.md', 'personal']
  ]);
  assert.equal(new Set(skills.map(({ id }) => id)).size, skills.length);
  assert.deepEqual(await listDesktopSkills(project), skills);
  assert.equal(await fs.readFile(path.join(project, '.ai/skills/review/SKILL.md'), 'utf8'), 'Project guidance');
});

test('desktop resolves only selected material with skill source receipts', async (t) => {
  const { project, home } = await setup(t);
  await write(project, '.ai/skills/rules/SKILL.md', 'Existing project rules');
  await write(home, '.agents/skills/design/SKILL.md', 'Keep the original style');
  const personal = (await listDesktopSkills(project)).find((skill) => skill.origin === 'personal')!;

  assert.deepEqual(await resolveDesktopMaterials(project), { text: '', paths: [] });
  const result = await resolveDesktopMaterials(project, [
    { id: 'note', kind: 'context', title: 'Issue description', text: 'Update the onboarding form' },
    { id: 'rule', kind: 'reminder', title: 'Current delivery', text: 'Verify keyboard navigation' },
    { id: 'design', kind: 'skill', title: 'Design rules', skillId: personal.id }
  ]);
  assert.match(result.text, /Contexto: Issue description\nUpdate the onboarding form/);
  assert.match(result.text, /Lembrete: Current delivery\nVerify keyboard navigation/);
  assert.match(result.text, /Skill: Design rules[^\n]*\nKeep the original style/);
  assert.doesNotMatch(result.text, /Existing project rules/);
  assert.deepEqual(result.paths, [personal.path]);
});

test('desktop library excludes linked paths and rejects skills replaced by a symlink', async (t) => {
  const { directory, project } = await setup(t);
  const skillPath = await write(project, '.ai/skills/design/SKILL.md', 'Design rules');
  await write(directory, 'outside/SKILL.md', 'External contents');
  await fs.symlink(path.join(directory, 'outside'), path.join(project, '.ai/skills/link'), 'junction');
  const skills = await listDesktopSkills(project);
  assert.equal(skills.length, 1);
  const [skill] = skills;
  await fs.rm(path.dirname(skillPath), { recursive: true });
  await fs.symlink(path.join(directory, 'outside'), path.dirname(skillPath), 'junction');
  await assert.rejects(resolveDesktopMaterials(project, [
    { id: 'design', kind: 'skill', title: 'Design rules', skillId: skill.id }
  ]), /não está disponível/);
});

test('desktop rejects sensitive and over-budget materials', async (t) => {
  const { project, home } = await setup(t);
  await write(home, '.codex/skills/unsafe/SKILL.md', 'token = fake_private_token99');
  const skill = (await listDesktopSkills(project))[0];
  await assert.rejects(resolveDesktopMaterials(project, [
    { id: 'unsafe', kind: 'skill', title: 'Unsafe', skillId: skill.id }
  ]), /conteúdo sensível/);
  await assert.rejects(resolveDesktopMaterials(project, [
    { id: 'paste', kind: 'context', title: 'Unsafe paste', text: 'password = fake_private_password99' }
  ]), /conteúdo sensível/);
  await assert.rejects(resolveDesktopMaterials(project, Array.from({ length: 10 }, (_, index) => ({
    id: `context-${index}`, kind: 'context', title: 'Large context', text: 'a'.repeat(8000)
  }))), /excedem o limite de contexto/);
});

test('desktop graph limits which material fields can be attached to a card', () => {
  const graph = createDefaultDesktopGraph();
  const material = { id: 'note', kind: 'reminder' as const, title: 'A11y', text: 'Check keyboard navigation' };
  graph.nodes[0].materials = [material];
  assert.deepEqual(normalizeDesktopGraph(graph), graph);
  graph.nodes[0].materials.push(material);
  assert.throws(() => normalizeDesktopGraph(graph), /identificadores distintos/);
  graph.nodes[0].materials.pop();
  graph.nodes[1].materials = [material];
  assert.throws(() => normalizeDesktopGraph(graph), /cartão com agente/);
  graph.nodes[1].materials.pop();
  assert.throws(() => normalizeDesktopGraph({
    ...graph,
    nodes: [{ ...graph.nodes[0], materials: [{ ...material, skillId: '../SKILL.md' }] }]
  }), /materials/);
});
