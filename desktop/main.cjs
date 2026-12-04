const { app, BrowserWindow, dialog, ipcMain, shell } = require('electron');
const { fork, execFile } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { promisify } = require('node:util');
const colors = require('./colors.json');
const { createBrowserTabs, normalizeBrowserUrl } = require('./browser-tabs.cjs');
const { createBrowserAgent } = require('./browser-agent.cjs');

app.setName('RODS Flow');

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.whenReady().then(openDesktop).catch((error) => {
    dialog.showErrorBox('RODS Flow', error.message);
    app.quit();
  });
}

async function openDesktop() {
  const { createDefaultDesktopGraph, desktopOutcomes, normalizeDesktopGraph, validateDesktopGraph } =
    await import('../dist/services/desktop-graph.js');
  const node = process.env.RODS_DESKTOP_NODE || process.env.npm_node_execpath || 'node';
  const nodeProject = promisify(execFile);
  async function projectOverview(operation, root, payload) {
    try {
      const { stdout } = await nodeProject(node, [
        path.join(__dirname, '../dist/commands/desktop-project-worker.js'), operation, root,
        ...(payload ? [JSON.stringify(payload)] : [])
      ], { timeout: operation === 'index' ? 180000 : 30000, maxBuffer: 2 * 1024 * 1024, windowsHide: true });
      return JSON.parse(stdout);
    } catch (error) {
      throw new Error(error.stderr?.trim() || 'Não foi possível preparar os arquivos do projeto.');
    }
  }

  function makeGraph(project) {
    if (project.graph) return project.graph;
    const graph = createDefaultDesktopGraph();
    for (const card of graph.nodes) {
      const old = project.stages?.[card.id];
      if (old?.title) card.title = old.title;
      if (old?.description) card.description = old.description;
      if (old?.color) card.color = old.color;
      if (project.positions?.[card.id]) card.position = project.positions[card.id];
    }
    return graph;
  }

  function chat(name = 'Chat do projeto', tasks = [], paused = false) {
    return { id: randomUUID(), name, tasks, paused };
  }

  const empty = { root: '', chats: [], graph: createDefaultDesktopGraph() };
  const storage = app.getPath('userData');
  const statePath = path.join(storage, 'queue.json');
  const workspace = path.join(storage, 'runs');
  fs.mkdirSync(workspace, { recursive: true, mode: 0o700 });
  const stored = fs.existsSync(statePath) ? JSON.parse(fs.readFileSync(statePath, 'utf8')) : {};
  let theme = stored.theme ?? { preset: 'light', overrides: {} };
  const projects = stored.projects ?? (stored.root ? [stored] : []);
  for (const project of projects) {
    project.graph = makeGraph(project);
    if (!Array.isArray(project.chats) || !project.chats.length) {
      const initial = chat('Chat do projeto', project.tasks ?? [], Boolean(project.paused));
      project.chats = [initial];
      project.chatId = initial.id;
    }
    delete project.tasks;
    delete project.positions;
    delete project.stages;
    delete project.paused;
    for (const session of project.chats) {
      for (const task of session.tasks) {
        if (task.status !== 'Executando') continue;
        task.status = 'Bloqueada';
        task.error = 'O app foi encerrado durante a execução. Confira a sessão e os arquivos de trabalho antes de iniciar outra execução.';
      }
    }
  }
  let state = projects.find((project) => project.root === stored.root && !project.archived) ?? empty;
  const emptyChat = { tasks: [], paused: false };
  function selectedChat(project = state) {
    return project.chats.find((entry) => entry.id === project.chatId) ?? project.chats[0] ?? emptyChat;
  }
  function nextTask(session = selectedChat()) {
    return session.tasks.find((task) => task.status !== 'Concluída');
  }

  function graphIsLocked() {
    return runs.has(state.root) || state.chats.some((entry) =>
      entry.tasks.some((task) => task.status === 'Pausada' && task.checkpoint));
  }

  function overlaps(left, right) {
    const within = (parent, child) => {
      const relative = path.relative(parent, child);
      return !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep);
    };
    return within(left, right) || within(right, left);
  }

  function assertAvailable(root) {
    if ([...runs.keys(), ...preparingRoots].some((other) => overlaps(root, other))) {
      throw new Error('Aguarde a fila ou a preparação que já usa esta pasta ou uma pasta relacionada.');
    }
  }

  async function prepare(root, operation) {
    assertAvailable(root);
    preparingRoots.add(root);
    save();
    try {
      return await operation();
    } finally {
      preparingRoots.delete(root);
      save();
      setImmediate(finishClosing);
    }
  }

  const window = new BrowserWindow({
    width: 1350, height: 850, minWidth: 650, minHeight: 480,
    fullscreen: process.env.RODS_DESKTOP_FULLSCREEN === '1',
    backgroundColor: theme.overrides?.canvas ?? colors.canvas[theme.preset === 'dark' ? 2 : 1],
    webPreferences: { preload: path.join(__dirname, 'preload.cjs'), sandbox: true, contextIsolation: true }
  });
  window.removeMenu();
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', (event) => event.preventDefault());
  const runs = new Map();
  const preparingRoots = new Set();
  let openingProject = false;
  let closing = false;
  let browserSelection;
  let browserNavigation;
  let browserAgentActivity;
  const browser = createBrowserTabs({
    window,
    onChange(event) {
      if (event.root !== state.root || event.id !== browserSelection || window.isDestroyed()) return;
      browserNavigation = event;
      window.webContents.send('flow:update', snapshot());
    }
  });
  const browserAgent = await createBrowserAgent();
  window.once('closed', () => browserAgent.close());

  function hideBrowser() {
    browserSelection = undefined;
    browserNavigation = undefined;
    browser.hide();
  }

  function finishClosing() {
    if (closing && !runs.size && !preparingRoots.size && !window.isDestroyed()) window.close();
  }

  function save() {
    const temp = statePath + '.tmp';
    fs.writeFileSync(temp, JSON.stringify({ root: state.root, projects, theme }), { mode: 0o600 });
    fs.renameSync(temp, statePath);
    if (!window.isDestroyed()) window.webContents.send('flow:update', snapshot());
  }

  function snapshot() {
    const session = selectedChat();
    const { chats, ...project } = state;
    return {
      ...project,
      tasks: session.tasks,
      tabs: project.tabs ?? [], browserSelection, browserNavigation, browserAgentActivity,
      paused: session.paused,
      chats: chats.map(({ id, name, tasks }) => ({ id, name, pending: tasks.filter((task) => task.status !== 'Concluída').length })),
      chatId: session.id,
      graphLocked: graphIsLocked(),
      desktopOutcomes,
      fullscreen: window.isFullScreen(),
      preparing: preparingRoots.has(state.root),
      openingProject, running: runs.has(state.root), pauseRequested: runs.has(state.root) && session.paused,
      theme, colors,
      projects: projects.map(({ root, name, pinned, archived, chats }) => {
        const run = runs.get(root);
        const pending = chats.flatMap((entry) => entry.tasks).filter((task) => task.status !== 'Concluída');
        let status = '';
        if (run) status = run.session.paused ? 'pausing' : 'running';
        else if (pending.some((task) => task.status === 'Bloqueada')) status = 'blocked';
        else if (chats.some((entry) => entry.paused && nextTask(entry))) status = 'paused';
        return { root, name, pinned, archived, status, pending: pending.length };
      })
    };
  }

  function pause() {
    const run = runs.get(state.root);
    if (!run) return;
    run.session.paused = true;
    save();
  }

  function block(task, message) {
    task.status = 'Bloqueada';
    task.error = message;
    task.inFlight = null;
    save();
  }

  function recordSteps(task, steps) {
    for (const step of steps ?? []) {
      const existing = task.history.find((entry) => entry.nodeId === step.nodeId && entry.iteration === step.iteration);
      const title = task.graph?.nodes.find((card) => card.id === step.nodeId)?.title;
      if (existing) Object.assign(existing, step, { title });
      else task.history.push({ ...step, title });
    }
  }

  function runNext(project, session) {
    const { root } = project;
    const task = nextTask(session);
    if (closing || runs.has(root) || session.paused || !root || !task || task.status === 'Bloqueada') return;
    assertAvailable(root);
    // Old paused tasks keep their original execution contract. New tasks freeze the authored graph.
    const legacy = task.checkpoint && !task.checkpoint.nodeId;
    const graph = legacy ? undefined : validateDesktopGraph(task.graph ?? project.graph);
    task.graph = graph;
    task.status = 'Executando';
    task.error = '';
    task.inFlight = null;
    const process = fork(path.join(__dirname, '../dist/commands/flow-desktop-worker.js'), [], {
      execPath: node,
      stdio: ['ignore', 'ignore', 'ignore', 'ipc']
    });
    runs.set(root, { session });
    const shared = new Set((project.tabs ?? []).filter((tab) => tab.agentAccess).map((tab) => tab.id));
    let readingTab = false;
    const tabsForAgent = () => state === project && !session.paused && task.status === 'Executando'
      ? (project.tabs ?? []).filter((tab) => tab.agentAccess && shared.has(tab.id)) : [];
    const browserGrant = !legacy && shared.size ? browserAgent.authorize({
      tabs: () => tabsForAgent().map(({ id, title }) => ({ id, title })),
      async read(id, link) {
        const tab = tabsForAgent().find((candidate) => candidate.id === id);
        if (!tab || readingTab) throw new Error('A aba não está disponível para esta execução.');
        readingTab = true;
        const activity = { id, root, operation: link === undefined ? 'Lendo' : 'Navegando', nonce: randomUUID() };
        try {
          if (browserSelection !== id) hideBrowser();
          browserSelection = id;
          browserAgentActivity = activity;
          window.webContents.send('flow:update', snapshot());
          return await browser.readForAgent(root, tab, link,
            () => !window.isDestroyed() && tabsForAgent().includes(tab) && browserSelection === id);
        } finally {
          readingTab = false;
          if (browserAgentActivity === activity && !window.isDestroyed()) {
            browserAgentActivity = undefined;
            window.webContents.send('flow:update', snapshot());
          }
        }
      }
    }) : undefined;
    save();
    process.on('message', (message) => {
      if (message.type === 'checkpoint') {
        const previous = task.checkpoint;
        task.checkpoint = message.state;
        recordSteps(task, message.state.steps);
        if (previous?.iteration !== message.state.iteration ||
            (previous?.nodeId ?? previous?.phase) !== (message.state.nodeId ?? message.state.phase)) {
          task.history.push({
            phase: message.state.phase, nodeId: message.state.nodeId,
            title: task.graph?.nodes.find((card) => card.id === message.state.nodeId)?.title,
            iteration: message.state.iteration, details: message.details, reading: message.state.reading
          });
        }
        task.inFlight = session.paused ? null : message.state.phase;
        save();
        if (process.connected) process.send({ pause: session.paused });
      } else if (message.type === 'result') {
        if (!message.result) {
          task.status = 'Pausada';
        } else {
          task.result = message.result;
          recordSteps(task, message.result.steps);
          const success = message.result.status === 'approved' && Boolean(message.result.appliedTo);
          task.status = success ? 'Concluída' : 'Bloqueada';
          if (!success) task.error = message.result.error || 'Limite de correções atingido. Confira o histórico e o patch preservado.';
        }
        task.inFlight = null;
        save();
      } else if (message.type === 'error') {
        block(task, message.message);
      }
    });
    process.on('error', (error) => block(task, error.message));
    process.once('close', () => {
      browserGrant?.close();
      runs.delete(root);
      if (task.status === 'Executando') {
        session.paused = true;
        if (task.checkpoint && task.inFlight === null) task.status = 'Pausada';
        else block(task, 'A execução foi interrompida durante um cartão. Confira a área de trabalho preservada antes de repetir.');
      }
      save();
      if (closing) finishClosing();
      else if (task.status === 'Concluída') {
        try { runNext(project, session); }
        catch (error) {
          const pending = nextTask(session);
          if (pending) block(pending, error.message);
        }
      }
    });
    const priorPatches = legacy ? session.tasks.filter((entry) =>
      entry.status === 'Concluída' && entry.result?.applied && entry.checkpoint?.originalHead
    ).map((entry) => ({ path: entry.result.patchPath, head: entry.checkpoint.originalHead })) : [];
    process.send({ task: task.text, root, workspace, resume: task.checkpoint, graph, priorPatches, browserMcpUrl: browserGrant?.url });
  }

  window.on('close', (event) => {
    if (!runs.size && !preparingRoots.size) return;
    event.preventDefault();
    closing = true;
    for (const { session } of runs.values()) session.paused = true;
    save();
  });
  app.on('window-all-closed', () => app.quit());
  app.on('second-instance', () => window.focus());

  function refreshSkillLibrary(project) {
    if (!project.root || preparingRoots.has(project.root)) return;
    void projectOverview('list', project.root).then((overview) => {
      if (window.isDestroyed() || preparingRoots.has(project.root)) return;
      if (project.overview) project.overview.skills = overview.skills;
      else project.overview = overview;
      save();
    }).catch(() => {});
  }

  function selectProject(project) {
    if (state !== project) hideBrowser();
    state = project ?? empty;
    save();
    refreshSkillLibrary(state);
  }

  ipcMain.handle('flow:state', () => snapshot());
  ipcMain.handle('flow:select-project', (_event, root) => {
    const project = projects.find((entry) => entry.root === root && !entry.archived);
    if (project) selectProject(project);
  });
  ipcMain.handle('flow:project-settings', (_event, root, patch) => {
    const project = projects.find((entry) => entry.root === root);
    if (!project || !patch || typeof patch !== 'object') return;
    if (patch.archived === true && (runs.has(root) || preparingRoots.has(root))) {
      throw new Error('Aguarde a preparação ou pause a fila antes de arquivar o projeto.');
    }
    if (typeof patch.name === 'string' && patch.name.trim()) project.name = patch.name.trim().slice(0, 80);
    if (typeof patch.description === 'string') project.description = patch.description.trim().slice(0, 400);
    if (typeof patch.pinned === 'boolean') project.pinned = patch.pinned;
    if (typeof patch.archived === 'boolean') {
      project.archived = patch.archived;
      if (project.archived) for (const tab of project.tabs ?? []) browser.close(root, tab.id);
      if (project.archived && state === project) {
        selectProject(projects.find((entry) => !entry.archived));
        return;
      }
    }
    save();
  });
  ipcMain.handle('flow:theme', (_event, preset, overrides) => {
    if (!['light', 'dark'].includes(preset) || !overrides || typeof overrides !== 'object') return;
    theme = { preset, overrides: Object.fromEntries(Object.entries(overrides).filter(
      ([key, value]) => Object.hasOwn(colors, key) && typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value)
    )) };
    window.setBackgroundColor(theme.overrides.canvas ?? colors.canvas[preset === 'dark' ? 2 : 1]);
    save();
  });
  ipcMain.handle('flow:save-graph', (_event, root, graph) => {
    if (!root || root !== state.root) throw new Error('Selecione um projeto para salvar o fluxo.');
    if (graphIsLocked()) throw new Error('Conclua a tarefa pausada antes de editar o fluxo.');
    state.graph = normalizeDesktopGraph(graph);
    save();
  });
  ipcMain.handle('flow:project', async () => {
    if (openingProject || closing) return;
    const originatingProject = state;
    openingProject = true;
    save();
    try {
      const selection = await dialog.showOpenDialog(window, { properties: ['openDirectory', 'createDirectory'] });
      if (selection.canceled || closing || window.isDestroyed()) return;
      const root = fs.realpathSync(selection.filePaths[0]);
      if (!fs.statSync(root).isDirectory()) throw new Error('Selecione uma pasta do projeto.');
      const existing = projects.find((entry) => entry.root === root);
      let overview = await projectOverview('list', root);
      if (!existing && !overview.skills.some((skill) => skill.origin === 'project')) {
        overview = await prepare(root, () => projectOverview('setup', root));
      }
      const project = existing ?? { root, graph: createDefaultDesktopGraph(), chats: [chat()] };
      project.chatId ??= project.chats[0].id;
      project.overview = overview;
      project.archived = false;
      if (!existing) projects.push(project);
      if (!closing && state === originatingProject) selectProject(project);
    } finally {
      openingProject = false;
      save();
    }
  });
  ipcMain.handle('flow:project-overview', async (_event, root) => {
    const project = projects.find((entry) => entry.root === root);
    if (!project) throw new Error('Projeto desconhecido.');
    const overview = await projectOverview('list', root);
    project.overview = overview;
    save();
    return overview;
  });
  ipcMain.handle('flow:project-tool', async (_event, root, operation) => {
    if (!root || root !== state.root || closing || !['setup', 'index'].includes(operation)) {
      throw new Error('Selecione um projeto para executar esta ação.');
    }
    const project = state;
    await prepare(root, async () => {
      project.overview = await projectOverview(operation, root);
    });
  });

  function browserAction(name, callback) {
    ipcMain.handle('flow:browser-' + name, (event, root, ...args) => {
      if (event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame) {
        throw new Error('Origem da solicitação inválida.');
      }
      if (!root || root !== state.root || closing) return;
      return callback(...args);
    });
  }

  function activeTab() {
    return state.tabs?.find((tab) => tab.id === browserSelection);
  }

  browserAction('add', (title, input) => {
    const url = normalizeBrowserUrl(input);
    const tabs = state.tabs ??= [];
    if (tabs.length >= 16) throw new Error('Feche uma aba deste projeto para abrir outra.');
    const tab = {
      id: randomUUID(), url,
      title: typeof title === 'string' && title.trim() ? title.trim().slice(0, 80) : new URL(url).hostname
    };
    tabs.push(tab);
    hideBrowser();
    browserSelection = tab.id;
    save();
  });
  browserAction('select', (id) => {
    if (id === browserSelection || !state.tabs?.some((tab) => tab.id === id)) return;
    hideBrowser();
    browserSelection = id;
    save();
  });
  browserAction('share', (id, allowed) => {
    const tab = state.tabs?.find((entry) => entry.id === id);
    if (!tab || typeof allowed !== 'boolean') return;
    tab.agentAccess = allowed;
    save();
  });
  browserAction('bounds', (id, bounds) => {
    const tab = activeTab();
    if (tab && tab.id === id) browser.show(state.root, tab, bounds);
  });
  browserAction('hide', () => {
    hideBrowser();
    save();
  });
  browserAction('close', (id) => {
    const index = state.tabs?.findIndex((tab) => tab.id === id) ?? -1;
    if (index < 0) return;
    const selected = browserSelection === id;
    if (selected) hideBrowser();
    browser.close(state.root, id);
    state.tabs.splice(index, 1);
    if (selected) browserSelection = (state.tabs[index] ?? state.tabs[index - 1])?.id;
    save();
  });
  browserAction('command', (command) => {
    const tab = activeTab();
    if (!tab) return;
    if (command === 'back') return browser.back();
    if (command === 'forward') return browser.forward();
    if (command === 'reload') return browser.reload();
    if (command === 'external') return shell.openExternal(normalizeBrowserUrl(browser.currentUrl() || tab.url));
  });

  ipcMain.handle('flow:configure-execution', async (_event, root, settings) => {
    if (graphIsLocked() || !root || root !== state.root || closing) throw new Error('Conclua a tarefa antes de alterar os agentes do projeto.');
    const project = state;
    await prepare(root, async () => {
      const execution = await projectOverview('configure', root, settings);
      project.overview = { ...project.overview, execution };
    });
  });
  ipcMain.handle('flow:new-chat', (_event, root, name) => {
    if (!root || root !== state.root || runs.has(root)) throw new Error('Pause a fila antes de abrir um chat.');
    const session = chat(typeof name === 'string' && name.trim() ? name.trim().slice(0, 80) : 'Novo chat');
    state.chats.unshift(session);
    state.chatId = session.id;
    save();
  });
  ipcMain.handle('flow:select-chat', (_event, root, id) => {
    if (!root || root !== state.root || runs.has(root)) throw new Error('Pause a fila antes de trocar de chat.');
    if (!state.chats.some((entry) => entry.id === id)) return;
    state.chatId = id;
    save();
  });
  ipcMain.handle('flow:rename-chat', (_event, root, id, name) => {
    if (!root || root !== state.root || typeof name !== 'string' || !name.trim()) return;
    const session = state.chats.find((entry) => entry.id === id);
    if (!session) return;
    session.name = name.trim().slice(0, 80);
    save();
  });
  const toggleFullscreen = () => window.setFullScreen(!window.isFullScreen());
  ipcMain.handle('flow:fullscreen', toggleFullscreen);
  window.webContents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown' || input.key !== 'F11' || input.isAutoRepeat) return;
    event.preventDefault();
    toggleFullscreen();
  });
  for (const event of ['enter-full-screen', 'leave-full-screen']) {
    window.on(event, () => window.webContents.send('flow:update', snapshot()));
  }
  ipcMain.handle('flow:add', (_event, text) => {
    if (!state.root || typeof text !== 'string' || !text.trim() || text.length > 10000) return;
    const session = selectedChat();
    session.tasks.push({ id: randomUUID(), text: text.trim(), status: 'Pendente', history: [] });
    if (session.name === 'Novo chat') session.name = text.trim().slice(0, 60);
    save();
  });
  ipcMain.handle('flow:edit-task', (_event, root, id, text) => {
    if (root !== state.root || typeof text !== 'string' || !text.trim() || text.length > 10000) return;
    const task = selectedChat().tasks.find((entry) => entry.id === id && entry.status === 'Pendente');
    if (!task) throw new Error('Esta tarefa já começou.');
    task.text = text.trim();
    save();
  });
  ipcMain.handle('flow:reorder', (_event, root, id, targetId) => {
    if (root !== state.root || id === targetId) return;
    const tasks = selectedChat().tasks;
    const from = tasks.findIndex((task) => task.id === id && task.status === 'Pendente');
    const to = tasks.findIndex((task) => task.id === targetId && task.status === 'Pendente');
    if (from < 0 || to < 0) return;
    const start = Math.min(from, to);
    const end = Math.max(from, to);
    if (tasks.slice(start, end + 1).some((task) => task.status !== 'Pendente')) return;
    const [task] = tasks.splice(from, 1);
    tasks.splice(to, 0, task);
    save();
  });
  ipcMain.handle('flow:move', (_event, id, direction) => {
    if (direction !== -1 && direction !== 1) return;
    const tasks = selectedChat().tasks;
    const index = tasks.findIndex((task) => task.id === id && task.status === 'Pendente');
    if (index < 0 || tasks[index + direction]?.status !== 'Pendente') return;
    [tasks[index], tasks[index + direction]] = [tasks[index + direction], tasks[index]];
    save();
  });
  ipcMain.handle('flow:reset-layout', (_event, root) => {
    if (root !== state.root || !root || graphIsLocked()) return;
    state.graph.nodes.forEach((card, index) => {
      card.position = [30 + index % 5 * 246, 84 + Math.floor(index / 5) * 220];
    });
    save();
  });
  ipcMain.handle('flow:start', () => {
    if (closing || !state.root || runs.has(state.root)) return;
    const session = selectedChat();
    const task = nextTask(session);
    if (!task || task.status === 'Bloqueada' && task.checkpoint) return;
    if (!task.checkpoint || task.checkpoint.nodeId) validateDesktopGraph(task.graph ?? state.graph);
    assertAvailable(state.root);
    session.paused = false;
    if (task.status === 'Bloqueada') task.status = 'Pendente';
    runNext(state, session);
  });
  ipcMain.handle('flow:pause', pause);
  save();
  window.loadFile(path.join(__dirname, 'index.html'));
  refreshSkillLibrary(state);
}
