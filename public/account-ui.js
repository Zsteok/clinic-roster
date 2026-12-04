export function createAccountUI(ui) {
  const { el, t, button, actions, api, content, toolbar, table, edit, field, mutate, quick, setNotice,
    localizedError } = ui;
  let screen = 'login';
  let clinic;
  let method = 'email';
  let credential = 'code';
  let identity = '';
  let challenge;
  let challengeCode = '';
  let feedback = '';
  let sending = false;

  function go(next) {
    screen = next;
    feedback = '';
    entry();
  }

  function status(text, error = false) {
    const box = content.querySelector('.account-status');
    if (!box) return;
    box.setAttribute('role', error ? 'alert' : 'status');
    box.textContent = text;
  }

  async function perform(task) {
    if (sending) return;
    sending = true;
    status('');
    const buttons = Array.from(content.querySelectorAll('button'));
    buttons.forEach((item) => { item.disabled = true; });
    try {
      await task();
    } catch (error) {
      status(localizedError(error), true);
    } finally {
      sending = false;
      buttons.forEach((item) => { item.disabled = false; });
    }
  }

  function labeled(label, control) {
    const wrapper = el('label', t(label));
    wrapper.append(control);
    return wrapper;
  }

  function input(name, label, type = 'text', options = {}) {
    const control = el('input');
    Object.assign(control, { name, type, required: true }, options);
    return labeled(label, control);
  }

  function nameFields() {
    const group = el('fieldset', null, 'account-name-fields');
    const row = el('div', null, 'account-name-row');
    for (const [name, label, prefix, autocomplete] of [
      ['firstName', 'First name', 'F', 'given-name'],
      ['lastName', 'Last name', 'L', 'family-name'],
    ]) {
      const control = el('input');
      Object.assign(control, { name, type: 'text', autoComplete: autocomplete, maxLength: 80,
        placeholder: prefix + ' · ' + t(label), required: name === 'firstName' });
      control.setAttribute('aria-label', t(label));
      row.append(control);
    }
    group.append(el('legend', t('Full name')), row);
    return group;
  }

  function options(name, label, choices, selected) {
    const picker = el('select');
    picker.name = name;
    picker.append(...choices.map(([value, caption]) => new Option(caption, value)));
    if (selected) picker.value = selected;
    return labeled(label, picker);
  }

  function hospital() {
    const choices = ui.hospitals();
    return options('clinic', 'Hospital', choices, clinic);
  }

  function codeField(value = '') {
    return input('code', 'Verification code', 'text',
      { inputMode: 'numeric', autoComplete: 'one-time-code', pattern: '[0-9]{6}', maxLength: 6, value });
  }

  function trustChoice() {
    const trust = el('input');
    Object.assign(trust, { type: 'checkbox', name: 'trust' });
    const row = labeled('Trust this device for 30 days', trust);
    row.className = 'trust-choice';
    return row;
  }

  function sendHint(channel) {
    const selected = ui.deliveryModes()[channel];
    if (selected === 'autofill') return el('p', t('Offline email codes fill in automatically.'));
    if (selected === 'local') return el('p', t('Offline SMS verification code: data/last-sms-code.txt'));
    if (selected === 'unavailable') return el('p', t('Verification delivery is unavailable.'));
    return el('p', t(channel === 'email' ? 'Check your email for the verification code.' : 'Check your SMS for the verification code.'));
  }

  function isCurrentRequest(form, requested) {
    if (!form.isConnected) return false;
    const fields = new FormData(form);
    return Object.entries(requested).every(([key, value]) => fields.get(key) === value);
  }

  function showRequestedCode(form, result, requested) {
    if (!isCurrentRequest(form, requested)) return;
    const code = form.elements.namedItem('code');
    if (result.autofillCode && code) {
      code.value = result.autofillCode;
      status(t('Verification code filled in.'));
    } else {
      status(t('Verification code requested.'));
    }
  }

  function entry(reset = false) {
    if (reset) {
      screen = 'login';
      credential = 'code';
      challenge = undefined;
      challengeCode = '';
      feedback = '';
    }
    ui.entryHeading();
    const pane = el('section', null, 'panel account-panel');
    const pageMode = ui.operatorPage() ? 'operator' : screen;
    if (!ui.operatorPage()) {
      const links = actions(
        button('Sign in', () => go('login')),
        button('Create account', () => go('register')),
      );
      links.children[pageMode === 'register' ? 1 : 0].setAttribute('aria-current', 'page');
      pane.append(links);
    }
    const heading = el('h2', t({
      login: 'Sign in',
      register: 'Create account',
      verify: 'Verify sign-in',
      operator: 'Hospital operator',
    }[pageMode]));
    const form = el('form', null, 'account-form');
    if (pageMode !== 'verify') form.append(hospital());
    if (pageMode === 'login') {
      const mode = options('kind', 'Sign-in method', [['email', t('Email')], ['phone', t('Verified phone')]], method);
      function identityInput(value) {
        return input('identity', value === 'email' ? 'Email' : 'Phone with country code', value === 'email' ? 'email' : 'tel',
          { value: identity, autoComplete: 'username' });
      }
      let identifier = identityInput(method);
      let hint = sendHint(method === 'email' ? 'email' : 'sms');
      mode.querySelector('select').addEventListener('change', (event) => {
        method = event.target.value;
        identity = '';
        const replacement = identityInput(method);
        identifier.replaceWith(replacement);
        identifier = replacement;
        if (credential === 'code') {
          const replacementHint = sendHint(method === 'email' ? 'email' : 'sms');
          hint.replaceWith(replacementHint);
          hint = replacementHint;
          form.elements.code.value = '';
          status('');
        }
      });
      form.append(mode, identifier);
      if (credential === 'code') {
        const request = button('Send verification code', () => {
          if (!identifier.querySelector('input').reportValidity()) return;
          const { clinic: chosen, kind, identity: destination } = Object.fromEntries(new FormData(form));
          clinic = chosen;
          identity = destination;
          perform(async () => {
            const requested = { clinic, kind, identity };
            const result = await api('/auth/send-login-code', null, requested);
            if (!isCurrentRequest(form, requested)) return;
            if (result.registrationRequired) {
              go('register');
              const registration = content.querySelector('.account-form');
              showRequestedCode(registration, result, { clinic: chosen, email: destination });
              status(t('This email has no account at this hospital. Complete registration to sign in.'));
              registration.elements.namedItem('firstName')?.focus();
              return;
            }
            showRequestedCode(form, result, requested);
          });
        });
        form.append(actions(request), hint, codeField(), trustChoice());
      } else {
        form.append(input('password', 'Password', 'password', { autoComplete: 'current-password', maxLength: 128 }));
      }
    }
    if (pageMode === 'register') {
      const email = input('email', 'Email', 'email', { autoComplete: 'email', value: method === 'email' ? identity : '' });
      const requestCode = button('Send email code', () => {
        const emailField = email.querySelector('input');
        if (!emailField.reportValidity()) return;
        perform(async () => {
          const data = Object.fromEntries(new FormData(form));
          clinic = data.clinic;
          const requested = { clinic, email: data.email };
          const result = await api('/auth/send-registration', null, requested);
          showRequestedCode(form, result, requested);
        });
      });
      form.append(options('role', 'Account type', [['client', t('Patient account')], ['staff', t('Hospital staff account')]]),
        nameFields(), email, actions(requestCode), sendHint('email'),
        codeField(), input('password', 'Password', 'password', { autoComplete: 'new-password', minLength: 10, maxLength: 128 }));
      for (const name of ['clinic', 'email']) {
        form.elements.namedItem(name).addEventListener('input', () => {
          form.elements.namedItem('code').value = '';
        });
      }
    }
    if (pageMode === 'verify') form.append(sendHint('email'), codeField(challengeCode), trustChoice());
    if (pageMode === 'operator') {
      form.append(input('key', 'Local operator key', 'password', { maxLength: 128, autoComplete: 'off' }),
        el('p', t('Find the local operator key in the project data folder.')));
    }

    const caption = t({ login: 'Sign in', register: 'Create account', verify: 'Verify and sign in', operator: 'Enter management workspace' }[pageMode]);
    const submit = el('button', caption, 'primary');
    submit.type = 'submit';
    const submitRow = actions(submit);
    if (pageMode === 'verify') submitRow.append(button('Back to sign in', () => {
      challenge = undefined;
      challengeCode = '';
      go('login');
    }));
    if (pageMode === 'login') {
      submitRow.append(button(credential === 'code' ? 'Use password' : 'Use verification code', () => {
        const data = Object.fromEntries(new FormData(form));
        clinic = data.clinic;
        identity = data.identity;
        credential = credential === 'code' ? 'password' : 'code';
        go('login');
        content.querySelector(credential === 'code' ? '[name=code]' : '[name=password]')?.focus();
      }, 'quiet credential-switch'));
    }
    form.append(submitRow);
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      const page = pageMode;
      const data = Object.fromEntries(new FormData(form));
      if (data.clinic) clinic = data.clinic;
      perform(async () => {
        if (page === 'register') {
          const result = await api('/auth/register', null, data);
          identity = data.email;
          method = 'email';
          credential = 'code';
          screen = 'login';
          feedback = result.pending ? 'Registration complete. Hospital approval is required before sign-in.' : 'Account created. You can now sign in.';
          entry();
          return;
        }
        if (page === 'verify') {
          await ui.open(await api('/auth/verify-login', null, { challenge, code: data.code, trust: data.trust === 'on' }));
          challenge = undefined;
          challengeCode = '';
          screen = 'login';
          return;
        }
        if (page === 'operator') {
          await ui.open(await api('/auth/operator', null, data));
          return;
        }
        identity = data.identity;
        method = data.kind;
        if (credential === 'code') {
          await ui.open(await api('/auth/login-code', null, { ...data, trust: data.trust === 'on' }));
          return;
        }
        const result = await api('/auth/login', null, data);
        if (result.challenge) {
          challenge = result.challenge;
          challengeCode = result.autofillCode ?? '';
          go('verify');
        } else {
          await ui.open(result);
        }
      });
    });
    const output = el('p', feedback ? t(feedback) : '', 'account-status');
    output.setAttribute('role', 'status');
    pane.append(heading, form, output);
    content.replaceChildren(pane);
  }

  function phoneBinding() {
    edit('Link phone', 'Send SMS code', [
      field('tel', 'phone', 'Phone with country code', null, null, 24),
    ], async ({ phone }) => {
      await api('/auth/send-phone', ui.session().token, { phone });
      ui.closeDialog();
      edit('Verify phone', 'Link phone', [
        { ...field('text', 'code', 'Verification code', null, null, 6), inputMode: 'numeric', autoComplete: 'one-time-code' },
      ], (values) => mutate('/auth/bind-phone', { phone, code: values.code }, 'Phone linked.'));
      setNotice(ui.deliveryModes().sms === 'local' ? 'Offline SMS verification code: data/last-sms-code.txt' : 'Check your SMS for the verification code.');
    });
  }

  function settings() {
    const { token, dashboard } = ui.session();
    const details = el('div');
    content.append(details);
    const operator = dashboard.role === 'admin';
    api(operator ? '/auth/staff' : '/auth/profile', token).then((result) => {
      if (!details.isConnected) return;
      if (operator) {
        details.append(table('Staff access requests', ['Full name', 'Email', 'Status', 'Actions'],
          result.map((item) => [item.name, item.email, t(item.active ? 'Approved' : 'Awaiting approval'),
            item.active ? null : quick('Approve staff access', '/auth/approve', { id: item.id }, 'Staff access approved.')])));
        return;
      }
      details.append(table('Sign-in details', ['Account type', 'Full name', 'Email', 'Verified phone'],
        [[t(result.role === 'staff' ? 'Hospital staff account' : 'Patient account'), result.name, result.email, result.phone]]),
      actions(button('Link phone', phoneBinding, 'primary'),
        result.phone && quick('Remove phone', '/auth/unlink-phone', {}, 'Phone removed.'),
        quick('Forget this device', '/auth/forget-device', {}, 'Device trust removed.')));
    }).catch((error) => {
      if (details.isConnected) setNotice(error);
    });
  }

  return { entry, settings };
}
