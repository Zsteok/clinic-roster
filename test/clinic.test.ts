import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createClinicServer, bookingWindow } from '../server.ts';

test('booking windows reject invalid dates and unsupported durations', () => {
  assert.throws(() => bookingWindow('2099-02-30T12:00:00Z', 30), /valid start/);
  assert.throws(() => bookingWindow('2099-04-10T12:00:00Z', 99), /duration/);
  assert.deepEqual(bookingWindow('2099-04-10T12:00:00Z', 45), [
    '2099-04-10T12:00:00.000Z', '2099-04-10T12:45:00.000Z',
  ]);
});

test('booking conflict, cross-tenant access, roles, and payment lifecycle', async (t) => {
  const server = createClinicServer(':memory:');
  t.after(() => new Promise<void>((done) => server.close(() => done())));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  async function api(path: string, token?: string, body?: object) {
    const headers: Record<string, string> = {};
    if (token) headers.authorization = `Bearer ${token}`;
    if (body) headers['content-type'] = 'application/json';
    const response = await fetch(`http://127.0.0.1:${address.port}/api${path}`, {
      method: body ? 'POST' : 'GET', headers, body: body && JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  }
  async function login(clinic: string, role: string) {
    const session = await api('/session', undefined, { clinic, role });
    assert.equal(session.status, 200);
    return session.body.token;
  }
  const admin = await login('north-bay', 'admin');
  const staff = await login('north-bay', 'staff');
  const client = await login('north-bay', 'client');
  const other = await login('harbour', 'admin');
  assert.equal((await api('/dashboard')).status, 401);
  assert.equal((await api('/dashboard', client)).body.appointments.length, 1);
  assert.deepEqual((await api('/dashboard', staff)).body.reminders, []);

  const booking = { client: 'Test Client', staff: 'Avery Morgan', starts: '2099-04-10T12:00:00Z', minutes: 30 };
  const created = await api('/appointments', staff, booking);
  assert.equal(created.status, 201);
  assert.equal((await api('/appointments', admin, { ...booking, client: 'Other Client' })).status, 409);
  assert.equal((await api('/appointments', admin, { ...booking, starts: '2099-04-10T12:30:00Z' })).status, 201);
  const path = '/appointments/' + created.body.id;
  assert.equal((await api(path + '/pay', other, {})).status, 404);
  assert.equal((await api(path + '/pay', client, {})).status, 404);
  assert.equal((await api(path + '/pay', staff, {})).status, 200);
  assert.equal((await api(path + '/refund', staff, {})).status, 403);
  assert.equal((await api(path + '/cancel', admin, {})).status, 409);
  assert.equal((await api(path + '/refund', admin, {})).status, 200);
  assert.equal((await api(path + '/cancel', admin, {})).status, 200);
  const dashboard = (await api('/dashboard', admin)).body;
  assert.equal(dashboard.appointments.find((item: { id: number }) => item.id === created.body.id).payment, 'refunded');
  assert.equal(dashboard.reminders.find((item: { appointment: number }) => item.appointment === created.body.id).state, 'cancelled');
});
