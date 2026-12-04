const byId = (id) => document.getElementById(id);
const viewport = byId('viewport');
const canvas = byId('canvas');
const shell = document.querySelector('.app-shell');
const drawer = byId('drawer');
const width = 188;
const height = 112;
const minZoom = .08;
const phases = {
  develop: { title: 'Implementar', description: 'Código e correções', icon: 'code' },
  test: { title: 'Validar', description: 'Testes do projeto', icon: 'check' },
  review: { title: 'Revisar', description: 'Revisão e aprovação', icon: 'review' },
  apply: { title: 'Aplicar', description: 'Entregar e avançar', icon: 'apply' }
};
const outcomes = {
  done: 'Concluído', passed: 'Passou', failed: 'Falhou', approved: 'Aprovado', rejected: 'Reprovado', applied: 'Aplicado'
};
const materialKinds = { context: 'Contexto', reminder: 'Lembrete', skill: 'Skill' };
const maxMaterials = 12;
const agents = { codex: 'Codex', claude: 'Claude', gemini: 'Gemini' };
const svgNS = 'http://www.w3.org/2000/svg';
const camera = { x: 0, y: 0, scale: 1 };
const cards = new Map();
const lines = new Map();
let state;
let selectedTask;
let selectedNodeId;
let drag;
let connection;
let graphUpdating = false;
let panMode = false;
let taskDrag;
let editingTask;
const taskDrafts = new Map();
const projectStatuses = {
  running: 'Em execução', pausing: 'Pausando…', paused: 'Pausado', blocked: 'Bloqueado'
};
let quickProjectOptions;
let projectDialogRoot;
let draftingTheme;
let stageColorEdited = false;
let materialListKey;
let materialDraft;
let trailMotion;

function element(tag, options = {}) {
  const node = document.createElement(tag);
  if (options.text) node.textContent = options.text;
  if (options.className) node.className = options.className;
  return node;
}

function icon(name) {
  const svg = document.createElementNS(svgNS, 'svg');
  svg.setAttribute('aria-hidden', 'true');
  const use = document.createElementNS(svgNS, 'use');
  use.setAttribute('href', '#i-' + name);
  svg.append(use);
  return svg;
}

function action(callback) {
  return async (...args) => {
    byId('notice').hidden = true;
    try {
      await callback(...args);
    } catch (error) {
      byId('notice').textContent = error.message.replace(/^Error invoking remote method '[^']+': Error: /, '');
      byId('notice').hidden = false;
    }
  };
}

function projectName(project) {
  return project.name || project.root.split(/[/\\]/).filter(Boolean).at(-1) || 'Quadro de execução';
}

function openProjects(open) {
  shell.dataset.projects = open ? 'open' : 'closed';
  byId('toggle-projects').setAttribute('aria-expanded', String(open));
  if (open && innerWidth <= 780) openDrawer();
}

function openDrawer(panel) {
  drawer.hidden = !panel;
  byId('toggle-queue').setAttribute('aria-expanded', String(panel === 'queue'));
  byId('queue-panel').hidden = panel !== 'queue';
  byId('stage-panel').hidden = panel !== 'stage';
  byId('tab-queue').setAttribute('aria-pressed', String(panel === 'queue'));
  byId('tab-stage').setAttribute('aria-pressed', String(panel === 'stage'));
  if (panel && innerWidth <= 780) openProjects(false);
  if (panel === 'stage') renderStageForm();
  updateCards();
}

function applyCamera() {
  canvas.style.transform = `translate(${camera.x}px,${camera.y}px) scale(${camera.scale})`;
  viewport.style.backgroundPosition = `${camera.x}px ${camera.y}px`;
  viewport.style.backgroundSize = `${22 * camera.scale}px ${22 * camera.scale}px`;
  byId('zoom-level').textContent = Math.round(camera.scale * 100) + '%';
  byId('zoom-in').disabled = camera.scale >= 2;
  byId('zoom-out').disabled = camera.scale <= minZoom;
}

function fit() {
  if (!state || !viewport.clientWidth || !viewport.clientHeight) return;
  const positions = (state.graph?.nodes ?? []).map(position);
  if (!positions.length) {
    Object.assign(camera, { x: viewport.clientWidth / 2, y: viewport.clientHeight / 2, scale: 1 });
    applyCamera();
    return;
  }
  const left = Math.min(...positions.map(([x]) => x)) - 20;
  const right = Math.max(...positions.map(([x]) => x)) + width + 20;
  const top = Math.min(...positions.map(([, y]) => y));
  const correctionRoom = state.graph.edges.some((edge) => isCorrection(edge.outcome)) ? 116 : 32;
  const bottom = Math.max(...positions.map(([, y]) => y)) + height + correctionRoom;
  camera.scale = Math.max(minZoom, Math.min(1,
    (viewport.clientWidth - 38) / (right - left),
    (viewport.clientHeight - 90) / (bottom - top)
  ));
  camera.x = (viewport.clientWidth - camera.scale * (right + left)) / 2;
  camera.y = (viewport.clientHeight - camera.scale * (bottom + top)) / 2;
  applyCamera();
}

function zoom(scale, x = viewport.clientWidth / 2, y = viewport.clientHeight / 2) {
  const next = Math.min(2, Math.max(minZoom, scale));
  const ratio = next / camera.scale;
  camera.x = x - (x - camera.x) * ratio;
  camera.y = y - (y - camera.y) * ratio;
  camera.scale = next;
  applyCamera();
}

function editableGraph() {
  return Boolean(state?.root && state.graph && !state.graphLocked && !state.running && !state.preparing && !graphUpdating);
}

async function changeGraph(change) {
  if (!editableGraph()) return;
  graphUpdating = true;
  const draft = structuredClone(state.graph);
  try {
    change(draft);
    await window.flow.saveGraph(state.root, draft);
  } finally {
    graphUpdating = false;
  }
}

function nodeById(key) {
  return state?.graph?.nodes.find((node) => node.id === key);
}

function position(node) {
  return drag?.kind === 'card' && drag.nodeId === node.id ? drag.position : node.position;
}

function isCorrection(outcome) {
  return outcome === 'failed' || outcome === 'rejected';
}

function outputPosition(node, outcome) {
  const [x, y] = position(node);
  return isCorrection(outcome) ? [x + width / 2, y + height] : [x + width, y + height / 2];
}

