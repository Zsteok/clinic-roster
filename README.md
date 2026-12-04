# Clinic Roster

Clinic Roster is an offline hospital operations demo for two fictional hospital tenants. It brings outpatient scheduling, patient flow, ward capacity, diagnostic worklists, staffing, and operational reporting into a multilingual workspace.

![Hospital operations overview](docs/operations-overview.png)

## Start

Run `node server.ts` with Node.js 24 or later, then open [the local demo](http://localhost:4173). On Windows, run `powershell -ExecutionPolicy Bypass -File .\start.ps1` to start with Node.js on the path or the bundled Codex Node runtime. The application has no package dependencies, external assets, or runtime network calls. SQLite data persists in `data/clinic.sqlite` beside the server.

Docker users can run `docker compose up --build`. The initial image pull requires an internet connection if the base image is absent. Docker stores data in a named volume.

## Interface language

Choose **Language** at the top of the left sidebar. English, Traditional Chinese, Japanese, German, French, and Spanish are available offline. The browser remembers your selection on this device. The interface, workflow labels, and date and number formats follow that selection. Names and staff-entered notes retain their original text.

## Walkthrough

1. Select **Administrator** and open **Patients** to register a fictional patient. Each registration receives a tenant-specific medical record number.
2. Use **Patient flow** to check the patient in as a walk-in, or check a booked appointment in from **Appointments**. Move the patient from waiting into care.
3. Use **Order** to request a laboratory, imaging, or referral work item. Process the request in **Orders**.
4. Admit the patient to a ready bed. Transfer or discharge them and observe the previous bed move to cleaning. Mark the bed ready in **Beds & wards**.
5. Add a department shift under **Staff roster**, then try saving an overlapping shift for the same employee.
6. Review department census, audit history, the reminder outbox, and simulated booking payments. Switch the hospital and role to compare access.

## Architecture

```mermaid
flowchart LR
  Browser -->|Local HTTP and demo role session| API[TypeScript HTTP server]
  API --> Booking[Outpatient booking and payments]
  API --> Ops[Hospital operations]
  Booking --> DB[(SQLite)]
  Ops --> DB
  Worker[Reminder worker] --> DB
```

Tenant access comes from the server session. Write transactions cover appointment collisions, encounter transitions, bed assignment and turnaround, and shift overlap. The audit row is written in the same transaction as its change. Existing data stays in its original tables when new operational tables are created. The reminder worker processes a persistent outbox.

The hospitals and patients are fictional, role selection is a demo sign-in, and payments and email are simulated. Orders track work status and contain no clinical results. This project covers hospital operations and does not implement an electronic health record, medication prescribing, payer claims, or interoperability with hospital systems.

## Tests and CI

Run `node --test`. GitHub Actions runs the same command on pushes and pull requests. Tests cover appointment conflicts, role and tenant scoping, payment transitions, encounter and bed workflows, diagnostic worklists, staff scheduling, and restart persistence.
