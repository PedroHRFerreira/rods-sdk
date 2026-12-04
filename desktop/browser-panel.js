(() => {
  const panel = document.getElementById('browser-workspace');
  const toggle = document.getElementById('browser-toggle');
  if (!panel || !toggle) return;

  let current;
  let visible = false;
  let tabsKey;
  let boundsKey;
  let frame;
  let adding;
  let busyRoot;

  function element(tag, text, className) {
    const node = document.createElement(tag);
    if (text) node.textContent = text;
    if (className) node.className = className;
    return node;
  }

  function button(text, label, handle, className = '') {
    const node = element('button', text, className);
    node.type = 'button';
    if (label) {
      node.setAttribute('aria-label', label);
      node.title = label;
    }
    node.addEventListener('click', handle);
    return node;
  }

  function errorMessage(cause) {
    return (cause?.message ?? String(cause)).replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/, '');
  }

  function setError(target, message) {
    target.textContent = message;
    target.hidden = !message;
  }

  async function action(callback, target = error) {
    if (!current?.root) return false;
    const root = current.root;
    setError(target, '');
    try {
      await callback(root);
      return current?.root === root;
    } catch (cause) {
      if (current?.root === root) setError(target, errorMessage(cause));
      return false;
    }
  }

  const heading = element('h2', 'Abas do projeto');
  heading.id = 'browser-heading';
  panel.setAttribute('aria-labelledby', heading.id);
  toggle.setAttribute('aria-controls', panel.id);
  toggle.setAttribute('aria-expanded', 'false');

  const header = element('header', '', 'browser-panel-header');
  const actions = element('div', '', 'browser-controls');
  const add = button('+', 'Adicionar aba', () => {
    if (!current?.root || dialog.open) return;
    adding = current.root;
    setError(formError, '');
    form.reset();
    dialog.showModal();
    url.focus();
    scheduleBounds();
  });
  const hide = button('×', 'Ocultar abas', () => {
    visible = false;
    render(current);
    void action((root) => window.flow.browserHide(root));
    toggle.focus();
  }, 'ghost');
  actions.append(add, hide);
  header.append(heading, actions);

  const tabs = element('nav', '', 'browser-tab-list');
  tabs.setAttribute('aria-label', 'Abas salvas');
  const toolbar = element('div', '', 'browser-toolbar');
  const controls = element('div', '', 'browser-controls');
  controls.setAttribute('aria-label', 'Controles do navegador');
  const command = (kind) => action((root) => window.flow.browserCommand(root, kind));
  const back = button('‹', 'Voltar página', () => command('back'), 'ghost');
  const forward = button('›', 'Avançar página', () => command('forward'), 'ghost');
  const reload = button('⟳', 'Recarregar página', () => command('reload'), 'ghost');
  const external = button('↗', 'Abrir no navegador padrão', () => command('external'), 'ghost');
  controls.append(back, forward, reload);
  const address = element('div', '', 'browser-address');
  address.setAttribute('aria-label', 'Endereço atual');
  toolbar.append(controls, address, external);

  const error = element('p', '', 'browser-error');
  error.setAttribute('role', 'alert');
  error.hidden = true;
  const surface = element('div', '', 'browser-surface');
  surface.setAttribute('aria-label', 'Página da aba selecionada');
  const pageStatus = element('p', '', 'browser-page-status');
  pageStatus.setAttribute('role', 'status');
  surface.append(pageStatus);
  panel.append(header, tabs, toolbar, error, surface);
  const agentAccess = element('input');
  agentAccess.type = 'checkbox';
  const agentOptions = element('label', '', 'browser-agent-options');
  const agentStatus = element('span', '', 'muted');
  agentStatus.setAttribute('role', 'status');
  agentOptions.append(agentAccess, document.createTextNode('Disponível ao agente'), agentStatus);
  toolbar.after(agentOptions);
  agentAccess.addEventListener('change', () => {
    const id = current?.browserSelection;
    const allowed = agentAccess.checked;
    if (id) void action((root) => window.flow.browserShare(root, id, allowed)).then(() => render(current));
  });

  const dialog = element('dialog', '', 'browser-add-dialog');
  dialog.setAttribute('aria-labelledby', 'browser-dialog-title');
  const form = element('form');
  const dialogTitle = element('h2', 'Adicionar aba');
  dialogTitle.id = 'browser-dialog-title';
  const title = document.createElement('input');
  title.id = 'browser-tab-title';
  title.type = 'text';
  title.maxLength = 80;
  title.autocomplete = 'off';
  title.placeholder = 'Nome opcional';
  const titleLabel = element('label', 'Nome da aba');
  titleLabel.htmlFor = title.id;
  const url = document.createElement('input');
  url.id = 'browser-tab-url';
  url.type = 'url';
  url.required = true;
  url.maxLength = 4096;
  url.spellcheck = false;
  url.autocomplete = 'off';
  url.placeholder = 'https://exemplo.com';
  const urlLabel = element('label', 'Endereço da aba');
  urlLabel.htmlFor = url.id;
  const descriptor = element('p', 'Use HTTPS ou um endereço HTTP local.', 'muted');
  descriptor.id = 'browser-url-help';
  url.setAttribute('aria-describedby', descriptor.id);
  const formError = element('p', '', 'browser-error');
  formError.setAttribute('role', 'alert');
  formError.hidden = true;
  const formActions = element('div', '', 'dialog-actions');
  const cancel = button('Cancelar', '', () => dialog.close(), 'ghost');
  const confirm = element('button', 'Adicionar aba', 'primary');
  confirm.type = 'submit';
  formActions.append(cancel, confirm);
  form.append(dialogTitle, titleLabel, title, urlLabel, url, descriptor, formError, formActions);
  dialog.append(form);
  document.body.append(dialog);

  function syncAddForm() {
    const busy = Boolean(adding && busyRoot === adding);
    title.disabled = url.disabled = confirm.disabled = busy;
    confirm.textContent = busy ? 'Adicionando…' : 'Adicionar aba';
  }

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (adding !== current?.root || busyRoot) return;
    const name = title.value.trim();
    const input = url.value.trim();
    if (!input) return;
    busyRoot = adding;
    syncAddForm();
    try {
      const added = await action((root) => window.flow.browserAdd(root, name, input), formError);
      if (added) dialog.close();
    } finally {
      busyRoot = undefined;
      syncAddForm();
    }
  });

  dialog.addEventListener('close', () => {
    adding = undefined;
    scheduleBounds();
  });

  function renderTabs() {
    const { root, tabs: entries = [], browserSelection } = current;
    const key = JSON.stringify([root, entries, browserSelection]);
    if (key === tabsKey) return;
    tabsKey = key;
    const active = document.activeElement;
    const focus = tabs.contains(active) ? active.dataset.tabControl : undefined;
    const rows = entries.map((tab) => {
      const row = element('div', '', 'browser-tab');
      const selected = tab.id === browserSelection;
      row.dataset.selected = String(selected);
      const open = button(tab.title, 'Ver aba ' + tab.title, () => {
        void action((project) => window.flow.browserSelect(project, tab.id));
      }, 'browser-tab-open ghost');
      open.dataset.tabControl = tab.id + ':open';
      if (selected) open.setAttribute('aria-current', 'true');
      const close = button('×', 'Fechar aba ' + tab.title, async () => {
        const wasFocused = document.activeElement === close;
        const removed = await action((project) => window.flow.browserClose(project, tab.id));
        if (removed && wasFocused && !document.activeElement?.closest('button')) {
          (tabs.querySelector('[aria-current=true]') ?? add).focus();
        }
      }, 'browser-tab-close ghost');
      close.dataset.tabControl = tab.id + ':close';
      row.append(open, close);
      return row;
    });
    tabs.replaceChildren(...rows);
    if (focus) {
      for (const control of tabs.querySelectorAll('[data-tab-control]')) {
        if (control.dataset.tabControl === focus) control.focus({ preventScroll: true });
      }
    }
  }

  function addressLabel(value) {
    try {
      const url = new URL(value);
      return url.origin + (url.pathname === '/' ? '' : url.pathname);
    } catch {
      return '';
    }
  }

  function render(snapshot) {
    if (!snapshot) return;
    if (current?.root !== snapshot.root) {
      visible = false;
      boundsKey = undefined;
      setError(error, '');
      if (dialog.open) dialog.close();
    }
    const activity = snapshot.browserAgentActivity;
    if (activity?.root === snapshot.root && activity.nonce !== current?.browserAgentActivity?.nonce) {
      if (!visible || snapshot.browserSelection !== current?.browserSelection) boundsKey = undefined;
      visible = true;
    }
    current = snapshot;
    const selected = snapshot.tabs?.find(({ id }) => id === snapshot.browserSelection);
    const navigation = snapshot.browserNavigation?.id === selected?.id ? snapshot.browserNavigation : undefined;
    panel.hidden = !snapshot.root || !visible;
    toggle.disabled = !snapshot.root;
    toggle.setAttribute('aria-expanded', String(!panel.hidden));
    renderTabs();
    const location = addressLabel(navigation?.url ?? selected?.url);
    address.textContent = location || 'Selecione uma aba';
    address.title = location;
    back.disabled = !navigation?.canGoBack;
    forward.disabled = !navigation?.canGoForward;
    reload.disabled = external.disabled = !selected;
    agentOptions.hidden = !selected;
    agentAccess.checked = selected?.agentAccess === true;
    agentStatus.textContent = activity?.root === snapshot.root && activity.id === selected?.id
      ? `${activity.operation} com o agente…` : '';
    pageStatus.textContent = navigation?.error
      || (!selected ? 'Adicione uma aba ou selecione uma das abas salvas.' : 'Carregando página…');
    pageStatus.hidden = Boolean(selected && navigation && !navigation.loading && !navigation.error);
    surface.dataset.failed = String(Boolean(navigation?.error));
    surface.setAttribute('aria-busy', String(Boolean(selected && (!navigation || navigation.loading))));
    scheduleBounds();
  }

  function scheduleBounds() {
    if (frame !== undefined) return;
    frame = requestAnimationFrame(() => {
      frame = undefined;
      const selection = current?.browserSelection;
      const root = current?.root;
      if (!root || !selection) {
        boundsKey = undefined;
        return;
      }
      const activeError = current.browserNavigation?.id === selection && current.browserNavigation?.error;
      const covered = document.querySelector('dialog[open], .app-shell[data-resizing]');
      const rect = !panel.hidden && !covered && !activeError ? surface.getBoundingClientRect() : null;
      const dimensions = rect
        ? { x: Math.ceil(rect.left), y: Math.ceil(rect.top), width: Math.max(0, Math.floor(rect.right) - Math.ceil(rect.left)), height: Math.max(0, Math.floor(rect.bottom) - Math.ceil(rect.top)) }
        : { x: 0, y: 0, width: 0, height: 0 };
      const key = JSON.stringify([root, selection, dimensions]);
      if (key === boundsKey) return;
      boundsKey = key;
      void window.flow.browserBounds(root, selection, dimensions).catch((cause) => {
        if (current?.root === root && current.browserSelection === selection) {
          setError(error, errorMessage(cause));
        }
      });
    });
  }

  toggle.addEventListener('click', () => {
    if (!current?.root) return;
    if (visible) hide.click();
    else {
      visible = true;
      render(current);
      add.focus();
    }
  });
  const size = new ResizeObserver(scheduleBounds);
  size.observe(surface);
  size.observe(document.body);
  window.addEventListener('resize', scheduleBounds);
  window.addEventListener('flow:panel-resize', scheduleBounds);
  const dialogs = new MutationObserver((changes) => {
    if (changes.some((change) => change.target instanceof HTMLDialogElement)) scheduleBounds();
  });
  dialogs.observe(document.body, { attributes: true, attributeFilter: ['open'], subtree: true });
  window.addEventListener('flow:state', ({ detail }) => render(detail));
})();
