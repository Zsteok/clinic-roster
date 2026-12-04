import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import { choice, departments, positiveId, RequestError, required } from './operations.ts';
import type { Session } from './operations.ts';

const noteTypes = ['Care update', 'Handoff note', 'Discharge summary'] as const;
const supplyCategories = ['Protective equipment', 'Ward supplies', 'Diagnostic supplies'] as const;
const units = ['Units', 'Boxes', 'Packs'] as const;
const handoffPriorities = ['Routine', 'Urgent'] as const;

type Transaction = <T>(operation: () => T) => T;
type Audit = (session: Session, action: string, subject: string) => unknown;
type Clinic = { staff: string[] };

const demoItems = [
  ['PPE-101', 'Examination gloves', 'Protective equipment', 'Emergency', 'Boxes', 34, 12],
  ['PPE-102', 'Procedure masks', 'Protective equipment', 'Surgery', 'Boxes', 11, 12],
  ['PPE-103', 'Disposable aprons', 'Protective equipment', 'General Medicine', 'Packs', 24, 10],
  ['PPE-104', 'Eye protection', 'Protective equipment', 'Emergency', 'Units', 15, 8],
  ['WRD-201', 'Patient identification bands', 'Ward supplies', 'Outpatients', 'Packs', 7, 6],
  ['WRD-202', 'Bed linen sets', 'Ward supplies', 'General Medicine', 'Packs', 19, 8],
  ['WRD-203', 'Patient belongings bags', 'Ward supplies', 'Surgery', 'Packs', 5, 6],
  ['WRD-204', 'Discharge document sleeves', 'Ward supplies', 'Outpatients', 'Packs', 17, 5],
  ['DX-301', 'Specimen transport bags', 'Diagnostic supplies', 'Emergency', 'Packs', 14, 8],
  ['DX-302', 'Electrode packs', 'Diagnostic supplies', 'Cardiology', 'Packs', 4, 6],
  ['DX-303', 'Specimen labels', 'Diagnostic supplies', 'Outpatients', 'Packs', 18, 6],
  ['DX-304', 'Equipment cleaning wipes', 'Diagnostic supplies', 'Cardiology', 'Boxes', 22, 8],
] as const;

function quantity(value: unknown, minimum = 1) {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < minimum || value > 1_000_000) {
    throw new RequestError(400, 'Enter a whole quantity within the allowed range.');
  }
  return value;
}

function dueDate(value: unknown) {
  const time = typeof value === 'string' ? Date.parse(value) : NaN;
  if (!Number.isFinite(time) || time <= Date.now()) throw new RequestError(400, 'Choose a future due time.');
  return new Date(time).toISOString();
}