function edgePath(from, to, outcome) {
  const [x, y] = outputPosition(from, outcome);
  const [endX, endY] = position(to);
  if (isCorrection(outcome)) {
    const destination = endX + width * (outcome === 'rejected' ? .35 : .65);
    const bend = Math.max(y, endY + height) + (outcome === 'rejected' ? 112 : 67);
    return `M${x} ${y} C${x} ${bend}, ${destination} ${bend}, ${destination} ${endY + height + 3}`;
  }

  const destination = endY + height / 2;
  if (endX >= x) {
    const bend = (x + endX) / 2;
    return `M${x} ${y} C${bend} ${y}, ${bend} ${destination}, ${endX - 3} ${destination}`;
  }

  const lowerY = Math.max(y, destination) + 80;
  return `M${x} ${y} C${x + 90} ${y}, ${x + 35} ${lowerY}, ${x} ${lowerY} H${endX} C${endX - 75} ${lowerY}, ${endX - 70} ${destination}, ${endX - 3} ${destination}`;
}

const previewLine = document.createElementNS(svgNS, 'path');
previewLine.setAttribute('class', 'edge graph-preview');
byId('connections').append(previewLine);

function draw() {
  for (const [key, card] of cards) {
    const node = nodeById(key);
    if (!node) continue;
    const [x, y] = position(node);
    card.node.style.left = x + 'px';
    card.node.style.top = y + 'px';
    for (const [outcome, port] of card.ports) {
      const [portX, portY] = outputPosition(node, outcome);
      port.style.left = portX + 'px';
      port.style.top = portY + 'px';
    }
  }
  for (const edge of state?.graph?.edges ?? []) {
    const from = nodeById(edge.from);
    const to = nodeById(edge.to);
    if (from && to) lines.get(edge.id)?.setAttribute('d', edgePath(from, to, edge.outcome));
  }

  if (trailMotion) {
    const route = lines.get(trailMotion.edgeId)?.getAttribute('d');
    if (route) trailMotion.line.setAttribute('d', route);
  }
  const source = nodeById(connection?.from);
  const pointer = connection?.pointer;
  if (!source || !pointer) {
    previewLine.removeAttribute('d');
    return;
  }
  const [x, y] = outputPosition(source, connection.outcome);
  const [endX, endY] = pointer;
  const bend = (x + endX) / 2;
  previewLine.setAttribute('class', isCorrection(connection.outcome) ? 'edge correction graph-preview' : 'edge graph-preview');
  previewLine.setAttribute('d', `M${x} ${y} C${bend} ${y}, ${bend} ${endY}, ${endX} ${endY}`);
}

function setConnection(next) {
  connection = next;
  const source = nodeById(connection?.from);
  const pending = byId('graph-pending');
  pending.hidden = !source;
  if (source) pending.textContent = `${source.title} · ${outcomes[connection.outcome]} → selecione o destino. Esc cancela.`;
  viewport.classList.toggle('graph-connecting', Boolean(source));
  for (const [nodeId, card] of cards) {
    for (const [outcome, port] of card.ports) {
      const selected = connection?.from === nodeId && connection.outcome === outcome;
      port.dataset.pending = String(selected);
      port.setAttribute('aria-pressed', String(selected));
    }
  }
  draw();
}

function selectPort(from, outcome) {
  if (!editableGraph()) return;
  const same = connection?.from === from && connection.outcome === outcome;
  setConnection(same ? undefined : { from, outcome });
}

async function connectTo(to) {
  if (!editableGraph() || !connection) return;
  const { from, outcome } = connection;
  if (from === to) return;
  if (isCorrection(outcome) && nodeById(to)?.kind !== 'develop') {
    throw new Error('Escolha um cartão de implementação para receber a correção.');
  }
  setConnection();
  await setDestination(from, outcome, to);
}

function setDestination(from, outcome, to) {
  return changeGraph((graph) => {
    const edge = graph.edges.find((entry) => entry.from === from && entry.outcome === outcome);
    graph.edges = graph.edges.filter((entry) => entry !== edge);
    if (to) graph.edges.push({ id: edge?.id ?? crypto.randomUUID(), from, to, outcome });
  });
}

function worldPointer(event) {
  const rect = viewport.getBoundingClientRect();
  return [
    (event.clientX - rect.left - camera.x) / camera.scale,
    (event.clientY - rect.top - camera.y) / camera.scale
  ];
}

function createCard(info) {
  const { id, kind } = info;
  const node = element('button', { className: 'card' });
  node.dataset.nodeId = id;
  const glyph = element('span', { className: 'card-icon' });
  glyph.append(icon(phases[kind].icon));
  const copy = element('span');
  const title = element('span', { className: 'card-title' });
  const subtitle = element('span', { className: 'card-subtitle' });
  const badge = element('span', { className: 'card-state' });
  copy.append(title, subtitle);
  node.append(glyph, copy, badge);
  canvas.append(node);

  node.addEventListener('click', action(async (event) => {
    if (event.detail !== 0) return;
    if (connection) await connectTo(id);
    else showNode(id);
  }));
  node.addEventListener('pointerdown', (event) => {
    if (event.button !== 0 || (panMode && !connection) || !state?.root) return;
    event.stopPropagation();
    node.setPointerCapture(event.pointerId);
    const initial = position(nodeById(id));
    drag = {
      kind: connection || !editableGraph() ? 'choose' : 'card',
      nodeId: id, root: state.root, position: initial, initial,
      x: event.clientX, y: event.clientY, pointerId: event.pointerId, moved: false
    };
  });

  const ports = new Map();
  for (const outcome of state.desktopOutcomes[kind]) {
    const port = element('button', { className: 'graph-port' });
    port.dataset.outcome = outcome;
    port.setAttribute('aria-pressed', 'false');
    canvas.append(port);
    ports.set(outcome, port);

    port.onclick = (event) => {
      if (event.detail === 0) selectPort(id, outcome);
    };
    port.onpointerdown = (event) => {
      if (event.button !== 0 || !editableGraph()) return;
      event.stopPropagation();
      port.setPointerCapture(event.pointerId);
      drag = { kind: 'edge', nodeId: id, outcome, x: event.clientX, y: event.clientY, pointerId: event.pointerId };
    };
  }

  return { node, title, subtitle, badge, ports, kind };
}

