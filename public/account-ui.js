export function createAccountUI(ui) {
  const { el, t, button, actions, api, content, toolbar, table, edit, field, mutate, quick, setNotice,
    localizedError } = ui;
  let screen = 'login';
  let clinic;
  let method = 'email';
  let identity = '';
  let challenge;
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

  function codeField() {
    return input('code', 'Verification code', 'text',
      { inputMode: 'numeric', autoComplete: 'one-time-code', pattern: '[0-9]{6}', maxLength: 6 });
  }

  function sendHint(channel) {
    const selected = ui.deliveryModes()[channel];
    if (selected === 'local') return el('p', t(channel === 'email' ? 'Offline email code file' : 'Offline SMS code file'));
    if (selected === 'unavailable') return el('p', t('Verification delivery is unavailable.'));
    return el('p', t(channel === 'email' ? 'Check your email for the verification code.' : 'Check your SMS for the verification code.'));
  }

  function entry() {
    ui.entryHeading();
    const pane = el('section', null, 'panel account-panel');
    const links = actions(
      button('Sign in', () => go('login')),
      button('Create account', () => go('register')),
      button('Hospital operator', () => go('operator')),
    );
    if (screen !== 'verify') {
      links.children[['login', 'register', 'operator'].indexOf(screen)]?.setAttribute('aria-current', 'page');
    }
    pane.append(links);
    const heading = el('h2', t({
      login: 'Sign in',
      register: 'Create account',
      verify: 'Verify sign-in',
      operator: 'Hospital operator',
    }[screen]));
    const form = el('form', null, 'account-form');
    if (screen !== 'verify') form.append(hospital());
    if (screen === 'login') {
      const mode = options('kind', 'Sign-in method', [['email', t('Email')], ['phone', t('Verified phone')]], method);
      function identityInput(value) {
        return input('identity', value === 'email' ? 'Email' : 'Phone with country code', value === 'email' ? 'email' : 'tel',
          { value: identity, autoComplete: 'username' });
      }
      let identifier = identityInput(method);
      mode.querySelector('select').addEventListener('change', (event) => {
        method = event.target.value;
        identity = '';
        const replacement = identityInput(method);
        identifier.replaceWith(replacement);
        identifier = replacement;
      });
      form.append(mode, identifier, input('password', 'Password', 'password', { autoComplete: 'current-password', maxLength: 128 }));
    }
    if (screen === 'register') {
      const email = input('email', 'Email', 'email', { autoComplete: 'email', value: method === 'email' ? identity : '' });
      const requestCode = button('Send email code', () => {
        const emailField = email.querySelector('input');
        if (!emailField.reportValidity()) return;
        perform(async () => {
          const data = Object.fromEntries(new FormData(form));
          clinic = data.clinic;
          await api('/auth/send-registration', null, { clinic, email: data.email });
          status(t('Verification code requested.'));
        });
      });
      form.append(options('role', 'Account type', [['client', t('Patient account')], ['staff', t('Hospital staff account')]]),
        input('name', 'Full name', 'text', { autoComplete: 'name', maxLength: 80 }), email, actions(requestCode), sendHint('email'),
        codeField(), input('password', 'Password', 'password', { autoComplete: 'new-password', minLength: 10, maxLength: 128 }));
    }
    if (screen === 'verify') {
      const trust = el('input');
      Object.assign(trust, { type: 'checkbox', name: 'trust' });
      const row = labeled('Trust this device for 30 days', trust);
      row.className = 'trust-choice';
      form.append(sendHint('email'), codeField(), row);
    }
    if (screen === 'operator') {
      form.append(input('key', 'Local operator key', 'password', { maxLength: 128, autoComplete: 'off' }),
        el('p', t('Find the local operator key in the project data folder.')));
    }

    const caption = t({ login: 'Sign in', register: 'Create account', verify: 'Verify and sign in', operator: 'Enter management workspace' }[screen]);
    const submit = el('button', caption, 'primary');
    submit.type = 'submit';
    const submitRow = actions(submit);
    if (screen === 'verify') submitRow.append(button('Back to sign in', () => go('login')));
    form.append(submitRow);
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      const page = screen;
      const data = Object.fromEntries(new FormData(form));
      if (data.clinic) clinic = data.clinic;
      perform(async () => {
        if (page === 'register') {
          const result = await api('/auth/register', null, data);
          identity = data.email;
          method = 'email';
          screen = 'login';
          feedback = result.pending ? 'Registration complete. Hospital approval is required before sign-in.' : 'Account created. You can now sign in.';
          entry();
          return;
        }
        if (page === 'verify') {
          await ui.open(await api('/auth/verify-login', null, { challenge, code: data.code, trust: data.trust === 'on' }));
          challenge = undefined;
          screen = 'login';
          return;
        }
        if (page === 'operator') {
          await ui.open(await api('/auth/operator', null, data));
          return;
        }
        identity = data.identity;
        method = data.kind;
        const result = await api('/auth/login', null, data);
        if (result.challenge) {
          challenge = result.challenge;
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
      setNotice(ui.deliveryModes().sms === 'local' ? 'Offline SMS code file' : 'Check your SMS for the verification code.');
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
