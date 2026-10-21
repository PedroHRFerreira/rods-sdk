import assert from 'node:assert/strict';
import { ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { createPlanningSnapshot, runInitWizard, runPlanningAgent, validateSkillProposal, type WizardIO, type WizardChoice } from '../src/services/skill-planner.js';
import { upgradeProject } from '../src/services/scaffold.js';

function proposal() {
  const names = ['context-search-first', 'review', 'architecture', 'quality'];
  return { plan: 'Adapt the four essential skills to this repository.', skills: names.map((name) => ({
    name, description: `${name} for this repository`,
    content: `---\nname: ${name}\ndescription: ${name} for this repository\n---\n\n# ${name}\n\nRead package.json and run npm test when checking this project.\n`
  })) };
}

function scriptedIO(selections: string[], answers: string[] = []) {
  const menus: Array<{ question: string; choices: WizardChoice[]; defaultValue?: string }> = [];
  const output: string[] = [];
  const io: WizardIO = {
    ask: async () => { assert.ok(answers.length, 'Unexpected text input'); return answers.shift()!; },
    select: async (question, choices, defaultValue) => {
      menus.push({ question, choices, defaultValue });
      assert.ok(selections.length, `Unexpected menu: ${question}`);
      const answer = selections.shift();
      const choice = choices.find((option) => option.value === answer || option.label === answer);
      assert.ok(choice, `Missing choice: ${answer}`);
      return choice.value;
    },
    write: (message) => { output.push(message); }
  };
  return { io, menus, output };
}

async function tempRoot(t: TestContext) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'rods-planner-test-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return root;
}

async function fakeCLI(t: TestContext, script: string) {
  const root = await tempRoot(t);
  const binary = path.join(root, 'fake-codex');
  await fs.writeFile(binary, `#!${process.execPath}\n${script}\n`, { mode: 0o755 });
  return { agent: 'codex' as const, model: 'fixture', cwd: root, prompt: 'plan', binary };
}

test('planner snapshot excludes credential files and keeps project evidence', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'rods-planner-snapshot-'));
  await fs.writeFile(path.join(root, 'package.json'), '{"scripts":{"test":"node --test"}}');
  await fs.writeFile(path.join(root, '.env'), 'TOKEN=secret');
  await fs.writeFile(path.join(root, 'private.pem'), 'secret');
  const snapshot = await createPlanningSnapshot(root);
  try {
    assert.deepEqual(snapshot.files, ['package.json']);
    assert.match(await fs.readFile(path.join(snapshot.directory, 'package.json'), 'utf8'), /node --test/);
  } finally { await snapshot.cleanup(); }
});

test('interactive init previews a selected proposal then applies it in one run', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'rods-planner-init-'));
  await fs.writeFile(path.join(root, 'package.json'), '{"name":"sample"}');
  const { io, output } = scriptedIO(['codex', 'Outro modelo', 'Focus on tests', 'Aceitar', 'Aplicar e inicializar'], ['test-model']);
  let calls = 0;
  const result = await runInitWizard(root, io, {
    availableAgents: ['codex'],
    planningAgent: async (input) => {
      calls++;
      assert.equal(input.model, 'test-model');
      if (calls === 1) return JSON.stringify({ findings: 'Node project', question: 'What matters most?', choices: ['Focus on tests', 'Focus on architecture'], plan: null });
      if (calls === 2) {
        assert.match(input.prompt, /"answer":"Focus on tests"/);
        return JSON.stringify({ findings: 'Tests matter', question: null, plan: proposal().plan });
      }
      return JSON.stringify(proposal());
    }
  });
  assert.equal(result.status, 'applied');
  assert.equal(calls, 3);
  assert.ok(output.some((line) => line.includes('Plano proposto')));
  assert.equal(await fs.readFile(path.join(root, '.ai', 'skills', 'quality', 'SKILL.md'), 'utf8'), proposal().skills[3].content);
  await assert.rejects(fs.access(path.join(root, '.ai', 'skills', 'visual-check', 'SKILL.md')));
  const agents = await fs.readFile(path.join(root, 'AGENTS.md'), 'utf8');
  assert.doesNotMatch(agents, /visual-check\/SKILL/);
  const config = JSON.parse(await fs.readFile(path.join(root, '.ai', 'config.json'), 'utf8')) as { selectedSkills: string[] };
  assert.deepEqual(config.selectedSkills, proposal().skills.map((skill) => skill.name));
  await upgradeProject(root);
  assert.equal(await fs.readFile(path.join(root, '.ai', 'skills', 'quality', 'SKILL.md'), 'utf8'), proposal().skills[3].content);
});