function syncGraph() {
  const nodes = state.graph?.nodes ?? [];
  const byKey = new Map(nodes.map((node) => [node.id, node]));
  for (const [key, card] of cards) {
    if (byKey.get(key)?.kind === card.kind) continue;
    card.node.remove();
    for (const port of card.ports.values()) port.remove();
    cards.delete(key);
  }
  for (const node of nodes) {
    if (!cards.has(node.id)) cards.set(node.id, createCard(node));
  }

  const edges = state.graph?.edges ?? [];
  const edgeIds = new Set(edges.map((edge) => edge.id));
  for (const [key, line] of lines) {
    if (edgeIds.has(key)) continue;
    line.remove();
    lines.delete(key);
  }
  for (const edge of edges) {
    let line = lines.get(edge.id);
    if (!line) {
      line = document.createElementNS(svgNS, 'path');
      byId('connections').insertBefore(line, previewLine);
      lines.set(edge.id, line);
    }
    line.setAttribute('class', isCorrection(edge.outcome) ? 'edge correction' : 'edge');
  }
}

viewport.addEventListener('pointerdown', (event) => {
  if (event.button !== 0 && event.button !== 1) return;
  viewport.setPointerCapture(event.pointerId);
  drag = { kind: 'pan', x: event.clientX, y: event.clientY, initial: [camera.x, camera.y], pointerId: event.pointerId };
  viewport.dataset.panning = 'true';
});

viewport.addEventListener('pointermove', (event) => {
  if (!drag) {
    if (connection) {
      connection.pointer = worldPointer(event);
      draw();
    }
    return;
  }
  if (drag.pointerId !== event.pointerId) return;
  const dx = event.clientX - drag.x;
  const dy = event.clientY - drag.y;
  if (drag.kind === 'pan') {
    [camera.x, camera.y] = [drag.initial[0] + dx, drag.initial[1] + dy];
    applyCamera();
    return;
  }
  if (!drag.moved && Math.hypot(dx, dy) < 4) return;
  if (drag.kind === 'edge') {
    const pointer = worldPointer(event);
    if (!drag.moved) setConnection({ from: drag.nodeId, outcome: drag.outcome, pointer });
    else connection.pointer = pointer;
  }
  if (drag.kind === 'card') {
    drag.position = [
      Math.min(3000, Math.max(0, drag.initial[0] + dx / camera.scale)),
      Math.min(3000, Math.max(0, drag.initial[1] + dy / camera.scale))
    ];
  }
  drag.moved = true;
  draw();
});

viewport.addEventListener('pointerup', action(async (event) => {
  if (drag?.pointerId !== event.pointerId) return;
  const ended = drag;
  drag = undefined;
  viewport.dataset.panning = 'false';
  if (ended.kind === 'edge') {
    if (!ended.moved) {
      selectPort(ended.nodeId, ended.outcome);
      return;
    }
    const target = document.elementFromPoint(event.clientX, event.clientY)?.closest('[data-node-id]');
    if (target) await connectTo(target.dataset.nodeId);
    else setConnection();
  } else if (ended.kind === 'choose' || ended.kind === 'card') {
    if (!ended.moved) {
      if (connection) await connectTo(ended.nodeId);
      else showNode(ended.nodeId);
      return;
    }
    if (ended.kind === 'card' && ended.root === state.root) {
      const [x, y] = ended.position;
      try {
        await changeGraph((graph) => {
          graph.nodes.find((node) => node.id === ended.nodeId).position = [Math.round(x), Math.round(y)];
        });
      } finally {
        draw();
      }
    }
  }
}));

viewport.addEventListener('pointercancel', () => {
  if (drag?.kind === 'edge') setConnection();
  drag = undefined;
  viewport.dataset.panning = 'false';
  draw();
});

viewport.addEventListener('wheel', (event) => {
  event.preventDefault();
  if (event.ctrlKey || event.metaKey) {
    const rect = viewport.getBoundingClientRect();
    zoom(camera.scale * Math.exp(-event.deltaY / 300), event.clientX - rect.left, event.clientY - rect.top);
  } else {
    camera.x -= event.deltaX;
    camera.y -= event.deltaY;
    applyCamera();
  }
}, { passive: false });

function activeTask() {
  return state.tasks.find((task) => task.status !== 'Concluída');
}

function inspectedTask() {
  return state.tasks.find((task) => task.id === selectedTask) ?? activeTask() ?? state.tasks.at(-1);
}

function checkpointNode(task) {
  return task?.checkpoint?.nodeId ?? task?.checkpoint?.phase;
}

function renderTrail(task) {
  const reached = new Set();
  let latest;
  const history = task?.history ?? [];
  for (let index = 1; index < history.length; index++) {
    const previous = history[index - 1];
    const next = history[index];
    const from = previous.nodeId ?? previous.phase;
    const to = next.nodeId ?? next.phase;
    const recorded = task.graph?.edges.find((edge) =>
      edge.from === from && edge.to === to && edge.outcome === previous.outcome
    );
    if (!recorded) continue;
    const visible = state.graph.edges.find((edge) =>
      edge.from === from && edge.to === to && edge.outcome === previous.outcome
    );
    if (!visible) continue;
    reached.add(visible.id);
    latest = { edge: visible, index };
  }

  for (const [id, line] of lines) {
    line.classList.toggle('edge-visited', reached.has(id));
    line.classList.toggle('edge-latest', latest?.edge.id === id);
  }

  const motionKey = latest && task.status === 'Executando'
    ? task.id + ':' + latest.index + ':' + latest.edge.id : undefined;
  if (trailMotion?.key === motionKey) return;
  trailMotion?.line.remove();
  trailMotion = undefined;
  if (!motionKey) return;

  const { edge } = latest;
  const line = document.createElementNS(svgNS, 'path');
  line.setAttribute('class', isCorrection(edge.outcome) ? 'edge-motion correction' : 'edge-motion');
  line.setAttribute('pathLength', '100');
  const route = lines.get(edge.id)?.getAttribute('d');
  if (route) line.setAttribute('d', route);
  byId('connections').insertBefore(line, previewLine);
  trailMotion = { key: motionKey, line, edgeId: edge.id };
}

