import { languages, translate, localizedError, auditSubject } from './i18n.js';
import { createPortalViews } from './portal-ui.js';
import { createContactView } from './contact-ui.js';
import { createAccountUI } from './account-ui.js';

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
  updateAccessBar();
  if (session) render();
  else if (guestDocument) portalUI.guest(guestDocument);
  else if (!shareToken && accessMode === 'entry' && deliveryModes.email) accountUI.entry();
  else {
    document.title = 'Clinic Roster · ' + t('Hospital operations');
    find('#view-title').textContent = t(shareToken ? 'Shared document' : 'Operations overview');
  }
}
const textDate = (value) => date.format(new Date(value));
const activeStates = ['waiting', 'in_care', 'admitted'];
let session = null;
let view = 'overview';
let selectedPatient;
let accessMode = 'entry';
let accountLogin;
let deliveryModes = {};
const shareToken = new URLSearchParams(location.hash.slice(1)).get('share');
const operatorOnly = location.pathname === '/operator';
const accountStorageKey = operatorOnly ? 'clinic-roster-operator' : 'clinic-roster-account';
let guestDocument;
const careFilters = { handoffState: 'active', assignee: '', department: '', stockLevel: '', supplyQuery: '' };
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
  find('#access-switch').disabled = value;
  find('#account-entry').disabled = value;
}

function setNotice(message, appendRefresh = false) {
  notice = () => {
    const text = message instanceof Error ? localizedError(locale, message) : t(message);
    return appendRefresh ? text + ' ' + t('Refresh the workspace to see the update.') : text;
  };
  find('#notice').textContent = notice();
}

async function load(token, mode) {
  const [dashboard, operations, care, portal, contacts] = await Promise.all([
    api('/dashboard', token),
    mode === 'client' ? null : api('/operations', token),
    mode === 'client' ? null : api('/care', token),
    api('/portal', token),
    api('/contacts', token),
  ]);
  return { dashboard, operations, care, portal, contacts, token };
}