export function careServices(db: DatabaseSync, clinics: Record<string, Clinic>, transaction: Transaction, audit: Audit,
                             demoIds = Object.keys(clinics)) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS care_setup (clinic TEXT PRIMARY KEY);
    CREATE TABLE IF NOT EXISTS care_note (
      id INTEGER PRIMARY KEY, clinic TEXT NOT NULL, patient INTEGER NOT NULL, encounter INTEGER,
      kind TEXT NOT NULL, body TEXT NOT NULL, author TEXT NOT NULL, created TEXT NOT NULL,
      demo INTEGER NOT NULL DEFAULT 0,
      FOREIGN KEY(clinic, patient) REFERENCES patient(clinic, id),
      FOREIGN KEY(encounter) REFERENCES encounter(id)
    );
    CREATE INDEX IF NOT EXISTS notes_by_patient ON care_note(clinic, patient, id DESC);
    CREATE TABLE IF NOT EXISTS care_handoff (
      id INTEGER PRIMARY KEY, clinic TEXT NOT NULL, encounter INTEGER NOT NULL, assignee TEXT NOT NULL,
      title TEXT NOT NULL, details TEXT NOT NULL, priority TEXT NOT NULL, due TEXT NOT NULL,
      state TEXT NOT NULL DEFAULT 'open' CHECK(state IN ('open','acknowledged','done')),
      updated TEXT NOT NULL, completed TEXT, demo INTEGER NOT NULL DEFAULT 0,
      FOREIGN KEY(encounter) REFERENCES encounter(id)
    );
    CREATE INDEX IF NOT EXISTS handoffs_by_clinic ON care_handoff(clinic, state, due);
    CREATE TABLE IF NOT EXISTS supply_item (
      id INTEGER PRIMARY KEY, clinic TEXT NOT NULL, sku TEXT NOT NULL, name TEXT NOT NULL,
      category TEXT NOT NULL, department TEXT NOT NULL, unit TEXT NOT NULL,
      on_hand INTEGER NOT NULL DEFAULT 0 CHECK(on_hand >= 0),
      reorder_at INTEGER NOT NULL CHECK(reorder_at >= 0), demo INTEGER NOT NULL DEFAULT 0,
      UNIQUE(clinic, sku, department), UNIQUE(clinic, id)
    );
    CREATE TABLE IF NOT EXISTS supply_movement (
      id INTEGER PRIMARY KEY, clinic TEXT NOT NULL, item INTEGER NOT NULL, encounter INTEGER,
      direction TEXT NOT NULL CHECK(direction IN ('received','issued')), amount INTEGER NOT NULL CHECK(amount > 0),
      balance INTEGER NOT NULL CHECK(balance >= 0), reason TEXT NOT NULL, actor TEXT NOT NULL, created TEXT NOT NULL,
      demo INTEGER NOT NULL DEFAULT 0,
      FOREIGN KEY(clinic, item) REFERENCES supply_item(clinic, id),
      FOREIGN KEY(encounter) REFERENCES encounter(id)
    );
    CREATE INDEX IF NOT EXISTS stock_activity ON supply_movement(clinic, id DESC);
  `);

  const run = (sql: string, ...values: SQLInputValue[]) => db.prepare(sql).run(...values);
  const get = (sql: string, ...values: SQLInputValue[]) => db.prepare(sql).get(...values);
  const all = (sql: string, ...values: SQLInputValue[]) => db.prepare(sql).all(...values);
  const now = () => new Date().toISOString();
  const active = new Set(['waiting', 'in_care', 'admitted']);
  function existing<T>(row: T | undefined): T {
    if (!row) throw new RequestError(404, 'Record unavailable.');
    return row;
  }

  function stockMovement(clinic: string, item: number, direction: 'received' | 'issued', amount: number,
                         reason: string, actor: Session['role'], encounter: number | null = null, demo = false) {
    const delta = direction === 'received' ? amount : -amount;
    const change = db.prepare(`UPDATE supply_item SET on_hand = on_hand + ?
      WHERE clinic=? AND id=? AND on_hand + ? >= 0 AND on_hand + ? <= 1000000 RETURNING on_hand`)
      .get(delta, clinic, item, delta, delta);
    if (!change) throw new RequestError(409, direction === 'issued' ? 'Insufficient stock for this issue.' : 'The resulting balance exceeds the stock limit.');
    const result = run(`INSERT INTO supply_movement(clinic,item,encounter,direction,amount,balance,reason,actor,created,demo)
      VALUES(?,?,?,?,?,?,?,?,?,?)`, clinic, item, encounter, direction, amount, change.on_hand, reason, actor, now(), Number(demo));
    return { id: Number(result.lastInsertRowid), balance: Number(change.on_hand) };
  }

  transaction(() => {
    for (const clinic of demoIds) {
      const configuration = clinics[clinic];
      if (!run('INSERT OR IGNORE INTO care_setup VALUES(?)', clinic).changes) continue;
      for (const [sku, name, category, department, unit, opening, minimum] of demoItems) {
        const item = run(`INSERT INTO supply_item(clinic,sku,name,category,department,unit,reorder_at,demo)
          VALUES(?,?,?,?,?,?,?,1)`, clinic, sku, name, category, department, unit, minimum);
        stockMovement(clinic, Number(item.lastInsertRowid), 'received', opening, 'Opening stock count', 'admin', null, true);
      }
      const examples = all(`SELECT id,patient FROM encounter
        WHERE clinic=? AND state IN ('waiting','in_care','admitted') ORDER BY id LIMIT 3`, clinic);
      for (const [index, encounter] of examples.entries()) {
        run('INSERT INTO care_note(clinic,patient,encounter,kind,body,author,created,demo) VALUES(?,?,?,?,?,?,?,1)',
          clinic, encounter.patient, encounter.id, 'Care update', 'Demo care timeline entry.', 'staff', now());
        run('INSERT INTO care_handoff(clinic,encounter,assignee,title,details,priority,due,updated,demo) VALUES(?,?,?,?,?,?,?,?,1)',
          clinic, encounter.id, configuration.staff[index % configuration.staff.length],
          ['Confirm transport arrangements', 'Verify registration contact details', 'Prepare the patient belongings inventory'][index],
          'Demo handoff for the incoming team.', index === 0 ? 'Urgent' : 'Routine',
          new Date(Date.now() + [ -30, 60, 180 ][index] * 60_000).toISOString(), now());
      }
    }
  });

  function guard(session: Session) {
    if (session.role === 'client') throw new RequestError(403, 'Hospital operations are available to staff and administrators.');
  }

  function snapshot(session: Session) {
    guard(session);
    const { clinic } = session;
    return {
      noteTypes, supplyCategories, units, handoffPriorities,
      handoffs: all(`SELECT h.*, e.department, p.name, p.reference
        FROM care_handoff h JOIN encounter e ON e.clinic=h.clinic AND e.id=h.encounter
        JOIN patient p ON p.clinic=e.clinic AND p.id=e.patient
        WHERE h.clinic=? ORDER BY CASE WHEN h.state='done' THEN 1 ELSE 0 END, h.due,h.id`, clinic),
      supplies: all('SELECT * FROM supply_item WHERE clinic=? ORDER BY department,sku', clinic),
      movements: all(`SELECT m.*, s.sku, s.name, s.unit, s.department, s.demo AS demo_item
        FROM supply_movement m JOIN supply_item s ON s.clinic=m.clinic AND s.id=m.item
        WHERE m.clinic=? ORDER BY m.id DESC LIMIT 100`, clinic),
    };
  }

  function chart(session: Session, patientId: number) {
    guard(session);
    const patient = existing(get('SELECT id,name,reference FROM patient WHERE clinic=? AND id=?', session.clinic, patientId));
    return {
      patient,
      notes: all(`SELECT id,encounter,kind,body,author,created,demo
        FROM care_note WHERE clinic=? AND patient=? ORDER BY id DESC`, session.clinic, patientId),
    };
  }

  function command(session: Session, operation: string, body: Record<string, unknown>) {
    guard(session);
    const { clinic, role } = session;
    return transaction(() => {
      if (operation === 'note') {
        const patient = positiveId(body.patient);
        existing(get('SELECT id FROM patient WHERE clinic=? AND id=?', clinic, patient));
        const encounter = body.encounter == null ? null : positiveId(body.encounter);
        if (encounter !== null) {
          existing(get('SELECT id FROM encounter WHERE clinic=? AND patient=? AND id=?', clinic, patient, encounter));
        }
        const kind = choice(body.kind, noteTypes, 'note type');
        if (kind === 'Discharge summary' && (encounter === null ||
            !get("SELECT id FROM encounter WHERE clinic=? AND id=? AND state='complete'", clinic, encounter))) {
          throw new RequestError(409, 'A discharge summary requires a completed encounter.');
        }
        const text = required(body.text, 'care note', 600);
        const result = run('INSERT INTO care_note(clinic,patient,encounter,kind,body,author,created) VALUES(?,?,?,?,?,?,?)',
          clinic, patient, encounter, kind, text, role, now());
        audit(session, 'Added care note', 'Patient #' + patient);
        return { id: Number(result.lastInsertRowid) };
      }
      if (operation === 'handoff') {
        const encounter = positiveId(body.encounter);
        const visit = existing(get('SELECT state FROM encounter WHERE clinic=? AND id=?', clinic, encounter));
        if (!active.has(String(visit.state))) throw new RequestError(409, 'New handoffs require an active encounter.');
        const title = required(body.title, 'handoff title');
        const details = required(body.details, 'handoff details', 300);
        const assignee = choice(body.assignee, clinics[clinic].staff, 'staff member');
        const priority = choice(body.priority, handoffPriorities, 'priority');
        const due = dueDate(body.due);
        const result = run('INSERT INTO care_handoff(clinic,encounter,assignee,title,details,priority,due,updated) VALUES(?,?,?,?,?,?,?,?)',
          clinic, encounter, assignee, title, details, priority, due, now());
        audit(session, 'Assigned handoff', 'Handoff #' + result.lastInsertRowid);
        return { id: Number(result.lastInsertRowid) };
      }
      if (operation === 'handoff-state') {
        const id = positiveId(body.id);
        const item = existing(get('SELECT state FROM care_handoff WHERE clinic=? AND id=?', clinic, id));
        const next = choice(body.state, ['acknowledged', 'done'], 'handoff status');
        if ((next === 'acknowledged' && item.state !== 'open') ||
            (next === 'done' && item.state !== 'acknowledged')) {
          throw new RequestError(409, 'This handoff has already moved on.');
        }
        const time = now();
        run('UPDATE care_handoff SET state=?,updated=?,completed=? WHERE clinic=? AND id=?',
          next, time, next === 'done' ? time : null, clinic, id);
        audit(session, next === 'done' ? 'Completed handoff' : 'Acknowledged handoff', 'Handoff #' + id);
        return { id };
      }
      if (operation === 'supply') {
        if (role !== 'admin') throw new RequestError(403, 'Only administrators can manage hospital resources.');
        const sku = required(body.sku, 'stock code', 24).toUpperCase();
        const name = required(body.name, 'supply name');
        const department = choice(body.department, departments, 'department');
        const category = choice(body.category, supplyCategories, 'supply category');
        const unit = choice(body.unit, units, 'stock unit');
        const reorder = quantity(body.reorder, 0);
        if (get('SELECT id FROM supply_item WHERE clinic=? AND sku=? AND department=?', clinic, sku, department)) {
          throw new RequestError(409, 'This stock code already exists in the department.');
        }
        const result = run('INSERT INTO supply_item(clinic,sku,name,category,department,unit,reorder_at) VALUES(?,?,?,?,?,?,?)',
          clinic, sku, name, category, department, unit, reorder);
        audit(session, 'Added supply item', 'Supply #' + result.lastInsertRowid);
        return { id: Number(result.lastInsertRowid) };
      }
      if (operation === 'stock') {
        const id = positiveId(body.id);
        const item = existing(get('SELECT department FROM supply_item WHERE clinic=? AND id=?', clinic, id));
        const direction = choice(body.direction, ['received', 'issued'], 'movement type');
        const amount = quantity(body.amount);
        const reason = required(body.reason, 'movement reason', 140);
        const encounter = body.encounter == null ? null : positiveId(body.encounter);
        if (encounter !== null) {
          const visit = existing(get('SELECT state,department FROM encounter WHERE clinic=? AND id=?', clinic, encounter));
          if (direction !== 'issued' || !active.has(String(visit.state)) || visit.department !== item.department) {
            throw new RequestError(409, 'Link stock issues to an active encounter in the same department.');
          }
        }
        const result = stockMovement(clinic, id, direction, amount, reason, role, encounter);
        audit(session, direction === 'received' ? 'Received stock' : 'Issued stock', 'Supply #' + id);
        return result;
      }
      throw new RequestError(404, 'Operation unavailable.');
    });
  }

  return { snapshot, chart, command };
}
