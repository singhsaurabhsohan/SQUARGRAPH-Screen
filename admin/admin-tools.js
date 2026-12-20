const $ = id => document.getElementById(id);

function node(tag, label, className) {
  const value = document.createElement(tag);
  if (label) value.textContent = label;
  if (className) value.className = className;
  return value;
}

function button(label, run) {
  const control = node('button', label, 'ad-btn ad-ghost ad-small');
  control.type = 'button';
  control.addEventListener('click', run);
  return control;
}

const format = new Intl.DateTimeFormat('en-IN', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Kolkata' });
const date = timestamp => timestamp ? format.format(new Date(timestamp * 1000)) + ' IST' : '—';
const message = (id, text) => { $(id).textContent = text; };

export function setupAdminTools(api) {
  let page = 0;
  let cursors = [''];
  let selected = '';
  let viewerBusy = false;
  let generation = 0;

  async function loadEditors() {
    const list = $('editorList');
    const session = generation;
    try {
      const { editors } = await api('editors');
      if (session !== generation) return;
      list.replaceChildren(...editors.map(editor => {
        const row = node('li', '', 'ad-tool-row');
        const revoke = button(`Revoke ${editor.email}`, async () => {
          revoke.disabled = true;
          try {
            await api('editors', { method: 'DELETE', body: { id: editor.id } });
            if (session !== generation) return;
            await loadEditors();
            $('editorEmail').focus();
            message('editorStatus', 'Editor access revoked.');
          } catch (error) { message('editorStatus', error.message); revoke.disabled = false; }
        });
        row.append(node('span', editor.email), revoke);
        return row;
      }));
      if (!editors.length) list.append(node('li', 'No Editors listed.'));
    } catch (error) { message('editorStatus', error.message); }
  }

  $('editorForm').addEventListener('submit', async event => {
    event.preventDefault();
    const submit = event.currentTarget.querySelector('[type=submit]');
    submit.disabled = true;
    try {
      await api('editors', { method: 'POST', body: { email: $('editorEmail').value } });
      $('editorForm').reset();
      await loadEditors();
      message('editorStatus', 'Editor added. They can request a sign-in code.');
    } catch (error) { message('editorStatus', error.message); }
    finally { submit.disabled = false; }
  });

  async function loadAudit() {
    const list = $('auditList');
    const session = generation;
    try {
      const { events } = await api('audit');
      if (session !== generation) return;
      list.replaceChildren(...events.map(event => {
        const row = node('li', '', 'ad-audit-row');
        const target = event.target || (event.targetHash ? event.targetHash.slice(0, 12) : '');
        row.append(node('strong', event.action.replace('.', ' ')),
          node('span', [event.actor, target, event.outcome].filter(Boolean).join(' · ')),
          node('small', date(event.occurredAt)));
        return row;
      }));
      if (!events.length) list.append(node('li', 'No audit entries yet.'));
      message('auditStatus', '');
    } catch (error) { message('auditStatus', error.message); }
  }

  async function loadViewers(destination = page) {
    const session = generation;
    const prev = $('viewerPrevious');
    const next = $('viewerNext');
    const previousState = [prev.disabled, next.disabled];
    prev.disabled = next.disabled = true;
    try {
      const after = cursors[destination] || '';
      const data = await api(`viewers${after ? '?after=' + encodeURIComponent(after) : ''}`);
      if (session !== generation) return;
      page = destination;
      cursors = cursors.slice(0, page + 1);
      if (data.next) cursors.push(data.next);
      const list = $('viewerList');
      list.replaceChildren(...data.viewers.map(viewer => {
        const row = node('li', '', 'ad-audit-row');
        row.append(node('strong', viewer.email),
          node('small', `Joined ${date(viewer.createdAt)} · Last sign-in ${date(viewer.lastLogin)}`));
        return row;
      }));
      if (!data.viewers.length) list.append(node('li', 'No viewers on this page.'));
      message('viewerPage', `Page ${page + 1}`);
      prev.disabled = page === 0;
      next.disabled = !data.next;
      message('viewerListStatus', '');
    } catch (error) {
      [prev.disabled, next.disabled] = previousState;
      message('viewerListStatus', error.message);
    }
  }

  $('viewerPrevious').addEventListener('click', () => loadViewers(page - 1));
  $('viewerNext').addEventListener('click', () => loadViewers(page + 1));

  function clearSelection() {
    selected = '';
    $('viewerMatch').hidden = true;
    $('viewerDeleteForm').hidden = true;
    $('viewerDeleteForm').reset();
  }

  $('viewerEmail').addEventListener('input', () => {
    clearSelection();
    message('viewerStatus', '');
  });

  async function withViewerButton(control, run) {
    if (viewerBusy) return;
    viewerBusy = true;
    control.disabled = true;
    const session = generation;
    try { await run(session); }
    catch (error) { message('viewerStatus', error.message); }
    finally { control.disabled = false; viewerBusy = false; }
  }

  $('viewerLookup').addEventListener('submit', event => {
    event.preventDefault();
    withViewerButton($('viewerFind'), async session => {
      clearSelection();
      const email = $('viewerEmail').value.trim();
      const result = await api('viewers/lookup', { method: 'POST', body: { email } });
      if (session !== generation || $('viewerEmail').value.trim() !== email) return;
      if (!result.found) return message('viewerStatus', 'No viewer matches that exact email.');
      selected = email;
      $('viewerMatch').hidden = false;
      message('viewerStatus', `Viewer found · ${result.email}`);
      $('viewerExport').focus();
    });
  });

  $('viewerExport').addEventListener('click', () => withViewerButton($('viewerExport'), async session => {
    if (!selected) return;
    const data = await api('viewers/export', { method: 'POST', body: { email: selected } });
    if (session !== generation) return;
    const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = 'varta-viewer-data.json';
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    message('viewerStatus', 'Viewer data downloaded.');
  }));

  $('viewerDelete').addEventListener('click', () => {
    $('viewerDeleteForm').hidden = false;
    $('viewerConfirm').focus();
  });

  $('viewerCancel').addEventListener('click', () => {
    $('viewerDeleteForm').hidden = true;
    $('viewerDeleteForm').reset();
    $('viewerDelete').focus();
  });

  $('viewerDeleteForm').addEventListener('submit', event => {
    event.preventDefault();
    withViewerButton($('viewerDeleteSubmit'), async session => {
      if (!selected) return;
      await api('viewers', { method: 'DELETE', body: { email: selected, confirmation: $('viewerConfirm').value } });
      if (session !== generation) return;
      clearSelection();
      await loadViewers(0);
      $('viewerEmail').focus();
      message('viewerStatus', 'Viewer account and data deleted.');
    });
  });

  return {
    load(tab) {
      if (tab === 'editors') return loadEditors();
      if (tab === 'audit') return loadAudit();
      if (tab === 'viewers') return loadViewers();
    },
    clear() {
      generation++;
      clearSelection();
      $('viewerLookup').reset();
      $('editorForm').reset();
      for (const id of ['viewerList', 'editorList', 'auditList', 'viewerStatus', 'viewerListStatus', 'editorStatus', 'auditStatus', 'viewerPage']) {
        $(id).replaceChildren();
      }
      page = 0;
      cursors = [''];
    },
  };
}
