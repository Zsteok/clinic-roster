import { createHash, createHmac, randomBytes, randomInt, scrypt, timingSafeEqual } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';
import { choice, positiveId, RequestError, required } from './operations.ts';
import type { Session } from './operations.ts';
import type { Delivery } from './account-delivery.ts';

const stretch = promisify(scrypt);
const expiry = 10 * 60_000;
export const trustLifetime = 30 * 24 * 60 * 60;
const token = () => randomBytes(32).toString('base64url');
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
export const accountClinic = (clinic: string) => 'accounts:' + clinic;

type Account = {
  id: number; clinic: string; name: string; email: string; phone: string | null;
  role: 'staff' | 'client'; active: number; patient: number | null; salt: string; password: string;
};
type Hooks = {
  transaction: <T>(work: () => T) => T;
  registerPatient: (clinic: string, name: string) => number;
  openSession: (session: Omit<Session, 'expires'>) => string;
};
type Challenge = { account: number; until: number };
type OTP = { value: Buffer; issued: number; until: number; misses: number; ready: boolean };
type Envelope = { data: object; trusted?: string };

function emailAddress(value: unknown) {
  if (typeof value === 'string') {
    const email = value.trim().toLowerCase();
    if (email.length <= 254 && /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(email)) return email;
  }
  throw new RequestError(400, 'Enter a valid email address.');
}

function phoneNumber(value: unknown) {
  const phone = typeof value === 'string' && /^[+\d ().-]+$/.test(value) ? value.replace(/[ ().-]/g, '') : '';
  if (!/^\+[1-9]\d{7,14}$/.test(phone)) throw new RequestError(400, 'Enter a phone number with its country code.');
  return phone;
}

function registrationName(body: Record<string, unknown>) {
  if (body.firstName === undefined && body.lastName === undefined) return required(body.name, 'full name');
  const first = required(body.firstName, 'first name');
  const last = body.lastName === undefined || (typeof body.lastName === 'string' && !body.lastName.trim())
    ? '' : required(body.lastName, 'last name');
  return required([first, last].filter(Boolean).join(' '), 'full name');
}

function passwordText(value: unknown) {
  if (typeof value !== 'string' || value.length < 10 || value.length > 128) {
    throw new RequestError(400, 'Use a password of 10 to 128 characters.');
  }
  return value;
}

