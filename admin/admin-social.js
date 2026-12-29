import { directVideoLimit, largeVideoLimit } from '/assets/js/screen-social-limits.js';

const names = { youtube: 'YouTube', instagram: 'Instagram', facebook: 'Facebook' };
const labels = { waiting: 'Waiting for upload', uploading: 'Uploading', transferring: 'Ready to resume', processing: 'Processing',
  finishing: 'Submitting', submitted: 'Accepted by platform', failed: 'Failed', review: 'Needs review' };
const platformKeys = Object.keys(names);
const uploadHint = 'Drop a video or browse · Up to 2 GB';
const resumeStatuses = ['waiting', 'failed', 'transferring'];
const route = 'social-publications';
const $ = id => document.getElementById(id);
const dateFormat = new Intl.DateTimeFormat('en-IN', {
  dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Kolkata',
});
const channelLinks = {
  youtube: { url: 'https://studio.youtube.com/', label: 'YouTube Studio' },
  instagram: { url: 'https://www.instagram.com/watchvarta/', label: 'Instagram profile' },
  facebook: { url: 'https://business.facebook.com/latest/', label: 'Meta Business Suite' },
};

function outcome(targets) {
  if (targets.some(target => ['failed', 'review'].includes(target.status))) return 'attention';
  return targets.length && targets.every(target => target.status === 'submitted') ? 'accepted' : 'progress';
}

