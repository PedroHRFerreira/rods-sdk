(() => {
  const panel = document.getElementById('project-extras');
  const providers = { codex: 'Codex', claude: 'Claude', gemini: 'Gemini' };
  let current;
  const pending = new Map();
  let skillsKey;
  let chatDraft;
  let executionKey;
  let chatKey;

  function create(tag, text, className) {
    const node = document.createElement(tag);
    if (text) node.textContent = text;
    if (className) node.className = className;
    return node;
  }

  function button(text, handler, className = '') {
    const node = create('button', text, className);
    node.type = 'button';
    node.addEventListener('click', handler);
    return node;
  }

  function disclosure(title) {
    const element = create('details', '', 'project-detail');
    const summary = create('summary');
    const label = create('span', title);
    const count = create('span', '', 'project-detail-count');
    summary.append(label, count);
    const content = create('div', '', 'project-detail-content');
    element.append(summary, content);
    return { element, content, count };
  }

  function items(values, label) {
    const list = create('ul', '', 'project-reference-list');
    list.setAttribute('aria-label', label);
    for (const { name, path, source } of values) {
      const item = create('li', name || path);
      if (path) item.title = path;
      if (source) item.append(create('small', source, 'project-skill-source'));
      list.append(item);
    }
    return list;
  }

  const error = create('p', '', 'project-panel-error');
  error.setAttribute('role', 'alert');
  error.hidden = true;

  function showError(message) {
    error.textContent = message;
    error.hidden = !message;
    if (message) error.scrollIntoView({ block: 'nearest' });
  }

  async function perform(operation, callback) {
    if (!current?.root || pending.has(current.root)) return false;
    const request = { operation, root: current.root };
    pending.set(request.root, request);
    showError('');
    syncControls();
    try {
      await callback(request.root);
      return current.root === request.root;
    } catch (cause) {
      if (current.root === request.root) {
        const message = (cause?.message ?? String(cause)).replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/, '');
        showError(message);
      }
      return false;
    } finally {
      pending.delete(request.root);
      syncControls();
    }
  }

  const skills = disclosure('Skills');
  const context = disclosure('Contexto');
  const agents = disclosure('Agentes');
  const projectResources = create('section', '', 'project-resources');
  projectResources.setAttribute('aria-label', 'Recursos do projeto');
  const preparation = create('div', '', 'project-panel-preparation');
  const resources = create('div', '', 'project-panel-tools');
  const refresh = button('Atualizar dados', () => perform('overview', (root) => window.flow.projectOverview(root)));
  const setup = button('Gerar configuração e skills faltantes', () => perform('setup', (root) => window.flow.projectTool(root, 'setup')));
  const indexAction = button('Atualizar índice', () => perform('index', (root) => window.flow.projectTool(root, 'index')));
  const indexDetails = create('div');
  context.content.append(indexDetails, indexAction);
  preparation.append(create('p', 'Carregue as skills existentes e o índice desta pasta.', 'muted'));
  resources.append(refresh, setup);
  projectResources.append(preparation, skills.element, context.element, agents.element, resources);

  const executionForm = create('form', '', 'project-execution-form');
  const executionToggle = create('label', '', 'project-execution-toggle');
  const enabled = create('input');
  enabled.type = 'checkbox';
  executionToggle.append(enabled, create('span', 'Permitir execução de agentes'));
  const executionDescription = create('p', 'Usa os modelos configurados na CLI do projeto.', 'muted');
  executionForm.append(executionToggle, executionDescription);
  const models = Object.fromEntries(Object.entries(providers).map(([id, name]) => {
    const field = create('label', '', 'project-model-field');
    const input = create('input');
    input.type = 'text';
    input.maxLength = 100;
    input.spellcheck = false;
    input.autocomplete = 'off';
    field.append(create('span', `Modelo ${name}`), input);
    executionForm.append(field);
    return [id, input];
  }));
  const saveExecution = create('button', 'Salvar agentes');
  saveExecution.type = 'submit';
  executionForm.append(saveExecution);
  executionForm.addEventListener('submit', (event) => {
    event.preventDefault();
    const settings = {
      enabled: enabled.checked,
      models: Object.fromEntries(Object.entries(models).map(([id, input]) => [id, input.value.trim()]))
    };
    perform('execution', (root) => window.flow.configureExecution(root, settings));
  });
  agents.content.append(executionForm);

  const chatSection = create('section', '', 'project-chat-section');
  const chatHeader = create('div', '', 'project-chat-header');
  const chatHeading = create('h3', 'Chats');
  chatHeading.id = 'project-chat-heading';
  chatSection.setAttribute('aria-labelledby', chatHeading.id);
  const addChat = button('Novo chat', () => editChat({}), 'ghost');
  chatHeader.append(chatHeading, addChat);
  const chats = create('ul', '', 'project-chat-list');
  const chatForm = create('form', '', 'project-chat-form');
  chatForm.hidden = true;
  const chatName = create('input');
  chatName.id = 'project-chat-name';
  chatName.type = 'text';
  chatName.maxLength = 80;
  chatName.required = true;
  const chatLabel = create('label', 'Nome do chat');
  chatLabel.htmlFor = chatName.id;
  const chatActions = create('div', '', 'project-chat-actions');
  const submitChat = create('button', 'Criar');
  submitChat.type = 'submit';
  const cancelChat = button('Cancelar', () => {
    closeChatForm();
    addChat.focus();
  }, 'ghost');
  chatActions.append(submitChat, cancelChat);
  chatForm.append(chatLabel, chatName, chatActions);
  chatForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (!chatDraft) return;
    const name = chatName.value.trim();
    if (!name) { chatName.focus(); return; }
    const { id } = chatDraft;
    const saved = await perform('chat', (root) => id ? window.flow.renameChat(root, id, name) : window.flow.newChat(root, name));
    if (!saved) return;
    closeChatForm();
    (chats.querySelector('button[aria-current="true"]') ?? addChat).focus();
  });
  chatSection.append(chatHeader, chatForm, chats);
  panel.append(error, projectResources, chatSection);

  function editChat(draft) {
    chatDraft = draft;
    chatName.value = draft.name ?? '';
    submitChat.textContent = draft.id ? 'Renomear' : 'Criar';
    chatForm.hidden = false;
    chatName.focus();
    chatName.select();
  }

  function closeChatForm() {
    chatDraft = undefined;
    chatForm.hidden = true;
    chatName.value = '';
  }

  function renderResources(snapshot) {
    const overview = snapshot.overview;
    preparation.hidden = Boolean(overview);
    skills.element.hidden = !overview;
    context.element.hidden = !overview;
    agents.element.hidden = !overview?.execution;
    if (!overview) return;

    const library = overview.skills ?? [];
    const nextSkills = JSON.stringify([snapshot.root, library]);
    if (skillsKey !== nextSkills) {
      skillsKey = nextSkills;
      const local = library.filter((skill) => skill.origin !== 'personal');
      const personal = library.filter((skill) => skill.origin === 'personal');
      skills.count.textContent = String(library.length);
      skills.content.replaceChildren(
        create('h4', 'Do projeto'),
        local.length ? items(local, 'Skills do projeto') : create('p', 'Nenhuma skill na pasta.', 'muted'),
        create('h4', 'Biblioteca pessoal'),
        personal.length ? items(personal, 'Skills pessoais') : create('p', 'Nenhuma skill pessoal encontrada.', 'muted')
      );
    }

    const index = overview.index;
    context.count.textContent = index.files ? String(index.files) : '';
    const summary = index.status === 'ready'
      ? `${index.files} arquivos · ${index.chunks} trechos no índice local`
      : (index.status === 'unavailable' ? 'Índice local indisponível.' : 'Nenhum arquivo no índice local.');
    indexDetails.replaceChildren(create('p', summary, 'muted'));
    if (index.paths.length) indexDetails.append(items(index.paths.map((path) => ({ path })), 'Arquivos do índice'));
    const running = snapshot.tasks.find((task) => task.status === 'Executando' && task.inFlight);
    const references = running?.checkpoint?.reading ?? [];
    if (references.length) {
      context.count.textContent = `${index.files} · em uso`;
      indexDetails.append(create('h4', 'Enviados à etapa'), items(references.map((path) => ({ path })), 'Referências enviadas à etapa atual'));
    }

    const nextExecution = JSON.stringify([snapshot.root, overview.execution]);
    if (nextExecution !== executionKey) {
      executionKey = nextExecution;
      enabled.checked = Boolean(overview.execution?.enabled);
      for (const [id, input] of Object.entries(models)) input.value = overview.execution?.models[id] ?? '';
    }
    agents.count.textContent = overview.execution?.enabled ? 'Ativos' : 'Desativados';
  }

  function renderChats(snapshot) {
    const key = JSON.stringify([snapshot.root, snapshot.chatId, snapshot.chats]);
    if (key === chatKey) return;
    chatKey = key;
    chats.replaceChildren();
    for (const chat of snapshot.chats) {
      const row = create('li', '', 'project-chat-row');
      const select = button('', () => {
        if (current.chatId === chat.id) window.dispatchEvent(new Event('flow:show-chat'));
        else perform('chat', (root) => window.flow.selectChat(root, chat.id));
      }, 'ghost project-chat-select');
      select.append(create('span', chat.name));
      if (chat.pending) select.append(create('small', `${chat.pending}`, 'project-detail-count'));
      if (chat.id === snapshot.chatId) select.setAttribute('aria-current', 'true');
      select.title = chat.name;
      const rename = button('Editar', () => editChat(chat), 'ghost project-chat-rename');
      rename.setAttribute('aria-label', `Renomear chat ${chat.name}`);
      row.append(select, rename);
      chats.append(row);
    }
  }

  function syncControls() {
    if (!current) return;
    const request = pending.get(current.root);
    const blocked = Boolean(current.running || current.preparing || request);
    addChat.disabled = blocked;
    refresh.disabled = blocked;
    chatName.disabled = submitChat.disabled = blocked;
    for (const node of chats.querySelectorAll('button')) node.disabled = blocked;
    const locked = blocked || current.graphLocked;
    enabled.disabled = saveExecution.disabled = locked;
    for (const input of Object.values(models)) input.disabled = locked;
    setup.disabled = locked;
    indexAction.disabled = blocked;
    refresh.textContent = request?.operation === 'overview' ? 'Carregando…' : 'Atualizar dados';
    setup.textContent = request?.operation === 'setup' ? 'Gerando…' : 'Gerar configuração e skills faltantes';
    indexAction.textContent = request?.operation === 'index' ? 'Indexando…' : 'Atualizar índice';
  }

  function render(snapshot) {
    if (current?.root !== snapshot.root) {
      closeChatForm();
      showError('');
      for (const detail of [skills, context, agents]) detail.element.open = false;
    }
    current = snapshot;
    panel.hidden = !snapshot.root;
    if (!snapshot.root) return;
    renderResources(snapshot);
    renderChats(snapshot);
    syncControls();
  }

  panel.hidden = true;
  window.addEventListener('flow:state', (event) => render(event.detail));
})();