export function accounts(db: DatabaseSync, clinicIds: string[], operatorKey: string, deliver: Delivery, hooks: Hooks) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS user_account (
      id INTEGER PRIMARY KEY,clinic TEXT NOT NULL,role TEXT NOT NULL CHECK(role IN ('client','staff')),
      name TEXT NOT NULL,email TEXT NOT NULL,phone TEXT,active INTEGER NOT NULL CHECK(active IN (0,1)),
      patient INTEGER,salt TEXT NOT NULL,password TEXT NOT NULL,
      UNIQUE(clinic,email), UNIQUE(clinic,phone),
      FOREIGN KEY(clinic,patient) REFERENCES patient(clinic,id)
    );
    CREATE TABLE IF NOT EXISTS trusted_browser (
      account INTEGER NOT NULL REFERENCES user_account(id),secret TEXT NOT NULL,expires INTEGER NOT NULL,
      PRIMARY KEY(account,secret)
    );
  `);
  const signingKey = randomBytes(32);
  const codes = new Map<string, OTP>();
  const challenges = new Map<string, Challenge>();
  const limits = new Map<string, { until: number; count: number }>();
  const keyHash = Buffer.from(digest(operatorKey), 'hex');
  const dummySalt = randomBytes(16);
  const dummyPassword = randomBytes(64);

  function expire() {
    const now = Date.now();
    for (const collection of [codes, challenges, limits]) {
      for (const [key, entry] of collection) if (entry.until <= now) collection.delete(key);
    }
    db.prepare('DELETE FROM trusted_browser WHERE expires<=?').run(now);
  }

  function throttle(key: string, cap: number, window: number) {
    const now = Date.now();
    let entry = limits.get(key);
    if (!entry || entry.until <= now) {
      entry = { until: now + window, count: 0 };
      limits.set(key, entry);
    }
    if (entry.count >= cap) throw new RequestError(429, 'Too many attempts. Try again later.');
    entry.count++;
  }

  const mac = (scope: string, code: string) => createHmac('sha256', signingKey).update(scope + ':' + code).digest();
  async function issue(scope: string, channel: 'email' | 'sms', destination: string, localRequest = false) {
    if (Date.now() - (codes.get(scope)?.issued ?? 0) < 45_000) {
      throw new RequestError(429, 'Wait before requesting another code.');
    }
    throttle(channel + ':' + destination, 5, 15 * 60_000);
    const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
    const issued = Date.now();
    const entry = { value: mac(scope, code), issued, until: issued + expiry, misses: 0, ready: false };
    codes.set(scope, entry);
    try {
      const result = await deliver(channel, destination, code, localRequest);
      entry.ready = true;
      return result === 'autofill' && channel === 'email' && localRequest ? code : undefined;
    } catch (error) {
      if (codes.get(scope) === entry) codes.delete(scope);
      throw error;
    }
  }

  function consume(scope: string, input: unknown) {
    const entry = codes.get(scope);
    if (!entry?.ready || entry.until <= Date.now() || entry.misses >= 5 || typeof input !== 'string' || !/^\d{6}$/.test(input)) {
      throw new RequestError(400, 'Enter a valid, unexpired verification code.');
    }
    if (!timingSafeEqual(entry.value, mac(scope, input))) {
      entry.misses++;
      if (entry.misses >= 5) codes.delete(scope);
      throw new RequestError(400, 'Enter a valid, unexpired verification code.');
    }
    codes.delete(scope);
  }

  const byId = (id: number) => db.prepare('SELECT * FROM user_account WHERE id=?').get(id) as Account | undefined;
  const publicAccount = (item: Account) => ({ id: item.id, name: item.name, email: item.email, phone: item.phone, role: item.role });

  function sessionFor(account: Account, trust: boolean, device: string): Envelope {
    let trusted;
    if (trust) {
      trusted = /^[A-Za-z0-9_-]{43}$/.test(device) ? device : token();
      db.prepare(`INSERT INTO trusted_browser(account,secret,expires) VALUES(?,?,?)
        ON CONFLICT(account,secret) DO UPDATE SET expires=excluded.expires`)
        .run(account.id, digest(trusted), Date.now() + trustLifetime * 1000);
    }
    return { data: { token: hooks.openSession({ clinic: account.clinic, role: account.role,
      accountId: account.id, patientId: account.patient ?? undefined, authenticated: true }), account: publicAccount(account),
      clinic: account.clinic.slice('accounts:'.length) }, trusted };
  }

  function locate(clinic: string, body: Record<string, unknown>) {
    const kind = choice(body.kind, ['email', 'phone'], 'sign-in method');
    const identity = kind === 'email' ? emailAddress(body.identity) : phoneNumber(body.identity);
    const account = (kind === 'email'
      ? db.prepare('SELECT * FROM user_account WHERE clinic=? AND email=?').get(clinic, identity)
      : db.prepare('SELECT * FROM user_account WHERE clinic=? AND phone=?').get(clinic, identity)) as Account | undefined;
    return { kind, identity, account };
  }

  async function access(operation: string, body: Record<string, unknown>, device: string, ip: string, localRequest: boolean): Promise<Envelope> {
    throttle('ip:' + ip, 90, 15 * 60_000);
    if (operation === 'verify-login') {
      const challenge = typeof body.challenge === 'string' && challenges.get(body.challenge);
      if (!challenge || challenge.until <= Date.now()) throw new RequestError(400, 'This sign-in has expired.');
      const account = byId(challenge.account);
      if (!account?.active) throw new RequestError(403, 'This account is awaiting hospital approval.');
      consume('login:' + account.id, body.code);
      challenges.delete(String(body.challenge));
      return sessionFor(account, body.trust === true, device);
    }
    const clinic = accountClinic(choice(body.clinic, clinicIds, 'hospital'));
    if (operation === 'operator') {
      throttle('operator:' + ip, 8, 15 * 60_000);
      const input = typeof body.key === 'string' && body.key.length <= 128 ? body.key.trim() : '';
      if (!timingSafeEqual(keyHash, Buffer.from(digest(input), 'hex'))) throw new RequestError(403, 'The operator key is invalid.');
      return { data: { token: hooks.openSession({ clinic, role: 'admin', authenticated: true }),
        account: { role: 'admin', name: 'Local operator' }, clinic: body.clinic } };
    }
    if (operation === 'send-registration' || operation === 'register') {
      const email = emailAddress(body.email);
      const scope = 'register:' + clinic + ':' + email;
      if (operation === 'send-registration') {
        const existing = db.prepare('SELECT id FROM user_account WHERE clinic=? AND email=?').get(clinic, email);
        const autofillCode = existing ? undefined : await issue(scope, 'email', email, localRequest);
        return { data: { ok: true, autofillCode } };
      }
      const name = registrationName(body);
      const role = choice(body.role, ['client', 'staff'], 'account type');
      const password = passwordText(body.password);
      consume(scope, body.code);
      const salt = randomBytes(16);
      const key = await stretch(password, salt, 64) as Buffer;
      hooks.transaction(() => {
        if (db.prepare('SELECT id FROM user_account WHERE clinic=? AND email=?').get(clinic, email)) {
          throw new RequestError(409, 'This email is already registered at this hospital.');
        }
        const patient = role === 'client' ? hooks.registerPatient(clinic, name) : null;
        db.prepare('INSERT INTO user_account(clinic,role,name,email,active,patient,salt,password) VALUES(?,?,?,?,?,?,?,?)')
          .run(clinic, role, name, email, Number(role === 'client'), patient, salt.toString('hex'), key.toString('hex'));
      });
      return { data: { ok: true, pending: role === 'staff' } };
    }
    if (operation === 'send-login-code' || operation === 'login-code') {
      const { kind, identity, account } = locate(clinic, body);
      const scope = 'passwordless:' + clinic + ':' + kind + ':' + identity + ':' + account?.id;
      if (operation === 'send-login-code') {
        if (localRequest && kind === 'email') {
          if (!account) {
            const registration = 'register:' + clinic + ':' + identity;
            const autofillCode = await issue(registration, 'email', identity, true);
            return { data: { ok: true, registrationRequired: true, autofillCode } };
          }
          if (!account.active) throw new RequestError(403, 'This account is awaiting hospital approval.');
        }
        throttle('code-login:' + clinic + ':' + kind + ':' + identity, 1, 45_000);
        const autofillCode = account?.active
          ? await issue(scope, kind === 'email' ? 'email' : 'sms', identity, localRequest) : undefined;
        return { data: { ok: true, autofillCode } };
      }
      consume(scope, body.code);
      if (!account?.active) throw new RequestError(400, 'Enter a valid, unexpired verification code.');
      return sessionFor(account, body.trust === true, device);
    }
    if (operation === 'login') {
      const { identity, account } = locate(clinic, body);
      const password = passwordText(body.password);
      throttle('password:' + clinic + ':' + identity, 10, 15 * 60_000);
      const salt = account ? Buffer.from(account.salt, 'hex') : dummySalt;
      const supplied = await stretch(password, salt, 64) as Buffer;
      const expected = account ? Buffer.from(account.password, 'hex') : dummyPassword;
      if (!timingSafeEqual(supplied, expected) || !account) throw new RequestError(401, 'The sign-in details are incorrect.');
      if (!account.active) throw new RequestError(403, 'This account is awaiting hospital approval.');
      limits.delete('password:' + clinic + ':' + identity);
      if (/^[A-Za-z0-9_-]{43}$/.test(device) &&
          db.prepare('SELECT 1 FROM trusted_browser WHERE account=? AND secret=? AND expires>?')
            .get(account.id, digest(device), Date.now())) return sessionFor(account, false, device);
      const autofillCode = await issue('login:' + account.id, 'email', account.email, localRequest);
      const challenge = token();
      challenges.set(challenge, { account: account.id, until: Date.now() + expiry });
      return { data: { challenge, autofillCode } };
    }
    throw new RequestError(404, 'Operation unavailable.');
  }

  async function profile(session: Session, operation: string, body: Record<string, unknown>, device: string) {
    if (!session.authenticated) throw new RequestError(403, 'This action requires an account.');
    if (session.role === 'admin') {
      if (operation === 'staff') {
        return db.prepare("SELECT id,name,email,active FROM user_account WHERE clinic=? AND role='staff' ORDER BY active,name")
          .all(session.clinic);
      }
      if (operation === 'approve') {
        const result = db.prepare("UPDATE user_account SET active=1 WHERE id=? AND clinic=? AND role='staff' AND active=0")
          .run(positiveId(body.id), session.clinic);
        if (!result.changes) throw new RequestError(404, 'Record unavailable.');
        return { ok: true };
      }
      throw new RequestError(404, 'Operation unavailable.');
    }
    const account = session.accountId === undefined ? undefined : byId(session.accountId);
    if (!account?.active || account.clinic !== session.clinic) throw new RequestError(401, 'Sign in to continue.');
    if (operation === 'profile') return publicAccount(account);
    if (operation === 'forget-device') {
      db.prepare('DELETE FROM trusted_browser WHERE account=? AND secret=?').run(account.id, digest(device));
      return { ok: true };
    }
    if (operation === 'send-phone' || operation === 'bind-phone') {
      const phone = phoneNumber(body.phone);
      const scope = 'phone:' + account.id + ':' + phone;
      if (operation === 'send-phone') {
        throttle('bind:' + account.id, 5, 15 * 60_000);
        await issue(scope, 'sms', phone);
        return { ok: true };
      }
      consume(scope, body.code);
      return hooks.transaction(() => {
        if (db.prepare('SELECT id FROM user_account WHERE clinic=? AND phone=? AND id<>?').get(account.clinic, phone, account.id)) {
          throw new RequestError(409, 'This phone is already linked at this hospital.');
        }
        db.prepare('UPDATE user_account SET phone=? WHERE id=?').run(phone, account.id);
        return { ok: true };
      });
    }
    if (operation === 'unlink-phone') {
      db.prepare('UPDATE user_account SET phone=NULL WHERE id=?').run(account.id);
      return { ok: true };
    }
    throw new RequestError(404, 'Operation unavailable.');
  }

  return { access, profile, expire };
}