function updateCards() {
  if (!state) return;
  const active = activeTask();
  const task = inspectedTask();
  const readOnly = !state.root || state.graphLocked || state.running || state.preparing;
  for (const [key, card] of cards) {
    const info = nodeById(key);
    card.title.textContent = info.title;
    const count = info.materials?.length;
    const resources = count ? count + (count === 1 ? ' material' : ' materiais') : '';
    card.subtitle.textContent = [info.agent && agents[info.agent], resources, info.description].filter(Boolean).join(' · ');
    card.node.style.setProperty('--node', info.color || `var(--${info.kind})`);
    card.node.classList.toggle('selected', !drawer.hidden && !byId('stage-panel').hidden && key === selectedNodeId);
    card.node.classList.toggle('active', checkpointNode(active) === key && state.running);
    const entered = task?.history.findLast((entry) => (entry.nodeId ?? entry.phase) === key && entry.outcome)
      ?? task?.history.findLast((entry) => (entry.nodeId ?? entry.phase) === key);
    card.badge.dataset.state = '';
    card.badge.textContent = entered ? 'Registrada' : (state.graph.start === key ? 'Início' : 'Aguardando');
    if (checkpointNode(task) === key && task.status === 'Executando') {
      card.badge.textContent = `Tentativa ${task.checkpoint.iteration} · Em execução`;
      card.badge.dataset.state = 'running';
    } else if (checkpointNode(task) === key && ['Bloqueada', 'Pausada'].includes(task.status)) {
      card.badge.textContent = task.status;
      card.badge.dataset.state = task.status === 'Bloqueada' ? 'failed' : 'paused';
    } else if (entered?.outcome) {
      card.badge.textContent = outcomes[entered.outcome];
      card.badge.dataset.state = isCorrection(entered.outcome) ? 'failed' : 'done';
    } else if (task?.status === 'Concluída' && entered) {
      card.badge.textContent = 'Concluída';
      card.badge.dataset.state = 'done';
    }
    card.node.setAttribute('aria-label', [`Etapa: ${info.title}`, card.badge.textContent, resources].filter(Boolean).join(' · '));
    for (const [outcome, port] of card.ports) {
      const destinationId = state.graph.edges.find((edge) => edge.from === key && edge.outcome === outcome)?.to;
      const destination = nodeById(destinationId)?.title;
      port.disabled = readOnly;
      port.dataset.connected = String(Boolean(destination));
      const label = `${info.title} · ${outcomes[outcome]}${destination ? ' → ' + destination : ' · sem conexão'}`;
      port.setAttribute('aria-label', label);
      port.title = label;
    }
  }
  renderTrail(task);
}

function showNode(key) {
  if (!state?.root || !nodeById(key)) return;
  const opening = drawer.hidden;
  selectedNodeId = key;
  openDrawer('stage');
  if (opening && (innerWidth > 1050 || innerWidth <= 780)) fit();
  renderStageHistory();
}

function renderStageForm() {
  const node = nodeById(selectedNodeId);
  if (!node) return;
  const info = phases[node.kind];
  byId('stage-heading').textContent = info.title;
  byId('stage-description').textContent = info.description;
  byId('stage-title').value = node.title;
  byId('stage-caption').value = node.description ?? '';
  byId('stage-color').value = node.color || themeColor(node.kind, state.theme);
  byId('stage-agent-row').hidden = node.kind !== 'develop' && node.kind !== 'review';
  byId('stage-agent').value = node.agent ?? '';
  byId('stage-instructions').value = node.instructions ?? '';
  stageColorEdited = false;
  renderStageControls();
}

function renderStageControls() {
  const node = nodeById(selectedNodeId);
  const editable = Boolean(state.root && !state.graphLocked && !state.running && !state.preparing);
  byId('graph-locked').hidden = editable || !state.root;
  byId('stage-fields').disabled = !editable;
  byId('set-start').hidden = node?.kind !== 'develop' || state.graph.start === node.id;
  byId('set-start').disabled = !editable;
  byId('delete-stage').disabled = !editable;
  renderMaterials(node, editable);
  const section = byId('stage-outputs');
  section.replaceChildren();
  if (!node || !state.desktopOutcomes[node.kind].length) return;
  section.append(element('h3', { text: 'Saídas' }));
  for (const outcome of state.desktopOutcomes[node.kind]) {
    const row = element('label', { className: 'stage-output', text: outcomes[outcome] });
    const select = element('select');
    const unconnected = element('option', { text: 'Sem conexão' });
    unconnected.value = '';
    select.append(unconnected);
    for (const candidate of state.graph.nodes) {
      if (candidate.id === node.id || (isCorrection(outcome) && candidate.kind !== 'develop')) continue;
      const option = element('option', { text: candidate.title });
      option.value = candidate.id;
      select.append(option);
    }
    const edge = state.graph.edges.find((entry) => entry.from === node.id && entry.outcome === outcome);
    select.value = edge?.to ?? '';
    select.disabled = !editable;
    select.onchange = action(async () => {
      try {
        await setDestination(node.id, outcome, select.value);
      } finally {
        renderStageControls();
      }
    });
    row.append(select);
    section.append(row);
  }
}

function acceptsMaterials(node) {
  return node?.kind === 'develop' || node?.kind === 'review';
}

function availableSkills() {
  return (state.overview?.skills ?? []).filter((skill) => skill.id);
}

function renderMaterials(node, editable) {
  const section = byId('stage-materials');
  section.hidden = !acceptsMaterials(node);
  if (section.hidden) return;

  const materials = node.materials ?? [];
  const skills = availableSkills();
  const key = JSON.stringify([state.root, node.id, editable, materials, skills]);
  if (materialListKey === key) return;
  materialListKey = key;
  const add = byId('add-material');
  add.disabled = !editable || materials.length >= maxMaterials;
  add.title = materials.length >= maxMaterials ? 'Limite de 12 materiais por cartão' : '';
  byId('materials-empty').hidden = Boolean(materials.length);
  const list = byId('material-list');
  list.replaceChildren();

  for (const material of materials) {
    const skill = skills.find((entry) => entry.id === material.skillId);
    const row = element('li', { className: 'material-row' });
    const summary = element('div', { className: 'material-summary' });
    const label = element('small', { className: 'material-kind', text: materialKinds[material.kind] });
    label.dataset.kind = material.kind;
    summary.append(label, element('strong', { text: material.title }));
    if (material.kind === 'skill') {
      summary.append(element('small', { className: 'muted', text: skill?.path ?? 'Skill indisponível' }));
    } else {
      const contents = element('details', { className: 'material-preview' });
      contents.append(
        element('summary', { text: material.kind === 'reminder' ? 'Ver lembrete' : 'Ver contexto' }),
        element('pre', { text: material.text })
      );
      summary.append(contents);
    }
    row.append(summary);
    if (editable) {
      const tools = element('div', { className: 'material-tools' });
      const edit = element('button', { className: 'ghost', text: 'Editar' });
      edit.type = 'button';
      edit.setAttribute('aria-label', 'Editar material ' + material.title);
      edit.onclick = () => editMaterial(material);
      const remove = element('button', { className: 'ghost', text: 'Remover' });
      remove.type = 'button';
      remove.setAttribute('aria-label', 'Remover material ' + material.title);
      remove.onclick = action(() => changeGraph((graph) => {
        const current = graph.nodes.find((entry) => entry.id === node.id);
        current.materials = current.materials.filter((entry) => entry.id !== material.id);
      }));
      tools.append(edit, remove);
      row.append(tools);
    }
    list.append(row);
  }
}

