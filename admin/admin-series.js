import { episodeLimit, nextEpisodeNumber, numberLimit, reorderEntries, seasonLimit, seriesSeasons, validSeason } from '/assets/js/screen-series-order.js';

export function setupSeriesEditor({ el, field, ratingField, youtubeId, videoTitle, redraw, report, openImport }) {
  const emptySeasons = new WeakMap();
  const keys = new WeakMap();
  let key = 0;
  let drag;

  function id(item) {
    if (!keys.has(item)) keys.set(item, ++key);
    return keys.get(item);
  }

  function button(label, run, focus, name = label) {
    const control = el('button', { class: 'ad-btn ad-ghost ad-small', type: 'button', onclick: run }, label);
    if (focus) control.dataset.seriesFocus = focus;
    control.setAttribute('aria-label', name);
    return control;
  }

  function moved(message, focus) {
    report(message, 'ok');
    redraw(focus);
  }

  function reorderButtons(kind, list, index, run, focus) {
    return [-1, 1].map(direction => {
      const word = direction < 0 ? 'up' : 'down';
      const target = index + direction;
      const available = target >= 0 && target < list.length;
      const buttonKey = focus + '-' + word;
      const control = button('Move ' + word, () => {
        if (available) run(index, target, buttonKey);
      }, buttonKey, 'Move ' + word + ' for ' + kind);
      control.setAttribute('aria-disabled', String(!available));
      return control;
    });
  }

  function rowDrag(label, source) {
    const handle = el('span', { class: 'ad-builder-handle', draggable: true }, label);
    handle.setAttribute('aria-hidden', 'true');
    handle.addEventListener('dragstart', event => {
      drag = source;
      event.dataTransfer.effectAllowed = 'move';
      event.dataTransfer.setData('text/plain', label);
    });
    handle.addEventListener('dragend', () => { drag = null; });
    return handle;
  }

  function dropTarget(node, accepts, run) {
    node.addEventListener('dragover', event => {
      if (!accepts(drag)) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = 'move';
    });
    node.addEventListener('drop', event => {
      if (!accepts(drag)) return;
      event.preventDefault();
      event.stopPropagation();
      const source = drag;
      drag = null;
      run(source);
    });
  }

  function moveAcross(series, episode, destination, before) {
    const next = nextEpisodeNumber(series.episodes, destination);
    if (next > numberLimit) return report('There are no episode numbers left in that season.', 'error');
    const target = seriesSeasons(series.episodes).find(group => group.season === destination)?.entries ?? [];
    const slots = [...target.map(entry => entry.number), next];
    target.splice(before ? target.indexOf(before) : target.length, 0, episode);
    episode.season = destination;
    target.forEach((entry, index) => { entry.number = slots[index]; });
    const empties = emptySeasons.get(series) ?? [];
    emptySeasons.set(series, empties.filter(season => season !== destination));
    moved('Episode moved to season ' + destination + '.', 'ep-' + id(episode) + '-up');
  }

  function episodeField(series, episode, group, groups, editable, index) {
    const focus = 'ep-' + id(episode);
    const label = 'season ' + episode.season + ', episode ' + episode.number;
    const video = el('input', { type: 'text', value: episode.video, placeholder: 'Pick a video or paste a YouTube link' });
    video.dataset.seriesFocus = focus + '-video';
    video.setAttribute('list', 'feedVideos');
    const title = el('input', { type: 'text', maxLength: 120, value: episode.title, placeholder: 'Optional' });
    title.addEventListener('input', () => { episode.title = title.value; });
    video.addEventListener('input', () => { episode.video = video.value.trim(); });
    video.addEventListener('change', () => {
      episode.video = youtubeId(video.value) || video.value.trim();
      video.value = episode.video;
      if (!episode.title) title.value = episode.title = videoTitle(episode.video) || '';
    });
    const number = el('input', { type: 'number', min: 1, max: numberLimit, step: 1, value: episode.number });
    number.addEventListener('input', () => { episode.number = number.valueAsNumber; });
    number.addEventListener('change', () => { if (Number.isInteger(episode.number)) report('Episode number updated.'); });

    const node = el('li', { class: 'ad-episode' },
      field('Video', video), field('Episode number', number), field('Episode title', title),
      ratingField(episode, 'Age rating for ' + label));
    if (!editable) return node;

    function reorder(from, to, restore) {
      for (const [entry, slot] of reorderEntries(group.entries, from, to, item => item.number)) entry.number = slot;
      moved('Episode moved to position ' + (to + 1) + '.', restore);
    }

    const remove = button('Remove episode', () => {
      series.episodes.splice(series.episodes.indexOf(episode), 1);
      if (!series.episodes.some(entry => entry.season === group.season)) {
        const empties = emptySeasons.get(series) ?? [];
        if (!empties.includes(group.season)) emptySeasons.set(series, [...empties, group.season]);
      }
      moved('Episode removed from the draft editor.', 'add-episode-' + id(series) + '-' + group.season);
    }, '', 'Remove episode ' + episode.number);
    const controls = el('div', { class: 'ad-actions' },
      rowDrag('Drag episode', { series, episode, group }), ...reorderButtons(label, group.entries, index, reorder, focus), remove);
    const destination = el('select', {}, el('option', { value: '' }, 'Choose a season'),
      ...groups.filter(item => item.season !== group.season).map(item =>
        el('option', { value: String(item.season) }, 'Season ' + item.season)));
    if (groups.length > 1) {
      const move = button('Move episode', () => moveAcross(series, episode, Number(destination.value)));
      move.disabled = true;
      destination.addEventListener('change', () => { move.disabled = !destination.value; });
      controls.append(field('Move to season', destination), move);
    }
    node.append(controls);
    dropTarget(node, source => source?.series === series && source.episode && source.episode !== episode, source => {
      if (source.group === group) reorder(group.entries.indexOf(source.episode), index);
      else moveAcross(series, source.episode, group.season, episode);
    });
    return node;
  }

  return function episodesFor(series, editable) {
    const groupList = seriesSeasons(series.episodes, emptySeasons.get(series));
    const seriesId = id(series);
    const addSeasonKey = 'add-season-' + seriesId;
    const groups = groupList.map((group, index) => {
      const focus = 'series-' + seriesId + '-season';
      const label = 'Season ' + group.season;
      const node = el('div', { class: 'ad-series-season' }, el('h3', {}, label));
      function reorder(from, to, restore) {
        const order = reorderEntries(groupList, from, to, item => item.season);
        const empty = [];
        for (const [entry, slot] of order) {
          if (!entry.entries.length) empty.push(slot);
          for (const episode of entry.entries) episode.season = slot;
        }
        emptySeasons.set(series, empty);
        const [entry, slot] = order[to];
        const old = focus + '-' + entry.season;
        moved('Season moved to position ' + (to + 1) + '.', restore?.replace(old, focus + '-' + slot));
      }
      if (editable) {
        const actions = el('div', { class: 'ad-actions' },
          rowDrag('Drag season', { series, group }),
          ...reorderButtons(label.toLowerCase(), groupList, index, reorder, focus + '-' + group.season),
          button('Add episode', () => {
            const number = nextEpisodeNumber(series.episodes, group.season);
            if (series.episodes.length >= episodeLimit || number > numberLimit) {
              return report('This series or season has no remaining episode slots.', 'error');
            }
            const episode = { video: '', title: '', season: group.season, number };
            series.episodes.push(episode);
            emptySeasons.set(series, (emptySeasons.get(series) ?? []).filter(season => season !== group.season));
            moved('Episode added to the draft editor.', 'ep-' + id(episode) + '-video');
          }, 'add-episode-' + seriesId + '-' + group.season, 'Add episode to ' + label.toLowerCase()));
        if (!group.entries.length) actions.append(button('Remove empty season', () => {
          emptySeasons.set(series, (emptySeasons.get(series) ?? []).filter(season => season !== group.season));
          moved('Empty season removed.', addSeasonKey);
        }));
        node.append(actions);
        dropTarget(node, source => source?.series === series && source.group !== group, source => {
          if (source.episode) moveAcross(series, source.episode, group.season);
          else reorder(groupList.indexOf(source.group), index);
        });
      }
      if (group.entries.length) node.append(el('ol', { class: 'ad-series-episodes' },
        ...group.entries.map((episode, i) => episodeField(series, episode, group, groupList, editable, i))));
      else node.append(el('p', { class: 'ad-msg' }, 'Add an episode to save this season.'));
      return node;
    });
    const controls = el('div', { class: 'ad-actions' });
    if (editable) {
      const used = groupList.map(group => group.season);
      const next = 1 + Math.max(0, ...used);
      const suggested = next <= seasonLimit ? next : Array.from({ length: seasonLimit }, (_, i) => i + 1).find(i => !used.includes(i));
      const input = el('input', { type: 'number', min: 1, max: seasonLimit, step: 1, value: suggested ?? '', disabled: !suggested });
      controls.append(field('New season number', input), button('Add season', () => {
        const season = input.valueAsNumber;
        if (!validSeason(season) || used.includes(season)) return report('Choose an unused season number from 1 to 50.', 'error');
        emptySeasons.set(series, [...(emptySeasons.get(series) ?? []), season]);
        moved('Season ' + season + ' added to the editor.', 'add-episode-' + seriesId + '-' + season);
      }, addSeasonKey), button('Import YouTube playlist', event => {
        openImport(series, groupList[0]?.season ?? 1, event.currentTarget);
      }, 'import-series-' + (series.id || seriesId)));
    }

    return el('div', { class: 'ad-series-groups' }, el('h2', {}, 'Episodes (' + series.episodes.length + ')'), controls, ...groups);
  };
}