test('cancelling the init plan leaves the project unchanged', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'rods-planner-cancel-'));
  const { io } = scriptedIO(['codex', 'gpt-6.1-sol', 'Cancelar']);
  const result = await runInitWizard(root, io, {
    availableAgents: ['codex'], planningAgent: async () => JSON.stringify({ findings: 'Generic project', plan: 'Use four core skills.', question: null })
  });
  assert.equal(result.status, 'cancelled');
  await assert.rejects(fs.access(path.join(root, '.ai')));
});

test('proposal validation rejects invalid paths and missing core skills', () => {
  assert.throws(() => validateSkillProposal({ plan: 'bad', skills: [{ name: '../bad', description: 'bad', content: '---\nname: bad\n---\n' }] }));
  assert.throws(() => validateSkillProposal({ plan: 'bad', skills: proposal().skills.slice(1) }));
});

test('planning agent reads structured Codex output from a read-only CLI invocation', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'rods-planner-cli-'));
  const binary = path.join(root, 'fake-codex');
  await fs.writeFile(binary, `#!/bin/sh
printf '%s\\n' "$@" > args.txt
cat > prompt.txt
printf '%s\\n' '{"type":"item.completed","item":{"type":"agent_message","text":"{\\"plan\\":\\"ok\\"}"}}'
`);
  await fs.chmod(binary, 0o755);
  const result = await runPlanningAgent({ agent: 'codex', model: 'fixture', cwd: root, prompt: 'plan', binary });
  assert.equal(result, '{"plan":"ok"}');
  const args = (await fs.readFile(path.join(root, 'args.txt'), 'utf8')).split('\n');
  assert.ok(args.includes('read-only'));
  assert.ok(args.includes('--skip-git-repo-check'));
  assert.ok(args.includes('--ephemeral'));
  assert.equal(args.at(-2), '-');
  assert.equal(await fs.readFile(path.join(root, 'prompt.txt'), 'utf8'), 'plan');
});

test('planning failures preserve recognized diagnostics and ignore normal messages', async (t) => {
  const cases = [
    { name: 'error', stdout: JSON.stringify({ type: 'error', message: 'provider failed' }), expected: 'provider failed' },
    { name: 'turn.failed', stdout: JSON.stringify({ type: 'turn.failed', error: { message: 'turn failed' } }), expected: 'turn failed' },
    { name: 'error item', stdout: JSON.stringify({ type: 'item.completed', item: { type: 'error', message: 'item failed' } }), expected: 'item failed' },
    { name: 'stderr', stdout: '', stderr: 'conventional error', expected: 'conventional error' },
    { name: 'no details', stdout: '', expected: 'CLI returned no error details' },
    { name: 'invalid events', stdout: 'invalid\nnull\n[]\n42\n{"type":"error","message":{}}\n{"type":"turn.failed","error":null}\n{"type":"item.completed"}\n{"type":"error","message":"  "}', expected: 'CLI returned no error details' },
    { name: 'normal response', stdout: JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'normal response' } }), expected: 'CLI returned no error details' },
    { name: 'deduplication', stdout: [
      { type: 'error', message: ' same error ' },
      { type: 'turn.failed', error: { message: 'same error' } }
    ].map((event) => JSON.stringify(event)).join('\n'), stderr: 'same error\nextra stderr', expected: 'same error\nextra stderr' },
    { name: 'truncation', stdout: JSON.stringify({ type: 'error', message: 'x'.repeat(2100) + 'tail' }), expected: 'x'.repeat(1996) + 'tail' }
  ];
  for (const fixture of cases) {
    await t.test(fixture.name, async (t) => {
      const input = await fakeCLI(t, `process.stdout.write(${JSON.stringify(fixture.stdout)}); process.stderr.write(${JSON.stringify(fixture.stderr ?? '')}); process.exitCode = 1;`);
      await assert.rejects(runPlanningAgent(input), { message: `Planning CLI exited 1: ${fixture.expected}` });
    });
  }
});

test('other agents do not interpret Codex diagnostic events', async (t) => {
  const input = await fakeCLI(t, 'console.log(JSON.stringify({type:"error",message:"codex event"})); console.error("claude error"); process.exitCode = 2;');
  await assert.rejects(runPlanningAgent({ ...input, agent: 'claude' }), { message: 'Planning CLI exited 2: claude error' });
});

test('planning spawn errors are preserved', async (t) => {
  const cwd = await tempRoot(t);
  await assert.rejects(runPlanningAgent({ agent: 'codex', model: 'fixture', cwd, prompt: '', binary: path.join(cwd, 'missing') }), { code: 'ENOENT' });
});

