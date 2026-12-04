(() => {
  const shell = document.querySelector('.app-shell');
  const storageKey = 'rods.desktop.panelWidths';
  const compact = matchMedia('(max-width: 780px)');
  const overlay = matchMedia('(max-width: 1050px)');
  const projects = document.getElementById('projects');
  const browser = document.getElementById('browser-workspace');
  const drawer = document.getElementById('drawer');
  const panels = [
    { element: projects, label: 'Projetos', minimum: 160, direction: 1 },
    { element: browser, label: 'Abas', minimum: 220, direction: -1 },
    { element: drawer, label: 'Detalhes', minimum: 230, direction: -1 }
  ];
  const preferences = new Map();

  try {
    for (const [id, width] of Object.entries(JSON.parse(localStorage.getItem(storageKey) ?? '{}'))) {
      if (panels.some(({ element }) => element.id === id) && Number.isFinite(width)) preferences.set(id, width);
    }
  } catch {
    // Unavailable or invalid preferences fall back to the default layout.
  }

  function save() {
    try {
      localStorage.setItem(storageKey, JSON.stringify(Object.fromEntries(preferences)));
    } catch {
      // Resizing still works for the current window.
    }
  }

  function layout() {
    const width = shell.clientWidth;
    const projectsOpen = shell.dataset.projects !== 'closed';
    const visible = panels.filter(({ element }) => !element.hidden && (element !== projects || projectsOpen));
    const priority = [...preferences.keys()].reverse();
    const rank = ({ element }) => priority.indexOf(element.id) + 1 || panels.length + 1;
    const ordered = visible.sort((left, right) => rank(left) - rank(right));

    function fit(group, available) {
      let reserved = group.reduce((total, panel) => total + panel.minimum, 0);
      const extra = available - reserved;
      for (const panel of group) {
        const { element, minimum, divider } = panel;
        panel.limit = Math.max(minimum, minimum + extra);
        reserved -= minimum;
        const maximum = Math.max(minimum, available - reserved);
        const fallback = element === projects ? 226
          : element === drawer ? (compact.matches ? maximum : 310)
          : Math.min(700, Math.max(305, width * (drawer.hidden ? .42 : .31)));
        panel.width = Math.round(Math.min(maximum, Math.max(minimum, preferences.get(element.id) ?? fallback)));
        available -= panel.width;
        shell.style.setProperty(`--${element.id}-width`, `${panel.width}px`);
        divider.setAttribute('aria-valuenow', panel.width);
        divider.setAttribute('aria-valuemin', minimum);
        divider.setAttribute('aria-valuemax', panel.limit);
      }
    }

    if (compact.matches) {
      fit(ordered.filter(({ element }) => element !== drawer), width);
      fit(ordered.filter(({ element }) => element === drawer), width);
    } else {
      fit(ordered, width - (overlay.matches ? 0 : 160));
    }
  }

  function resize(panel, width) {
    const { id } = panel.element;
    preferences.delete(id);
    preferences.set(id, Math.min(Math.max(panel.minimum, panel.limit), Math.max(panel.minimum, width)));
    layout();
  }

  for (const panel of panels) {
    const { element, label, direction } = panel;
    const divider = document.createElement('div');
    divider.className = 'panel-divider';
    divider.tabIndex = 0;
    divider.setAttribute('role', 'separator');
    divider.setAttribute('aria-orientation', 'vertical');
    divider.setAttribute('aria-controls', element.id);
    divider.setAttribute('aria-label', `Largura de ${label}`);
    divider.title = `Arraste para ajustar a largura de ${label}`;
    element.prepend(divider);
    panel.divider = divider;

    let drag;
    divider.addEventListener('pointerdown', (event) => {
      if (!event.isPrimary || event.button !== 0 || shell.hasAttribute('data-resizing')) return;
      drag = { id: event.pointerId, x: event.clientX, width: panel.width };
      divider.setPointerCapture(event.pointerId);
      divider.dataset.dragging = '';
      shell.dataset.resizing = '';
      window.dispatchEvent(new Event('flow:panel-resize'));
    });
    divider.addEventListener('pointermove', (event) => {
      if (drag?.id !== event.pointerId) return;
      const width = drag.width + (event.clientX - drag.x) * direction;
      if (width !== panel.width) resize(panel, width);
    });
    divider.addEventListener('lostpointercapture', () => {
      drag = undefined;
      delete divider.dataset.dragging;
      delete shell.dataset.resizing;
      save();
      window.dispatchEvent(new Event('flow:panel-resize'));
    });
    divider.addEventListener('keydown', (event) => {
      const step = event.shiftKey ? 40 : 10;
      const widths = {
        ArrowLeft: panel.width - step * direction,
        ArrowRight: panel.width + step * direction,
        Home: panel.minimum,
        End: panel.limit
      };
      if (!Object.hasOwn(widths, event.key)) return;
      event.preventDefault();
      resize(panel, widths[event.key]);
      save();
    });
  }

  const visibility = new MutationObserver(layout);
  visibility.observe(shell, { attributes: true, attributeFilter: ['data-projects'] });
  for (const { element } of panels) {
    visibility.observe(element, { attributes: true, attributeFilter: ['hidden'] });
  }
  new ResizeObserver(layout).observe(shell);
  layout();
})();