function setMaterialError(message = '') {
  const error = byId('material-error');
  error.textContent = message;
  error.hidden = !message;
}

function syncMaterialFields() {
  const kind = byId('material-kind').value;
  const skill = kind === 'skill';
  byId('material-skill-fields').hidden = !skill;
  byId('material-skill').disabled = !skill;
  byId('material-text-fields').hidden = skill;
  byId('material-text').disabled = skill;
  byId('material-text-label').textContent = kind === 'reminder' ? 'Instrução do lembrete' : 'Texto de contexto';
}

function editMaterial(material) {
  const node = nodeById(selectedNodeId);
  if (!editableGraph() || !acceptsMaterials(node) || (!material && (node.materials?.length ?? 0) >= maxMaterials)) return;
  materialDraft = { root: state.root, nodeId: node.id, id: material?.id };
  setMaterialError();
  byId('material-dialog-title').textContent = material ? 'Editar material' : 'Adicionar material';
  byId('material-kind').value = material?.kind ?? 'context';
  byId('material-title').value = material?.title ?? '';
  byId('material-text').value = material?.text ?? '';
  const select = byId('material-skill');
  const skills = availableSkills();
  const used = new Set(node.materials?.filter((entry) => entry.id !== material?.id).map((entry) => entry.skillId));
  const placeholder = new Option(skills.length ? 'Selecione uma skill' : 'Nenhuma skill encontrada', '');
  placeholder.disabled = true;
  select.replaceChildren(placeholder);
  for (const [origin, label] of [['project', 'Do projeto'], ['personal', 'Pessoais']]) {
    const group = element('optgroup');
    group.label = label;
    for (const skill of skills.filter((entry) => entry.origin === origin)) {
      const option = new Option(skill.name + ' · ' + skill.path, skill.id);
      option.disabled = used.has(skill.id);
      group.append(option);
    }
    if (group.children.length) select.append(group);
  }
  select.value = material?.skillId && skills.some((entry) => entry.id === material.skillId) ? material.skillId : '';
  syncMaterialFields();
  byId('material-dialog').showModal();
  byId('material-title').focus();
}

function renderLog(container, task, onlyNode) {
  const expanded = new Set([...container.querySelectorAll('[open]')].map((entry) => entry.dataset.key));
  container.replaceChildren();
  const entries = task?.history ?? [];
  entries.forEach(({ phase, nodeId, title: nodeTitle, iteration, outcome, details, reading }, index) => {
    const key = nodeId ?? phase;
    if (onlyNode && key !== onlyNode) return;
    const item = element('details', { className: 'log-entry' });
    item.dataset.key = task.id + ':' + index;
    item.open = onlyNode ? true : expanded.has(item.dataset.key);
    const title = nodeTitle ?? task.graph?.nodes.find((node) => node.id === key)?.title
      ?? nodeById(key)?.title ?? phases[phase]?.title ?? 'Etapa';
    item.append(
      element('summary', { text: `Tentativa ${iteration} · ${title}${outcomes[outcome] ? ' · ' + outcomes[outcome] : ''}` }),
      element('pre', { text: details || 'Etapa registrada.' })
    );
    if (Array.isArray(reading) && reading.length) {
      const list = element('ul', { className: 'material-reading' });
      list.setAttribute('aria-label', 'Referências enviadas nesta etapa');
      for (const path of reading) list.append(element('li', { text: path }));
      item.append(element('p', { className: 'muted', text: 'Referências enviadas' }), list);
    }
    container.append(item);
  });
  if (task?.result?.patchPath && (!onlyNode || nodeById(onlyNode)?.kind === 'apply')) {
    container.append(element('pre', { text: 'Patch · ' + task.result.patchPath }));
  }
}

function renderStageHistory() {
  const history = byId('stage-history');
  renderLog(history, inspectedTask(), selectedNodeId);
  if (!history.children.length) history.append(element('p', { text: 'Sem atividade nesta etapa.', className: 'muted' }));
}

function renderHistory() {
  const task = inspectedTask();
  const detail = byId('detail');
  detail.textContent = task ? task.error || task.status : 'Selecione uma tarefa para ver as tentativas.';
  detail.dataset.state = task?.error ? 'failed' : '';
  renderLog(byId('history'), task);
  renderStageHistory();
}

function renderProjectSwitcher() {
  const picker = byId('quick-project');
  const options = state.projects.filter((project) => !project.archived).map((project) => [
    project.root, [projectName(project), projectStatuses[project.status]].filter(Boolean).join(' · ')
  ]);
  const roots = JSON.stringify(options.map(([root]) => root));
  if (roots !== quickProjectOptions) {
    quickProjectOptions = roots;
    picker.replaceChildren(...options.map(([root, label]) => new Option(label, root)));
  } else {
    options.forEach(([, label], index) => {
      if (picker.options[index].text !== label) picker.options[index].text = label;
    });
  }
  picker.hidden = options.length < 2 || !state.root;
  byId('project-title').hidden = !picker.hidden;
  picker.value = state.root;
}

