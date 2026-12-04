# Clinic Roster

Clinic Roster is a local demonstration of a shared scheduling application for small clinics and community care providers. Two fictional clinics are included. The clinic and role selectors let you explore the administrator, staff, and client views.

## Features

- Tenant-scoped booking lists, staff, reminders, and actions.
- Server-side controls for client bookings, administrator refunds, and the reminder outbox.
- Conflict detection for overlapping appointments.
- Simulated payment, refunds, and queued email delivery.
- Appointment totals and a cancellation-rate dashboard.

## Run locally

Run `node server.ts` with Node.js 24 or later, then open [the local demo](http://localhost:4173). On Windows, `powershell -ExecutionPolicy Bypass -File .\start.ps1` also supports the bundled Codex Node runtime when available. The application has no package dependencies, external assets, or runtime network calls. It keeps data in `data/clinic.sqlite` beside the server.

Docker users can run `docker compose up --build`. The initial image pull requires internet access if the base image is absent. Docker stores its data in a named volume.

## Architecture

```mermaid
flowchart LR
  Browser -->|Local HTTP| API[TypeScript HTTP server]
  API -->|Tenant-scoped queries| DB[(SQLite)]
  API -->|Booking and reminder transaction| DB
  Worker[Reminder worker] -->|Processes due outbox rows| DB
```

SQLite keeps the offline installation to one local database. Queries derive the tenant from the session. A write transaction spans the conflict check, booking creation, and reminder insertion. The worker processes due reminders from a persistent outbox so bookings and queued reminders survive a restart. Payment uses local state transitions and reminders are delivered to the demo outbox. Selecting a demo role gives immediate access to fictional data. A live release would require real identity and provider integrations.

## Tests and CI

Run `node --test`. GitHub Actions runs the same command on pushes and pull requests. Tests cover scheduling, tenant scoping, role permissions, payment lifecycle, and reminder cancellation.