for (const timeoutMs of [undefined, 50]) {
  test(`planning timeout uses ${timeoutMs ?? 'the default 600000'} ms and terminates the child`, async (t) => {
    const input = await fakeCLI(t, 'setInterval(() => {}, 1000);');
    const originalKill = ChildProcess.prototype.kill;
    const signals: unknown[] = [];
    let closed: Promise<unknown> | undefined;
    t.mock.method(ChildProcess.prototype, 'kill', function (this: ChildProcess, signal: NodeJS.Signals) {
      signals.push(signal);
      closed = once(this, 'close');
      return originalKill.call(this, signal);
    });
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const duration = timeoutMs ?? 600_000;
    const pending = assert.rejects(runPlanningAgent({ ...input, timeoutMs }), { message: `Planning CLI timed out after ${duration} ms` });
    t.mock.timers.tick(duration - 1);
    assert.deepEqual(signals, []);
    t.mock.timers.tick(1);
    await pending;
    assert.deepEqual(signals, ['SIGTERM']);
    await closed;
  });
}

test('aborting a planning call terminates its subprocess', async (t) => {
  const input = await fakeCLI(t, 'setInterval(() => {}, 1000);');
  const controller = new AbortController();
  const pending = assert.rejects(runPlanningAgent({ ...input, signal: controller.signal }), { name: 'AbortError' });
  controller.abort();
  await pending;
});

test('wizard uses configured agent and unique model defaults without persisting a selection', async (t) => {
  const root = await tempRoot(t);
  await fs.mkdir(path.join(root, '.ai'));
  const configPath = path.join(root, '.ai', 'config.json');
  const content = JSON.stringify({ defaultTarget: 'claude', targets: { claude: { execution: { models: { medium: ' configured ', high: 'configured', simple: 'sonnet' } } } } });
  await fs.writeFile(configPath, content);
  const { io, menus } = scriptedIO(['claude', 'sonnet', 'Cancelar']);
  await runInitWizard(root, io, { availableAgents: ['codex', 'claude'], planningAgent: async (input) => {
    assert.equal(input.agent, 'claude'); assert.equal(input.model, 'sonnet');
    return JSON.stringify({ plan: 'Plan' });
  } });
  assert.deepEqual(menus[0].choices.map((choice) => choice.value), ['codex', 'claude']);
  assert.equal(menus[0].defaultValue, 'claude');
  assert.deepEqual(menus[1].choices.map((choice) => choice.label), ['configured', 'sonnet', 'opus', 'haiku', 'Outro modelo']);
  assert.equal(menus[1].defaultValue, 'configured');
  assert.equal(await fs.readFile(configPath, 'utf8'), content);
});

for (const models of [{ medium: '', high: 'high-model', simple: 'simple-model' }, { medium: '', high: '', simple: 'simple-model' }]) {
  test(`model default falls back to ${models.high || models.simple}`, async (t) => {
    const root = await tempRoot(t);
    await fs.mkdir(path.join(root, '.ai'));
    await fs.writeFile(path.join(root, '.ai', 'config.json'), JSON.stringify({ targets: { codex: { execution: { models } } } }));
    const { io, menus } = scriptedIO(['codex', models.high || models.simple, 'Cancelar']);
    await runInitWizard(root, io, { availableAgents: ['codex'], planningAgent: async () => JSON.stringify({ plan: 'Plan' }) });
    assert.equal(menus[1].defaultValue, models.high || models.simple);
  });
}

test('numbered fallback validates input and uses suggested model and safe apply defaults', async (t) => {
  const root = await tempRoot(t);
  const answers = ['invalid', '', '', '', ''];
  const questions: string[] = [], output: string[] = [];
  let calls = 0;
  const result = await runInitWizard(root, { ask: async (question) => {
    questions.push(question); assert.ok(answers.length); return answers.shift()!;
  }, write: (message) => { output.push(message); } }, {
    availableAgents: ['gemini'], planningAgent: async (input) => {
      assert.equal(input.model, 'auto');
      return JSON.stringify(++calls === 1 ? { plan: 'Plan' } : proposal());
    }
  });
  assert.equal(result.status, 'cancelled');
  assert.ok(questions[0].includes('1. gemini'));
  assert.ok(questions[2].includes('1. auto'));
  assert.ok(questions.at(-1)!.includes('1. Não aplicar'));
  assert.ok(output.includes('Selecione uma opção válida.'));
  assert.ok(output.some((message) => message.includes('Prévia de 4 skills')));
  assert.deepEqual(await fs.readdir(root), []);
});

for (const legacy of [true, false]) {
  test(`wizard records ${legacy ? 'legacy default' : 'free text'} answers and removes the snapshot`, async (t) => {
    const root = await tempRoot(t);
    const selectedAnswer = legacy ? 'Decidir com base no projeto' : 'Outra resposta';
    const expected = legacy ? 'Decida com base nas evidências do projeto.' : 'Custom answer';
    const { io, output } = scriptedIO(['codex', 'gpt-6.1-sol', selectedAnswer, 'Cancelar'], legacy ? [] : [' ', ' Custom answer ']);
    let calls = 0, snapshot = '';
    await runInitWizard(root, io, { availableAgents: ['codex'], planningAgent: async (input) => {
      snapshot = input.cwd;
      if (++calls === 1) return JSON.stringify({ question: 'Which focus?', ...(legacy ? {} : { choices: ['Tests', 'Architecture'] }) });
      assert.ok(input.prompt.includes(JSON.stringify({ question: 'Which focus?', answer: expected })));
      return JSON.stringify({ plan: 'Plan' });
    } });
    if (!legacy) assert.ok(output.includes('Informe uma resposta.'));
    await assert.rejects(fs.access(snapshot));
    assert.deepEqual(await fs.readdir(root), []);
  });
}

