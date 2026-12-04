import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createClinicServer } from '../server.ts';

async function fixture(database = ':memory:') {
  const server = createClinicServer(database);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  async function request(path: string, token?: string, data?: object) {
    const headers: Record<string,string> = {};
    if (token) headers.Authorization = 'Bearer ' + token;
    if (data) headers['Content-Type'] = 'application/json';
    const response = await fetch(`http://127.0.0.1:${address.port}/api${path}`, {
      method: data ? 'POST' : 'GET', headers, body: data && JSON.stringify(data),
    });
    return { status: response.status, data: await response.json() };
  }
  async function login(clinic: string, role: string) {
    const result = await request('/session', undefined, { clinic, role });
    assert.equal(result.status, 200);
    return result.data.token as string;
  }
  return { request, login, close: () => new Promise<void>((done) => server.close(() => done())) };
}

test('patient flow, diagnostics, bed transfer and audit stay within each tenant', async (t) => {
  const app = await fixture();
  t.after(app.close);
  const staff = await app.login('north-bay', 'staff');
  const admin = await app.login('north-bay', 'admin');
  const client = await app.login('north-bay', 'client');
  const another = await app.login('harbour', 'admin');
  const ops = (token: string) => app.request('/operations', token);
  const command = (operation: string, data: object, token = staff) =>
    app.request('/operations/' + operation, token, data);

  assert.equal((await ops(client)).status, 403);
  const patient = await command('register', { name: 'Operational Test Patient' });
  assert.equal(patient.status, 200);
  assert.equal((await command('arrive', { patient: patient.data.id, department: 'Emergency', priority: 'Urgent' }, another)).status, 404);
  const visit = { patient: patient.data.id, department: 'Emergency', priority: 'Urgent' };
  const encounter = await command('arrive', visit);
  assert.equal(encounter.status, 200);
  assert.equal((await command('arrive', visit)).status, 409);
  const id = encounter.data.id;
  assert.equal((await command('encounter', { id, action: 'start' })).status, 200);
  assert.equal((await command('encounter', { id, action: 'start' })).status, 409);

  type Bed = { id: number; state: string };
  const available: Bed[] = (await ops(staff)).data.beds.filter((bed: Bed) => bed.state === 'ready');
  const occupied: Bed = (await ops(staff)).data.beds.find((bed: Bed) => bed.state === 'occupied');
  assert.equal((await command('encounter', { id, action: 'admit', bed: occupied.id })).status, 409);
  assert.equal((await command('encounter', { id, action: 'admit', bed: available[0].id })).status, 200);
  assert.equal((await command('bed', { id: available[0].id, state: 'cleaning' })).status, 409);
  assert.equal((await command('encounter', { id, action: 'transfer', bed: available[1].id })).status, 200);
  assert.equal((await ops(staff)).data.beds.find((bed: Bed) => bed.id === available[0].id).state, 'cleaning');

  const order = await command('order', { id, kind: 'Laboratory', description: 'Demo order' });
  assert.equal(order.status, 200);
  assert.equal((await command('encounter', { id, action: 'complete' })).status, 409);
  assert.equal((await command('order-state', { id: order.data.id, state: 'complete' })).status, 409);
  assert.equal((await command('order-state', { id: order.data.id, state: 'in_progress' })).status, 200);
  assert.equal((await command('order-state', { id: order.data.id, state: 'complete' })).status, 200);
  assert.equal((await command('encounter', { id, action: 'complete' })).status, 200);
  assert.equal((await ops(staff)).data.beds.find((bed: Bed) => bed.id === available[1].id).state, 'cleaning');
  assert.equal((await command('bed', { id: available[1].id, state: 'ready' })).status, 200);
  assert.deepEqual((await ops(staff)).data.audit, []);
  assert.deepEqual((await ops(another)).data.audit, []);
  assert.ok((await ops(admin)).data.audit.some((entry: { action: string }) => entry.action === 'Transferred patient'));
});

