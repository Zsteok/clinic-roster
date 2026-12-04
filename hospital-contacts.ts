import type { DatabaseSync } from 'node:sqlite';
import { choice, departments, RequestError } from './operations.ts';
import type { Session } from './operations.ts';

const hospitalEmergency = 'Hospital emergency line';
const contactDestinations = [hospitalEmergency, ...departments] as const;
type Transaction = <T>(operation: () => T) => T;
type Audit = (session: Session, action: string, subject: string) => unknown;

function extension(value: unknown) {
  if (typeof value === 'string' && /^\d{2,8}$/.test(value.trim())) return value.trim();
  throw new RequestError(400, 'Enter an internal extension of 2 to 8 digits.');
}

function directNumber(value: unknown) {
  if (value === '' || value == null) return null;
  if (typeof value !== 'string' || value.length > 48 || !/^\+?[\d ().-]+$/.test(value.trim())) {
    throw new RequestError(400, 'Enter a phone number with 7 to 15 digits.');
  }
  const display = value.trim();
  const dial = display.replace(/[ ().-]/g, '');
  if (!/^\+?\d{7,15}$/.test(dial)) throw new RequestError(400, 'Enter a phone number with 7 to 15 digits.');
  return { display, dial };
}

export function hospitalContacts(db: DatabaseSync, transaction: Transaction, audit: Audit) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS hospital_contact (
      clinic TEXT NOT NULL, destination TEXT NOT NULL, extension TEXT NOT NULL,
      phone_label TEXT, phone_dial TEXT,
      PRIMARY KEY(clinic, destination)
    );
  `);
  const records = db.prepare('SELECT * FROM hospital_contact WHERE clinic=?');
  const onDuty = db.prepare(`SELECT department,staff,starts,ends FROM shift
    WHERE clinic=? AND starts<=? AND ends>? ORDER BY department,ends,staff`);
  const store = db.prepare(`INSERT INTO hospital_contact(clinic,destination,extension,phone_label,phone_dial)
    VALUES(?,?,?,?,?) ON CONFLICT(clinic,destination) DO UPDATE
    SET extension=excluded.extension,phone_label=excluded.phone_label,phone_dial=excluded.phone_dial`);

  function snapshot(session: Session) {
    const asOf = new Date().toISOString();
    const directory = new Map(records.all(session.clinic).map((row) => [row.destination, row]));
    const shifts = onDuty.all(session.clinic, asOf, asOf);
    function entry(destination: string, defaultExtension: string) {
      const saved = directory.get(destination);
      return {
        destination, extension: saved?.extension ?? defaultExtension,
        phone: saved?.phone_label ? { display: saved.phone_label, dial: saved.phone_dial } : null,
      };
    }
    return {
      asOf,
      emergency: entry(hospitalEmergency, '7000'),
      departments: departments.map((department, index) => ({
        ...entry(department, String(7101 + index)),
        onDuty: shifts.filter((row) => row.department === department).map(({ staff, ends }) => ({ staff, ends })),
      })),
    };
  }

  function update(session: Session, body: Record<string, unknown>) {
    if (session.role !== 'admin') throw new RequestError(403, 'Only administrators can manage hospital contacts.');
    const destination = choice(body.destination, contactDestinations, 'contact destination');
    const internal = extension(body.extension);
    const phone = directNumber(body.phone);
    return transaction(() => {
      store.run(session.clinic, destination, internal, phone?.display ?? null, phone?.dial ?? null);
      audit(session, 'Updated contact number', destination);
      return { ok: true };
    });
  }

  return { snapshot, update };
}
