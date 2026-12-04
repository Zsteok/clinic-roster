import { languages, translate, localizedError, auditSubject } from './i18n.js';

const find = (selector) => document.querySelector(selector);
const content = find('#content');
const toolbar = find('#toolbar');
const clinic = find('#clinic');
const role = find('#role');
const languagePicker = find('#language');
const dialog = find('#editor');
const form = find('#edit-form');
let locale = languages[0].locale;
try {
  const saved = localStorage.getItem('clinic-roster-language');
  if (languages.some((language) => language.locale === saved)) locale = saved;
} catch {
  // The demo can still switch languages when browser storage is unavailable.
}
const t = (key, values) => translate(locale, key, values);
let date;
let number;
let percentage;
let notice = () => '';

function applyLanguage() {
  document.documentElement.lang = locale;
  date = new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short' });
  number = new Intl.NumberFormat(locale);
  percentage = new Intl.NumberFormat(locale, { style: 'percent', maximumFractionDigits: 0 });
  for (const element of document.querySelectorAll('[data-i18n]')) {
    element.textContent = t(element.dataset.i18n);
  }
  for (const element of document.querySelectorAll('[data-i18n-label]')) {
    element.setAttribute('aria-label', t(element.dataset.i18nLabel));
  }
  languagePicker.value = locale;
  find('#notice').textContent = notice();
  if (session) render();
  else {
    document.title = 'Clinic Roster · ' + t('Hospital operations');
    find('#view-title').textContent = t('Operations overview');
  }
}
const textDate = (value) => date.format(new Date(value));
const activeStates = ['waiting', 'in_care', 'admitted'];
let session = null;
let view = 'overview';
let pending = false;
let submitForm;


function el(tag, value, className) {
  const node = document.createElement(tag);
  if (value != null) node.textContent = value;
  if (className) node.className = className;
  return node;
}

function button(label, action, className = '') {
  const node = el('button', t(label), className);
  node.type = 'button';
  node.addEventListener('click', action);
  return node;
}

function human(value) {
  const label = value.replaceAll('_', ' ');
  return label.charAt(0).toUpperCase() + label.slice(1);
}

function tag(value) {
  return el('span', t(value === 'complete' ? 'Completed' : human(value)), 'tag ' + value.toLowerCase());
}

function actions(...buttons) {
  const box = el('div', null, 'actions');
  box.append(...buttons.filter(Boolean));
  return box;
}

function table(title, headings, rows, note) {
  const section = el('section', null, 'panel');
  const heading = el('div', null, 'panel-heading');
  heading.append(el('h2', t(title)));
  if (note) heading.append(el('p', note));
  const scroll = el('div', null, headings.length >= 6 ? 'table-wrap dense' : 'table-wrap');
  scroll.tabIndex = 0;
  scroll.setAttribute('role', 'region');
  scroll.setAttribute('aria-label', t(title));
  const grid = el('table');
  const head = grid.createTHead().insertRow();
  for (const label of headings) {
    const cell = el('th', t(label));
    cell.scope = 'col';
    head.append(cell);
  }
  const body = grid.createTBody();
  for (const values of rows) {
    const row = body.insertRow();
    for (const [index, value] of values.entries()) {
      const cell = row.insertCell();
      cell.dataset.label = t(headings[index]);
      if (value instanceof Node) cell.append(value);
      else cell.textContent = typeof value === 'number' ? number.format(value) : value ?? '—';
    }
  }
  if (!rows.length) {
    const cell = body.insertRow().insertCell();
    cell.colSpan = headings.length;
    cell.textContent = t('No matching records.');
  }
  scroll.append(grid);
  section.append(heading, scroll);
  return section;
}

function metrics(entries) {
  const grid = el('section', null, 'metrics');
  grid.setAttribute('aria-label', t('Key figures'));
  for (const [label, value] of entries) {
    const card = el('article', null, 'metric');
    card.append(el('span', t(label), 'metric-label'), el('strong', typeof value === 'number' ? number.format(value) : value));
    grid.append(card);
  }
  return grid;
}

