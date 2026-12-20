import { ageRatings } from './screen-age.js';

const avatars = { sun: 'Sun', moon: 'Moon', star: 'Star', leaf: 'Leaf', wave: 'Wave', spark: 'Spark' };
const symbols = { sun: '☀', moon: '☾', star: '★', leaf: '❧', wave: '≈', spark: '✦' };

function el(tag, text, className) {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  if (className) node.className = className;
  return node;
}
function button(label, className = 'screen-button screen-button--outline', type = 'button') {
  const node = el('button', label, className);
  node.type = type;
  return node;
}
function field(name, control) {
  const label = el('label', name);
  label.append(control);
  return label;
}
function pinInput() {
  const input = el('input');
  input.type = 'password';
  input.inputMode = 'numeric';
  input.autocomplete = 'off';
  input.pattern = '[0-9]{4,8}';
  input.maxLength = 8;
  return input;
}
function options(values, selected) {
  const select = el('select');
  for (const [value, name] of Object.entries(values)) select.add(new Option(name, value, false, value === selected));
  return select;
}

export function profilePanel(data, { change, say, onUpdate }) {
  const panel = el('section', '', 'screen-profiles');
  const list = el('div', '', 'screen-profile-list');
  const editor = el('div', '', 'screen-profile-editor');
  const { active, profiles } = data;
  let working = false;
  const actions = el('div', '', 'series-actions');
  panel.append(
    el('h3', 'Profiles'),
    el('p', 'The adult account holder manages these profiles. Use nicknames. VARTA does not collect a child’s age or contact details.'),
    el('p', 'Parental controls are a soft guard for this VARTA profile. YouTube has separate controls.'),
    list, actions, editor,
  );

  async function submit(form, run) {
    if (working) return;
    working = true;
    say('');
    const action = form.querySelector('[type="submit"]');
    action.disabled = true;
    try { await run(); }
    catch (error) { say(error.message); }
    finally { working = false; action.disabled = false; }
  }

  function showForm(form) {
    editor.replaceChildren(form);
    form.querySelector('input,select,button')?.focus();
  }

  function confirm(label, route, extra) {
    const form = el('form', '', 'screen-account-form');
    const pin = pinInput();
    pin.required = active.locked;
    if (active.locked) form.append(field('Current profile PIN', pin));
    form.append(button(label, 'screen-button screen-button--primary', 'submit'));
    form.addEventListener('submit', event => {
      event.preventDefault();
      submit(form, () => change(route, { ...extra, pin: pin.value }, true));
    });
    showForm(form);
  }

  for (const profile of profiles) {
    const control = button(profile.nickname, 'screen-profile-choice');
    const icon = el('span', symbols[profile.avatar] || symbols.sun, 'screen-profile-avatar');
    icon.setAttribute('aria-hidden', 'true');
    control.prepend(icon);
    if (profile.id === active.id) {
      control.setAttribute('aria-current', 'true');
      control.append(el('small', 'Active'));
    } else {
      control.addEventListener('click', () => confirm(`Switch to ${profile.nickname}`, 'activate', { id: profile.id }));
    }
    list.append(control);
  }

  function edit(create) {
    const form = el('form', '', 'screen-account-form');
    const profile = create ? {} : active;
    const nickname = el('input');
    nickname.value = profile.nickname || '';
    nickname.maxLength = 32;
    nickname.required = true;
    nickname.autocomplete = 'off';
    const avatar = options(avatars, profile.avatar || 'sun');
    const limit = options(Object.fromEntries([['', 'No age limit'], ...ageRatings.map(value => [value, value])]), profile.ageLimit || '');
    const autoplay = el('input');
    autoplay.type = 'checkbox';
    autoplay.checked = profile.autoplay !== false;
    const pin = pinInput();
    const currentPin = pinInput();
    currentPin.required = active.locked;
    form.append(el('h4', create ? 'Add profile' : 'Edit profile'),
      field('Nickname', nickname), field('Avatar', avatar), field('Maximum age rating', limit),
      field('Autoplay next episode', autoplay), field(create ? 'Profile PIN' : 'New profile PIN', pin));
    if (active.locked) form.append(field('Current profile PIN', currentPin));
    form.append(button('Save profile', 'screen-button screen-button--primary', 'submit'));
    const requirePin = () => { pin.required = Boolean(limit.value) && !profile.locked; };
    limit.addEventListener('change', requirePin);
    requirePin();
    form.addEventListener('submit', event => {
      event.preventDefault();
      submit(form, async () => {
        const result = await change(create ? 'create' : 'edit', {
          nickname: nickname.value, avatar: avatar.value, ageLimit: limit.value,
          autoplay: autoplay.checked, newPin: pin.value, pin: currentPin.value,
        }, !create);
        if (create) onUpdate(result);
      });
    });
    showForm(form);
  }

  const add = button('Add profile');
  add.disabled = profiles.length >= 4;
  add.addEventListener('click', () => edit(true));
  const editButton = button('Edit active profile');
  editButton.addEventListener('click', () => edit(false));
  actions.append(add, editButton);
  if (active.id !== 'default') {
    const remove = button('Delete active profile');
    remove.addEventListener('click', () => confirm('Delete profile and its library', 'delete', {}));
    actions.append(remove);
  }

  if (active.locked) {
    const reset = button('Reset profile PIN by email');
    reset.addEventListener('click', () => {
      const request = el('form', '', 'screen-account-form');
      request.append(el('p', 'Send a one-time code to the adult account holder’s sign-in email.'), button('Send reset code', 'screen-button screen-button--primary', 'submit'));
      request.addEventListener('submit', event => {
        event.preventDefault();
        submit(request, async () => {
          const { challenge } = await change('reset/request', {});
          const form = el('form', '', 'screen-account-form');
          const code = el('input');
          code.inputMode = 'numeric';
          code.autocomplete = 'one-time-code';
          code.maxLength = 12;
          code.required = true;
          const pin = pinInput();
          pin.required = true;
          form.append(field('Email code', code), field('New PIN', pin), button('Reset PIN', 'screen-button screen-button--primary', 'submit'));
          form.addEventListener('submit', done => {
            done.preventDefault();
            submit(form, async () => {
              await change('reset/verify', { challenge, code: code.value, newPin: pin.value });
              editor.replaceChildren();
              reset.focus();
              say('Profile PIN reset.');
            });
          });
          showForm(form);
        });
      });
      showForm(request);
    });
    actions.append(reset);
  }
  return panel;
}
