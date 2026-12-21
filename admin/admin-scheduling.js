import { earliestSchedule, fromIst, latestSchedule } from '/assets/js/admin-schedule-time.js';

const labels = {
  pending: 'Pending', running: 'Publishing', published: 'Published', cancelled: 'Cancelled',
  needs_review: 'Needs review', failed: 'Failed',
};
const emailLabels = { pending: 'Failure email pending', sent: 'Failure email sent', failed: 'Failure email could not be confirmed' };
const dates = Object.fromEntries(['Asia/Kolkata', 'UTC'].map(timeZone => [timeZone, new Intl.DateTimeFormat('en-IN', {
  timeZone, dateStyle: 'medium', timeStyle: 'short', hourCycle: 'h23',
})]));
const timeLabel = (seconds, timeZone) => dates[timeZone].format(new Date(seconds * 1000));
const inputValue = seconds => new Date(seconds * 1000 + 19800000).toISOString().slice(0, 16);

export function setupAdminScheduling(api, el, say, getDraft, onUpdate) {
  const $ = name => document.getElementById(name);
  const form = $('scheduleForm');
  const time = $('scheduleTime');
  const pause = $('schedulePause');
  const submit = $('scheduleSubmit');
  const cancel = $('scheduleCancel');
  let current;
  let busy = false;
  let epoch = 0;

  function previewTime() {
    const seconds = fromIst(time.value);
    $('scheduleUtc').textContent = seconds == null ? '' : timeLabel(seconds, 'UTC') + ' UTC';
  }

  function row(item) {
    const card = el('li', { class: 'ad-audit-row' },
      el('b', {}, labels[item.status]),
      el('small', {}, 'Revision ' + item.revision.slice(0, 8)),
      el('span', {}, timeLabel(item.dueAt, 'Asia/Kolkata') + ' IST'),
      el('span', {}, timeLabel(item.dueAt, 'UTC') + ' UTC'));
    if (item.emailStatus) card.append(el('small', {}, emailLabels[item.emailStatus]));
    return card;
  }

  function render() {
    const pending = current?.pending;
    const draft = getDraft();
    $('scheduleSetup').hidden = current?.available !== false;
    $('scheduleControls').hidden = !current?.available;
    form.hidden = !current?.available || Boolean(pending);
    submit.disabled = busy || !draft?.approved || Boolean(draft.job) || draft.base !== draft.live;
    pause.checked = current?.paused ?? false;
    pause.disabled = busy;
    cancel.hidden = !pending;
    cancel.disabled = busy;
    const now = Math.floor(Date.now() / 1000);
    time.min = inputValue(Math.ceil((now + earliestSchedule) / 60) * 60);
    time.max = inputValue(now + latestSchedule);
    $('scheduleItems').replaceChildren(...[...(pending ? [pending] : []), ...(current?.history ?? [])].map(row));
    $('scheduleHelp').textContent = pending
      ? (current.paused ? 'Publishing is paused. The schedule is saved.' : 'Immediate publishing is paused until this schedule finishes or is cancelled.')
      : !draft?.approved ? 'Preview and approve a revision before scheduling.' : 'Publishing checks for due work every five minutes. The site build follows.';
    previewTime();
  }

  function apply(data) {
    current = data;
    onUpdate();
  }

  async function run(action, onSuccess) {
    if (busy) return;
    const token = ++epoch;
    busy = true;
    say($('scheduleStatus'), '');
    render();
    try {
      const data = await action();
      if (token !== epoch) return;
      if (onSuccess) onSuccess();
      apply(data);
    } catch (error) {
      if (token === epoch) say($('scheduleStatus'), error.message, 'error');
    } finally {
      if (token === epoch) {
        busy = false;
        render();
      }
    }
  }

  time.addEventListener('input', previewTime);
  form.addEventListener('submit', event => {
    event.preventDefault();
    const dueAt = fromIst(time.value);
    if (dueAt == null) { say($('scheduleStatus'), 'Enter a valid date and time in IST.', 'error'); return; }
    run(() => api('drafts/schedule', { method: 'POST', body: { revision: getDraft().revision, dueAt } }),
      () => { time.value = ''; });
  });
  pause.addEventListener('change', () => {
    const paused = pause.checked;
    run(() => api('drafts/schedule/pause', { method: 'POST', body: { paused } }));
  });
  cancel.addEventListener('click', () => {
    if (current?.pending && confirm('Cancel the pending schedule?')) {
      run(() => api('drafts/schedule/cancel', { method: 'POST', body: { id: current.pending.id } }));
    }
  });

  return {
    render,
    load: () => run(() => api('drafts/schedule')),
    blocked: () => Boolean(current?.pending),
    clear() {
      epoch++;
      current = undefined;
      busy = false;
      time.value = '';
      say($('scheduleStatus'), '');
      render();
    },
  };
}