export function setupPlaylistReview({ el, api, dialog, form, playlist, season, status, results, submit, close,
  draftInput, canImport, onSaved, report }) {
  let series;
  let trigger;
  let review;
  let busy;
  let generation = 0;

  function reset() {
    review = null;
    results.replaceChildren();
    submit.hidden = true;
    status.textContent = '';
  }

  function open(item, targetSeason, from) {
    const reason = canImport(item);
    if (reason) return report(reason, 'error');
    series = item;
    trigger = from;
    reset();
    busy = false;
    form.querySelector('button').disabled = false;
    playlist.value = '';
    season.value = targetSeason;
    dialog.showModal();
    playlist.focus();
  }

  function dismiss() {
    generation++;
    busy = false;
    reset();
    if (dialog.open) dialog.close();
  }

  close.addEventListener('click', dismiss);
  dialog.addEventListener('close', () => {
    generation++;
    reset();
    if (trigger?.isConnected) trigger.focus();
  });
  for (const control of [playlist, season]) control.addEventListener('input', reset);

  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (busy) return;
    reset();
    const guard = canImport(series);
    if (guard) { status.textContent = guard; return; }
    const button = form.querySelector('button');
    const request = ++generation;
    const enteredPlaylist = playlist.value;
    const enteredSeason = season.valueAsNumber;
    busy = button.disabled = true;
    status.textContent = 'Checking playlist videos…';
    try {
      const data = await api('drafts/playlist-review', { method: 'POST', body: draftInput({
        playlist: enteredPlaylist, season: enteredSeason, series: series.id,
      }) });
      if (request !== generation || !dialog.open || playlist.value !== enteredPlaylist || season.valueAsNumber !== enteredSeason) return;
      review = data;
      const notices = [];
      if (data.truncated) notices.push('Showing the first four playlist pages. Later videos were not checked.');
      if (data.skipped) notices.push(data.skipped + ' unavailable, hidden, or ineligible videos skipped.');
      if (data.alreadyInSeries.length) notices.push(data.alreadyInSeries.length + ' already in this series and will be skipped.');
      status.textContent = [...notices, data.candidates.length ?
        'Choose the videos to append to season ' + enteredSeason + '.' : 'No eligible new videos in these pages.'].join(' ');
      const available = el('ul', { class: 'ad-playlist-candidates' }, ...data.candidates.map(item => {
        const check = el('input', { type: 'checkbox', value: item.video });
        check.addEventListener('change', () => { submit.disabled = !results.querySelector(':checked'); });
        const label = el('label', { class: 'ad-check' }, check, item.title);
        if (item.otherSeries) label.append(el('small', {}, 'Already in another series'));
        return el('li', {}, label);
      }));
      const duplicates = data.alreadyInSeries.length ? el('details', {},
        el('summary', {}, 'Videos already in this series'),
        el('ul', {}, ...data.alreadyInSeries.map(item => el('li', {}, item.title)))) : '';
      results.replaceChildren(available, duplicates);
      submit.hidden = !data.token;
      submit.disabled = true;
    } catch (error) {
      if (request === generation && dialog.open) status.textContent = error.message;
    } finally {
      if (request === generation) busy = button.disabled = false;
    }
  });

  submit.addEventListener('click', async () => {
    if (busy || !review?.token) return;
    const selected = Array.from(results.querySelectorAll('input:checked'), input => input.value);
    if (!selected.length) return;
    busy = submit.disabled = true;
    const request = ++generation;
    form.querySelector('button').disabled = true;
    playlist.disabled = season.disabled = true;
    close.disabled = true;
    status.textContent = 'Adding selected episodes to the draft…';
    try {
      const result = await api('drafts/playlist-import', { method: 'POST', body: { token: review.token, selected } });
      if (request !== generation) return;
      dismiss();
      onSaved(result, trigger?.dataset.seriesFocus);
    } catch (error) {
      if (request === generation && dialog.open) status.textContent = error.message;
    } finally {
      close.disabled = false;
      playlist.disabled = season.disabled = false;
      if (request === generation) {
        busy = false;
        form.querySelector('button').disabled = false;
        submit.disabled = !results.querySelector(':checked');
      }
    }
  });

  dialog.addEventListener('cancel', event => {
    if (close.disabled) event.preventDefault();
  });
  return { open, dismiss };
}