test('invalid alternatives fail with an explicit diagnostic before showing the question', async (t) => {
  for (const choices of [null, [], ['one'], ['one', ' '], ['one', 2], ['same', ' same '], ['a', 'b', 'c', 'd', 'e']]) {
    const root = await tempRoot(t);
    const { io, menus } = scriptedIO(['codex', 'gpt-6.1-sol']);
    let snapshot = '';
    await assert.rejects(runInitWizard(root, io, { availableAgents: ['codex'], planningAgent: async (input) => {
      snapshot = input.cwd; return JSON.stringify({ question: 'Which?', choices });
    } }), /question choices/);
    assert.equal(menus.length, 2);
    await assert.rejects(fs.access(snapshot));
    assert.deepEqual(await fs.readdir(root), []);
  }
});

for (const change of ['Mais foco em testes', 'Mais foco em arquitetura', 'Mais foco em qualidade', 'Menos skills adicionais', 'Outra alteração']) {
  test(`revision menu sends ${change}`, async (t) => {
    const root = await tempRoot(t);
    const { io } = scriptedIO(['codex', 'gpt-6.1-sol', 'Revisar', change, 'Cancelar'], change === 'Outra alteração' ? ['', 'Custom revision'] : []);
    let calls = 0;
    await runInitWizard(root, io, { availableAgents: ['codex'], planningAgent: async (input) => {
      if (++calls === 2) assert.ok(input.prompt.includes(`Pedido: ${change === 'Outra alteração' ? 'Custom revision' : change}`));
      return JSON.stringify({ plan: calls === 1 ? 'Original' : 'Revised' });
    } });
    assert.equal(calls, 2);
    assert.deepEqual(await fs.readdir(root), []);
  });
}

test('generation failure after plan acceptance leaves the project unchanged', async (t) => {
  const root = await tempRoot(t);
  await fs.writeFile(path.join(root, 'package.json'), '{"name":"sample"}');
  const { io, output } = scriptedIO(['codex', 'gpt-6.1-sol', 'Aceitar']);
  let calls = 0, snapshot = '';
  await assert.rejects(runInitWizard(root, io, { availableAgents: ['codex'], planningAgent: async (input) => {
    snapshot = input.cwd;
    if (++calls === 1) return JSON.stringify({ plan: 'Plan' });
    throw new Error('Planning CLI exited 1: provider failed');
  } }), /provider failed/);
  assert.deepEqual(await fs.readdir(root), ['package.json']);
  assert.equal(await fs.readFile(path.join(root, 'package.json'), 'utf8'), '{"name":"sample"}');
  assert.ok(!output.some((message) => message.includes('Prévia')));
  await assert.rejects(fs.access(snapshot));
});

test('Ctrl+C prompt errors cancel before or after snapshot creation', async (t) => {
  for (const cancelAt of [1, 3]) {
    const root = await tempRoot(t);
    let menus = 0, snapshot = '';
    const result = await runInitWizard(root, {
      ask: async () => { throw new Error('Unexpected input'); }, write: () => {},
      select: async (_question, _choices, defaultValue) => {
        if (++menus === cancelAt) { const cause = new Error('Ctrl+C'); cause.name = 'ExitPromptError'; throw cause; }
        return defaultValue!;
      }
    }, { availableAgents: ['codex'], planningAgent: async (input) => { snapshot = input.cwd; return JSON.stringify({ plan: 'Plan' }); } });
    assert.equal(result.status, 'cancelled');
    if (snapshot) await assert.rejects(fs.access(snapshot));
    assert.deepEqual(await fs.readdir(root), []);
  }
});

test('aborting while the planner is running cleans up the snapshot', async (t) => {
  const root = await tempRoot(t);
  const controller = new AbortController();
  const { io } = scriptedIO(['codex', 'gpt-6.1-sol']);
  let snapshot = '';
  const result = await runInitWizard(root, io, { signal: controller.signal, availableAgents: ['codex'], planningAgent: async (input) => {
    snapshot = input.cwd;
    controller.abort(); input.signal!.throwIfAborted(); return '';
  } });
  assert.equal(result.status, 'cancelled');
  await assert.rejects(fs.access(snapshot));
  assert.deepEqual(await fs.readdir(root), []);
});
