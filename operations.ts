import type { DatabaseSync, SQLInputValue } from 'node:sqlite';

export class RequestError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export type Session = {
  clinic: string;
  role: 'admin' | 'staff' | 'client';
  expires: number;
  authenticated?: boolean;
  accountId?: number;
  patientId?: number;
};

export const departments = ['Emergency', 'General Medicine', 'Cardiology', 'Surgery', 'Outpatients'] as const;
const patientNames = ['Demo Client', 'Riley Chen', 'Casey Reed', 'Alex Brooks', 'Robin Shaw', 'Drew Patel'];
const wards = ['Acute medicine', 'Cardiology', 'Surgical recovery'];
const priorities = ['Routine', 'Urgent', 'Priority'] as const;
const orderTypes = ['Laboratory', 'Imaging', 'Internal referral'] as const;

export function required(value: unknown, field: string, max = 80) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > max) {
    throw new RequestError(400, `Enter a valid ${field} (up to ${max} characters).`);
  }
  return value.trim();
}

export function choice<T extends string>(value: unknown, options: readonly T[], field: string): T {
  if (typeof value !== 'string' || !options.some((option) => option === value)) {
    throw new RequestError(400, `Choose a valid ${field}.`);
  }
  return value as T;
}

export function positiveId(value: unknown) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw new RequestError(400, 'Choose a valid record.');
  }
  return value;
}

type Row = Record<string, string | number | null>;
type Transaction = <T>(operation: () => T) => T;

