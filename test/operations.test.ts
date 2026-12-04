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