function resultLink(value) {
  try {
    const url = new URL(value);
    if (url.protocol === 'https:' && ['www.youtube.com', 'www.facebook.com', 'www.instagram.com'].includes(url.host) &&
        !url.username && !url.password) return url.href;
  } catch {}
  return '';
}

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
  const viewButtons = [...document.querySelectorAll('[data-social-view]')];
  const viewHeadings = { overview: 'socialOverviewHeading', composer: 'socialComposerHeading', activity: 'socialHistory' };
  const search = $('socialSearch');
  const platformFilter = $('socialPlatformFilter');
  const statusFilter = $('socialStatusFilter');
  const preview = $('socialVideoPreview');
  const dialog = $('socialReview');
  const drop = $('socialDrop');
  let previewUrl = '';
  let reviewAction = null;
  let loaded = false;
  let loadError = '';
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
    clearPost.disabled = busy;
    $('socialResults').hidden = !active?.created;
    $('socialResults').disabled = busy;
    const count = active?.created ? active.data.targets.length : selected().length;
    $('socialSelection').textContent = count ? count + (count === 1 ? ' destination' : ' destinations') + ' selected' :
      'Choose destinations to continue.';
  }

  function showView(next, focus = true) {
    for (const key of Object.keys(viewHeadings)) $('social-view-' + key).hidden = key !== next;
    for (const button of viewButtons) button.setAttribute('aria-pressed', String(button.dataset.socialView === next));
    if (next !== 'composer') preview.pause();
    if (focus) $(viewHeadings[next]).focus();
  }

  function showActivity(filter = 'all') {
    search.value = '';
    platformFilter.value = 'all';
    statusFilter.value = filter;
    renderActivity();
    showView('activity');
    void load();
  }

  function renderChannels() {
    $('socialChannels').replaceChildren(...platformKeys.map(key => {
      const logo = inputs[key].closest('label').querySelector('.ad-social-logo').cloneNode(true);
      const link = channelLinks[key];
      const status = loadError ? 'Status unavailable' : loaded ?
        (connections[key] ? 'Credentials configured' : 'Setup required') : 'Checking setup';
      return el('article', { class: 'social-channel' },
        el('div', { class: 'social-channel-main' }, logo,
          el('span', {}, el('strong', {}, names[key]), el('small', { class: 'social-subtle' }, status))),
        el('a', { href: link.url, target: '_blank', rel: 'noopener noreferrer' }, link.label));
    }));
  }

  function jobCard(job, compact = false) {
    const article = el('article', { class: 'ad-social-job' },
      el('header', {}, el('b', {}, job.title),
        el('time', { class: 'social-subtle', dateTime: new Date(job.createdAt * 1000).toISOString() },
          dateFormat.format(job.createdAt * 1000) + ' IST')),
      el('ul', { class: 'ad-social-outcomes' }, ...job.targets.map(target => {
        const state = outcome([target]);
        const link = resultLink(target.link);
        return el('li', {}, el('span', {}, names[target.platform]),
          el('span', { class: 'social-state' + (state === 'accepted' ? ' is-good' : state === 'attention' ? ' is-alert' : '') },
            labels[target.status]),
          ...(!compact && link ? [el('a', { href: link, target: '_blank', rel: 'noopener noreferrer' }, 'Open on ' + names[target.platform])] : []),
          ...(!compact && target.note ? [el('small', { class: 'social-outcome-note' }, target.note)] : []));
      })));
    if (!compact && !active?.created && job.bytes > directVideoLimit &&
        Date.now() - job.createdAt * 1000 < 86_400_000 && job.targets.some(target => resumeStatuses.includes(target.status))) {
      article.append(el('button', { class: 'ad-btn ad-ghost ad-small', type: 'button', onclick: () => selectResume(job) },
        'Resume upload'));
    }
    return article;
  }

  function emptyMessage() {
    if (loadError) return 'Publication history is temporarily unavailable.';
    if (!loaded) return 'Loading publications…';
    return ready ? 'No publications yet.' : 'Publication history will appear after setup.';
  }

  function renderActivity() {
    const query = search.value.trim().toLowerCase();
    const selectedPlatform = platformFilter.value;
    const selectedStatus = statusFilter.value;
    const recent = jobs.filter(job => {
      const targets = selectedPlatform === 'all' ? job.targets : job.targets.filter(target => target.platform === selectedPlatform);
      return targets.length && job.title.toLowerCase().includes(query) &&
        (selectedStatus === 'all' || outcome(targets) === selectedStatus);
    });
    const box = $('socialHistoryRows');
    box.setAttribute('aria-busy', String(!loaded && !loadError));
    const result = loaded && jobs.length ? recent.length + (recent.length === 1 ? ' publication' : ' publications') : '';
    if ($('socialMatches').textContent !== result) $('socialMatches').textContent = result;
    box.replaceChildren(...(recent.length ? recent.map(job => jobCard(job)) :
      [el('p', { class: 'social-empty' }, jobs.length ? 'No publications match these filters.' : emptyMessage())]));
  }

  function renderHistory() {
    const totals = { progress: 0, accepted: 0, attention: 0 };
    for (const job of jobs) totals[outcome(job.targets)]++;
    $('socialCountProgress').textContent = ready ? totals.progress : '—';
    $('socialCountAccepted').textContent = ready ? totals.accepted : '—';
    $('socialCountAttention').textContent = ready ? totals.attention : '—';
    $('socialSample').textContent = jobs.length ? 'Latest ' + jobs.length + (jobs.length === 1 ? ' publication' : ' publications') :
      'Recent publications';
    const box = $('socialRecentRows');
    box.setAttribute('aria-busy', String(!loaded && !loadError));
    box.replaceChildren(...(jobs.length ? jobs.slice(0, 3).map(job => jobCard(job, true)) :
      [el('p', { class: 'social-empty' }, emptyMessage())]));
    renderActivity();
  }

  function renderSetup() {
    const message = loadError || (loaded && !ready ? 'Apply migration 0006 in Cloudflare to enable social publishing.' :
      loaded && !Object.values(connections).some(Boolean) ? 'Add your publishing credentials in Cloudflare to enable the channels.' : '');
    $('socialSetup').hidden = !message;
    $('socialSetupMessage').textContent = message;
    renderChannels();
  }

  function updateProgress(label, value) {
    $('socialProgress').hidden = !label;
    const bar = $('socialProgressBar');
    if (!label) return;
    if ($('socialProgressLabel').textContent !== label) $('socialProgressLabel').textContent = label;
    if (Number.isFinite(value)) bar.value = value;
    else bar.removeAttribute('value');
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
        const historyChanged = JSON.stringify(jobs) !== JSON.stringify(data.jobs);
        const setupChanged = !loaded || loadError || ready !== data.ready ||
          JSON.stringify(connections) !== JSON.stringify(data.connections);
        connections = data.connections;
        jobs = data.jobs;
        ready = data.ready;
        loaded = true;
        loadError = '';
        for (const key of platformKeys) if (!connections[key] && !active?.created) inputs[key].checked = false;
        if (historyChanged || setupChanged) renderHistory();
        if (setupChanged) renderSetup();
        controls();
        schedulePoll();
      } catch (error) {
        if (epoch === turn) {
          loadError = error.message;
          renderSetup();
          if (!loaded) renderHistory();
        }
      } finally {
        if (epoch === turn) refreshResult = null;
      }
    })();
    refreshResult = task;
    return task;
  }

  function showPreview(video) {
    if (previewUrl) {
      preview.pause();
      preview.removeAttribute('src');
      preview.load();
      URL.revokeObjectURL(previewUrl);
      previewUrl = '';
    }
    $('socialPreview').hidden = !video;
    $('socialPreviewError').hidden = true;
    $('socialVideoDetails').hidden = true;
    preview.hidden = !video;
    if (video) {
      previewUrl = URL.createObjectURL(video);
      preview.src = previewUrl;
    }
  }

  function resetForm() {
    active = null;
    form.reset();
    showPreview();
    updateProgress();
    $('socialFileName').textContent = uploadHint;
    controls();
  }

  function clear() {
    epoch += 1;
    clearTimeout(poll);
    refreshResult = null;
    connections = {};
    jobs = [];
    ready = busy = loaded = false;
    loadError = '';
    reviewAction = null;
    if (dialog.open) dialog.close();
    resetForm();
    search.value = '';
    platformFilter.value = statusFilter.value = 'all';
    showView('overview', false);
    renderHistory();
    renderSetup();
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
    showView('composer', false);
    renderHistory();
    fileInput.focus();
  }

  async function uploadLarge(submission, targets, turn) {
    const failures = [];
    for (const platform of targets) {
      if (turn !== epoch) break;
      const path = route + '/' + submission.id + '/' + platform;
      updateProgress('Preparing ' + names[platform]);
      try {
        let range = await api(path, { method: 'POST', body: { fingerprint: submission.data.fingerprint } });
        while (turn === epoch && range.status === 'transferring') {
          const { start, end } = range;
          if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start >= end ||
              end > submission.video.size) throw new Error('The platform returned an invalid upload range.');
          const percent = Math.floor(start / submission.video.size * 100);
          updateProgress('Uploading to ' + names[platform] + ' · ' + percent + '%', percent);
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
    say(notice, '');
    updateProgress('Preparing publication');
    try {
      if (!submission.created) {
        await api(route, { method: 'POST', body: submission.data });
        if (turn !== epoch) return;
        submission.created = true;
        void load();
      }
      let uncertain = false;
      let failures = [];
      if (submission.video.size > directVideoLimit) {
        failures = await uploadLarge(submission, targets, turn);
      } else {
        updateProgress('Sending video to the selected platforms');
        try {
          await api(route + '/' + submission.id, { method: 'PUT', video: submission.video });
        } catch {
          uncertain = true;
        }
      }
      if (turn !== epoch) return;
      if (refreshResult) await refreshResult;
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
        updateProgress();
        controls();
        renderActivity();
      }
    }
  }

  function openReview(title, targets, describe, action, retrying = false) {
    $('socialReviewHeading').textContent = retrying ? 'Review remaining uploads' : 'Review before sending';
    $('socialReviewTitle').textContent = title;
    $('socialReviewTargets').replaceChildren(...targets.map(key => el('li', {}, describe(key))));
    $('socialReviewSend').textContent = retrying ? 'Resume uploads' : 'Send to platforms';
    reviewAction = action;
    dialog.showModal();
  }

  async function startUpload(video, data) {
    const turn = epoch;
    let signature;
    if (video.size > directVideoLimit) {
      busy = true;
      controls();
      updateProgress('Preparing the original file');
      try { signature = await fingerprint(video); }
      catch { if (turn === epoch) say(notice, 'The browser could not prepare this file.', 'error'); }
      if (turn !== epoch) return;
      busy = false;
      updateProgress();
      controls();
      if (!signature) return;
    }
    const id = active?.id || crypto.randomUUID();
    active = { id, video, created: false, data: { ...data, id, bytes: video.size, fingerprint: signature } };
    await upload();
  }

  audience.addEventListener('invalid', () => { $('social-youtube-options').open = true; });
  form.addEventListener('submit', event => {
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
    const visibility = $('socialVisibility').value;
    const title = $('socialTitle').value;
    const mode = key => key === 'youtube' ? 'YouTube · ' + visibility :
      key === 'facebook' && large ? 'Facebook Page video · public' : names[key] + ' Reels · public';
    const data = { title, targets, captions, visibility, madeForKids: audience.value === 'yes' };
    openReview(title, targets, mode, () => startUpload(video, data));
  });
  form.addEventListener('input', () => {
    if (!active?.created) active = null;
    controls();
  });
  fileInput.addEventListener('change', async () => {
    const video = file();
    if (video && (!/\.mp4$/i.test(video.name) || video.size < 12 || video.size > largeVideoLimit)) {
      fileInput.value = '';
      $('socialFileName').textContent = uploadHint;
      showPreview();
      controls();
      return say(notice, 'Choose an MP4 up to 2 GB.', 'error');
    }
    $('socialFileName').textContent = video ? video.name + ' · ' + (video.size / 1_000_000).toFixed(1) + ' MB' : uploadHint;
    if (!active?.created || !video) {
      showPreview(video);
      controls();
      return;
    }
    const submission = active;
    const matches = video.size === submission.data.bytes &&
      await fingerprint(video).then(value => value === submission.data.fingerprint, () => false);
    if (active !== submission || video !== file()) return;
    if (!matches) {
      fileInput.value = '';
      $('socialFileName').textContent = uploadHint;
      showPreview();
      say(notice, 'That file does not match the original video.', 'error');
      return;
    }
    active.video = video;
    showPreview(video);
    say(notice, 'Original video selected. Use Retry or resume uploads.');
    controls();
  });

  preview.addEventListener('loadedmetadata', () => {
    const detail = $('socialVideoDetails');
    const seconds = Number.isFinite(preview.duration) ? Math.round(preview.duration) : 0;
    const duration = seconds ? Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0') : '';
    const dimensions = preview.videoWidth && preview.videoHeight ? preview.videoWidth + ' × ' + preview.videoHeight : '';
    detail.textContent = [dimensions, duration].filter(Boolean).join(' · ');
    detail.hidden = !detail.textContent;
  });
  preview.addEventListener('error', () => {
    if (!previewUrl) return;
    preview.hidden = true;
    $('socialPreviewError').hidden = false;
  });

  function fileDrag(event) {
    if (!event.dataTransfer.types.includes('Files')) return;
    event.preventDefault();
    drop.classList.toggle('is-dragging', event.type === 'dragover' && !fileInput.disabled);
  }
  drop.addEventListener('dragover', fileDrag);
  drop.addEventListener('dragleave', () => drop.classList.remove('is-dragging'));
  drop.addEventListener('drop', event => {
    fileDrag(event);
    if (fileInput.disabled || event.dataTransfer.files.length !== 1) return;
    fileInput.files = event.dataTransfer.files;
    fileInput.dispatchEvent(new Event('input', { bubbles: true }));
    fileInput.dispatchEvent(new Event('change', { bubbles: true }));
  });

  $('socialReviewCancel').addEventListener('click', () => dialog.close());
  dialog.addEventListener('close', () => { reviewAction = null; });
  $('socialReviewSend').addEventListener('click', () => {
    const send = reviewAction;
    reviewAction = null;
    dialog.close();
    send?.();
  });
  retry.addEventListener('click', () => {
    const targets = retryable();
    if (!busy && active?.video && targets.length) openReview($('socialTitle').value, targets,
      key => names[key] + ' · original publishing settings', () => upload(targets), true);
  });
  clearPost.addEventListener('click', () => {
    if (busy) return;
    if (active?.created) {
      resetForm();
      renderHistory();
      say(notice, '');
    }
    showView('composer', false);
    fileInput.focus();
  });
  for (const button of viewButtons) button.addEventListener('click', () => showView(button.dataset.socialView));
  for (const button of document.querySelectorAll('[data-social-status]')) {
    button.addEventListener('click', () => showActivity(button.dataset.socialStatus));
  }
  search.addEventListener('input', renderActivity);
  platformFilter.addEventListener('change', renderActivity);
  statusFilter.addEventListener('change', renderActivity);
  refresh.addEventListener('click', () => load());
  $('socialAllActivity').addEventListener('click', () => showActivity());
  $('socialResults').addEventListener('click', () => showActivity());
  clear();
  return { load, clear, hide() {
    preview.pause();
    clearTimeout(poll);
  } };
}
