import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { accountDelivery } from '../account-delivery.ts';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import { createClinicServer } from '../server.ts';

test('verified accounts, staff approval, patient isolation, and optional trusted phone sign-in', async (t) => {
  const delivered = new Map<string, string>();
  const operatorKey = 'local-test-operator-key-only-000000';
  const server = createClinicServer(':memory:', {
    operatorKey,
    deliver: async (channel, destination, code) => { delivered.set(channel + ':' + destination, code); },
  });
  t.after(() => new Promise<void>((done) => server.close(() => done())));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');

  async function request(path: string, data?: object, token?: string, cookie?: string, forwarded = false) {
    const headers: Record<string, string> = {};
    if (data !== undefined) headers['Content-Type'] = 'application/json';
    if (token) headers.Authorization = 'Bearer ' + token;
    if (cookie) headers.Cookie = cookie;
    if (forwarded) headers['X-Forwarded-For'] = '192.0.2.5';
    const response = await fetch(`http://127.0.0.1:${address.port}/api${path}`, {
      method: data === undefined ? 'GET' : 'POST', headers, body: data === undefined ? undefined : JSON.stringify(data),
    });
    return { status: response.status, data: await response.json(), cookie: response.headers.get('set-cookie') };
  }

  const base = `http://127.0.0.1:${address.port}`;
  assert.equal((await fetch(base + '/operator')).status, 200);
  assert.equal((await fetch(base + '/operator', { headers: { 'X-Forwarded-For': '192.0.2.5' } })).status, 404);
  const forwarded = await fetch(base + '/api/auth/operator', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '192.0.2.5' },
    body: JSON.stringify({ clinic: 'north-bay', key: operatorKey }),
  });
  assert.equal(forwarded.status, 404);

  const clinic = 'north-bay';
  const email = 'portal-patient@example.test';
  const sameName = 'second-patient@example.test';
  const staffEmail = 'portal-staff@example.test';
  const password = 'Fictional passphrase test';
  const codeFor = (target: string) => delivered.get(target)!;

  async function register(email: string, role: string, name: string) {
    const sent = await request('/auth/send-registration', { email, clinic });
    assert.deepEqual(sent.data, { ok: true });
    const code = codeFor('email:' + email);
    assert.match(code, /^\d{6}$/);
    assert.equal((await request('/auth/register', { clinic, email, role, password, name, code: 'wrong' })).status, 400);
    const created = await request('/auth/register', { clinic, email, role, password, name, code });
    assert.equal(created.status, 200);
    return created.data;
  }

  async function login(identity: string, kind = 'email', cookie?: string) {
    return request('/auth/login', { clinic, kind, identity, password }, undefined, cookie);
  }

  async function confirm(challenge: string, email: string, trust: boolean, cookie?: string) {
    const verified = await request('/auth/verify-login', { challenge, code: codeFor('email:' + email), trust }, undefined, cookie);
    assert.equal(verified.status, 200);
    return verified;
  }

  assert.equal((await register(email, 'client', 'Same Name')).pending, false);
  assert.equal((await register(sameName, 'client', 'Same Name')).pending, false);
  assert.equal((await register(staffEmail, 'staff', 'Registered Staff')).pending, true);
  assert.equal((await login(staffEmail)).status, 403);
  assert.equal((await request('/session', { clinic: 'accounts:north-bay', role: 'admin' })).status, 400);

  const demo = (await request('/session', { clinic, role: 'admin' })).data.token;
  assert.equal((await request('/auth/staff', undefined, demo)).status, 403);
  assert.equal((await request('/auth/operator', { clinic, key: 'wrong' })).status, 403);
  const operator = (await request('/auth/operator', { clinic, key: operatorKey })).data.token;
  const other = (await request('/auth/operator', { clinic: 'harbour', key: operatorKey })).data.token;
  const forwardedStaff = await fetch(base + '/api/auth/staff', {
    headers: { Authorization: 'Bearer ' + operator, 'X-Forwarded-For': '192.0.2.5' },
  });
  assert.equal(forwardedStaff.status, 404);
  const inbox = await request('/auth/staff', undefined, operator);
  assert.equal(inbox.data.length, 1);
  assert.equal((await request('/auth/approve', { id: inbox.data[0].id }, other)).status, 404);
  assert.equal((await request('/auth/approve', { id: inbox.data[0].id }, operator)).status, 200);
  const staff = (await confirm((await login(staffEmail)).data.challenge, staffEmail, false)).data.token;

  const firstStep = await login(email);
  assert.equal(typeof firstStep.data.challenge, 'string');
  assert.equal(firstStep.data.token, undefined);
  const noTrust = await confirm(firstStep.data.challenge, email, false);
  assert.equal(noTrust.cookie, null);
  assert.equal((await request('/operations', undefined, noTrust.data.token)).status, 403);

  const trusted = await confirm((await login(email)).data.challenge, email, true);
  assert.match(trusted.cookie ?? '', /HttpOnly; SameSite=Strict; Max-Age=2592000/);
  const cookie = trusted.cookie!.split(';')[0];
  assert.equal((await request('/auth/verify-login', { challenge: firstStep.data.challenge, code: '000000', trust: false })).status, 400);
  assert.equal((await login(email, 'email', cookie)).data.account.email, email);
  const otherChallenge = await login(sameName, 'email', cookie);
  assert.equal(otherChallenge.data.token, undefined);

  const phone = '+14165550104';
  assert.equal((await login(phone, 'phone', cookie)).status, 401);
  assert.equal((await request('/auth/send-phone', { phone }, trusted.data.token)).status, 200);
  assert.equal((await request('/auth/bind-phone', { phone, code: 'wrong' }, trusted.data.token)).status, 400);
  assert.equal((await request('/auth/bind-phone', { phone, code: codeFor('sms:' + phone) }, trusted.data.token)).status, 200);
  assert.equal((await login(phone, 'phone', cookie)).data.account.email, email);
  assert.equal((await request('/auth/login', { clinic, kind: 'phone', identity: phone, password: 'wrong password' }, undefined, cookie)).status, 401);
  assert.equal((await request('/auth/forget-device', {}, trusted.data.token, cookie)).status, 200);
  assert.equal(typeof (await login(phone, 'phone', cookie)).data.challenge, 'string');

  const otherPatient = (await confirm(otherChallenge.data.challenge, sameName, false)).data.token;
  const operations = (await request('/operations', undefined, staff)).data;
  assert.equal(operations.patients.length, 2);
  const staffMember = (await request('/dashboard', undefined, staff)).data.staff[0];
  const booked = await request('/appointments', {
    staff: staffMember, starts: '2099-06-01T10:00:00Z', minutes: 30,
  }, trusted.data.token);
  assert.equal(booked.status, 201);
  assert.equal((await request('/dashboard', undefined, trusted.data.token)).data.appointments.length, 1);
  assert.equal((await request('/dashboard', undefined, otherPatient)).data.appointments.length, 0);
  assert.equal((await request('/appointments/' + booked.data.id + '/cancel', {}, otherPatient)).status, 404);
  assert.ok((await request('/dashboard', undefined, demo)).data.appointments.every((item: { id: number }) => item.id !== booked.data.id));
  assert.deepEqual((await request('/portal', undefined, trusted.data.token)).data.documents, []);
  const missing = { clinic, kind: 'email', identity: 'unregistered@example.test' };
  assert.deepEqual((await request('/auth/send-login-code', missing, undefined, undefined, true)).data, { ok: true });
  assert.equal(delivered.has('email:' + missing.identity), false);
  assert.equal((await request('/auth/login-code', { ...missing, code: '123456' })).status, 400);

  const emailLogin = { clinic, kind: 'email', identity: email };
  assert.deepEqual((await request('/auth/send-login-code', emailLogin)).data, { ok: true });
  const emailCode = codeFor('email:' + email);
  assert.equal((await request('/auth/login-code', { ...emailLogin, clinic: 'harbour', code: emailCode })).status, 400);
  const passwordless = await request('/auth/login-code', { ...emailLogin, code: emailCode, trust: false });
  assert.equal(passwordless.status, 200);
  assert.equal(passwordless.data.account.email, email);
  assert.equal(passwordless.cookie, null);
  assert.equal((await request('/auth/login-code', { ...emailLogin, code: emailCode })).status, 400);

  const phoneLogin = { clinic, kind: 'phone', identity: phone };
  assert.equal((await request('/auth/send-login-code', phoneLogin)).status, 200);
  const fromPhone = await request('/auth/login-code', { ...phoneLogin, code: codeFor('sms:' + phone), trust: true });
  assert.equal(fromPhone.status, 200);
  assert.equal(fromPhone.data.account.id, passwordless.data.account.id);
  assert.match(fromPhone.cookie ?? '', /HttpOnly; SameSite=Strict/);

  assert.equal((await request('/auth/logout', {}, trusted.data.token)).status, 200);
  assert.equal((await request('/dashboard', undefined, trusted.data.token)).status, 401);
});