function renderProjects() {
  const search = byId('search').value.trim().toLocaleLowerCase('pt-BR');
  const matches = state.projects.filter((project) => (projectName(project) + ' ' + project.root).toLocaleLowerCase('pt-BR').includes(search));
  const list = byId('project-list');
  const archive = byId('archive-list');
  const focusedRoot = list.contains(document.activeElement) ? document.activeElement.dataset.root : undefined;
  list.replaceChildren();
  archive.replaceChildren();
  const active = matches.filter((project) => !project.archived);
  for (const [pinned, label] of [[true, 'Fixados'], [false, 'Seus projetos']]) {
    const group = active.filter((project) => Boolean(project.pinned) === pinned);
    if (group.length && (pinned || active.some((project) => project.pinned))) list.append(element('p', { className: 'group-label', text: label }));
    for (const project of group) {
      const row = element('button', { className: 'project-row ghost' });
      row.title = project.root;
      row.dataset.root = project.root;
      row.setAttribute('aria-current', String(project.root === state.root));
      const label = element('span', { className: 'project-row-label' });
      label.append(element('span', { text: projectName(project) }));
      const status = projectStatuses[project.status];
      if (status) {
        const badge = element('small', { className: 'project-status', text: status });
        badge.dataset.status = project.status;
        label.append(badge);
      }
      row.append(icon('folder'), label, element('small', { text: project.pending ? String(project.pending) : '' }));
      row.onclick = action(async () => {
        if (project.root !== state.root) await window.flow.selectProject(project.root);
        if (innerWidth <= 780) openProjects(false);
      });
      list.append(row);
      if (project.root === focusedRoot) row.focus({ preventScroll: true });
    }
  }
  const archived = matches.filter((project) => project.archived);
  byId('archive').hidden = !archived.length;
  byId('archive-count').textContent = String(archived.length);
  for (const project of archived) {
    const row = element('div', { className: 'archived-row' });
    const restore = element('button', { text: 'Restaurar' });
    restore.setAttribute('aria-label', `Restaurar ${projectName(project)}`);
    restore.onclick = action(async () => {
      await window.flow.projectSettings(project.root, { archived: false });
      await window.flow.selectProject(project.root);
    });
    row.append(element('span', { text: projectName(project) }), restore);
    archive.append(row);
  }
  const empty = byId('projects-empty');
  empty.hidden = Boolean(active.length);
  empty.textContent = search ? 'Nenhum projeto encontrado.' : 'Abra uma pasta para começar.';
}

function showEdit(task) {
  editingTask = task;
  byId('task-label').textContent = task ? 'Editar tarefa' : 'Nova tarefa';
  byId('task').value = task?.text ?? '';
  byId('add-button').textContent = task ? 'Salvar tarefa' : 'Adicionar à fila';
  byId('cancel-edit').hidden = !task;
}

function renderTasks() {
  const list = byId('tasks');
  list.replaceChildren();
  const taskToInspect = inspectedTask();
  state.tasks.forEach((task, index) => {
    const item = element('li');
    const button = element('button', { className: 'task ghost' });
    button.append(element('span', { text: task.text }), element('small', { text: task.status }));
    button.title = task.text;
    button.setAttribute('aria-pressed', String(taskToInspect?.id === task.id));
    button.onclick = () => { selectedTask = task.id; renderTasks(); renderHistory(); updateCards(); };
    item.append(button);
    const tools = element('div', { className: 'task-tools' });
    if (task.status === 'Pendente') {
      item.draggable = true;
      item.ondragstart = (event) => {
        taskDrag = { root: state.root, id: task.id };
        event.dataTransfer.effectAllowed = 'move';
        event.dataTransfer.setData('text/plain', task.id);
      };
      item.ondragend = () => { taskDrag = undefined; item.classList.remove('drop-target'); };
      item.ondragover = (event) => {
        if (taskDrag?.root !== state.root || taskDrag.id === task.id) return;
        event.preventDefault();
        item.classList.add('drop-target');
      };
      item.ondragleave = () => item.classList.remove('drop-target');
      item.ondrop = action(async (event) => {
        event.preventDefault();
        item.classList.remove('drop-target');
        if (taskDrag) await window.flow.reorder(taskDrag.root, taskDrag.id, task.id);
      });
      for (const direction of [-1, 1]) {
        const label = direction < 0 ? 'Subir tarefa' : 'Descer tarefa';
        const move = element('button', { text: direction < 0 ? '↑' : '↓', className: 'ghost' });
        move.title = label;
        move.setAttribute('aria-label', label);
        move.disabled = state.tasks[index + direction]?.status !== 'Pendente';
        move.onclick = action(() => window.flow.move(task.id, direction));
        tools.append(move);
      }
      const edit = element('button', { className: 'ghost' });
      edit.setAttribute('aria-label', 'Editar tarefa');
      edit.title = 'Editar tarefa';
      edit.append(icon('edit'));
      edit.onclick = () => { showEdit(task); byId('task').focus(); };
      tools.append(edit);
    }
    item.append(tools);
    list.append(item);
  });
  byId('empty').hidden = Boolean(state.tasks.length);
}

function themeColor(key, theme) {
  return theme.overrides[key] ?? state.colors[key][theme.preset === 'dark' ? 2 : 1];
}

function applyTheme(theme) {
  document.documentElement.style.colorScheme = theme.preset;
  for (const key of Object.keys(state.colors)) {
    document.documentElement.style.setProperty('--' + key, themeColor(key, theme));
  }
}