async function api(path, token, body) {
  const headers = token ? { Authorization: 'Bearer ' + token } : {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const response = await fetch('/api' + path, {
    headers, method: body === undefined ? 'GET' : 'POST',
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error);
  return data;
}

function busy(value) {
  pending = value;
  clinic.disabled = role.disabled = value;
}

function setNotice(message, appendRefresh = false) {
  notice = () => {
    const text = message instanceof Error ? localizedError(locale, message) : t(message);
    return appendRefresh ? text + ' ' + t('Refresh the workspace to see the update.') : text;
  };
  find('#notice').textContent = notice();
}

async function load(token, mode) {
  const [dashboard, operations] = await Promise.all([
    api('/dashboard', token),
    mode === 'client' ? null : api('/operations', token),
  ]);
  return { dashboard, operations, token };
}

async function start() {
  if (pending) return;
  busy(true);
  setNotice('');
  content.setAttribute('aria-busy', 'true');
  try {
    const mode = role.value;
    const { token } = await api('/session', null, { clinic: clinic.value, role: mode });
    session = await load(token, mode);
    if (!visibleViews().includes(view)) view = mode === 'client' ? 'appointments' : 'overview';
    render();
  } catch (error) {
    session = null;
    find('#navigation').replaceChildren();
    toolbar.replaceChildren();
    content.replaceChildren();
    setNotice(error);
  } finally {
    content.setAttribute('aria-busy', 'false');
    busy(false);
  }
}

async function mutate(path, payload, message) {
  if (pending) return;
  const previous = session;
  busy(true);
  setNotice('');
  try {
    await api(path, previous.token, payload);
    if (dialog.open) dialog.close();
    try {
      session = await load(previous.token, previous.dashboard.role);
      render();
      setNotice(message);
    } catch {
      setNotice(message, true);
    }
  } finally {
    busy(false);
  }
}

function quick(label, path, data, message) {
  return button(label, () => {
    mutate(path, data, message).catch((error) => setNotice(error));
  });
}

function field(type, name, label, options, value, maxLength) {
  return { type, name, label, options, value, maxLength };
}

function select(name, label, choices, value) {
  return field('select', name, label,
    choices.map((item) => {
      if (Array.isArray(item)) return item;
      return [item, ['department', 'priority', 'kind'].includes(name) ? t(item) : item];
    }), value);
}

function localInput(time) {
  return new Date(time.getTime() - time.getTimezoneOffset() * 60_000).toISOString().slice(0,16);
}

function edit(title, label, definition, onSubmit) {
  if (pending) return;
  find('#edit-title').textContent = t(title);
  find('#save').textContent = t(label);
  find('#edit-error').textContent = '';
  submitForm = onSubmit;
  const fields = definition.map(({ type, name, label, options, value, maxLength }) => {
    const wrapper = el('div', null, 'field');
    const caption = el('label', t(label));
    caption.htmlFor = 'field-' + name;
    const input = el(type === 'select' ? 'select' : 'input');
    input.name = name;
    input.id = caption.htmlFor;
    input.required = true;
    if (type === 'select') input.append(...options.map(([key, text]) => new Option(text, key)));
    else {
      input.type = type;
      if (maxLength) input.maxLength = maxLength;
    }
    if (value != null) input.value = value;
    wrapper.append(caption, input);
    return wrapper;
  });
  find('#fields').replaceChildren(...fields);
  dialog.showModal();
}

function register() {
  edit('Register patient', 'Register', [field('text', 'name', 'Full name', null, null, 80)],
    (values) => mutate('/operations/register', values, 'Patient registered.'));
}

function checkIn(appointment, expectedPatient) {
  const { patients, departments, priorities } = session.operations;
  const matches = expectedPatient ? patients.filter((patient) => patient.name === expectedPatient) : patients;
  if (!matches.length) {
    edit('Register and check in', 'Register patient', [field('text', 'name', 'Full name', null, expectedPatient, 80)],
      (values) => mutate('/operations/register', values, 'Patient registered. Select Check in again to connect the appointment.'));
    return;
  }
  edit('Check in patient', 'Check in', [
    select('patient', 'Patient', matches.map((patient) => [patient.id, patient.name + ' · ' + patient.reference])),
    select('department', 'Department', departments, appointment ? 'Outpatients' : 'Emergency'),
    select('priority', 'Operational priority', priorities),
  ], (values) => mutate('/operations/arrive', { ...values, patient: Number(values.patient), appointment }, 'Patient checked in.'));
}

function schedule() {
  const start = new Date();
  start.setDate(start.getDate() + 1);
  start.setHours(9, 0, 0, 0);
  const { dashboard } = session;
  const fields = dashboard.role === 'client' ? [] : [field('text', 'client', 'Client name', null, null, 80)];
  fields.push(select('staff', 'Staff member', dashboard.staff),
    field('datetime-local', 'starts', 'Start time', null, localInput(start)),
    select('minutes', 'Duration', [15, 30, 45, 60].map((n) => [n, t('{count} minutes', { count: number.format(n) })]), 30));
  edit('New appointment', 'Book appointment', fields,
    (values) => mutate('/appointments', { ...values, starts: new Date(values.starts).toISOString(), minutes: Number(values.minutes) },
      'Appointment booked.'));
}

function encounterAction(id, action, message) {
  return quick(human(action), '/operations/encounter', { id, action }, message);
}

function assignBed(encounter) {
  const available = session.operations.beds.filter((bed) => bed.state === 'ready');
  if (!available.length) {
    setNotice('No ready beds are available.');
    return;
  }
  const action = encounter.state === 'admitted' ? 'transfer' : 'admit';
  edit(action === 'admit' ? 'Admit patient' : 'Transfer patient', human(action),
    [select('bed', 'Destination bed', available.map((bed) => [bed.id, bed.label + ' · ' + t(bed.ward)]))],
    (values) => mutate('/operations/encounter', { id: encounter.id, action, bed: Number(values.bed) },
      action === 'admit' ? 'Patient admitted.' : 'Patient transferred.'));
}

function requestOrder(encounter) {
  edit('Request order', 'Request', [
    select('kind', 'Service', session.operations.orderTypes),
    field('text', 'description', 'Request details', null, null, 140),
  ], (values) => mutate('/operations/order', { ...values, id: encounter.id }, 'Order requested.'));
}

function addShift() {
  const start = new Date();
  start.setDate(start.getDate() + 1);
  start.setHours(8, 0, 0, 0);
  const end = new Date(start.getTime() + 8 * 3_600_000);
  edit('Add staff shift', 'Add shift', [
    select('staff', 'Staff member', session.dashboard.staff),
    select('department', 'Department', session.operations.departments),
    field('datetime-local', 'starts', 'Starts', null, localInput(start)),
    field('datetime-local', 'ends', 'Ends', null, localInput(end)),
  ], (values) => mutate('/operations/shift', {
    ...values, starts: new Date(values.starts).toISOString(), ends: new Date(values.ends).toISOString(),
  }, 'Shift added.'));
}

function encounterTable(encounters, title = 'Encounter board') {
  return table(title, ['Patient', 'Department', 'Arrived', 'Priority', 'Status', 'Bed', 'Actions'],
    encounters.map((item) => {
      const waiting = item.state === 'waiting';
      const inCare = item.state === 'in_care' || item.state === 'admitted';
      const patient = el('div', item.name);
      patient.append(el('small', item.reference));
      return [patient, t(item.department), textDate(item.arrived), tag(item.priority), tag(item.state), item.bed_label,
        actions(
          waiting && encounterAction(item.id, 'start', 'Care started.'),
          waiting && quick('Left', '/operations/encounter', { id: item.id, action: 'left' }, 'Departure recorded.'),
          inCare && button(item.state === 'admitted' ? 'Transfer' : 'Admit', () => assignBed(item)),
          inCare && button('Order', () => requestOrder(item)),
          inCare && quick(item.state === 'admitted' ? 'Discharge' : 'Complete', '/operations/encounter',
            { id: item.id, action: 'complete' }, 'Encounter completed.'),
        )];
    }));
}

function overview() {
  const { operations, dashboard } = session;
  const { encounters, beds, orders, departments } = operations;
  const counts = (list, status) => list.filter((item) => item.state === status).length;
  const active = encounters.filter((item) => activeStates.includes(item.state));
  const load = departments.map((department) => {
    const list = encounters.filter((item) => item.department === department);
    return [t(department), counts(list, 'waiting'), counts(list, 'in_care'), counts(list, 'admitted')];
  });
  content.append(metrics([
    ['Waiting', counts(encounters, 'waiting')],
    ['Beds occupied', number.format(counts(beds, 'occupied')) + '/' + number.format(beds.length)],
    ['Open orders', counts(orders, 'requested') + counts(orders, 'in_progress')],
    ['Booked appointments', dashboard.appointments.filter((item) => item.status === 'booked').length],
  ]), encounterTable(active.slice(0, 6), 'Active patient flow'),
  table('Department census', ['Department', 'Waiting', 'In care', 'Admitted'], load));
}

function patientDirectory() {
  const filter = el('div', null, 'filter');
  const label = el('label', t('Search by name or MRN'));
  const input = el('input');
  input.type = 'search';
  label.append(input);
  filter.append(label);
  const results = el('div');
  function display() {
    const query = input.value.trim().toLowerCase();
    results.replaceChildren(table('Patient directory', ['MRN', 'Patient', 'Encounters', 'Actions'],
      session.operations.patients.filter(({ name, reference }) => (name + ' ' + reference).toLowerCase().includes(query))
        .map((patient) => {
          const history = session.operations.encounters.filter((item) => item.patient === patient.id);
          return [patient.reference, patient.name, history.length, button('View encounters', () => {
            results.replaceChildren(encounterTable(history, patient.name + ' · ' + t('Encounter history')));
          })];
        })));
  }
  input.addEventListener('input', display);
  filter.append(button('Show directory', display));
  content.append(filter, results);
  display();
}

function appointments() {
  const { dashboard, operations } = session;
  const total = dashboard.appointments.length;
  const cancelled = dashboard.appointments.filter((item) => item.status === 'cancelled').length;
  content.append(metrics([
    ['Total appointments', total], ['Booked', total - cancelled],
    ['Cancelled', cancelled], ['Cancellation rate', percentage.format(total ? cancelled / total : 0)],
  ]));
  content.append(table('Appointments', ['Patient', 'Staff member', 'Start time', 'Status', 'Payment', 'Actions'],
    dashboard.appointments.map((item) => {
      const booked = item.status === 'booked';
      const appointment = '/appointments/' + item.id + '/';
      return [item.client, item.staff, textDate(item.starts), tag(item.checked_in ? 'checked_in' : item.status), tag(item.payment),
        actions(
          operations && booked && !item.checked_in && button('Check in', () => checkIn(item.id, item.client)),
          booked && item.payment === 'unpaid' && quick('Demo pay', appointment + 'pay', {}, 'Demo payment recorded.'),
          dashboard.role === 'admin' && item.payment === 'paid' && quick('Refund', appointment + 'refund', {}, 'Demo refund recorded.'),
          booked && !item.checked_in && item.payment !== 'paid' && quick('Cancel', appointment + 'cancel', {}, 'Appointment cancelled.'),
        )];
    }), date.resolvedOptions().timeZone.replaceAll('_', ' ')));
}

function flow() {
  const filter = el('div', null, 'filter');
  const label = el('label', t('Department'));
  const select = el('select');
  select.append(new Option(t('All departments'), ''), ...session.operations.departments.map((item) => new Option(t(item), item)));
  label.append(select);
  const closed = el('label', t('Show completed encounters'));
  const checkbox = el('input');
  checkbox.type = 'checkbox';
  closed.append(checkbox);
  filter.append(label, closed);
  const results = el('div');
  const display = () => results.replaceChildren(encounterTable(session.operations.encounters.filter((item) =>
    (!select.value || item.department === select.value) && (checkbox.checked || activeStates.includes(item.state)))));
  select.addEventListener('change', display);
  checkbox.addEventListener('change', display);
  content.append(filter, results);
  display();
}

function wardMap() {
  const { beds } = session.operations;
  const admin = session.dashboard.role === 'admin';
  const floor = el('section', null, 'floor');
  const states = ['occupied', 'ready', 'cleaning', 'blocked'];
  content.append(metrics(states.map((state) => [human(state), beds.filter((bed) => bed.state === state).length])));
  for (const ward of new Set(beds.map((bed) => bed.ward))) {
    const column = el('section', null, 'ward');
    column.append(el('h2', t(ward)));
    for (const bed of beds.filter((bed) => bed.ward === ward)) {
      const item = el('article', null, 'bed');
      const headline = el('div');
      headline.append(el('strong', bed.label), tag(bed.state));
      item.append(headline);
      if (bed.name) item.append(el('p', bed.name));
      const update = (label, state) => quick(label, '/operations/bed', { id: bed.id, state }, 'Bed status updated.');
      item.append(actions(
        bed.state === 'cleaning' && update('Mark ready', 'ready'),
        bed.state === 'ready' && update('Mark cleaning', 'cleaning'),
        admin && bed.state === 'ready' && update('Block', 'blocked'),
        admin && bed.state === 'blocked' && update('Reopen', 'ready'),
      ));
      column.append(item);
    }
    floor.append(column);
  }
  content.append(floor);
}

function orders() {
  content.append(table('Order worklist', ['Patient', 'Department', 'Service', 'Request', 'Updated', 'Status', 'Actions'],
    session.operations.orders.map((item) => {
      const update = (label, state) => quick(label, '/operations/order-state', { id: item.id, state }, 'Order status updated.');
      return [item.name, t(item.department), t(item.kind), item.description, textDate(item.updated), tag(item.state), actions(
        item.state === 'requested' && update('Start', 'in_progress'),
        item.state === 'in_progress' && update('Complete', 'complete'),
        ['requested', 'in_progress'].includes(item.state) && update('Cancel', 'cancelled'),
      )];
    })));
}

function roster() {
  const admin = session.dashboard.role === 'admin';
  const headings = ['Staff member', 'Department', 'Starts', 'Ends'];
  if (admin) headings.push('Actions');
  content.append(table('Department coverage', headings, session.operations.shifts.map((item) => {
    const values = [item.staff, t(item.department), textDate(item.starts), textDate(item.ends)];
    if (admin) values.push(quick('Remove shift', '/operations/remove-shift', { id: item.id }, 'Shift removed.'));
    return values;
  })));
}

function activity() {
  const { dashboard, operations } = session;
  content.append(
    table('Audit trail', ['Action', 'Record', 'Role', 'Time'],
      operations.audit.map((item) => [t(item.action), auditSubject(locale, item.subject), t(human(item.actor)), textDate(item.created)])),
    table('Demo reminder outbox', ['Patient', 'Due', 'Status'],
      dashboard.reminders.map((item) => [item.client, textDate(item.due), tag(item.state)])),
  );
}

const views = {
  overview: ['Overview', 'Operations overview', 'Patient flow, bed capacity and department census.', overview],
  patients: ['Patients', 'Patient registry', 'Register patients and review encounter history.', patientDirectory],
  appointments: ['Appointments', 'Appointments', 'Manage bookings, check-ins and simulated payments.', appointments],
  flow: ['Patient flow', 'Patient flow', 'Track arrivals, care, admissions and discharge.', flow],
  beds: ['Beds & wards', 'Beds & wards', 'Manage occupancy and bed turnaround.', wardMap],
  orders: ['Orders', 'Orders', 'Track laboratory, imaging and internal referral requests.', orders],
  roster: ['Staff roster', 'Staff roster', 'Review department coverage and manage staff shifts.', roster],
  activity: ['Audit & reminders', 'Audit & reminders', 'Review recorded changes and simulated reminder delivery.', activity],
};

function visibleViews() {
  const mode = session.dashboard.role;
  if (mode === 'client') return ['appointments'];
  return Object.keys(views).filter((name) => name !== 'activity' || mode === 'admin');
}

function render() {
  const [label, title, description, body] = views[view];
  document.title = t(label) + ' · Clinic Roster';
  find('#hospital-name').textContent = session.dashboard.name;
  find('#view-title').textContent = t(title);
  find('#view-description').textContent = t(description);
  const navigation = find('#navigation');
  navigation.replaceChildren(...visibleViews().map((name) => {
    const item = button(views[name][0], () => {
      if (pending) return;
      view = name;
      setNotice('');
      render();
      navigation.querySelector('[aria-current]')?.focus();
    });
    if (name === view) item.setAttribute('aria-current', 'page');
    return item;
  }));
  const refresh = button('Refresh', async () => {
    if (pending) return;

    const { token, dashboard } = session;
    busy(true);
    try {
      session = await load(token, dashboard.role);
      render();
      setNotice('Workspace refreshed.');
    } catch (error) {
      setNotice(error);
    } finally {
      busy(false);
    }
  });
  toolbar.replaceChildren(refresh);
  if (view === 'patients') toolbar.append(button('Register patient', register, 'primary'));
  if (view === 'appointments') toolbar.append(button('New appointment', schedule, 'primary'));
  if (view === 'overview' || view === 'flow') toolbar.append(button('Check in patient', () => checkIn(), 'primary'));
  if (view === 'roster' && session.dashboard.role === 'admin') toolbar.append(button('Add shift', addShift, 'primary'));
  content.replaceChildren();
  body();
}

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (pending) return;
  const invalid = form.querySelector(':invalid');
  if (invalid) {
    find('#edit-error').textContent = t('Check the highlighted field.');
    invalid.focus();
    return;
  }
  const save = find('#save');
  save.disabled = true;
  find('#edit-error').textContent = '';
  try {
    await submitForm(Object.fromEntries(new FormData(form)));
  } catch (error) {
    find('#edit-error').textContent = localizedError(locale, error);
  } finally {
    save.disabled = false;
  }
});
for (const selector of ['#close-dialog', '#cancel-dialog']) find(selector).addEventListener('click', () => dialog.close());
languagePicker.replaceChildren(...languages.map(({ locale, name }) => {
  const option = new Option(name, locale);
  option.lang = locale;
  return option;
}));
languagePicker.addEventListener('change', () => {
  locale = languagePicker.value;
  try {
    localStorage.setItem('clinic-roster-language', locale);
  } catch {
    // Keep the current selection for this page when storage is unavailable.
  }
  applyLanguage();
});
applyLanguage();
clinic.addEventListener('change', start);
role.addEventListener('change', start);
try {
  clinic.replaceChildren(...(await api('/clinics')).map(({ id, name }) => new Option(name, id)));
  await start();
} catch (error) {
  setNotice(error);
}