export function hospitalOperations(db: DatabaseSync, clinics: Record<string, { staff: string[] }>, transaction: Transaction, demoIds = Object.keys(clinics)) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS hospital_setup (clinic TEXT PRIMARY KEY);
    CREATE TABLE IF NOT EXISTS patient (
      id INTEGER PRIMARY KEY, clinic TEXT NOT NULL, name TEXT NOT NULL,
      reference TEXT NOT NULL, UNIQUE(clinic, reference), UNIQUE(clinic, id)
    );
    CREATE TABLE IF NOT EXISTS bed (
      id INTEGER PRIMARY KEY, clinic TEXT NOT NULL, ward TEXT NOT NULL, label TEXT NOT NULL,
      state TEXT NOT NULL DEFAULT 'ready' CHECK(state IN ('ready','cleaning','blocked')),
      UNIQUE(clinic, label), UNIQUE(clinic, id)
    );
    CREATE TABLE IF NOT EXISTS encounter (
      id INTEGER PRIMARY KEY, clinic TEXT NOT NULL, patient INTEGER NOT NULL, department TEXT NOT NULL,
      priority TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'waiting'
        CHECK(state IN ('waiting','in_care','admitted','complete','left')),
      arrived TEXT NOT NULL, updated TEXT NOT NULL, appointment INTEGER UNIQUE, bed INTEGER,
      FOREIGN KEY(clinic, patient) REFERENCES patient(clinic, id),
      FOREIGN KEY(clinic, bed) REFERENCES bed(clinic, id),
      FOREIGN KEY(appointment) REFERENCES appointment(id)
    );
    CREATE UNIQUE INDEX IF NOT EXISTS encounter_bed ON encounter(clinic, bed) WHERE bed IS NOT NULL;
    CREATE UNIQUE INDEX IF NOT EXISTS encounter_active_patient ON encounter(clinic, patient)
      WHERE state IN ('waiting','in_care','admitted');
    CREATE INDEX IF NOT EXISTS encounter_tenant ON encounter(clinic, state, arrived);
    CREATE TABLE IF NOT EXISTS diagnostic_order (
      id INTEGER PRIMARY KEY, clinic TEXT NOT NULL, encounter INTEGER NOT NULL,
      kind TEXT NOT NULL, description TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'requested'
        CHECK(state IN ('requested','in_progress','complete','cancelled')),
      updated TEXT NOT NULL, FOREIGN KEY(encounter) REFERENCES encounter(id)
    );
    CREATE TABLE IF NOT EXISTS shift (
      id INTEGER PRIMARY KEY, clinic TEXT NOT NULL, staff TEXT NOT NULL,
      department TEXT NOT NULL, starts TEXT NOT NULL, ends TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS shift_schedule ON shift(clinic, staff, starts);
    CREATE TABLE IF NOT EXISTS operations_audit (
      id INTEGER PRIMARY KEY, clinic TEXT NOT NULL, actor TEXT NOT NULL,
      action TEXT NOT NULL, subject TEXT NOT NULL, created TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS audit_recent ON operations_audit(clinic,id DESC);
  `);
  const run = (sql: string, ...values: SQLInputValue[]) => db.prepare(sql).run(...values);
  const get = (sql: string, ...values: SQLInputValue[]) => db.prepare(sql).get(...values) as Row | undefined;
  const all = (sql: string, ...values: SQLInputValue[]) => db.prepare(sql).all(...values);
  const now = () => new Date().toISOString();
  const register = (clinic: string, name: string) => {
    const next = get('SELECT COUNT(*) + 1 AS sequence FROM patient WHERE clinic=?', clinic)!.sequence;
    const reference = 'MRN-' + String(next).padStart(5, '0');
    return Number(run('INSERT INTO patient(clinic,name,reference) VALUES(?,?,?)', clinic, name, reference).lastInsertRowid);
  };
  const log = (session: Session, action: string, subject: string) =>
    run('INSERT INTO operations_audit(clinic,actor,action,subject,created) VALUES(?,?,?,?,?)',
      session.clinic, session.role, action, subject, now());
  const createEncounter = (clinic: string, patient: number, department: string, priority: string, appointment: number | null = null) => {
    if (get("SELECT id FROM encounter WHERE clinic=? AND patient=? AND state IN ('waiting','in_care','admitted')", clinic, patient)) {
      throw new RequestError(409, 'This patient already has an active encounter.');
    }
    const time = now();
    return Number(run('INSERT INTO encounter(clinic,patient,department,priority,arrived,updated,appointment) VALUES(?,?,?,?,?,?,?)',
      clinic, patient, department, priority, time, time, appointment).lastInsertRowid);
  };

  transaction(() => {
    for (const [clinic, configuration] of Object.entries(clinics)) {
      if (!run('INSERT OR IGNORE INTO hospital_setup VALUES(?)', clinic).changes) continue;
      const demo = demoIds.includes(clinic);
      const beds = wards.flatMap((ward, index) => [1, 2, 3, 4].map((slot) =>
        Number(run('INSERT INTO bed(clinic,ward,label,state) VALUES(?,?,?,?)',
          clinic, ward, `${['A', 'C', 'S'][index]}-${100 + slot}`, demo && slot === 4 && index === 2 ? 'cleaning' : 'ready').lastInsertRowid)));
      if (!demo) continue;
      const patients = patientNames.map((name) => register(clinic, name));
      const first = createEncounter(clinic, patients[3], 'Emergency', 'Priority');
      const second = createEncounter(clinic, patients[4], 'Cardiology', 'Urgent');
      const third = createEncounter(clinic, patients[5], 'General Medicine', 'Routine');
      run("UPDATE encounter SET state='in_care' WHERE id=?", first);
      run("UPDATE encounter SET state='admitted',bed=? WHERE id=?", beds[0], third);
      run('INSERT INTO diagnostic_order(clinic,encounter,kind,description,updated) VALUES(?,?,?,?,?)',
        clinic, first, 'Laboratory', 'Demo specimen processing', now());
      run('UPDATE encounter SET arrived=? WHERE id=?', new Date(Date.now() - 900_000).toISOString(), second);
      for (const [index, staff] of configuration.staff.entries()) {
        const start = new Date();
        start.setUTCHours(7 + index, 0, 0, 0);
        const end = new Date(start.getTime() + 8 * 3_600_000);
        run('INSERT INTO shift(clinic,staff,department,starts,ends) VALUES(?,?,?,?,?)',
          clinic, staff, departments[index % departments.length], start.toISOString(), end.toISOString());
      }
    }
  });

  const guard = (session: Session) => {
    if (session.role === 'client') throw new RequestError(403, 'Hospital operations are available to staff and administrators.');
  };

  function snapshot(session: Session) {
    guard(session);
    const { clinic } = session;
    return {
      departments, priorities, orderTypes,
      patients: all('SELECT id,name,reference FROM patient WHERE clinic=? ORDER BY name,id', clinic),
      encounters: all(`SELECT e.*,p.name,p.reference,b.label AS bed_label FROM encounter e
        JOIN patient p ON p.clinic=e.clinic AND p.id=e.patient
        LEFT JOIN bed b ON b.clinic=e.clinic AND b.id=e.bed WHERE e.clinic=?
        ORDER BY CASE e.priority WHEN 'Priority' THEN 0 WHEN 'Urgent' THEN 1 ELSE 2 END, e.arrived,e.id`, clinic),
      beds: all(`SELECT b.id,b.ward,b.label,
        CASE WHEN e.id IS NOT NULL THEN 'occupied' ELSE b.state END AS state, e.id AS encounter, p.name
        FROM bed b LEFT JOIN encounter e ON e.clinic=b.clinic AND e.bed=b.id
        LEFT JOIN patient p ON p.clinic=e.clinic AND p.id=e.patient
        WHERE b.clinic=? ORDER BY b.ward,b.label`, clinic),
      orders: all(`SELECT d.*,p.name,e.department FROM diagnostic_order d
        JOIN encounter e ON e.clinic=d.clinic AND e.id=d.encounter
        JOIN patient p ON p.clinic=e.clinic AND p.id=e.patient WHERE d.clinic=? ORDER BY d.id DESC`, clinic),
      shifts: all('SELECT id,staff,department,starts,ends FROM shift WHERE clinic=? ORDER BY starts,staff', clinic),
      audit: session.role === 'admin' ? all(
        'SELECT action,subject,actor,created FROM operations_audit WHERE clinic=? ORDER BY id DESC LIMIT 100', clinic) : [],
    };
  }

  function command(session: Session, operation: string, input: Record<string, unknown>) {
    guard(session);
    const { clinic } = session;
    const requireAdmin = () => {
      if (session.role !== 'admin') throw new RequestError(403, 'Only administrators can manage hospital resources.');
    };
    const record = (row: Row | undefined) => {
      if (!row) throw new RequestError(404, 'Record unavailable.');
      return row;
    };
    return transaction(() => {
      if (operation === 'register') {
        const name = required(input.name, 'patient name');
        const id = register(clinic, name);
        log(session, 'Registered patient', `Patient #${id}`);
        return { id };
      }
      if (operation === 'arrive') {
        const patient = positiveId(input.patient);
        record(get('SELECT id FROM patient WHERE id=? AND clinic=?', patient, clinic));
        const department = choice(input.department, departments, 'department');
        const priority = choice(input.priority, priorities, 'priority');
        const appointment = input.appointment == null ? null : positiveId(input.appointment);
        if (appointment !== null) {
          const booking = record(get('SELECT client,status,patient_id FROM appointment WHERE id=? AND clinic=?', appointment, clinic));
          const person = record(get('SELECT name FROM patient WHERE id=? AND clinic=?', patient, clinic));
          if (booking.status !== 'booked' || (booking.patient_id == null ? booking.client !== person.name : booking.patient_id !== patient) ||
              get('SELECT id FROM encounter WHERE appointment=? AND clinic=?', appointment, clinic)) {
            throw new RequestError(409, 'This appointment cannot be checked in for the selected patient.');
          }
        }
        const id = createEncounter(clinic, patient, department, priority, appointment);
        log(session, 'Checked in patient', `Encounter #${id}`);
        return { id };
      }
      const id = operation === 'shift' ? null : positiveId(input.id);
      if (operation === 'encounter') {
        const encounter = record(get('SELECT state,bed FROM encounter WHERE id=? AND clinic=?', id, clinic));
        const action = choice(input.action, ['start', 'admit', 'transfer', 'complete', 'left'], 'encounter action');
        if (action === 'admit' || action === 'transfer') {
          const expected = action === 'admit' ? 'in_care' : 'admitted';
          if (encounter.state !== expected) throw new RequestError(409, 'This encounter cannot be assigned a bed now.');
          const bed = positiveId(input.bed);
          const target = record(get('SELECT state FROM bed WHERE id=? AND clinic=?', bed, clinic));
          if (target.state !== 'ready' || get('SELECT id FROM encounter WHERE bed=? AND clinic=?', bed, clinic)) {
            throw new RequestError(409, 'The requested bed is unavailable.');
          }
          run("UPDATE encounter SET state='admitted',bed=?,updated=? WHERE id=? AND clinic=?", bed, now(), id, clinic);
        } else {
          const allowed = action === 'start' || action === 'left' ? ['waiting'] : ['in_care', 'admitted'];
          if (!allowed.includes(String(encounter.state))) throw new RequestError(409, 'This encounter has already moved on.');
          if (action === 'complete' && get("SELECT id FROM diagnostic_order WHERE clinic=? AND encounter=? AND state IN ('requested','in_progress')", clinic, id)) {
            throw new RequestError(409, 'Complete or cancel open orders before closing this encounter.');
          }
          const next = { start: 'in_care', complete: 'complete', left: 'left' }[action];
          run('UPDATE encounter SET state=?,bed=NULL,updated=? WHERE id=? AND clinic=?', next, now(), id, clinic);
        }
        if (encounter.bed) run("UPDATE bed SET state='cleaning' WHERE id=? AND clinic=?", encounter.bed, clinic);
        const audit = { start: 'Started care', admit: 'Admitted patient', transfer: 'Transferred patient',
          complete: 'Completed encounter', left: 'Recorded departure' };
        log(session, audit[action], `Encounter #${id}`);
        return { id };
      }
      if (operation === 'bed') {
        const state = choice(input.state, ['ready', 'cleaning', 'blocked'], 'bed status');
        if (state === 'blocked') requireAdmin();
        const bed = record(get('SELECT label,state FROM bed WHERE id=? AND clinic=?', id, clinic));
        if (bed.state === 'blocked') requireAdmin();
        if (get('SELECT id FROM encounter WHERE clinic=? AND bed=?', clinic, id)) {
          throw new RequestError(409, 'An occupied bed cannot be changed directly.');
        }
        run('UPDATE bed SET state=? WHERE id=? AND clinic=?', state, id, clinic);
        log(session, `Updated bed to ${state}`, String(bed.label));
        return { id };
      }
      if (operation === 'order') {
        const encounter = record(get('SELECT state FROM encounter WHERE id=? AND clinic=?', id, clinic));
        if (!['in_care', 'admitted'].includes(String(encounter.state))) {
          throw new RequestError(409, 'Orders require an encounter in care or admitted.');
        }
        const type = choice(input.kind, orderTypes, 'order type');
        const description = required(input.description, 'order description', 140);
        const order = run('INSERT INTO diagnostic_order(clinic,encounter,kind,description,updated) VALUES(?,?,?,?,?)',
          clinic, id, type, description, now()).lastInsertRowid;
        log(session, 'Requested order', `Order #${order}`);
        return { id: Number(order) };
      }
      if (operation === 'order-state') {
        const order = record(get('SELECT state FROM diagnostic_order WHERE id=? AND clinic=?', id, clinic));
        const state = choice(input.state, ['in_progress', 'complete', 'cancelled'], 'order status');
        const allowed = state === 'complete' ? ['in_progress'] :
          state === 'in_progress' ? ['requested'] : ['requested', 'in_progress'];
        if (!allowed.includes(String(order.state))) throw new RequestError(409, 'This order has already moved on.');
        run('UPDATE diagnostic_order SET state=?,updated=? WHERE id=? AND clinic=?', state, now(), id, clinic);
        log(session, `Moved order to ${state.replaceAll('_', ' ')}`, `Order #${id}`);
        return { id };
      }
      if (operation === 'shift') {
        requireAdmin();
        const staff = choice(input.staff, clinics[clinic].staff, 'staff member');
        const department = choice(input.department, departments, 'department');
        const starts = Date.parse(typeof input.starts === 'string' ? input.starts : '');
        const ends = Date.parse(typeof input.ends === 'string' ? input.ends : '');
        if (!Number.isFinite(starts) || !Number.isFinite(ends) || starts >= ends || ends - starts > 24 * 3_600_000) {
          throw new RequestError(400, 'Choose an end after the start and within 24 hours.');
        }
        const start = new Date(starts).toISOString();
        const end = new Date(ends).toISOString();
        if (get('SELECT id FROM shift WHERE clinic=? AND staff=? AND starts<? AND ends>?', clinic, staff, end, start)) {
          throw new RequestError(409, 'This staff member already has a shift during that time.');
        }
        const shift = run('INSERT INTO shift(clinic,staff,department,starts,ends) VALUES(?,?,?,?,?)',
          clinic, staff, department, start, end).lastInsertRowid;
        log(session, 'Added shift', `Shift #${shift}`);
        return { id: Number(shift) };
      }
      if (operation === 'remove-shift') {
        requireAdmin();
        if (!run('DELETE FROM shift WHERE id=? AND clinic=?', id, clinic).changes) {
          throw new RequestError(404, 'Shift unavailable.');
        }
        log(session, 'Removed shift', `Shift #${id}`);
        return { id };
      }
      throw new RequestError(404, 'Operation unavailable.');
    });
  }

  function appointmentCheckedIn(clinic: string, id: string) {
    return Boolean(get('SELECT id FROM encounter WHERE clinic=? AND appointment=?', clinic, id));
  }

  return { snapshot, command, appointmentCheckedIn, log, register };
}
