import { directVideoLimit, largeVideoLimit } from '/assets/js/screen-social-limits.js';

const names = { youtube: 'YouTube', instagram: 'Instagram', facebook: 'Facebook' };
const labels = { waiting: 'Waiting for upload', uploading: 'Uploading', transferring: 'Ready to resume', processing: 'Processing',
  finishing: 'Submitting', submitted: 'Accepted by platform', failed: 'Failed', review: 'Needs review' };
const platformKeys = Object.keys(names);
const uploadHint = 'Up to 2 GB · Use a smaller export for Reels';
const resumeStatuses = ['waiting', 'failed', 'transferring'];
const route = 'social-publications';
const $ = id => document.getElementById(id);

async function fingerprint(video) {
  const sample = await new Blob([String(video.size), video.slice(0, 65_536), video.slice(-65_536)]).arrayBuffer();
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', sample));
  return Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('');
}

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
    .filter(target => resumeStatuses.includes(target.status)).map(target => target.platform) ?? [];

  function controls() {
    const large = (active?.data.bytes ?? file()?.size ?? 0) > directVideoLimit;
    if (large) inputs.instagram.checked = false;
    $('social-facebook-name').textContent = large ? 'Facebook Page video' : 'Facebook Reels';
    for (const key of platformKeys) {
      const tooLarge = key === 'instagram' && large;
      inputs[key].disabled = busy || Boolean(active?.created) || !ready || !connections[key] || tooLarge;
      $('social-' + key + '-options').hidden = !inputs[key].checked;
      $('social-' + key + '-state').textContent = tooLarge ? 'Choose an MP4 up to 90 MB for Instagram' :
        connections[key] ? 'Credentials configured' : 'Setup required';
    }
    audience.required = inputs.youtube.checked;
    fileInput.disabled = busy || Boolean(active?.created && active.video);
    for (const input of [$('socialTitle'), $('socialCaption'), $('socialVisibility'), audience,
      ...platformKeys.map(key => $('social-' + key + '-caption'))]) input.disabled = busy || Boolean(active?.created);
    refresh.disabled = busy;
    submits.disabled = busy || !ready || !selected().length || Boolean(active?.created);
    retry.hidden = !active?.created || !retryable().length;
    retry.disabled = busy || !active?.video;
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
      ...(!active?.created && job.bytes > directVideoLimit && Date.now() - job.createdAt * 1000 < 86_400_000 &&
        job.targets.some(target => resumeStatuses.includes(target.status)) ? [
          el('button', { class: 'ad-btn ad-ghost ad-small', type: 'button', onclick: () => selectResume(job) }, 'Resume upload'),
        ] : []),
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
    $('socialFileName').textContent = uploadHint;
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

  function selectResume(job) {
    if (busy) return;
    resetForm();
    active = { id: job.id, created: true, video: null,
      data: { bytes: job.bytes, fingerprint: job.fingerprint, targets: job.targets.map(target => target.platform) } };
    $('socialTitle').value = job.title;
    say(notice, 'Choose the original MP4 to resume this publication.');
    controls();
    renderHistory();
    fileInput.focus();
  }

  async function uploadLarge(submission, targets, turn) {
    const failures = [];
    for (const platform of targets) {
      if (turn !== epoch) break;
      const path = route + '/' + submission.id + '/' + platform;
      try {
        let range = await api(path, { method: 'POST', body: { fingerprint: submission.data.fingerprint } });
        while (turn === epoch && range.status === 'transferring') {
          const { start, end } = range;
          if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start >= end ||
              end > submission.video.size) throw new Error('The platform returned an invalid upload range.');
          const percent = Math.floor(start / submission.video.size * 100);
          say(notice, 'Uploading to ' + names[platform] + ' · ' + percent + '%');
          range = await api(path, { method: 'PUT', video: submission.video.slice(start, end, 'video/mp4'),
            headers: { 'X-VARTA-Offset': String(start), 'X-VARTA-File': submission.data.fingerprint } });
          if (range.status === 'transferring' && range.start <= start) throw new Error('The upload did not advance.');
        }
        if (range.status !== 'submitted') failures.push(names[platform] + ' · ' + (range.note || labels[range.status]));
      } catch (error) {
        failures.push(names[platform] + ' · ' + error.message);
      }
    }
    return failures;
  }

  async function upload(targets = active.data.targets) {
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
      let failures = [];
      if (submission.video.size > directVideoLimit) {
        failures = await uploadLarge(submission, targets, turn);
      } else {
        say(notice, 'Sending the video to the selected platforms…');
        try {
          await api(route + '/' + submission.id, { method: 'PUT', video: submission.video });
        } catch {
          uncertain = true;
        }
      }
      if (turn !== epoch) return;
      await load();
      if (turn === epoch) say(notice, failures.length ? failures.join(' ') :
        uncertain ? 'Some uploads could not be confirmed. Check each result below.' :
          'Check each platform’s result below.', failures.length ? 'error' : '');
    } catch (error) {
      if (turn === epoch) say(notice, error.message, 'error');
    } finally {
      if (turn === epoch) {
        busy = false;
        controls();
      }
    }
  }

  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (busy || active?.created || !ready) return;
    const video = file();
    const targets = selected();
    if (!video || !/\.mp4$/i.test(video.name) || video.size < 12 || video.size > largeVideoLimit || !targets.length) {
      return say(notice, 'Choose an MP4 up to 2 GB and at least one platform.', 'error');
    }
    const captions = Object.fromEntries(targets.map(key => [key,
      $('social-' + key + '-caption').value.trim() || $('socialCaption').value.trim()]));
    if (captions.instagram?.length > 2200 || (captions.youtube && new TextEncoder().encode(captions.youtube).length > 5000)) {
      return say(notice, 'Instagram captions allow 2,200 characters. YouTube descriptions allow 5,000 UTF-8 bytes.', 'error');
    }
    const large = video.size > directVideoLimit;
    if (!window.confirm('Send this video to ' + targets.map(key => large && key === 'facebook' ?
      'Facebook as a Page video' : names[key]).join(', ') + '?')) return;
    const turn = epoch;
    let signature;
    if (large) {
      busy = true;
      controls();
      try { signature = await fingerprint(video); }
      catch { if (turn === epoch) say(notice, 'The browser could not prepare this file.', 'error'); }
      if (turn !== epoch) return;
      busy = false;
      controls();
      if (!signature) return;
    }
    const id = active?.id || crypto.randomUUID();
    active = { id, video, created: false, data: {
      id, bytes: video.size, title: $('socialTitle').value, targets, captions,
      visibility: $('socialVisibility').value, madeForKids: audience.value === 'yes', fingerprint: signature,
    } };
    upload();
  });
  form.addEventListener('input', () => {
    if (!active?.created) active = null;
    controls();
  });
  fileInput.addEventListener('change', async () => {
    const video = file();
    $('socialFileName').textContent = video ? video.name + ' · ' + (video.size / 1_000_000).toFixed(1) + ' MB' : uploadHint;
    if (!active?.created || !video) return;
    const submission = active;
    const matches = video.size === submission.data.bytes &&
      await fingerprint(video).then(value => value === submission.data.fingerprint, () => false);
    if (active !== submission || video !== file()) return;
    if (!matches) {
      fileInput.value = '';
      $('socialFileName').textContent = uploadHint;
      say(notice, 'That file does not match the original video.', 'error');
      return;
    }
    active.video = video;
    say(notice, 'Original video selected. Use Retry or resume uploads.');
    controls();
  });
  retry.addEventListener('click', () => {
    const targets = retryable();
    if (!busy && active?.video && targets.length && window.confirm('Resume or retry the remaining uploads?')) upload(targets);
  });
  clearPost.addEventListener('click', () => {
    if (busy) return;
    resetForm();
    renderHistory();
    say(notice, '');
    fileInput.focus();
  });
  refresh.addEventListener('click', () => load());
  controls();
  return { load, clear };
}