function renderColorFields() {
  const fields = byId('color-fields');
  fields.replaceChildren();
  for (const [key, [label]] of Object.entries(state.colors)) {
    const row = element('div', { className: 'color-row' });
    const caption = element('label', { text: label });
    const input = element('input');
    input.type = 'color';
    input.id = 'color-' + key;
    caption.htmlFor = input.id;
    input.value = themeColor(key, draftingTheme);
    const hex = element('input', { className: 'hex-color' });
    hex.value = input.value;
    hex.maxLength = 7;
    hex.spellcheck = false;
    hex.setAttribute('aria-label', label + ' em hexadecimal');
    function preview(value) {
      draftingTheme.overrides[key] = value.toLowerCase();
      applyTheme(draftingTheme);
    }
    input.oninput = () => { hex.value = input.value; preview(input.value); };
    hex.oninput = () => {
      if (!/^#[0-9a-f]{6}$/i.test(hex.value)) return;
      input.value = hex.value;
      preview(hex.value);
    };
    hex.onblur = () => { hex.value = input.value; };
    const controls = element('span', { className: 'color-controls' });
    controls.append(hex, input);
    row.append(caption, controls);
    fields.append(row);
  }
}

function render(next) {
  const switched = state?.root !== next.root;
  const switchedChat = state?.chatId !== next.chatId;
  if ((switched || switchedChat) && state?.chatId && !editingTask) {
    const draft = byId('task').value;
    if (draft) taskDrafts.set(state.chatId, draft);
    else taskDrafts.delete(state.chatId);
  }
  state = next;
  if (switched || switchedChat) {
    if (byId('material-dialog').open) byId('material-dialog').close();
    selectedTask = undefined;
    showEdit();
    byId('task').value = taskDrafts.get(state.chatId) ?? '';
    drag = undefined;
    taskDrag = undefined;
  }
  const needsNode = switched || !nodeById(selectedNodeId);
  if (needsNode) selectedNodeId = nodeById(state.graph?.start)?.id ?? state.graph?.nodes[0]?.id;
  syncGraph();
  if (switched || state.graphLocked || state.running || !nodeById(connection?.from)) setConnection();

  if (editingTask && !state.tasks.some((task) => task.id === editingTask.id && task.status === 'Pendente')) showEdit();
  applyTheme(draftingTheme ?? state.theme);
  const current = activeTask();
  const blocked = current?.status === 'Bloqueada';
  const run = byId('run');
  run.disabled = state.running ? state.pauseRequested : state.preparing || !current || (blocked && Boolean(current.checkpoint));
  if (state.running) run.textContent = state.pauseRequested ? 'Pausando…' : 'Pausar';
  else if (blocked && !current.checkpoint) run.textContent = 'Tentar novamente';
  else run.textContent = (state.paused || current?.status === 'Pausada') ? 'Retomar' : 'Iniciar fila';
  const status = byId('execution');
  const count = state.tasks.filter((task) => task.status !== 'Concluída').length;
  status.textContent = state.running
    ? (state.pauseRequested ? 'Pausando após a etapa atual' : 'Em execução')
    : (state.preparing ? 'Preparando projeto…' : current?.status ?? (state.tasks.length ? 'Fila concluída' : 'Fluxo pronto'));
  status.dataset.state = state.running ? 'running' : blocked ? 'failed'
    : current?.status === 'Pausada' ? 'paused' : state.tasks.length && !count ? 'done' : '';
  byId('queue-count').textContent = String(count);
  byId('queue-count').hidden = !count;
  const selectedChat = state.chats?.find((chat) => chat.id === state.chatId);
  byId('queue-chat').textContent = selectedChat?.name ?? '';
  byId('queue-chat').hidden = !selectedChat?.name;
  byId('project-title').textContent = projectName(state);
  byId('project-path').textContent = state.root;
  byId('project-path').title = state.description || state.root;
  byId('fullscreen').setAttribute('aria-pressed', String(Boolean(state.fullscreen)));
  byId('browser-toggle').disabled = !state.root;
  for (const id of ['project', 'empty-project']) byId(id).disabled = state.openingProject;
  for (const id of ['add-node', 'graph-settings', 'reset-layout']) {
    byId(id).disabled = !state.root || state.graphLocked || state.running || state.preparing;
  }
  for (const id of ['task', 'add-button', 'project-options']) byId(id).disabled = !state.root;
  byId('empty-project').hidden = Boolean(state.root);
  byId('tab-stage').disabled = !state.root || !selectedNodeId;
  if (state.root && selectedNodeId) {
    if (needsNode && !byId('stage-panel').hidden) renderStageForm();
    else renderStageControls();
  } else if (!byId('stage-panel').hidden) openDrawer('queue');
  renderProjectSwitcher();
  renderProjects();
  renderTasks();
  renderHistory();
  updateCards();
  draw();
  if (switchedChat && !switched) openDrawer('queue');
  if (switched || switchedChat) fit();
  window.dispatchEvent(new CustomEvent('flow:state', { detail: state }));
}

byId('toggle-projects').onclick = () => { openProjects(shell.dataset.projects !== 'open'); fit(); };
byId('toggle-queue').onclick = () => { openDrawer(drawer.hidden || byId('queue-panel').hidden ? 'queue' : undefined); fit(); };
byId('tab-queue').onclick = () => openDrawer('queue');
window.addEventListener('flow:show-chat', () => { openDrawer('queue'); fit(); });
byId('tab-stage').onclick = () => openDrawer('stage');
byId('close-drawer').onclick = () => { openDrawer(); fit(); };
byId('quick-project').onchange = action(async (event) => {
  const root = event.target.value;
  if (root && root !== state.root) await window.flow.selectProject(root);
});
byId('search').oninput = () => state && renderProjects();
for (const id of ['project', 'empty-project']) {
  byId(id).onclick = action(async () => {
    await window.flow.project();
    if (state.root && innerWidth <= 780) openProjects(false);
  });
}
byId('fullscreen').onclick = action(() => window.flow.fullscreen());
byId('run').onclick = action(() => state.running ? window.flow.pause() : window.flow.start());
byId('cancel-edit').onclick = () => showEdit();
byId('add').onsubmit = action(async (event) => {
  event.preventDefault();
  const text = byId('task').value.trim();
  if (!text) return;
  const { root, chatId } = state;
  if (editingTask) await window.flow.editTask(root, editingTask.id, text);
  else await window.flow.add(text);
  taskDrafts.delete(chatId);
  if (state.root === root && state.chatId === chatId) showEdit();
});

byId('fit').onclick = fit;
byId('zoom-in').onclick = () => zoom(camera.scale * 1.2);
byId('zoom-out').onclick = () => zoom(camera.scale / 1.2);
byId('zoom-level').onclick = () => zoom(1);
function gridPosition(index) {
  return [30 + (index % 4) * 246, 84 + Math.floor(index / 4) * 190];
}

function newNodePosition(nodes) {
  for (let index = 0; index < 64; index++) {
    const [x, y] = gridPosition(index);
    if (!nodes.some(({ position: [usedX, usedY] }) => Math.abs(x - usedX) < width + 20 && Math.abs(y - usedY) < height + 20)) {
      return [x, y];
    }
  }
  return gridPosition(nodes.length);
}

byId('reset-layout').onclick = action(async () => {
  await changeGraph((graph) => graph.nodes.forEach((node, index) => { node.position = gridPosition(index); }));
  fit();
});
byId('pan').onclick = () => {
  panMode = !panMode;
  viewport.dataset.panMode = String(panMode);
  byId('pan').setAttribute('aria-pressed', String(panMode));
};
window.addEventListener('resize', () => {
  if (innerWidth <= 780 && !drawer.hidden) openProjects(false);
  fit();
});
window.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && connection) setConnection();
});

const nodeDialog = byId('node-dialog');
byId('add-node').onclick = () => {
  if (!editableGraph()) return;
  if (state.graph.nodes.length >= 64) {
    byId('notice').textContent = 'O quadro comporta até 64 cartões.';
    byId('notice').hidden = false;
    return;
  }
  byId('node-form').reset();
  syncNewNodeFields();
  nodeDialog.showModal();
};
function syncNewNodeFields() {
  const kind = byId('node-kind').value;
  byId('node-title').value = phases[kind].title;
  byId('node-agent-row').hidden = kind !== 'develop' && kind !== 'review';
}
byId('node-kind').onchange = syncNewNodeFields;
byId('cancel-node').onclick = () => nodeDialog.close();
byId('node-form').onsubmit = action(async (event) => {
  event.preventDefault();
  const kind = byId('node-kind').value;
  const title = byId('node-title').value.trim();
  if (!title) return;
  const id = crypto.randomUUID();
  await changeGraph((graph) => {
    const agent = byId('node-agent-row').hidden ? undefined : byId('node-agent').value || undefined;
    graph.nodes.push({
      id, kind, title, agent, description: phases[kind].description, position: newNodePosition(graph.nodes)
    });
    if (!graph.start && kind === 'develop') graph.start = id;
  });
  nodeDialog.close();
  showNode(id);
  fit();
});

