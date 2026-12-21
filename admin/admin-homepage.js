import { homeLayout, homeRows, maxCustomRows, maxRowItems } from '/assets/js/screen-home-layout.js';

export function setupHomepageBuilder({ el, root, status, announce, getPins, updatePins, onVisibilityChange }) {
  const labels = new Map(homeRows);
  let layout = homeLayout();
  let items = new Map();
  let dragged = null;
  let changed = false;
  const button = (label, onclick) => el('button', { class: 'ad-btn ad-ghost ad-small', type: 'button', onclick }, label);
  const name = id => layout.rows.find(row => row.id === id)?.title || labels.get(id) || 'Untitled row';
  const key = item => item.type + ':' + item.id;
  const separate = (value, separator) => {
    const index = value.indexOf(separator);
    return [value.slice(0, index), value.slice(index + 1)];
  };

  function update(message, focus) {
    changed = true;
    render();
    if (focus) root.querySelector('[data-builder-focus="' + CSS.escape(focus) + '"]')?.focus();
    if (message) announce(status, message, 'ok');
  }

  function move(list, from, to, label, focus) {
    if (from === to || to < 0 || to >= list.length) return;
    list.splice(to, 0, ...list.splice(from, 1));
    update(label + ' moved to position ' + (to + 1) + '.', focus);
  }

  function moves(list, index, context, label, apply = (from, to, control) => move(list, from, to, label, control)) {
    return [-1, 1].map(direction => {
      const word = direction === -1 ? 'up' : 'down';
      const control = context + '-' + word;
      const target = index + direction;
      const node = button('Move ' + word, () => { if (target >= 0 && target < list.length) apply(index, target, control); });
      node.dataset.builderFocus = control;
      node.setAttribute('aria-label', 'Move ' + word + ' for ' + label);
      node.setAttribute('aria-disabled', String(target < 0 || target >= list.length));
      return node;
    });
  }

  function customFields(row) {
    const input = el('input', { value: row.title, maxLength: 60, required: true });
    input.dataset.builderFocus = row.id + '-title';
    input.addEventListener('input', () => { row.title = input.value; changed = true; });
    const members = el('ol', { class: 'ad-builder-members' }, ...row.items.map((item, index) => {
      const ref = key(item);
      const title = items.get(ref) || 'Unavailable item (' + item.id + ')';
      const remove = button('Remove', () => {
        row.items.splice(index, 1);
        update(title + ' removed.', row.id + '-pick');
      });
      remove.setAttribute('aria-label', 'Remove ' + title);
      return el('li', {}, el('span', {}, title),
        el('div', { class: 'ad-actions' }, ...moves(row.items, index, row.id + '-' + ref, title), remove));
    }));
    const used = new Set(row.items.map(key));
    const choices = [...items].filter(([ref]) => !used.has(ref));
    const select = el('select', { disabled: row.items.length >= maxRowItems || !choices.length },
      el('option', { value: '' }, 'Choose a title or playlist'),
      ...choices.map(([value, title]) => el('option', { value }, title)));
    select.dataset.builderFocus = row.id + '-pick';
    const add = button('Add to row', () => {
      if (!select.value) return;
      const [type, id] = separate(select.value, ':');
      row.items.push({ type, id });
      update(items.get(select.value) + ' added.', row.items.length === maxRowItems ? row.id + '-title' : row.id + '-pick');
    });
    add.disabled = true;
    select.addEventListener('change', () => { add.disabled = !select.value; });
    return [
      el('label', {}, 'Row title', input), members,
      el('label', {}, 'Add an item', select),
      el('div', { class: 'ad-actions' }, add,
        el('span', { class: 'ad-msg' }, row.items.length + ' of ' + maxRowItems + ' items')),
    ];
  }

  function renderRow(id, index) {
    const row = layout.rows.find(item => item.id === id);
    const label = name(id);
    const title = el('h2', {}, label);
    const visibility = el('input', { type: 'checkbox', checked: !layout.hidden.includes(id) });
    visibility.addEventListener('change', () => {
      layout.hidden = layout.hidden.filter(key => key !== id);
      if (!visibility.checked) layout.hidden.push(id);
      onVisibilityChange(id, visibility.checked);
      changed = true;
    });
    const handle = el('span', { class: 'ad-builder-handle', draggable: true, textContent: 'Drag to reorder' });
    handle.setAttribute('aria-hidden', 'true');
    handle.addEventListener('dragstart', event => {
      dragged = id;
      event.dataTransfer.effectAllowed = 'move';
      event.dataTransfer.setData('text/plain', id);
    });
    handle.addEventListener('dragend', () => { dragged = null; });
    const controls = moves(layout.order, index, id, label);
    if (row) controls.push(button('Remove row', () => {
      if (!confirm('Remove this custom row from the draft?')) return;
      layout.rows = layout.rows.filter(item => item.id !== id);
      layout.order = layout.order.filter(key => key !== id);
      layout.hidden = layout.hidden.filter(key => key !== id);
      update(label + ' removed.', 'add-row');
    }));
    const node = el('li', { class: 'ad-panel ad-builder-row' }, title,
      el('label', { class: 'ad-check' }, visibility, 'Show ' + label),
      el('div', { class: 'ad-actions' }, handle, ...controls), ...(row ? customFields(row) : []));
    node.addEventListener('dragover', event => {
      if (dragged && dragged !== id) event.preventDefault();
    });
    node.addEventListener('drop', event => {
      if (!dragged || dragged === id) return;
      event.preventDefault();
      const from = layout.order.indexOf(dragged);
      const moved = name(dragged);
      dragged = null;
      move(layout.order, from, index, moved);
    });
    return node;
  }

  function render() {
    const add = button('Add custom row', () => {
      const id = 'row-' + crypto.randomUUID();
      layout.rows.push({ id, title: '', items: [] });
      layout.order.push(id);
      update('Custom row added.', id + '-title');
    });
    add.disabled = layout.rows.length >= maxCustomRows;
    add.dataset.builderFocus = 'add-row';
    const pins = getPins();
    const pinSettings = el('ol', { class: 'ad-builder-members' }, ...pins.map((id, index) => {
      const title = items.get('videos:' + id) || 'Unavailable video (' + id + ')';
      const controls = moves(pins, index, 'pin-' + id, title, (from, to, control) => {
        const next = [...pins];
        next.splice(to, 0, ...next.splice(from, 1));
        updatePins(next);
        update(title + ' moved to pin position ' + (to + 1) + '.', control);
      });
      const unpin = button('Unpin', () => {
        updatePins(pins.filter(pin => pin !== id));
        update(title + ' unpinned.', 'choose-pin');
      });
      unpin.setAttribute('aria-label', 'Unpin ' + title);
      return el('li', {}, el('span', {}, title), el('div', { class: 'ad-actions' }, ...controls, unpin));
    }));
    const choices = [...items].filter(([ref]) => ref.startsWith('videos:') && !pins.includes(ref.slice(7)));
    const selectPin = el('select', { disabled: pins.length >= 6 || !choices.length },
      el('option', { value: '' }, 'Choose a video'),
      ...choices.map(([ref, title]) => el('option', { value: ref.slice(7) }, title)));
    selectPin.dataset.builderFocus = 'choose-pin';
    const pin = button('Pin video', () => {
      if (!selectPin.value || pins.length >= 6) return;
      updatePins([...pins, selectPin.value]);
      update(items.get('videos:' + selectPin.value) + ' pinned.', pins.length < 5 ? 'choose-pin' : 'add-row');
    });
    pin.disabled = true;
    selectPin.addEventListener('change', () => { pin.disabled = !selectPin.value; });
    root.replaceChildren(
      el('div', { class: 'ad-panel ad-builder-row' }, el('h2', {}, 'Pinned videos in Latest'),
        pins.length ? pinSettings : el('p', {}, 'No pinned videos.'),
        el('label', {}, 'Add a pin', selectPin),
        el('div', { class: 'ad-actions' }, pin, el('span', { class: 'ad-msg' }, pins.length + ' of 6 pins'))),
      el('div', { class: 'ad-panel ad-actions' }, add, el('span', { class: 'ad-msg' }, layout.rows.length + ' of ' + maxCustomRows + ' custom rows')),
      el('ol', { class: 'ad-builder-rows' }, ...layout.order.map(renderRow)));
  }

  return {
    load(config) {
      layout = homeLayout(config.homepage, config.sections);
      changed = config.homepage !== undefined;
    },
    syncChoices(sources) {
      items = new Map(Object.entries(sources).flatMap(([type, list]) =>
        list.filter(item => typeof item.title === 'string' && item.title.trim()).map(item => [type + ':' + item.id, item.title])));
    },
    syncVisibility(sections) {
      const hidden = new Set(layout.hidden);
      for (const [id, section] of Object.entries(sections)) {
        if (section.show) hidden.delete(id);
        else hidden.add(id);
      }
      layout.hidden = [...hidden];
    },
    content(sections) {
      if (!changed) return {};
      this.syncVisibility(sections);
      return { homepage: layout };
    },
    clear() { root.replaceChildren(); dragged = null; },
    render,
  };
}

export function setupDevicePreview({ select, open, shell, frame }) {
  let revision;
  let active;
  const resize = () => {
    if (!active || shell.hidden) return;
    const width = Number(select.value);
    const height = 880;
    const scale = Math.min(1, shell.clientWidth / width);
    frame.style.width = width + 'px';
    frame.style.height = height + 'px';
    frame.style.transform = 'scale(' + scale + ')';
    shell.style.height = Math.ceil(height * scale) + 'px';
  };
  new ResizeObserver(resize).observe(shell);
  select.addEventListener('change', resize);
  open.addEventListener('click', () => {
    if (!revision) return;
    active = revision;
    shell.hidden = false;
    frame.src = '/admin/preview/?revision=' + encodeURIComponent(active);
    resize();
  });
  return next => {
    revision = next;
    if (next === active && active) return;
    shell.hidden = true;
    active = null;
    frame.removeAttribute('src');
  };
}
