const find = (selector) => document.querySelector(selector);
const clinic = find('#clinic');
const role = find('#role');
const form = find('#booking-form');
const dialog = find('#booking');
const notice = find('#notice');
const date = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
let token;
let switching = false;

function element(tag, content, className) {
  const node = document.createElement(tag);
  if (content != null) node.textContent = content;
  if (className) node.className = className;
  return node;
}

async function api(path, body) {
  const headers = token ? { Authorization: `Bearer ${token}` } : {};
  if (body != null) headers['Content-Type'] = 'application/json';
  const response = await fetch(`/api${path}`, {
    headers, method: body == null ? 'GET' : 'POST', body: body == null ? undefined : JSON.stringify(body),
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error);
  return data;
}

function action(label, id, operation) {
  const button = element('button', label, 'secondary');
  button.type = 'button';
  button.addEventListener('click', async () => {
    if (switching) return;
    button.disabled = true;
    clinic.disabled = role.disabled = true;
    try {
      await api(`/appointments/${id}/${operation}`, {});
      await load();
      notice.textContent = { pay: 'Demo payment recorded.', refund: 'Demo refund recorded.', cancel: 'Appointment cancelled.' }[operation];
    } catch (error) {
      notice.textContent = error.message;
    } finally {
      button.disabled = false;
      clinic.disabled = role.disabled = false;
    }
  });
  return button;
}

async function load() {
  const data = await api('/dashboard');
  find('#title').textContent = data.name;
  find('#description').textContent = data.role === 'client'
    ? 'View and manage appointments for Demo Client.'
    : 'Manage bookings and track activity across the clinic.';
  find('#timezone').textContent = date.resolvedOptions().timeZone.replaceAll('_', ' ');
  find('#staff').replaceChildren(...data.staff.map((name) => new Option(name, name)));
  const own = data.role === 'client';
  find('#client-label').hidden = own;
  form.elements.client.required = !own;
  const total = data.appointments.length;
  const cancelled = data.appointments.filter((item) => item.status === 'cancelled').length;
  const rate = total ? Math.round(cancelled / total * 100) : 0;
  const stats = [['Total appointments', total], ['Booked', total - cancelled], ['Cancellation rate', `${rate}%`]];
  find('#stats').replaceChildren(...stats.map(([label, value]) => {
    const card = element('article');
    card.append(element('p', label), element('strong', value));
    if (label === 'Cancellation rate') {
      const meter = element('meter');
      meter.max = 100;
      meter.value = rate;
      meter.setAttribute('aria-label', label);
      card.append(meter);
    }
    return card;
  }));

  const rows = data.appointments.map((item) => {
    const row = element('tr');
    row.append(element('td', item.client), element('td', item.staff), element('td', date.format(new Date(item.starts))));
    for (const value of [item.status, item.payment]) {
      const cell = element('td');
      cell.append(element('span', value, `pill ${value}`));
      row.append(cell);
    }
    const buttons = element('td');
    if (item.status === 'booked' && item.payment === 'unpaid') buttons.append(action('Demo pay', item.id, 'pay'));
    if (item.payment === 'paid' && data.role === 'admin') buttons.append(action('Refund', item.id, 'refund'));
    if (item.status === 'booked' && item.payment !== 'paid') buttons.append(action('Cancel', item.id, 'cancel'));
    row.append(buttons);
    return row;
  });
  if (!rows.length) {
    const row = element('tr');
    const cell = element('td', 'No appointments yet.');
    cell.colSpan = 6;
    row.append(cell);
    rows.push(row);
  }
  find('#appointments').replaceChildren(...rows);
  find('#outbox').hidden = data.role !== 'admin';
  find('#reminders').replaceChildren(...data.reminders.map((item) =>
    element('li', `${item.client} · ${date.format(new Date(item.due))} · ${item.state}`)));
}

async function startSession() {
  switching = true;
  find('#new').disabled = true;
  clinic.disabled = role.disabled = true;
  notice.textContent = '';
  try {
    ({ token } = await api('/session', { clinic: clinic.value, role: role.value }));
    await load();
    find('#new').disabled = false;
  } catch (error) {
    notice.textContent = error.message;
  } finally {
    clinic.disabled = role.disabled = switching = false;
  }
}

find('#new').addEventListener('click', () => {
  form.reset();
  const initialTime = new Date();
  initialTime.setHours(9, 0, 0, 0);
  initialTime.setDate(initialTime.getDate() + 1);
  form.elements.starts.value = new Date(initialTime - initialTime.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
  find('#booking-error').textContent = '';
  dialog.showModal();
});
find('#close').addEventListener('click', () => dialog.close());
find('#refresh').addEventListener('click', () => load().catch((error) => { notice.textContent = error.message; }));
form.addEventListener('submit', async (event) => {
  event.preventDefault();
  const submit = form.querySelector('[type=submit]');
  submit.disabled = true;
  const values = Object.fromEntries(new FormData(form));
  try {
    await api('/appointments', { ...values, minutes: Number(values.minutes), starts: new Date(values.starts).toISOString() });
    dialog.close();
    await load();
    notice.textContent = 'Appointment booked.';
  } catch (error) {
    const feedback = dialog.open ? find('#booking-error') : notice;
    feedback.textContent = error.message;
  } finally {
    submit.disabled = false;
  }
});
clinic.addEventListener('change', startSession);
role.addEventListener('change', startSession);
try {
  clinic.replaceChildren(...(await api('/clinics')).map(({ id, name }) => new Option(name, id)));
  await startSession();
} catch (error) {
  notice.textContent = error.message;
}