test('shift conflicts, client booking check-in, and restart persistence', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'clinic-roster-test-'));
  const database = join(directory, 'test.sqlite');
  let app = await fixture(database);
  try {
    const admin = await app.login('north-bay', 'admin');
    const staff = await app.login('north-bay', 'staff');
    const client = await app.login('north-bay', 'client');
    const shift = {
      staff: 'Avery Morgan', department: 'Outpatients',
      starts: '2099-06-01T09:00:00Z', ends: '2099-06-01T17:00:00Z',
    };
    assert.equal((await app.request('/operations/shift', staff, shift)).status, 403);
    const added = await app.request('/operations/shift', admin, shift);
    assert.equal(added.status, 200);
    assert.equal((await app.request('/operations/shift', admin, { ...shift, department: 'Cardiology' })).status, 409);
    const { data: clinical } = await app.request('/operations', staff);
    const patient = clinical.patients.find((item: { name: string }) => item.name === 'Demo Client').id;
    const booking = await app.request('/appointments', client, {
      starts: '2099-06-01T10:00:00Z', minutes: 30, staff: 'Avery Morgan',
    });
    assert.equal(booking.status, 201);
    const payload = { patient, department: 'Outpatients', priority: 'Routine', appointment: booking.data.id };
    assert.equal((await app.request('/operations/arrive', staff, payload)).status, 200);
    assert.equal((await app.request('/operations/arrive', staff, payload)).status, 409);
    assert.equal((await app.request('/appointments/' + booking.data.id + '/cancel', client, {})).status, 409);
    assert.equal((await app.request('/dashboard', client)).data.appointments.find((item: { id: number }) =>
      item.id === booking.data.id).checked_in, true);
    await app.close();
    app = await fixture(database);
    const freshAdmin = await app.login('north-bay', 'admin');
    const { data: restored } = await app.request('/operations', freshAdmin);
    assert.equal(restored.beds.length, 12);
    assert.ok(restored.shifts.some((item: { id: number }) => item.id === added.data.id));
    assert.ok(restored.encounters.some((item: { appointment: number }) => item.appointment === booking.data.id));
  } finally {
    await app.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('care records, handoffs and stock movements enforce their workflows and tenant boundary', async (t) => {
  const app = await fixture();
  t.after(app.close);
  const admin = await app.login('north-bay', 'admin');
  const staff = await app.login('north-bay', 'staff');
  const client = await app.login('north-bay', 'client');
  const other = await app.login('harbour', 'admin');
  const care = (action: string, token: string, data?: object) => app.request('/care' + action, token, data);
  const { data: workspace } = await care('', staff);
  const { data: clinical } = await app.request('/operations', staff);
  const encounter = clinical.encounters.find((visit: { state: string; department: string }) =>
    visit.state === 'in_care' && visit.department === 'Emergency');
  assert.equal((await care('', client)).status, 403);
  assert.equal((await care('/chart/' + encounter.patient, other)).status, 404);
  assert.equal((await care('/chart/' + encounter.patient, client)).status, 403);
  assert.equal(workspace.supplies.length, 12);
  assert.equal(workspace.movements.length, 12);

  const note = { patient: encounter.patient, encounter: encounter.id, kind: 'Care update', text: '  Test team note.  ' };
  const mismatched = await care('/note', staff, { ...note, patient: clinical.patients.find((item: { id: number }) => item.id !== encounter.patient).id });
  assert.equal(mismatched.status, 404);
  assert.equal((await care('/note', staff, { ...note, kind: 'Discharge summary' })).status, 409);
  const filed = await care('/note', staff, note);
  assert.equal(filed.status, 200);
  const chart = await care('/chart/' + encounter.patient, admin);
  assert.equal(chart.data.notes[0].body, 'Test team note.');
  assert.equal(chart.data.notes[0].encounter, encounter.id);

  const handoff = {
    encounter: encounter.id, assignee: 'Avery Morgan', title: 'Confirm pickup',
    details: 'Contact the demo transport desk.', priority: 'Urgent', due: '2099-06-01T10:00:00Z',
  };
  assert.equal((await care('/handoff', other, handoff)).status, 404);
  const task = await care('/handoff', staff, handoff);
  assert.equal(task.status, 200);
  const update = (state: string) => care('/handoff-state', staff, { id: task.data.id, state });
  assert.equal((await update('done')).status, 409);
  assert.equal((await update('acknowledged')).status, 200);
  assert.equal((await update('acknowledged')).status, 409);
  assert.equal((await update('done')).status, 200);

  const supply = {
    sku: 'TEST-101', name: 'Test supplies', department: 'Emergency',
    category: 'Ward supplies', unit: 'Boxes', reorder: 2,
  };
  assert.equal((await care('/supply', staff, supply)).status, 403);
  const stock = await care('/supply', admin, supply);
  assert.equal(stock.status, 200);
  assert.equal((await care('/supply', admin, supply)).status, 409);
  const item = { id: stock.data.id, reason: 'Stock movement test' };
  assert.equal((await care('/stock', other, { ...item, direction: 'received', amount: 8 })).status, 404);
  assert.equal((await care('/stock', staff, { ...item, direction: 'received', amount: 8 })).data.balance, 8);
  const requests = await Promise.all(
    Array.from({ length: 2 }, () => care('/stock', staff, { ...item, direction: 'issued', amount: 5, encounter: encounter.id })),
  );
  assert.deepEqual(requests.map((result) => result.status).sort(), [200, 409]);
  const final = await care('', staff);
  assert.equal(final.data.supplies.find((entry: { id: number }) => entry.id === stock.data.id).on_hand, 3);
  const movements = final.data.movements.filter((entry: { item: number }) => entry.item === stock.data.id);
  assert.deepEqual(movements.map((entry: { balance: number }) => entry.balance), [3, 8]);
  const audit = (await app.request('/operations', admin)).data.audit;
  assert.ok(audit.some((entry: { action: string }) => entry.action === 'Completed handoff'));
  assert.ok(audit.some((entry: { action: string }) => entry.action === 'Issued stock'));
  assert.ok(audit.every((entry: { subject: string }) => !entry.subject.includes(note.text.trim())));
});

test('patient portal workflow joins preparation, messages, scheduling and expiring document access', async (t) => {
  const app = await fixture();
  t.after(app.close);
  const staff = await app.login('north-bay', 'staff');
  const client = await app.login('north-bay', 'client');
  const other = await app.login('harbour', 'staff');
  const request = (path: string, token?: string, data?: object) => app.request('/portal' + path, token, data);
  const initial = (await request('', client)).data;
  assert.equal(initial.unread, 2);
  assert.equal((await request('/read-notifications', client, {})).status, 200);
  assert.equal((await request('', client)).data.unread, 0);

  const from = '2099-09-07T10:00:00Z';
  const created = await app.request('/appointments', client, { staff: 'Avery Morgan', starts: from, minutes: 30 });
  const appointment = created.data.id;
  const prepared = await request('/intake', client, { appointment, assistance: 'Interpreter', details: '' });
  assert.equal(prepared.status, 200);
  assert.equal((await request('/intake-review', other, { id: appointment })).status, 404);
  assert.equal((await request('/intake-review', staff, { id: appointment })).status, 200);
  assert.equal((await request('', client)).data.intake[0].status, 'reviewed');

  const fields = { kind: 'Earlier appointment', department: 'Outpatients', subject: 'Earlier visit', appointment, text: 'Please look for a new slot.' };
  const made = await request('/request', client, fields);
  const id = made.data.id;
  assert.equal(made.status, 200);
  assert.equal((await request('/request', client, fields)).status, 409);
  assert.equal((await request('/case/' + id, other)).status, 404);
  assert.equal((await request('/reply', staff, { id, text: 'We found an opening.' })).status, 200);
  const proposed = '2099-09-06T10:00:00Z';
  assert.equal((await request('/offer', client, { id, start: proposed })).status, 403);
  assert.equal((await request('/offer', staff, { id, start: proposed })).status, 200);
  const collision = await app.request('/appointments', staff, {
    staff: 'Avery Morgan', client: 'Conflicting patient', starts: proposed, minutes: 30,
  });
  assert.equal(collision.status, 201);
  assert.equal((await request('/offer-response', client, { id, response: 'accept' })).status, 409);
  const current = () => app.request('/dashboard', client);
  const start = async () => (await current()).data.appointments.find((item: { id: number }) => item.id === appointment).starts;
  assert.equal(await start(), new Date(from).toISOString());
  assert.equal((await app.request('/appointments/' + collision.data.id + '/cancel', staff, {})).status, 200);
  assert.equal((await request('/offer-response', client, { id, response: 'accept' })).status, 200);
  assert.equal((await request('/offer-response', client, { id, response: 'accept' })).status, 409);
  assert.equal(await start(), new Date(proposed).toISOString());
  assert.equal((await request('/case/' + id, client)).data.row.status, 'resolved');

  const directory = (await app.request('/operations', staff)).data.patients;
  const demo = directory.find((patient: { reference: string }) => patient.reference === 'MRN-00001').id;
  const unrelated = directory.find((patient: { reference: string }) => patient.reference === 'MRN-00002').id;
  const draft = { patient: demo, title: 'Test visit document', kind: 'Visit summary', text: 'Demo-only handout.' };
  assert.equal((await request('/document', client, draft)).status, 403);
  const document = (await request('/document', staff, draft)).data.id;
  const link = '/document/' + document;
  const privateFile = (await request('/document', staff, { ...draft, patient: unrelated })).data.id;
  assert.equal((await request('/document-status', staff, { id: privateFile, status: 'shared' })).status, 200);
  assert.equal((await request('/document/' + privateFile, client)).status, 404);
  assert.equal((await request(link, client)).status, 404);
  assert.equal((await request('/document-status', staff, { id: document, status: 'shared' })).status, 200);
  assert.equal((await request(link, client)).data.body, draft.text);
  const grant = await request('/share-document', client, { id: document });
  assert.equal(grant.status, 200);
  const open = (token: string) => app.request('/portal-share', undefined, { token });
  const shared = await open(grant.data.token);
  assert.deepEqual(Object.keys(shared.data).sort(), ['body', 'demo', 'kind', 'title']);
  const events = (await request('', client)).data.events;
  assert.ok(events.some((item: { action: string }) => item.action === 'Viewed shared document'));
  assert.equal((await request('/revoke-share', client, { id: grant.data.id })).status, 200);
  assert.equal((await open(grant.data.token)).status, 404);
  const anotherGrant = (await request('/share-document', client, { id: document })).data;
  assert.equal((await request('/document-status', staff, { id: document, status: 'revoked' })).status, 200);
  assert.equal((await request(link, client)).status, 404);
  assert.equal((await open(anotherGrant.token)).status, 404);
});

test('the contact directory publishes only configured phone lines and tenant duty coverage', async (t) => {
  const app = await fixture();
  t.after(app.close);
  const admin = await app.login('north-bay', 'admin');
  const staff = await app.login('north-bay', 'staff');
  const client = await app.login('north-bay', 'client');
  const other = await app.login('harbour', 'admin');

  assert.equal((await app.request('/contacts')).status, 401);
  const baseline = (await app.request('/contacts', client)).data;
  assert.equal(baseline.emergency.extension, '7000');
  assert.equal(baseline.emergency.phone, null);
  assert.equal(baseline.departments.length, 5);

  const record = { destination: 'Hospital emergency line', extension: '7300', phone: '+1 (416) 555-0104' };
  assert.equal((await app.request('/contacts', staff, record)).status, 403);
  assert.equal((await app.request('/contacts', client, record)).status, 403);
  assert.equal((await app.request('/contacts', admin, { ...record, phone: 'tel:999;extension=1' })).status, 400);
  assert.equal((await app.request('/contacts', admin, { ...record, extension: 'desk' })).status, 400);
  assert.equal((await app.request('/contacts', admin, record)).status, 200);
  const configured = (await app.request('/contacts', client)).data.emergency;
  assert.deepEqual(configured.phone, { display: record.phone, dial: '+14165550104' });
  assert.equal((await app.request('/contacts', other)).data.emergency.phone, null);

  const roster = (await app.request('/operations', admin)).data.shifts;
  const existing = roster.find((item: { id: number; staff: string }) => item.staff === 'Jordan Park');
  if (existing) assert.equal((await app.request('/operations/remove-shift', admin, { id: existing.id })).status, 200);
  const now = Date.now();
  const shift = {
    staff: 'Jordan Park', department: 'Surgery',
    starts: new Date(now - 30 * 60_000).toISOString(), ends: new Date(now + 60 * 60_000).toISOString(),
  };
  assert.equal((await app.request('/operations/shift', admin, shift)).status, 200);
  const directory = (await app.request('/contacts', client)).data.departments;
  const surgery = directory.find((item: { destination: string }) => item.destination === 'Surgery');
  assert.ok(surgery.onDuty.some((item: { staff: string; ends: string }) => item.staff === shift.staff && item.ends === shift.ends));
  assert.ok(!JSON.stringify((await app.request('/contacts', other)).data).includes(shift.staff));

  assert.equal((await app.request('/contacts', admin, { ...record, phone: '' })).status, 200);
  assert.equal((await app.request('/contacts', client)).data.emergency.phone, null);
  const request = await app.request('/portal/request', client, {
    kind: 'Online support', department: 'Outpatients', subject: 'Access question', text: 'How should I prepare?',
  });
  assert.equal(request.status, 200);
  const id = request.data.id;
  assert.equal((await app.request('/portal/reply', staff, { id, text: 'Please review visit preparation.' })).status, 200);
  assert.equal((await app.request('/portal/case/' + id, client)).data.messages.length, 2);
  assert.equal((await app.request('/portal/case/' + id, other)).status, 404);
});
