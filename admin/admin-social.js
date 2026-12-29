const names = { youtube: 'YouTube', instagram: 'Instagram', facebook: 'Facebook' };
const labels = { waiting: 'Waiting for upload', uploading: 'Uploading', processing: 'Processing',
  finishing: 'Submitting', submitted: 'Accepted by platform', failed: 'Failed', review: 'Needs review' };
const platformKeys = Object.keys(names);
const maxBytes = 50 * 1024 * 1024;
const route = 'social-publications';
const $ = id => document.getElementById(id);

export function setupSocialPublishing(api, el, say) {
  const form = $('socialComposer');
  const inputs = Object.fromEntries([...form.querySelectorAll('[name="social-target"]')].map(input => [input.value, input]));
  const notice = $('socialStatus');
  const fileInput = $('socialVideo');
  const submits = $('socialSubmit');
  const retry = $('socialRetry');
  const clearPost = $('socialNew');
  const audience = $('socialKids');
  const refresh = $('socialRefresh');
  let connections = {};
  let jobs = [];
  let ready = false;
  let active = null;
  let busy = false;
  let epoch = 0;
  let poll;
  let refreshResult;

  const selected = () => platformKeys.filter(key => inputs[key].checked);
  const file = () => fileInput.files[0];
  const retryable = () => jobs.find(job => job.id === active?.id)?.targets
    .filter(target => target.status === 'waiting' || target.status === 'failed').map(target => target.platform) ?? [];

  function controls() {
    for (const key of platformKeys) {
      inputs[key].disabled = busy || Boolean(active?.created) || !ready || !connections[key];
      $('social-' + key + '-options').hidden = !inputs[key].checked;
      $('social-' + key + '-state').textContent = connections[key] ? 'Credentials configured' : 'Setup required';
    }
    audience.required = inputs.youtube.checked;
    for (const input of [fileInput, $('socialTitle'), $('socialCaption'), $('socialVisibility'), audience,
      ...platformKeys.map(key => $('social-' + key + '-caption'))]) input.disabled = busy || Boolean(active?.created);
    refresh.disabled = busy;
    submits.disabled = busy || !ready || !selected().length || Boolean(active?.created);
    retry.hidden = !active?.created || !retryable().length;
    retry.disabled = busy;
    clearPost.hidden = !active?.created;
    clearPost.disabled = busy;
  }

  function renderHistory() {
    const box = $('socialHistoryRows');
    if (!jobs.length) return box.replaceChildren(el('p', { class: 'ad-msg' }, 'No submissions yet.'));
    const format = new Intl.DateTimeFormat('en-IN', {
      dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Kolkata',
    });
    box.replaceChildren(...jobs.map(job => el('article', { class: 'ad-social-job' },
      el('header', {}, el('b', {}, job.title),
        el('small', { class: 'ad-msg' }, format.format(job.createdAt * 1000) + ' IST')),
      el('ul', { class: 'ad-social-outcomes' }, ...job.targets.map(target => el('li', {},
        el('span', {}, names[target.platform] + ' · ' + labels[target.status]),
        target.note ? ' · ' + target.note : '',
        target.link ? el('a', { href: target.link, target: '_blank', rel: 'noopener noreferrer' },
          ' · Open on ' + names[target.platform]) : '',
      ))),
    )));
  }

  function schedulePoll() {
    clearTimeout(poll);
    if ($('tab-social').hidden || !jobs.some(job => job.targets.some(target =>
      ['uploading', 'processing', 'finishing'].includes(target.status)))) return;
    poll = setTimeout(() => {
      if (!$('tab-social').hidden && !document.hidden) load();
      else schedulePoll();
    }, 30_000);
  }

  function load() {
    if (refreshResult) return refreshResult;
    const turn = epoch;
    const task = (async () => {
      try {
        const data = await api(route);
        if (epoch !== turn) return;
        connections = data.connections;
        jobs = data.jobs;
        ready = data.ready;
        for (const key of platformKeys) if (!connections[key] && !active?.created) inputs[key].checked = false;
        renderHistory();
        if (!ready) say(notice, 'Apply migration 0006 in Cloudflare to enable social publishing.', 'error');
        else if (!Object.values(connections).some(Boolean)) say(notice, 'Set up platform credentials in Cloudflare before sending a post.');
        controls();
        schedulePoll();
      } catch (error) {
        if (epoch === turn) say(notice, error.message, 'error');
      } finally {
        if (epoch === turn) refreshResult = null;
      }
    })();
    refreshResult = task;
    return task;
  }

  function resetForm() {
    active = null;
    form.reset();
    $('socialFileName').textContent = 'Up to 50 MiB · Vertical video recommended for Reels';
    controls();
  }

  function clear() {
    epoch += 1;
    clearTimeout(poll);
    refreshResult = null;
    connections = {};
    jobs = [];
    ready = busy = false;
    resetForm();
    renderHistory();
    say(notice, '');
  }

  async function upload() {
    const turn = epoch;
    const submission = active;
    busy = true;
    controls();
    try {
      if (!submission.created) {
        await api(route, { method: 'POST', body: submission.data });
        if (turn !== epoch) return;
        submission.created = true;
      }
      let uncertain = false;
      say(notice, 'Sending the video to the selected platforms…');
      try {
        await api(route + '/' + submission.id, { method: 'PUT', video: submission.video });
      } catch {
        uncertain = true;
      }
      if (turn !== epoch) return;
      await load();
      if (turn === epoch) say(notice, uncertain ? 'Some uploads could not be confirmed. Check each result below.' :
        'Check each platform’s result below. Instagram can take several minutes.');
    } catch (error) {
      if (turn === epoch) say(notice, error.message, 'error');
    } finally {
      if (turn === epoch) {
        busy = false;
        controls();
      }
    }
  }

  form.addEventListener('submit', event => {
    event.preventDefault();
    if (busy || active?.created || !ready) return;
    const video = file();
    const targets = selected();
    if (!video || !/\.mp4$/i.test(video.name) || video.size < 12 || video.size > maxBytes || !targets.length) {
      return say(notice, 'Choose an MP4 up to 50 MiB and at least one platform.', 'error');
    }
    const captions = Object.fromEntries(targets.map(key => [key,
      $('social-' + key + '-caption').value.trim() || $('socialCaption').value.trim()]));
    if (captions.instagram?.length > 2200 || (captions.youtube && new TextEncoder().encode(captions.youtube).length > 5000)) {
      return say(notice, 'Instagram captions allow 2,200 characters. YouTube descriptions allow 5,000 UTF-8 bytes.', 'error');
    }
    if (!window.confirm('Send this video to ' + targets.map(key => names[key]).join(', ') + '?')) return;
    const id = active?.id || crypto.randomUUID();
    active = { id, video, created: false, data: {
      id, bytes: video.size, title: $('socialTitle').value, targets, captions,
      visibility: $('socialVisibility').value, madeForKids: audience.value === 'yes',
    } };
    upload();
  });
  form.addEventListener('input', () => {
    if (!active?.created) active = null;
    controls();
  });
  fileInput.addEventListener('change', () => {
    const video = file();
    $('socialFileName').textContent = video ? video.name + ' · ' + (video.size / 1024 / 1024).toFixed(1) + ' MiB' :
      'Up to 50 MiB · Vertical video recommended for Reels';
  });
  retry.addEventListener('click', () => {
    const targets = retryable();
    if (!busy && targets.length && window.confirm('Retry the waiting and failed uploads?')) upload();
  });
  clearPost.addEventListener('click', () => {
    if (busy) return;
    resetForm();
    say(notice, '');
    fileInput.focus();
  });
  refresh.addEventListener('click', () => load());
  controls();
  return { load, clear };
}