async function start() {
  if (pending || accessMode !== 'demo') return;
  busy(true);
  setNotice('');
  content.setAttribute('aria-busy', 'true');
  try {
    const mode = role.value;
    const { token } = await api('/session', null, { clinic: clinic.value, role: mode });
    session = await load(token, mode);
    selectedPatient = undefined;
    Object.assign(careFilters, { handoffState: 'active', assignee: '', department: '', stockLevel: '', supplyQuery: '' });
    if (!visibleViews().includes(view)) view = mode === 'client' ? 'portal' : 'overview';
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
    const result = await api(path, previous.token, payload);
    if (dialog.open) dialog.close();
    try {
      session = await load(previous.token, previous.dashboard.role);
      render();
      setNotice(message);
    } catch {
      setNotice(message, true);
    }
    return result;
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
      return [item, ['department', 'priority', 'kind', 'category', 'unit', 'assistance'].includes(name) ? t(item) : item];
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
  const fields = definition.map(({ type, name, label, options, value, maxLength, optional }) => {
    const wrapper = el('div', null, 'field');
    const caption = el('label', t(label));
    caption.htmlFor = 'field-' + name;
    const input = el(['select', 'textarea'].includes(type) ? type : 'input');
    input.name = name;
    input.id = caption.htmlFor;
    input.required = !optional && !options?.some(([key]) => key === '');
    if (type === 'select') input.append(...options.map(([key, text]) => new Option(text, key)));
    else {
      if (input instanceof HTMLInputElement) input.type = type;
      if (type === 'number') input.min = name === 'reorder' ? '0' : '1';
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

function checkIn(appointment, expectedPatient, patientId) {
  const { patients, departments, priorities } = session.operations;
  const matches = patientId ? patients.filter((patient) => patient.id === patientId) :
    expectedPatient ? patients.filter((patient) => patient.name === expectedPatient) : patients;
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

function updateAccessBar() {
  if (shareToken) return;
  const link = find('#access-switch');
  const avatar = find('#account-entry');
  const demo = accessMode === 'demo';
  const signed = accessMode === 'account';
  find('#clinic-setting').hidden = !demo;
  find('#role-setting').hidden = !demo;
  avatar.hidden = operatorOnly && !signed;
  const label = t(signed ? 'Account' : 'Account sign-in');
  avatar.setAttribute('aria-label', label);
  avatar.title = label;
  link.hidden = demo || (operatorOnly && !signed);
  link.textContent = t(signed ? 'Sign out' : 'Explore offline demo');
}

function accountHeading() {
  const title = operatorOnly ? 'Hospital operator' : 'Account access';
  document.title = t(title) + ' · Clinic Roster';
  find('#hospital-name').textContent = '';
  find('#view-title').textContent = t(title);
  find('#view-description').textContent = t(operatorOnly
    ? 'Use the operator key on this hospital server.'
    : 'Sign in to your hospital account or use the separate offline demo.');
  find('#navigation').replaceChildren();
  toolbar.replaceChildren();
}

function rememberAccount(value) {
  try {
    if (value) sessionStorage.setItem(accountStorageKey, JSON.stringify(value));
    else sessionStorage.removeItem(accountStorageKey);
  } catch {
    // The session remains usable in this page when browser storage is unavailable.
  }
}

async function openAccount(data) {
  const current = await load(data.token, data.account.role);
  if (!current.dashboard.authenticated || (current.dashboard.role === 'admin') !== operatorOnly) {
    throw new Error('Sign in to continue.');
  }
  accessMode = 'account';
  accountLogin = data;
  session = current;
  view = current.dashboard.role === 'client' ? 'portal' : data.account.role === 'admin' ? 'account' : 'overview';
  selectedPatient = undefined;
  rememberAccount({ token: data.token, clinic: data.clinic, account: { role: data.account.role } });
  setNotice('');
  content.setAttribute('aria-busy', 'false');
  updateAccessBar();
  render();
}

function showAccountEntry() {
  session = null;
  accountLogin = undefined;
  accessMode = 'entry';
  rememberAccount(null);
  updateAccessBar();
  setNotice('');
  accountUI.entry(true);
}

find('#account-entry').addEventListener('click', () => {
  if (pending) return;
  if (accessMode === 'account') switchView('account');
  else {
    if (accessMode === 'demo') showAccountEntry();
    content.querySelector('.account-form input')?.focus();
  }
});

find('#access-switch').addEventListener('click', async () => {
  if (pending) return;
  if (accessMode === 'entry' && !operatorOnly) {
    accessMode = 'demo';
    view = 'overview';
    updateAccessBar();
    await start();
  } else if (accessMode === 'account') {
    busy(true);
    try {
      await api('/auth/logout', accountLogin.token, {});
    } catch {
      // An expired session can still be cleared in this browser.
    } finally {
      busy(false);
    }
    showAccountEntry();
  } else {
    showAccountEntry();
  }
});

function schedule() {
  const start = new Date();
  start.setDate(start.getDate() + 1);
  start.setHours(9, 0, 0, 0);
  const { dashboard } = session;
  let fields = [];
  if (dashboard.role !== 'client') {
    fields = dashboard.authenticated
      ? [select('patient', 'Patient', session.operations.patients.map((item) => [item.id, item.name + ' · ' + item.reference]))]
      : [field('text', 'client', 'Client name', null, null, 80)];
  }
  fields.push(select('staff', 'Staff member', dashboard.staff),
    field('datetime-local', 'starts', 'Start time', null, localInput(start)),
    select('minutes', 'Duration', [15, 30, 45, 60].map((n) => [n, t('{count} minutes', { count: number.format(n) })]), 30));
  edit('New appointment', 'Book appointment', fields,
    (values) => mutate('/appointments', { ...values, patient: values.patient ? Number(values.patient) : undefined, starts: new Date(values.starts).toISOString(), minutes: Number(values.minutes) },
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
          (waiting || inCare) && button('Assign handoff', () => assignHandoff(item.id)),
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
  table('Department census', ['Department', 'Waiting', 'In care', 'Admitted'], load),
  table('Operational follow-up', ['Worklist', 'Count', 'Actions'], [
    [t('Active handoffs'), session.care.handoffs.filter((item) => item.state !== 'done').length,
      button('View handoffs', () => switchView('handoffs'))],
    [t('At reorder threshold'), session.care.supplies.filter((item) => item.on_hand <= item.reorder_at).length,
      button('View supplies', () => switchView('supplies'))],
  ]));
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
          return [patient.reference, patient.name, history.length, actions(button('Open care record', () => openCareRecord(patient.id)), button('View encounters', () => {
            results.replaceChildren(encounterTable(history, patient.name + ' · ' + t('Encounter history')));
          }))];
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
          operations && booked && !item.checked_in && button('Check in', () => checkIn(item.id, item.client, item.patient_id)),
          booked && button('Add to calendar', () => portalUI.downloadCalendar(item)),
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
      operations.audit.map((item) => [t(item.action), t(auditSubject(locale, item.subject)), t(human(item.actor)), textDate(item.created)])),
    table('Demo reminder outbox', ['Patient', 'Due', 'Status'],
      dashboard.reminders.map((item) => [item.client, textDate(item.due), tag(item.state)])),
  );
}

function addCareNote(patient, encounters) {
  const links = [['', t('General patient record')], ...encounters.map((visit) => [
    visit.id, t(visit.department) + ' · ' + textDate(visit.arrived),
  ])];
  edit('Add care note', 'File note', [
    select('kind', 'Note type', session.care.noteTypes),
    select('encounter', 'Linked encounter', links, ''),
    field('textarea', 'text', 'Note', null, null, 600),
  ], (values) => mutate('/care/note', {
    ...values, patient, encounter: values.encounter ? Number(values.encounter) : null,
  }, 'Care note filed.'));
}

function openCareRecord(patient) {
  if (pending) return;
  selectedPatient = patient;
  view = 'records';
  setNotice('');
  render();
  find('#view-title').focus();
}

function careRecords() {
  const { operations, token } = session;
  const patients = operations.patients;
  if (!patients.some((patient) => patient.id === selectedPatient)) selectedPatient = patients[0]?.id;
  const picker = el('select');
  picker.id = 'record-patient';
  picker.append(...patients.map((patient) => new Option(patient.name + ' · ' + patient.reference, patient.id)));
  picker.value = selectedPatient ?? '';
  const label = el('label', t('Patient'));
  label.htmlFor = picker.id;
  const filter = el('div', null, 'filter');
  label.append(picker);
  filter.append(label);
  const results = el('div');
  content.append(filter, results);

  function show() {
    selectedPatient = Number(picker.value);
    const patient = selectedPatient;
    const visits = operations.encounters.filter((item) => item.patient === patient);
    const current = results;
    current.replaceChildren();
    current.setAttribute('aria-busy', 'true');
    toolbar.querySelector('[data-care-form]')?.remove();
    if (!patient) {
      current.textContent = t('No matching records.');
      current.setAttribute('aria-busy', 'false');
      return;
    }
    const add = button('Add care note', () => addCareNote(patient, visits), 'primary');
    add.dataset.careForm = 'true';
    toolbar.append(add);
    const loading = el('p', t('Loading care record…'));
    loading.setAttribute('role', 'status');
    current.append(loading);
    api('/care/chart/' + patient, token).then(({ notes }) => {
      if (Number(picker.value) !== patient || !current.isConnected) return;
      const noteRows = notes.map((note) => [
        t(note.kind), el('p', note.demo ? t(note.body) : note.body, 'entered-text'),
        note.encounter ? auditSubject(locale, 'Encounter #' + note.encounter) : null,
        t(human(note.author)), textDate(note.created),
      ]);
      current.replaceChildren(
        table('Care timeline', ['Note type', 'Note', 'Linked encounter', 'Role', 'Filed at'], noteRows),
        encounterTable(visits, 'Encounter history'),
      );
    }).catch((error) => {
      if (Number(picker.value) === patient && current.isConnected) current.textContent = localizedError(locale, error);
    }).finally(() => {
      if (Number(picker.value) === patient) current.setAttribute('aria-busy', 'false');
    });
  }
  picker.addEventListener('change', show);
  show();
}

function assignHandoff(encounter) {
  const visits = session.operations.encounters.filter((item) => activeStates.includes(item.state));
  if (!visits.length) {
    setNotice('No active encounters are available.');
    return;
  }
  const due = new Date(Date.now() + 60 * 60_000);
  edit('Assign handoff', 'Assign', [
    select('encounter', 'Linked encounter', visits.map((visit) => [visit.id, visit.name + ' · ' + t(visit.department)]), encounter),
    field('text', 'title', 'Task title', null, null, 80),
    field('textarea', 'details', 'Task details', null, null, 300),
    select('assignee', 'Assigned to', session.dashboard.staff),
    select('priority', 'Operational priority', session.care.handoffPriorities),
    field('datetime-local', 'due', 'Due', null, localInput(due)),
  ], (values) => mutate('/care/handoff', {
    ...values, encounter: Number(values.encounter), due: new Date(values.due).toISOString(),
  }, 'Handoff assigned.'));
}

function listFilter(label, values) {
  const field = el('label', t(label));
  const picker = el('select');
  picker.append(...values.map(([value, display]) => new Option(t(display), value)));
  field.append(picker);
  return { field, picker };
}

function handoffQueue() {
  const { handoffs } = session.care;
  const active = handoffs.filter((item) => item.state !== 'done');
  const overdue = (item) => item.state !== 'done' && Date.parse(item.due) < Date.now();
  content.append(metrics([
    ['Open', active.filter((item) => item.state === 'open').length],
    ['Acknowledged', active.filter((item) => item.state === 'acknowledged').length],
    ['Overdue', active.filter(overdue).length],
    ['Done', handoffs.length - active.length],
  ]));
  const status = listFilter('Status', [
    ['active', 'Active handoffs'], ['all', 'All handoffs'], ['late', 'Overdue'], ['done', 'Done'],
  ]);
  const assignee = listFilter('Assigned to', [
    ['', 'All staff'], ...session.dashboard.staff.map((person) => [person, person]),
  ]);
  const filter = el('div', null, 'filter');
  filter.append(status.field, assignee.field);
  status.picker.value = careFilters.handoffState;
  assignee.picker.value = careFilters.assignee;
  const results = el('div');
  function display() {
    const state = status.picker.value;
    careFilters.handoffState = state;
    careFilters.assignee = assignee.picker.value;
    const rows = handoffs.filter((item) => !assignee.picker.value || item.assignee === assignee.picker.value)
      .filter((item) => state === 'all' || (state === 'active' && item.state !== 'done') ||
        (state === 'late' && overdue(item)) || item.state === state).map((item) => {
        const description = el('div', item.demo ? t(item.title) : item.title);
        description.append(el('small', item.demo ? t(item.details) : item.details, 'entered-text'));
        const update = (label, status, message) => quick(label, '/care/handoff-state', { id: item.id, state: status }, message);
        const state = el('div', null, 'actions');
        state.append(tag(item.state));
        if (overdue(item)) state.append(tag('overdue'));
        return [item.name, t(item.department), description, item.assignee, tag(item.priority), textDate(item.due), state,
          actions(
            item.state === 'open' && update('Acknowledge', 'acknowledged', 'Handoff acknowledged.'),
            item.state === 'acknowledged' && update('Complete', 'done', 'Handoff completed.'),
          )];
      });
    results.replaceChildren(table('Handoff worklist',
      ['Patient', 'Department', 'Task', 'Assigned to', 'Priority', 'Due', 'Status', 'Actions'], rows));
  }
  status.picker.addEventListener('change', display);
  assignee.picker.addEventListener('change', display);
  content.append(filter, results);
  display();
}

function createSupply() {
  const { care, operations } = session;
  edit('Add supply item', 'Add item', [
    field('text', 'sku', 'Stock code', null, null, 24),
    field('text', 'name', 'Supply name', null, null, 80),
    select('category', 'Category', care.supplyCategories),
    select('department', 'Department', operations.departments),
    select('unit', 'Stock unit', care.units),
    field('number', 'reorder', 'Reorder threshold', null, '0'),
  ], (values) => mutate('/care/supply', { ...values, reorder: Number(values.reorder) }, 'Supply item added.'));
}

function stockChange(item, direction) {
  const receive = direction === 'received';
  const label = receive ? 'Receive stock' : 'Issue stock';
  const fields = [
    field('number', 'amount', 'Quantity', null, '1'),
    field('text', 'reason', 'Movement reason', null, null, 140),
  ];
  if (!receive) {
    const visits = session.operations.encounters.filter((visit) =>
      visit.department === item.department && activeStates.includes(visit.state));
    fields.push(select('encounter', 'Linked encounter', [['', t('Department use')], ...visits.map((visit) => [
      visit.id, visit.name + ' · ' + visit.reference,
    ])], ''));
  }
  edit(label, label, fields, (values) => mutate('/care/stock', {
    id: item.id, direction, amount: Number(values.amount), reason: values.reason,
    encounter: values.encounter ? Number(values.encounter) : null,
  }, receive ? 'Stock received.' : 'Stock issued.'));
}

function supplies() {
  const { care, operations } = session;
  const lowStock = (item) => item.on_hand <= item.reorder_at;
  content.append(metrics([
    ['Supply items', care.supplies.length],
    ['At reorder threshold', care.supplies.filter(lowStock).length],
    ['Out of stock', care.supplies.filter((item) => item.on_hand === 0).length],
    ['Recent movements', care.movements.length],
  ]));
  const department = listFilter('Department', [
    ['', 'All departments'], ...operations.departments.map((name) => [name, name]),
  ]);
  const status = listFilter('Stock levels', [['', 'All stock levels'], ['low', 'At reorder threshold']]);
  const search = el('input');
  search.type = 'search';
  const searchLabel = el('label', t('Search stock code or name'));
  searchLabel.append(search);
  const filter = el('div', null, 'filter');
  filter.append(department.field, status.field, searchLabel);
  department.picker.value = careFilters.department;
  status.picker.value = careFilters.stockLevel;
  search.value = careFilters.supplyQuery;
  const result = el('div');
  const display = () => {
    careFilters.department = department.picker.value;
    careFilters.stockLevel = status.picker.value;
    careFilters.supplyQuery = search.value;
    const query = search.value.trim().toLocaleLowerCase(locale);
    const items = care.supplies.filter((item) => {
      const name = item.demo ? t(item.name) : item.name;
      return (!department.picker.value || item.department === department.picker.value) &&
        (!status.picker.value || lowStock(item)) &&
        (item.sku + ' ' + name + ' ' + item.name).toLocaleLowerCase(locale).includes(query);
    });
    const visible = new Set(items.map((item) => item.id));
    result.replaceChildren(
      table('Supply catalogue', ['Stock code', 'Supply name', 'Department', 'Category', 'On hand', 'Reorder threshold', 'Actions'],
        items.map((item) => {
          const balance = el('div', number.format(item.on_hand) + ' ' + t(item.unit));
          if (lowStock(item)) balance.append(el('small', t('At reorder threshold')));
          return [item.sku, item.demo ? t(item.name) : item.name, t(item.department), t(item.category), balance, item.reorder_at,
            actions(button('Receive stock', () => stockChange(item, 'received')),
              button('Issue stock', () => stockChange(item, 'issued')))];
        })),
      table('Recent movements', ['Stock code', 'Supply name', 'Movement', 'Quantity', 'Balance', 'Movement reason', 'Time'],
        care.movements.filter((item) => visible.has(item.item)).map((item) =>
          [item.sku, item.demo_item ? t(item.name) : item.name, tag(item.direction), item.amount, item.balance,
            item.demo ? t(item.reason) : item.reason, textDate(item.created)])),
    );
  };
  department.picker.addEventListener('change', display);
  status.picker.addEventListener('change', display);
  search.addEventListener('input', display);
  content.append(filter, result);
  display();
}

const portalUI = createPortalViews({
  el, t, button, quick, actions, table, metrics, tag, field, select, edit, content, toolbar,
  api, mutate, setNotice, human, localInput, textDate, auditSubject,
  session: () => session,
  scope: () => (accountLogin?.clinic ?? clinic.value) + ':' + session.dashboard.role,
});

const contactUI = createContactView({
  el, t, button, actions, table, edit, field, mutate, content, toolbar, textDate, setNotice,
  formatNumber: (value) => number.format(value),
  session: () => session,
  newSupport: portalUI.newSupport,
  openSupport: () => {
    if (pending) return;
    portalUI.selectSupport();
    switchView('requests');
  },
});

const accountUI = createAccountUI({
  el, t, button, actions, api, content, toolbar, table, edit, field, mutate, quick, setNotice,
  localizedError: (error) => localizedError(locale, error),
  entryHeading: accountHeading,
  operatorPage: () => operatorOnly,
  hospitals: () => Array.from(clinic.options, (option) => [option.value, option.textContent]),
  deliveryModes: () => deliveryModes,
  open: openAccount,
  session: () => session,
  closeDialog: () => dialog.close(),
});

const views = {
  overview: ['Overview', 'Operations overview', 'Patient flow, bed capacity and department census.', overview],
  patients: ['Patients', 'Patient registry', 'Register patients and review encounter history.', patientDirectory],
  records: ['Care records', 'Care records', 'Review encounter history and add notes to the patient timeline.', careRecords],
  handoffs: ['Handoffs', 'Shift handoffs', 'Assign patient follow-up and track deadlines across shifts.', handoffQueue],
  appointments: ['Appointments', 'Appointments', 'Manage bookings, check-ins and simulated payments.', appointments],
  portal: ['Patient portal', 'Patient portal', 'Manage your visits, requests and shared records.', portalUI.home],
  requests: ['Service requests', 'Service requests', 'Follow requests, referrals and messages with the hospital team.', portalUI.requests],
  documents: ['Documents', 'Patient documents', 'Review documents made available through the portal.', portalUI.documents],
  preparation: ['Visit preparation', 'Visit preparation', 'Complete arrival information and coordinate accessibility needs.', portalUI.preparation],
  flow: ['Patient flow', 'Patient flow', 'Track arrivals, care, admissions and discharge.', flow],
  beds: ['Beds & wards', 'Beds & wards', 'Manage occupancy and bed turnaround.', wardMap],
  orders: ['Orders', 'Orders', 'Track laboratory, imaging and internal referral requests.', orders],
  roster: ['Staff roster', 'Staff roster', 'Review department coverage and manage staff shifts.', roster],
  supplies: ['Supplies', 'Department supplies', 'Track stock levels, receipts and issues by department.', supplies],
  activity: ['Audit & reminders', 'Audit & reminders', 'Review recorded changes and simulated reminder delivery.', activity],
  account: ['Account', 'Account', 'Manage sign-in options and hospital staff access.', accountUI.settings],
  contact: ['Contact', 'Contact the hospital', 'Find online support, department duty phones and the hospital emergency line.', contactUI.show],
};

function visibleViews() {
  const mode = session.dashboard.role;
  const signed = session.dashboard.authenticated;
  if (mode === 'client') {
    return ['portal', 'appointments', 'preparation', 'requests', 'documents', ...(signed ? ['account'] : []), 'contact'];
  }
  return Object.keys(views).filter((name) => name !== 'portal' && (name !== 'activity' || mode === 'admin') && (name !== 'account' || signed));
}

function switchView(name) {
  if (pending) return;
  view = name;
  setNotice('');
  render();
  find('#navigation').querySelector('[aria-current]')?.focus();
}

function render() {
  find('#hospital-name').textContent = '';
  const [label, title, description, body] = views[view];
  document.title = t(label) + ' · Clinic Roster';
  find('#hospital-name').textContent = session.dashboard.name;
  find('#view-title').textContent = t(title);
  find('#view-description').textContent = t(description);
  const navigation = find('#navigation');
  const pages = el('div', null, 'nav-pages');
  navigation.replaceChildren(pages);
  for (const name of visibleViews()) {
    const item = button(views[name][0], () => switchView(name));
    if (name === view) item.setAttribute('aria-current', 'page');
    if (name === 'contact') {
      item.dataset.contact = '';
      navigation.append(item);
    } else {
      pages.append(item);
    }
  }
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
  if (view === 'handoffs') toolbar.append(button('Assign handoff', () => assignHandoff(), 'primary'));
  if (view === 'supplies' && session.dashboard.role === 'admin') toolbar.append(button('Add supply item', createSupply, 'primary'));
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
  if (shareToken) {
    find('.context').hidden = true;
    guestDocument = await api('/portal-share', null, { token: shareToken });
    portalUI.guest(guestDocument);
    content.setAttribute('aria-busy', 'false');
  } else {
    const [hospitals, modes] = await Promise.all([api('/clinics'), api('/auth/modes')]);
    clinic.replaceChildren(...hospitals.map(({ id, name }) => new Option(name, id)));
    deliveryModes = modes;
    if (!operatorOnly && new URLSearchParams(location.search).get('demo') === '1') {
      accessMode = 'demo';
      updateAccessBar();
      await start();
    } else {
      let saved;
      try {
        saved = JSON.parse(sessionStorage.getItem(accountStorageKey));
      } catch {
        // Treat disabled browser storage and invalid saved data as signed out.
      }
      if (saved?.token && saved?.account) {
        try {
          await openAccount(saved);
        } catch {
          showAccountEntry();
        }
      } else {
        showAccountEntry();
      }
      content.setAttribute('aria-busy', 'false');
    }
  }
} catch (error) {
  content.setAttribute('aria-busy', 'false');
  setNotice(error);
}
