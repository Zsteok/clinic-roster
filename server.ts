import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes, randomUUID } from 'node:crypto';
import { hospitalOperations, positiveId, RequestError } from './operations.ts';
import type { Session } from './operations.ts';
import { careServices } from './care-services.ts';
import { patientPortal } from './patient-portal.ts';
import { hospitalContacts } from './hospital-contacts.ts';
import { accountClinic, accounts, trustLifetime } from './accounts.ts';
import { accountDelivery } from './account-delivery.ts';
import type { Delivery } from './account-delivery.ts';

const directory = dirname(fileURLToPath(import.meta.url));
const roles = ['admin', 'staff', 'client'] as const;


type Appointment = { id: number; starts: string; ends: string; staff: string; client: string; status: string; payment: string; patient_id: number | null };

const demoClinics: Record<string, { name: string; staff: string[] }> = {
  'north-bay': { name: 'North Bay General Hospital', staff: ['Avery Morgan', 'Jordan Park', 'Cameron Lewis', 'Devon Mills', 'Blair Rivera', 'Morgan Bell'] },
  'harbour': { name: 'Harbour Teaching Hospital', staff: ['Sam Wilson', 'Taylor Singh', 'Erin Cook', 'Reese Foster', 'Charlie Young', 'Ellis Gray'] },
};

const assets = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
  ['/account-ui.js', ['account-ui.js', 'text/javascript; charset=utf-8']],
  ['/portal-ui.js', ['portal-ui.js', 'text/javascript; charset=utf-8']],
  ['/contact-ui.js', ['contact-ui.js', 'text/javascript; charset=utf-8']],
  ['/i18n.js', ['i18n.js', 'text/javascript; charset=utf-8']],
  ['/style.css', ['style.css', 'text/css; charset=utf-8']],
]);


export function bookingWindow(starts: unknown, minutes: unknown) {
  if (typeof starts !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d{3})?)?Z$/.test(starts) ||
      Number.isNaN(Date.parse(starts)) || new Date(starts).toISOString().slice(0, 16) !== starts.slice(0, 16) ||
      typeof minutes !== 'number' || ![15, 30, 45, 60].includes(minutes)) {
    throw new RequestError(400, 'Choose a valid start time and duration.');
  }
  const time = Date.parse(starts);
  if (time <= Date.now()) throw new RequestError(400, 'Choose a future start time.');
  return [new Date(time).toISOString(), new Date(time + minutes * 60_000).toISOString()];
}

async function readBody(request: IncomingMessage) {
  if (!request.headers['content-type']?.startsWith('application/json')) {
    throw new RequestError(415, 'Send an application/json body.');
  }
  let raw = '';
  for await (const chunk of request) {
    raw += chunk;
    if (raw.length > 8192) throw new RequestError(413, 'Request is too large.');
  }
  try {
    const value = JSON.parse(raw);
    if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  } catch {}
  throw new RequestError(400, 'Send a valid JSON object.');
}

function isLocalRequest(request: IncomingMessage) {
  const address = request.socket.remoteAddress ?? '';
  const authority = request.headers.host ?? '';
  return ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(address) &&
    /^(localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i.test(authority) &&
    !request.headers.forwarded && !request.headers['x-forwarded-for'];
}

function json(response: ServerResponse, status: number, value: unknown) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(value));
}

type AccountSettings = { operatorKey?: string; deliver?: Delivery };

