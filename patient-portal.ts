import { createHash, randomBytes } from 'node:crypto';
import type { DatabaseSync, SQLInputValue, SQLOutputValue } from 'node:sqlite';
import { choice, departments, positiveId, RequestError, required } from './operations.ts';
import type { Session } from './operations.ts';

const requestTypes = ['General question', 'Online support', 'Repeat prescription request', 'Referral enquiry', 'Appointment change', 'Earlier appointment'] as const;
const documentTypes = ['Visit summary', 'Test report', 'Referral letter'] as const;
const arrivalOptions = ['No assistance requested', 'Interpreter', 'Mobility assistance', 'Other assistance'] as const;

type Transaction = <T>(operation: () => T) => T;
type Audit = (session: Session, action: string, subject: string) => unknown;
type MoveBooking = (session: Session, id: number, start: string, end: string) => void;
type CheckAvailability = (clinic: string, staff: string, client: string, start: string, end: string, id: number, patient?: number | null) => void;
type Row = Record<string, SQLOutputValue>;

export function patientPortal(db: DatabaseSync, clinics: string[], transaction: Transaction, audit: Audit,
                              moveBooking: MoveBooking, ensureAvailable: CheckAvailability) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS portal_setup (clinic TEXT PRIMARY KEY);
    CREATE TABLE IF NOT EXISTS portal_case (
      id INTEGER PRIMARY KEY,clinic TEXT NOT NULL,patient INTEGER NOT NULL,
      kind TEXT NOT NULL,department TEXT NOT NULL,subject TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'submitted' CHECK(status IN ('submitted','in_review','resolved','withdrawn')),
      appointment INTEGER, offer_start TEXT, offer_end TEXT, offer_until TEXT, demo INTEGER NOT NULL DEFAULT 0,
      created TEXT NOT NULL, updated TEXT NOT NULL,
      UNIQUE(clinic,id),
      FOREIGN KEY(clinic,patient) REFERENCES patient(clinic,id),
      FOREIGN KEY(appointment) REFERENCES appointment(id)
    );
    CREATE UNIQUE INDEX IF NOT EXISTS portal_active_earlier_offer ON portal_case(clinic,appointment)
      WHERE kind='Earlier appointment' AND status IN ('submitted','in_review');
    CREATE INDEX IF NOT EXISTS portal_patient_case ON portal_case(clinic,patient,updated DESC);
    CREATE TABLE IF NOT EXISTS portal_message (
      id INTEGER PRIMARY KEY,clinic TEXT NOT NULL,case_id INTEGER NOT NULL,author TEXT NOT NULL,
      body TEXT NOT NULL,demo INTEGER NOT NULL DEFAULT 0,created TEXT NOT NULL,
      FOREIGN KEY(clinic,case_id) REFERENCES portal_case(clinic,id)
    );
    CREATE INDEX IF NOT EXISTS portal_case_messages ON portal_message(clinic,case_id,id);
    CREATE TABLE IF NOT EXISTS portal_document (
      id INTEGER PRIMARY KEY,clinic TEXT NOT NULL,patient INTEGER NOT NULL,kind TEXT NOT NULL,title TEXT NOT NULL,
      body TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'draft' CHECK(status IN ('draft','shared','revoked')),
      demo INTEGER NOT NULL DEFAULT 0,created TEXT NOT NULL,updated TEXT NOT NULL,
      FOREIGN KEY(clinic,patient) REFERENCES patient(clinic,id)
    );
    CREATE INDEX IF NOT EXISTS portal_patient_documents ON portal_document(clinic,patient,updated DESC);
    CREATE TABLE IF NOT EXISTS portal_share (
      id INTEGER PRIMARY KEY,clinic TEXT NOT NULL,document INTEGER NOT NULL,
      digest TEXT NOT NULL UNIQUE,expires TEXT NOT NULL,revoked TEXT,
      FOREIGN KEY(document) REFERENCES portal_document(id)
    );
    CREATE INDEX IF NOT EXISTS portal_share_document ON portal_share(clinic,document,id);
    CREATE TABLE IF NOT EXISTS portal_intake (
      clinic TEXT NOT NULL,appointment INTEGER NOT NULL,patient INTEGER NOT NULL,
      assistance TEXT NOT NULL,details TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'submitted' CHECK(status IN ('submitted','reviewed')),
      updated TEXT NOT NULL,
      PRIMARY KEY(clinic,appointment),
      FOREIGN KEY(clinic,patient) REFERENCES patient(clinic,id),
      FOREIGN KEY(appointment) REFERENCES appointment(id)
    );
    CREATE TABLE IF NOT EXISTS portal_event (
      id INTEGER PRIMARY KEY,clinic TEXT NOT NULL,patient INTEGER NOT NULL,action TEXT NOT NULL,
      actor TEXT NOT NULL,subject TEXT NOT NULL, notification INTEGER NOT NULL, read_at TEXT, created TEXT NOT NULL,
      FOREIGN KEY(clinic,patient) REFERENCES patient(clinic,id)
    );
    CREATE INDEX IF NOT EXISTS portal_patient_events ON portal_event(clinic,patient,id DESC);
  `);

  const run = (sql: string, ...params: SQLInputValue[]) => db.prepare(sql).run(...params);
  const get = (sql: string, ...params: SQLInputValue[]) => db.prepare(sql).get(...params);
  const all = (sql: string, ...params: SQLInputValue[]) => db.prepare(sql).all(...params);
  const now = () => new Date().toISOString();

  const digestToken = (token: string) => createHash('sha256').update(token).digest('hex');

  function find(row: Row | undefined) {
    if (!row) throw new RequestError(404, 'Record unavailable.');
    return row;
  }

  function demoPatient(clinic: string) {
    return find(get("SELECT id,name FROM patient WHERE clinic=? AND reference='MRN-00001'", clinic));
  }

  function recordEvent(session: Session, patient: Row['patient'], action: string, subject: string, notification: boolean) {
    run('INSERT INTO portal_event(clinic,patient,action,actor,subject,notification,created) VALUES(?,?,?,?,?,?,?)',
      session.clinic, patient, action, session.role, subject, Number(notification), now());
  }

  function event(session: Session, patient: Row['patient'], action: string, subject: string, notification = false) {
    recordEvent(session, patient, action, subject, notification);
    audit(session, action, subject);
  }

  function patientFor(session: Session) {
    if (!session.authenticated) return demoPatient(session.clinic);
    return find(get('SELECT id,name FROM patient WHERE clinic=? AND id=?', session.clinic, session.patientId ?? null));
  }

  function permitted(session: Session, row: Row) {
    if (session.role === 'client' && row.patient !== patientFor(session).id) {
      throw new RequestError(404, 'Record unavailable.');
    }
    return row;
  }

  function roleIs(session: Session, allowed: 'client' | 'team') {
    if ((session.role === 'client') !== (allowed === 'client')) {
      throw new RequestError(403, 'This portal action is unavailable for your role.');
    }
  }

  function booking(session: Session, id: number, patient: SQLOutputValue, name: SQLOutputValue) {
    const { clinic } = session;
    const row = find(session.authenticated
      ? get('SELECT * FROM appointment WHERE clinic=? AND id=? AND patient_id=?', clinic, id, patient)
      : get('SELECT * FROM appointment WHERE clinic=? AND id=? AND client=?', clinic, id, name));
    if (row.status !== 'booked' || Date.parse(String(row.starts)) <= Date.now() ||
        get('SELECT id FROM encounter WHERE clinic=? AND appointment=?', clinic, id)) {
      throw new RequestError(409, 'Choose a future appointment that has not been checked in.');
    }
    return row;
  }

  transaction(() => {
    for (const clinic of clinics) {
      if (!run('INSERT OR IGNORE INTO portal_setup VALUES(?)', clinic).changes) continue;
      const patient = demoPatient(clinic);
      const session: Session = { clinic, role: 'staff', expires: 0 };
      const id = run(`INSERT INTO portal_case(clinic,patient,kind,department,subject,status,demo,created,updated)
        VALUES(?,?,?,?,?,'in_review',1,?,?)`, clinic, patient.id, 'Referral enquiry', 'Cardiology',
        'Specialist referral status', now(), now()).lastInsertRowid;
      run('INSERT INTO portal_message(clinic,case_id,author,body,demo,created) VALUES(?,?,?,?,1,?)',
        clinic, id, 'staff', 'The referral is on the scheduling team’s worklist.', now());
      recordEvent(session, patient.id, 'Sent portal message', 'Request #' + id, true);
      const document = run(`INSERT INTO portal_document(clinic,patient,kind,title,body,status,demo,created,updated)
        VALUES(?,?,?,?,?,'shared',1,?,?)`, clinic, patient.id, 'Visit summary', 'Welcome to your care portal',
        'Review your appointments and send any accessibility requests before your visit.', now(), now()).lastInsertRowid;
      recordEvent(session, patient.id, 'Published portal document', 'Document #' + document, true);
    }
  });

  function snapshot(session: Session) {
    const { clinic, role } = session;
    const client = role === 'client';
    const patient = client ? patientFor(session).id : null;
    return {
      requestTypes, documentTypes, arrivalOptions, departments,
      unread: client ? get('SELECT COUNT(*) AS count FROM portal_event WHERE clinic=? AND patient=? AND notification=1 AND read_at IS NULL',
        clinic, patient)!.count : 0,
      cases: all(`SELECT c.*,p.name FROM portal_case c JOIN patient p ON p.clinic=c.clinic AND p.id=c.patient
        WHERE c.clinic=? AND (? IS NULL OR c.patient=?) ORDER BY c.updated DESC,c.id DESC`, clinic, patient, patient),
      documents: all(`SELECT d.id,d.patient,d.kind,d.title,d.status,d.demo,d.updated,p.name
        FROM portal_document d JOIN patient p ON p.clinic=d.clinic AND p.id=d.patient
        WHERE d.clinic=? AND (? IS NULL OR (d.patient=? AND d.status='shared')) ORDER BY d.updated DESC,d.id DESC`,
        clinic, patient, patient),
      intake: all(`SELECT i.*,a.starts,a.status AS appointment_status,p.name
        FROM portal_intake i JOIN appointment a ON a.clinic=i.clinic AND a.id=i.appointment
        JOIN patient p ON p.clinic=i.clinic AND p.id=i.patient
        WHERE i.clinic=? AND (? IS NULL OR i.patient=?) ORDER BY a.starts`, clinic, patient, patient),
      shares: client ? all(`SELECT s.id,s.document,s.expires,s.revoked,d.title,d.demo,d.status
        FROM portal_share s JOIN portal_document d ON d.clinic=s.clinic AND d.id=s.document
        WHERE s.clinic=? AND d.patient=? ORDER BY s.id DESC`, clinic, patient) : [],
      events: client ? all(`SELECT id,action,actor,subject,notification,read_at,created
        FROM portal_event WHERE clinic=? AND patient=? ORDER BY id DESC LIMIT 100`, clinic, patient) : [],
    };
  }

  function detail(session: Session, resource: string, id: number) {
    const { clinic, role } = session;
    if (resource === 'case') {
      const row = permitted(session, find(get('SELECT * FROM portal_case WHERE clinic=? AND id=?', clinic, id)));
      const messages = all('SELECT * FROM portal_message WHERE clinic=? AND case_id=? ORDER BY id', clinic, id);
      return { row, messages };
    }
    return transaction(() => {
      const row = permitted(session, find(get('SELECT * FROM portal_document WHERE clinic=? AND id=?', clinic, id)));
      if (role === 'client' && row.status !== 'shared') throw new RequestError(404, 'Record unavailable.');
      event(session, row.patient, 'Opened portal document', 'Document #' + id);
      return row;
    });
  }

  function command(session: Session, operation: string, body: Record<string, unknown>) {
    const { clinic, role } = session;
    return transaction(() => {
      if (operation === 'request') {
        roleIs(session, 'client');
        const patient = patientFor(session);
        const kind = choice(body.kind, requestTypes, 'request type');
        const department = choice(body.department, departments, 'department');
        const subject = required(body.subject, 'subject', 100);
        const text = required(body.text, 'message', 1500);
        const id = body.appointment == null ? null : positiveId(body.appointment);
        if ((kind === 'Earlier appointment' || kind === 'Appointment change') && id === null) {
          throw new RequestError(400, 'Select the appointment for this request.');
        }
        if (id !== null) booking(session, id, patient.id, patient.name);
        if (kind === 'Earlier appointment' && get(`SELECT id FROM portal_case
          WHERE clinic=? AND appointment=? AND kind='Earlier appointment' AND status IN ('submitted','in_review')`, clinic, id)) {
          throw new RequestError(409, 'An earlier appointment request is already open.');
        }
        const result = run(`INSERT INTO portal_case(clinic,patient,kind,department,subject,appointment,created,updated)
          VALUES(?,?,?,?,?,?,?,?)`, clinic, patient.id, kind, department, subject, id, now(), now());
        run('INSERT INTO portal_message(clinic,case_id,author,body,created) VALUES(?,?,?,?,?)',
          clinic, result.lastInsertRowid, role, text, now());
        event(session, patient.id, 'Submitted portal request', 'Request #' + result.lastInsertRowid);
        return { id: Number(result.lastInsertRowid) };
      }
      if (operation === 'intake') {
        roleIs(session, 'client');
        const patient = patientFor(session);
        const appointment = positiveId(body.appointment);
        booking(session, appointment, patient.id, patient.name);
        const assistance = choice(body.assistance, arrivalOptions, 'visit assistance option');
        const details = body.details === '' ? '' : required(body.details, 'visit preparation notes', 500);
        run(`INSERT INTO portal_intake(clinic,appointment,patient,assistance,details,updated) VALUES(?,?,?,?,?,?)
          ON CONFLICT(clinic,appointment) DO UPDATE SET assistance=excluded.assistance,details=excluded.details,
          status='submitted',updated=excluded.updated`, clinic, appointment, patient.id, assistance, details, now());
        event(session, patient.id, 'Submitted visit preparation', 'Appointment #' + appointment);
        return { id: appointment };
      }
      if (operation === 'read-notifications') {
        roleIs(session, 'client');
        run('UPDATE portal_event SET read_at=? WHERE clinic=? AND patient=? AND notification=1 AND read_at IS NULL',
          now(), clinic, patientFor(session).id);
        return { ok: true };
      }
      if (operation === 'document') {
        roleIs(session, 'team');
        const patient = positiveId(body.patient);
        find(get('SELECT id FROM patient WHERE clinic=? AND id=?', clinic, patient));
        const kind = choice(body.kind, documentTypes, 'document type');
        const title = required(body.title, 'document title', 100);
        const text = required(body.text, 'document text', 3000);
        const result = run(`INSERT INTO portal_document(clinic,patient,kind,title,body,created,updated)
          VALUES(?,?,?,?,?,?,?)`, clinic, patient, kind, title, text, now(), now());
        audit(session, 'Drafted portal document', 'Document #' + result.lastInsertRowid);
        return { id: Number(result.lastInsertRowid) };
      }
      const id = positiveId(body.id);
      if (operation === 'share-document') {
        roleIs(session, 'client');
        const document = permitted(session, find(get('SELECT patient,status FROM portal_document WHERE clinic=? AND id=?', clinic, id)));
        if (document.status !== 'shared') throw new RequestError(404, 'Record unavailable.');
        const token = randomBytes(24).toString('base64url');
        const expires = new Date(Date.now() + 24 * 3_600_000).toISOString();
        const result = run('INSERT INTO portal_share(clinic,document,digest,expires) VALUES(?,?,?,?)',
          clinic, id, digestToken(token), expires);
        event(session, document.patient, 'Created document share', 'Document #' + id);
        return { id: Number(result.lastInsertRowid), token, expires };
      }
      if (operation === 'revoke-share') {
        roleIs(session, 'client');
        const share = permitted(session, find(get(`SELECT s.document,s.revoked,d.patient FROM portal_share s
          JOIN portal_document d ON d.clinic=s.clinic AND d.id=s.document WHERE s.clinic=? AND s.id=?`, clinic, id)));
        if (!share.revoked) {
          run('UPDATE portal_share SET revoked=? WHERE clinic=? AND id=?', now(), clinic, id);
          event(session, share.patient, 'Revoked document share', 'Document #' + share.document);
        }
        return { id };
      }
      if (operation === 'document-status') {
        roleIs(session, 'team');
        const document = find(get('SELECT patient,status FROM portal_document WHERE clinic=? AND id=?', clinic, id));
        const status = choice(body.status, ['shared', 'revoked'], 'document status');
        if ((status === 'shared' && document.status !== 'draft') ||
            (status === 'revoked' && document.status !== 'shared')) {
          throw new RequestError(409, 'The document has already changed status.');
        }
        run('UPDATE portal_document SET status=?,updated=? WHERE clinic=? AND id=?', status, now(), clinic, id);
        event(session, document.patient, status === 'shared' ? 'Published portal document' : 'Revoked portal document',
          'Document #' + id, true);
        return { id };
      }
      if (operation === 'intake-review') {
        roleIs(session, 'team');
        const row = find(get('SELECT patient,status FROM portal_intake WHERE clinic=? AND appointment=?', clinic, id));
        if (row.status !== 'submitted') throw new RequestError(409, 'Visit preparation has already been reviewed.');
        run("UPDATE portal_intake SET status='reviewed',updated=? WHERE clinic=? AND appointment=?", now(), clinic, id);
        event(session, row.patient, 'Reviewed visit preparation', 'Appointment #' + id, true);
        return { id };
      }
      const row = permitted(session, find(get(`SELECT c.*,p.name FROM portal_case c
        JOIN patient p ON p.clinic=c.clinic AND p.id=c.patient WHERE c.clinic=? AND c.id=?`, clinic, id)));
      if (!['submitted', 'in_review'].includes(String(row.status))) {
        throw new RequestError(409, 'This request is already closed.');
      }
      const subject = 'Request #' + id;
      if (operation === 'reply') {
        const text = required(body.text, 'message', 1500);
        run('INSERT INTO portal_message(clinic,case_id,author,body,created) VALUES(?,?,?,?,?)', clinic, id, role, text, now());
        run('UPDATE portal_case SET updated=? WHERE clinic=? AND id=?', now(), clinic, id);
        event(session, row.patient, 'Sent portal message', subject, role !== 'client');
        return { id };
      }
      if (operation === 'case-status') {
        const next = choice(body.status, role === 'client' ? ['withdrawn'] : ['in_review', 'resolved'], 'request status');
        if (row.status === next) throw new RequestError(409, 'The request already has that status.');
        run('UPDATE portal_case SET status=?,offer_start=NULL,offer_end=NULL,offer_until=NULL,updated=? WHERE clinic=? AND id=?',
          next, now(), clinic, id);
        const action = { withdrawn: 'Withdrew portal request', in_review: 'Started portal review', resolved: 'Resolved portal request' };
        event(session, row.patient, action[next], subject, role !== 'client');
        return { id };
      }
      if (operation === 'offer') {
        roleIs(session, 'team');
        if (row.kind !== 'Earlier appointment' || row.appointment == null) {
          throw new RequestError(409, 'Only earlier appointment requests can receive an offer.');
        }
        const appointment = booking(session, Number(row.appointment), row.patient, row.name);
        const start = Date.parse(typeof body.start === 'string' ? body.start : '');
        if (!Number.isFinite(start) || start <= Date.now() || start >= Date.parse(String(appointment.starts))) {
          throw new RequestError(400, 'Choose a future time earlier than the existing appointment.');
        }
        const end = start + Date.parse(String(appointment.ends)) - Date.parse(String(appointment.starts));
        const expires = Math.min(start, Date.now() + 24 * 3_600_000);
        ensureAvailable(clinic, String(appointment.staff), String(appointment.client), new Date(start).toISOString(),
          new Date(end).toISOString(), Number(row.appointment), appointment.patient_id == null ? null : Number(row.patient));
        run(`UPDATE portal_case SET status='in_review',offer_start=?,offer_end=?,offer_until=?,updated=?
          WHERE clinic=? AND id=?`, new Date(start).toISOString(), new Date(end).toISOString(),
          new Date(expires).toISOString(), now(), clinic, id);
        event(session, row.patient, 'Offered earlier appointment', subject, true);
        return { id };
      }
      if (operation === 'offer-response') {
        roleIs(session, 'client');
        if (!row.offer_start || !row.offer_until || !row.offer_end || Date.parse(String(row.offer_until)) <= Date.now()) {
          throw new RequestError(409, 'This appointment offer is no longer active.');
        }
        const response = choice(body.response, ['accept', 'decline'], 'offer response');
        if (response === 'accept') {
          booking(session, Number(row.appointment), row.patient, row.name);
          moveBooking(session, Number(row.appointment), String(row.offer_start), String(row.offer_end));
        }
        const status = response === 'accept' ? 'resolved' : 'in_review';
        run('UPDATE portal_case SET status=?,offer_start=NULL,offer_end=NULL,offer_until=NULL,updated=? WHERE clinic=? AND id=?',
          status, now(), clinic, id);
        event(session, row.patient, response === 'accept' ? 'Accepted earlier appointment' : 'Declined earlier appointment', subject);
        return { id };
      }
      throw new RequestError(404, 'Operation unavailable.');
    });
  }

  function sharedDocument(token: unknown) {
    if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{32}$/.test(token)) throw new RequestError(404, 'Record unavailable.');
    return transaction(() => {
      const item = find(get(`SELECT d.* FROM portal_share s JOIN portal_document d ON d.clinic=s.clinic AND d.id=s.document
        WHERE s.digest=? AND s.revoked IS NULL AND s.expires>? AND d.status='shared'`, digestToken(token), now()));
      run('INSERT INTO portal_event(clinic,patient,action,actor,subject,notification,created) VALUES(?,?,?,?,?,0,?)',
        item.clinic, item.patient, 'Viewed shared document', 'guest', 'Document #' + item.id, now());
      return { title: item.title, kind: item.kind, body: item.body, demo: item.demo };
    });
  }

  return { snapshot, detail, command, sharedDocument };
}