test('offline email verification fills locally without creating a code file', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'clinic-autofill-'));
  const server = createClinicServer(join(directory, 'clinic.sqlite'), {
    deliver: accountDelivery(directory, {}).deliver,
  });
  t.after(async () => {
    await new Promise<void>((done) => server.close(() => done()));
    rmSync(directory, { recursive: true, force: true });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');

  async function post(path: string, payload: object, forwarded = false) {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (forwarded) headers['X-Forwarded-For'] = '192.0.2.15';
    const response = await fetch(`http://127.0.0.1:${address.port}/api/auth${path}`, {
      method: 'POST', headers, body: JSON.stringify(payload),
    });
    return { status: response.status, data: await response.json() };
  }

  const clinic = 'north-bay';
  const email = 'offline-autofill@example.test';
  const password = 'Fictional offline test password';
  const identity = { clinic, kind: 'email', identity: email };
  const sent = await post('/send-login-code', identity);
  assert.equal(sent.status, 200);
  assert.equal(sent.data.registrationRequired, true);
  assert.match(sent.data.autofillCode, /^\d{6}$/);
  assert.equal((await post('/login-code', { ...identity, code: sent.data.autofillCode })).status, 400);
  assert.equal((await post('/register', {
    clinic, email, password, role: 'client', firstName: ' Offline ', lastName: ' example ', code: sent.data.autofillCode,
  })).status, 200);

  const proxy = await post('/send-registration', { clinic, email: 'forwarded@example.test' }, true);
  assert.equal(proxy.status, 503);
  assert.equal(proxy.data.autofillCode, undefined);
  const denied = await post('/send-login-code', { ...identity, identity: 'missing@example.test' }, true);
  assert.deepEqual(denied.data, { ok: true });
  const signInCode = await post('/send-login-code', identity);
  assert.equal(signInCode.data.registrationRequired, undefined);
  assert.match(signInCode.data.autofillCode, /^\d{6}$/);
  const signedIn = await post('/login-code', { ...identity, code: signInCode.data.autofillCode });
  assert.equal(signedIn.status, 200);
  assert.equal(signedIn.data.account.name, 'Offline example');
  assert.equal((await post('/login-code', { ...identity, code: signInCode.data.autofillCode })).status, 400);

  const passwordStep = await post('/login', { ...identity, password });
  assert.match(passwordStep.data.autofillCode, /^\d{6}$/);
  assert.equal((await post('/verify-login', {
    challenge: passwordStep.data.challenge, code: passwordStep.data.autofillCode,
  })).status, 200);
  assert.equal(existsSync(join(directory, 'last-email-code.txt')), false);
});