function localOperatorKey(dataDir: string) {
  const path = resolve(dataDir, 'local-operator-key.txt');
  try {
    writeFileSync(path, randomBytes(24).toString('base64url') + '\n', { encoding: 'utf8', flag: 'wx', mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  return readFileSync(path, 'utf8').trim();
}

export function createClinicServer(databasePath = resolve(directory, 'data', 'clinic.sqlite'), settings: AccountSettings = {}) {
  const memory = databasePath === ':memory:';
  const dataDir = dirname(databasePath);
  if (!memory) mkdirSync(dataDir, { recursive: true });
  const db = new DatabaseSync(databasePath);
  db.exec(`
    PRAGMA foreign_keys = ON;
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 3000;
    CREATE TABLE IF NOT EXISTS appointment (
      id INTEGER PRIMARY KEY, clinic TEXT NOT NULL, staff TEXT NOT NULL,
      client TEXT NOT NULL, starts TEXT NOT NULL, ends TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'booked' CHECK(status IN ('booked','cancelled')),
      payment TEXT NOT NULL DEFAULT 'unpaid' CHECK(payment IN ('unpaid','paid','refunded'))
    );
    CREATE INDEX IF NOT EXISTS appointment_schedule ON appointment (clinic, staff, status, starts);
    CREATE TABLE IF NOT EXISTS reminder (
      appointment INTEGER PRIMARY KEY REFERENCES appointment(id), due TEXT NOT NULL,
      state TEXT NOT NULL DEFAULT 'queued' CHECK(state IN ('queued','sent','cancelled'))
    );
    CREATE TABLE IF NOT EXISTS demo_setup (id INTEGER PRIMARY KEY CHECK(id = 1));
  `);
  if (!db.prepare('PRAGMA table_info(appointment)').all().some((column) => column.name === 'patient_id')) {
    db.exec('ALTER TABLE appointment ADD COLUMN patient_id INTEGER');
  }
  db.exec('CREATE INDEX IF NOT EXISTS appointment_patient ON appointment(clinic,patient_id,starts)');
  const insert = db.prepare('INSERT INTO appointment (clinic,staff,client,starts,ends,patient_id) VALUES (?,?,?,?,?,?)');
  const clinicIds = Object.keys(demoClinics);
  const clinics = { ...demoClinics };
  for (const slug of clinicIds) {
    const id = accountClinic(slug);
    clinics[id] = {
      name: demoClinics[slug].name,
      get staff() {
        return db.prepare("SELECT id,name FROM user_account WHERE clinic=? AND role='staff' AND active=1 ORDER BY name,id")
          .all(id).map((row) => String(row.name) + ' · ' + String(row.id).padStart(4, '0'));
      },
    };
  }
  const enqueue = db.prepare('INSERT INTO reminder (appointment,due) VALUES (?,?)');
  function transaction<T>(operation: () => T): T {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = operation();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }
  transaction(() => {
    if (!db.prepare('INSERT OR IGNORE INTO demo_setup VALUES (1)').run().changes) return;
    for (const [clinic, details] of Object.entries(demoClinics)) {
      for (const [index, client] of ['Demo Client', 'Riley Chen', 'Casey Reed'].entries()) {
        const start = new Date(Date.now() + (index + 1) * 86_400_000);
        start.setMinutes(0, 0, 0);
        const end = new Date(start.getTime() + 1_800_000);
        const { lastInsertRowid } = insert.run(clinic, details.staff[index % 2], client, start.toISOString(), end.toISOString(), null);
        enqueue.run(lastInsertRowid, new Date(start.getTime() - 86_400_000).toISOString());
        if (index === 1) db.prepare("UPDATE appointment SET payment='paid' WHERE id=?").run(lastInsertRowid);
        if (index === 2) {
          db.prepare("UPDATE appointment SET status='cancelled', payment='refunded' WHERE id=?").run(lastInsertRowid);
          db.prepare("UPDATE reminder SET state='cancelled' WHERE appointment=?").run(lastInsertRowid);
        }
      }
    }
  });

  const operations = hospitalOperations(db, clinics, transaction, clinicIds);
  const care = careServices(db, clinics, transaction, operations.log, clinicIds);

  function ensureAvailable(clinic: string, staff: string, client: string, start: string, end: string, id: number | null = null,
                           patient: number | null = null) {
    const overlap = db.prepare(`SELECT id FROM appointment WHERE clinic=? AND status='booked'
      AND id IS NOT ? AND (staff=? OR (? IS NULL AND client=?) OR patient_id=?) AND starts<? AND ends>?`)
      .get(clinic, id, staff, patient, client, patient, end, start);
    if (overlap) throw new RequestError(409, 'This time overlaps an existing appointment for the staff member or client.');
  }

  function moveBooking(session: Session, id: number, start: string, end: string) {
    const appointment = db.prepare('SELECT staff,client,patient_id FROM appointment WHERE clinic=? AND id=?')
      .get(session.clinic, id) as Pick<Appointment, 'staff' | 'client' | 'patient_id'> | undefined;
    if (!appointment) throw new RequestError(404, 'Appointment unavailable.');
    ensureAvailable(session.clinic, appointment.staff, appointment.client, start, end, id, appointment.patient_id);
    db.prepare('UPDATE appointment SET starts=?,ends=? WHERE clinic=? AND id=?').run(start, end, session.clinic, id);
    db.prepare(`INSERT INTO reminder(appointment,due) VALUES(?,?)
      ON CONFLICT(appointment) DO UPDATE SET due=excluded.due,state='queued'`)
      .run(id, new Date(Date.parse(start) - 86_400_000).toISOString());
  }

  const portal = patientPortal(db, clinicIds, transaction, operations.log, moveBooking, ensureAvailable);
  const contacts = hospitalContacts(db, transaction, operations.log);
  const sessions = new Map<string, Session>();
  function openSession(session: Omit<Session, 'expires'>) {
    const token = randomUUID();
    sessions.set(token, { ...session, expires: Date.now() + 8 * 3_600_000 });
    return token;
  }
  const { deliver: deliverCode, deliveryModes } = accountDelivery(dataDir);
  const operatorKey = settings.operatorKey ?? process.env.AUTH_OPERATOR_KEY ??
    (memory ? randomBytes(24).toString('base64url') : localOperatorKey(dataDir));
  if (operatorKey.trim().length < 24) throw new Error('The local operator key must contain at least 24 characters.');
  const users = accounts(db, clinicIds, operatorKey.trim(), settings.deliver ?? (memory ? async () => {
    throw new RequestError(503, 'Verification delivery is unavailable.');
  } : deliverCode), { transaction, registerPatient: operations.register, openSession });
  const deliver = db.prepare("UPDATE reminder SET state='sent' WHERE state='queued' AND due<=?");
  const worker = setInterval(() => {
    try {
      deliver.run(new Date().toISOString());
      for (const [token, session] of sessions) if (session.expires <= Date.now()) sessions.delete(token);
      users.expire();
    } catch (error) {
      console.error('Reminder worker:', error);
    }
  }, 5000);
  worker.unref();

  const server = createServer(async (request, response) => {
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Content-Security-Policy', "default-src 'self'; frame-ancestors 'none'; base-uri 'none'");
    try {
      const path = new URL(request.url ?? '/', 'http://localhost').pathname;
      const asset = path === '/operator' && isLocalRequest(request) ? assets.get('/') : assets.get(path);
      if (request.method === 'GET' && asset) {
        response.setHeader('Content-Type', asset[1]);
        response.end(readFileSync(resolve(directory, 'public', asset[0])));
        return;
      }
      if (request.method === 'GET' && path === '/api/clinics') {
        json(response, 200, Object.entries(demoClinics).map(([id, { name }]) => ({ id, name })));
        return;
      }
      if (request.method === 'POST' && path === '/api/session') {
        const { clinic, role } = await readBody(request);
        if (typeof clinic !== 'string' || !Object.hasOwn(demoClinics, clinic) || !roles.includes(role)) {
          throw new RequestError(400, 'Choose a clinic and demo role.');
        }
        const token = openSession({ clinic, role });
        json(response, 200, { token });
        return;
      }
      if (path === '/api/portal-share' && request.method === 'POST') {
        const { token } = await readBody(request);
        json(response, 200, portal.sharedDocument(token));
        return;
      }
      if (path === '/api/auth/modes' && request.method === 'GET') {
        const email = deliveryModes.email === 'autofill' && !isLocalRequest(request) ? 'unavailable' : deliveryModes.email;
        json(response, 200, { ...deliveryModes, email });
        return;
      }
      const device = request.headers.cookie?.split(';').map((value) => value.trim())
        .find((value) => value.startsWith('clinic_device='))?.slice('clinic_device='.length) ?? '';
      const entry = /^\/api\/auth\/(send-registration|register|send-login-code|login-code|login|verify-login|operator)$/.exec(path);
      if (entry && request.method === 'POST') {
        if (entry[1] === 'operator' && !isLocalRequest(request)) throw new RequestError(404, 'Page unavailable.');
        const result = await users.access(entry[1], await readBody(request), device,
          request.socket.remoteAddress ?? 'unknown', deliveryModes.email === 'autofill' && isLocalRequest(request));
        if (result.trusted) {
          const secure = process.env.AUTH_SECURE_COOKIES === '1' ? '; Secure' : '';
          response.setHeader('Set-Cookie', 'clinic_device=' + result.trusted +
            '; Path=/api/auth; HttpOnly; SameSite=Strict; Max-Age=' + trustLifetime + secure);
        }
        json(response, 200, result.data);
        return;
      }
      if (!path.startsWith('/api/')) throw new RequestError(404, 'Page unavailable.');
      const bearer = request.headers.authorization?.replace(/^Bearer /, '') ?? '';
      const session = sessions.get(bearer);
      if (!session || session.expires <= Date.now()) throw new RequestError(401, 'Select a demo role to continue.');
      if (session.authenticated && session.role === 'admin' && !isLocalRequest(request)) {
        throw new RequestError(404, 'Page unavailable.');
      }
      const { clinic, role } = session;
      const accountAction = /^\/api\/auth\/(profile|staff|approve|send-phone|bind-phone|unlink-phone|forget-device|logout)$/.exec(path);
      if (accountAction) {
        const operation = accountAction[1];
        const readOnly = operation === 'profile' || operation === 'staff';
        if (request.method === (readOnly ? 'GET' : 'POST')) {
          if (operation === 'logout') {
            sessions.delete(bearer);
            json(response, 200, { ok: true });
            return;
          }
          json(response, 200, await users.profile(session, operation, readOnly ? {} : await readBody(request), device));
          return;
        }
      }
      if (path === '/api/contacts' && request.method === 'GET') {
        json(response, 200, contacts.snapshot(session));
        return;
      }
      if (path === '/api/contacts' && request.method === 'POST') {
        json(response, 200, contacts.update(session, await readBody(request)));
        return;
      }
      if (path === '/api/portal' && request.method === 'GET') {
        json(response, 200, portal.snapshot(session));
        return;
      }
      const portalDetail = /^\/api\/portal\/(case|document)\/(\d+)$/.exec(path);
      if (portalDetail && request.method === 'GET') {
        json(response, 200, portal.detail(session, portalDetail[1], Number(portalDetail[2])));
        return;
      }
      const portalAction = /^\/api\/portal\/([a-z-]+)$/.exec(path);
      if (portalAction && request.method === 'POST') {
        json(response, 200, portal.command(session, portalAction[1], await readBody(request)));
        return;
      }
      if (path === '/api/care' && request.method === 'GET') {
        json(response, 200, care.snapshot(session));
        return;
      }
      const chart = /^\/api\/care\/chart\/(\d+)$/.exec(path);
      if (chart && request.method === 'GET') {
        json(response, 200, care.chart(session, Number(chart[1])));
        return;
      }
      const careAction = /^\/api\/care\/([a-z-]+)$/.exec(path);
      if (careAction && request.method === 'POST') {
        json(response, 200, care.command(session, careAction[1], await readBody(request)));
        return;
      }
      if (path === '/api/operations' && request.method === 'GET') {
        json(response, 200, operations.snapshot(session));
        return;
      }
      const command = /^\/api\/operations\/([a-z-]+)$/.exec(path);
      if (command && request.method === 'POST') {
        json(response, 200, operations.command(session, command[1], await readBody(request)));
        return;
      }
      if (path === '/api/dashboard' && request.method === 'GET') {
        const appointments = role === 'client'
          ? (session.authenticated
            ? db.prepare('SELECT * FROM appointment WHERE clinic=? AND patient_id=? ORDER BY starts').all(clinic, session.patientId ?? null)
            : db.prepare('SELECT * FROM appointment WHERE clinic=? AND client=? ORDER BY starts').all(clinic, 'Demo Client'))
          : db.prepare('SELECT * FROM appointment WHERE clinic=? ORDER BY starts').all(clinic);
        const reminders = role === 'admin'
          ? db.prepare('SELECT r.*, a.client FROM reminder r JOIN appointment a ON a.id=r.appointment WHERE a.clinic=? ORDER BY r.due').all(clinic)
          : [];
        const bookingRows = appointments.map((appointment) => ({
          ...appointment, checked_in: operations.appointmentCheckedIn(clinic, String(appointment.id)),
        }));
        json(response, 200, { ...clinics[clinic], role, authenticated: Boolean(session.authenticated), appointments: bookingRows, reminders });
        return;
      }
      if (path === '/api/appointments' && request.method === 'POST') {
        const { starts, minutes, staff, client, patient } = await readBody(request);
        if (!clinics[clinic].staff.includes(staff)) throw new RequestError(400, 'Choose a staff member from this clinic.');
        const patientId = session.authenticated ? (role === 'client' ? session.patientId ?? null : positiveId(patient)) : null;
        const person = patientId === null ? null : db.prepare('SELECT name FROM patient WHERE clinic=? AND id=?').get(clinic, patientId);
        if (session.authenticated && !person) throw new RequestError(404, 'Record unavailable.');
        const name = person ? String(person.name) : role === 'client' ? 'Demo Client' : typeof client === 'string' ? client.trim() : '';
        if (!name || name.length > 80) throw new RequestError(400, 'Enter a client name up to 80 characters.');
        const [start, end] = bookingWindow(starts, minutes);
        const id = transaction(() => {
          ensureAvailable(clinic, staff, name, start, end, null, patientId);
          const result = insert.run(clinic, staff, name, start, end, patientId);
          enqueue.run(result.lastInsertRowid, new Date(Date.parse(start) - 86_400_000).toISOString());
          operations.log(session, 'Booked appointment', 'Appointment #' + result.lastInsertRowid);
          return Number(result.lastInsertRowid);
        });
        json(response, 201, { id });
        return;
      }
      const action = /^\/api\/appointments\/(\d+)\/(pay|refund|cancel)$/.exec(path);
      if (action && request.method === 'POST') {
        await readBody(request);
        const [, id, operation] = action;
        transaction(() => {
          const appointment = db.prepare('SELECT * FROM appointment WHERE id=? AND clinic=?').get(id, clinic) as Appointment | undefined;
          if (!appointment || (role === 'client' && (session.authenticated ? appointment.patient_id !== session.patientId : appointment.client !== 'Demo Client'))) {
            throw new RequestError(404, 'Appointment unavailable.');
          }
          if (operation === 'cancel' && operations.appointmentCheckedIn(clinic, id)) {
            throw new RequestError(409, 'This booking already has a hospital encounter.');
          }
          if (operation === 'refund' && role !== 'admin') throw new RequestError(403, 'Only clinic administrators can issue refunds.');
          if (operation === 'pay' && appointment.status === 'booked' && appointment.payment === 'unpaid') {
            db.prepare("UPDATE appointment SET payment='paid' WHERE id=?").run(id);
          } else if (operation === 'refund' && appointment.payment === 'paid') {
            db.prepare("UPDATE appointment SET payment='refunded' WHERE id=?").run(id);
          } else if (operation === 'cancel' && appointment.status === 'booked' && appointment.payment !== 'paid') {
            db.prepare("UPDATE appointment SET status='cancelled' WHERE id=?").run(id);
            db.prepare("UPDATE reminder SET state='cancelled' WHERE appointment=? AND state='queued'").run(id);
          } else {
            throw new RequestError(409, 'This action is unavailable for the appointment. Refund paid bookings before cancelling.');
          }
          const audit = { pay: 'Recorded demo payment', refund: 'Recorded demo refund', cancel: 'Cancelled appointment' };
          operations.log(session, audit[operation], 'Appointment #' + id);
        });
        json(response, 200, { ok: true });
        return;
      }
      throw new RequestError(404, 'Page unavailable.');
    } catch (error) {
      if (!(error instanceof RequestError)) console.error(error);
      json(response, error instanceof RequestError ? error.status : 500,
        { error: error instanceof RequestError ? error.message : 'The request could not be completed.' });
    }
  });
  server.on('close', () => { clearInterval(worker); db.close(); });
  return server;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT || 4173);
  createClinicServer().listen(port, process.env.BIND_HOST || '127.0.0.1', () => {
    console.log(`Clinic Roster: http://localhost:${port}`);
  });
}