const graphDialog = byId('graph-dialog');
byId('graph-settings').onclick = () => {
  if (!editableGraph()) return;
  byId('max-corrections').value = state.graph.maxCorrections;
  graphDialog.showModal();
};
byId('cancel-graph').onclick = () => graphDialog.close();
byId('graph-form').onsubmit = action(async (event) => {
  event.preventDefault();
  await changeGraph((graph) => { graph.maxCorrections = byId('max-corrections').valueAsNumber; });
  graphDialog.close();
});

byId('add-material').onclick = () => editMaterial();
byId('cancel-material').onclick = () => byId('material-dialog').close();
byId('material-dialog').onclose = () => {
  if (!byId('material-dialog').open) materialDraft = undefined;
};
byId('material-kind').onchange = syncMaterialFields;
byId('material-skill').onchange = () => {
  const skill = availableSkills().find((entry) => entry.id === byId('material-skill').value);
  if (skill && !byId('material-title').value.trim()) byId('material-title').value = skill.name.slice(0, 120);
};
byId('material-form').onsubmit = async (event) => {
  event.preventDefault();
  setMaterialError();
  const draft = materialDraft;
  const title = byId('material-title').value.trim();
  const kind = byId('material-kind').value;
  const text = byId('material-text').value.trim();
  const skillId = byId('material-skill').value;
  if (!draft || state.root !== draft.root || !editableGraph()) {
    setMaterialError('A edição deste cartão está indisponível.');
    return;
  }
  if (!title || (kind === 'skill' ? !skillId : !text)) {
    setMaterialError('Preencha o nome e o conteúdo do material.');
    return;
  }

  const save = byId('save-material');
  save.disabled = true;
  try {
    await changeGraph((graph) => {
      const node = graph.nodes.find((entry) => entry.id === draft.nodeId);
      const material = { id: draft.id ?? crypto.randomUUID(), kind, title };
      if (kind === 'skill') material.skillId = skillId;
      else material.text = text;
      const materials = node.materials ?? [];
      node.materials = draft.id
        ? materials.map((entry) => entry.id === draft.id ? material : entry) : [...materials, material];
    });
    if (materialDraft === draft) byId('material-dialog').close();
  } catch (error) {
    if (materialDraft === draft) {
      setMaterialError(error.message.replace(/^Error invoking remote method '[^']+': Error: /, ''));
    }
  } finally {
    save.disabled = false;
  }
};

byId('stage-color').oninput = () => { stageColorEdited = true; };
byId('stage-form').onsubmit = action(async (event) => {
  event.preventDefault();
  const title = byId('stage-title').value.trim();
  if (!title) return;
  await changeGraph((graph) => {
    const node = graph.nodes.find((item) => item.id === selectedNodeId);
    node.title = title;
    node.description = byId('stage-caption').value;
    if (stageColorEdited) node.color = byId('stage-color').value;
    if (node.kind === 'develop' || node.kind === 'review') {
      node.agent = byId('stage-agent').value || undefined;
      node.instructions = byId('stage-instructions').value || undefined;
    }
  });
  renderStageForm();
});
byId('reset-stage').onclick = action(async () => {
  await changeGraph((graph) => {
    const node = graph.nodes.find((item) => item.id === selectedNodeId);
    node.title = phases[node.kind].title;
    node.description = phases[node.kind].description;
    delete node.color;
  });
  renderStageForm();
});
byId('set-start').onclick = action(() => changeGraph((graph) => { graph.start = selectedNodeId; }));
byId('delete-stage').onclick = action(async () => {
  const removed = selectedNodeId;
  await changeGraph((graph) => {
    graph.nodes = graph.nodes.filter((node) => node.id !== removed);
    graph.edges = graph.edges.filter((edge) => edge.from !== removed && edge.to !== removed);
    if (graph.start === removed) graph.start = '';
  });
  if (state.graph.nodes.length) fit();
});

const appearance = byId('appearance');
byId('theme').onclick = () => {
  draftingTheme = { preset: state.theme.preset, overrides: { ...state.theme.overrides } };
  byId('preset').value = draftingTheme.preset;
  renderColorFields();
  appearance.showModal();
};
byId('cancel-theme').onclick = () => appearance.close();
appearance.onclose = () => { draftingTheme = undefined; applyTheme(state.theme); };
byId('preset').onchange = (event) => {
  draftingTheme.preset = event.target.value;
  applyTheme(draftingTheme);
  renderColorFields();
};
byId('reset-theme').onclick = () => {
  draftingTheme.overrides = {};
  applyTheme(draftingTheme);
  renderColorFields();
};
byId('theme-form').onsubmit = action(async (event) => {
  event.preventDefault();
  await window.flow.theme(draftingTheme.preset, draftingTheme.overrides);
  appearance.close();
});

const projectDialog = byId('project-dialog');
byId('project-options').onclick = () => {
  projectDialogRoot = state.root;
  byId('project-name').value = projectName(state);
  byId('project-description').value = state.description ?? '';
  byId('pin-project').checked = Boolean(state.pinned);
  byId('archive-project').disabled = state.running;
  byId('project-repo').textContent = state.root;
  projectDialog.showModal();
};
byId('cancel-project').onclick = () => projectDialog.close();
byId('archive-project').onclick = action(async () => {
  await window.flow.projectSettings(projectDialogRoot, { archived: true });
  projectDialog.close();
});
byId('project-form').onsubmit = action(async (event) => {
  event.preventDefault();
  const name = byId('project-name').value.trim();
  if (!name) return;
  await window.flow.projectSettings(projectDialogRoot, {
    name, description: byId('project-description').value, pinned: byId('pin-project').checked
  });
  projectDialog.close();
});

if (innerWidth <= 780) openProjects(false);
new ResizeObserver(fit).observe(viewport);
window.addEventListener('DOMContentLoaded', () => {
  window.flow.onUpdate(render);
  action(async () => render(await window.flow.state()))();
}, { once: true });
