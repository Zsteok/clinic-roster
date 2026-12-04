# Clinic Roster

Clinic Roster is an offline hospital operations demo for two fictional hospital tenants. It brings outpatient scheduling, patient flow, ward capacity, diagnostic worklists, patient care records, shift handoffs, staffing, department supplies, and a patient portal into a multilingual workspace.

![Hospital operations overview](docs/operations-overview.png)

## Start

On Windows, double-click **Launch Clinic Roster.cmd**. It starts the local server if needed and opens the demo in your default browser.

Run `node server.ts` with Node.js 24 or later, then open [the local demo](http://localhost:4173). On Windows, run `powershell -ExecutionPolicy Bypass -File .\start.ps1` to start with Node.js on the path or the bundled Codex Node runtime. The application has no package dependencies or external assets. The default demo runs offline. SQLite data persists in `data/clinic.sqlite` beside the server.

Docker users can run `docker compose up --build`. The initial image pull requires an internet connection if the base image is absent. Docker stores data in a named volume.

## Interface language

Choose **Language** at the top of the left sidebar. English, Traditional Chinese, Japanese, German, French, and Spanish are available offline. The browser remembers your selection on this device. The interface, workflow labels, and date and number formats follow that selection. Names and staff-entered notes retain their original text.

## Accounts and verification

Open the app and select **Create account**. Patients register with a name, email verification code, and password. Staff follow the same steps, then a hospital operator approves their account. Operator access uses a local key rather than a registered account. On the first launch, the key is generated in `data/local-operator-key.txt`. Keep the key private. On the server itself, open [the operator workspace](http://localhost:4173/operator) and enter the key. The public sign-in screen does not list the operator workspace. The key can also be set as `AUTH_OPERATOR_KEY`.

The default sign-in uses a one-time code sent to the account email or a verified phone. Use the control beside **Sign in** to switch to password sign-in. Password sign-in on an unrecognized device requires an emailed code. The optional device trust checkbox remembers the browser for 30 days and skips the extra code for later password sign-ins. **Account** provides phone binding by SMS code, phone removal, and device trust removal. The demo roles and signed-in accounts have independent hospital data. Use **Explore offline demo** or open `/?demo=1` for the existing sample data.

### Verification delivery

- Offline email codes are generated per request and fill in automatically in a browser on the same computer as the server. If an email is new to the selected hospital, the sign-in form opens registration and fills the registration code. The server validates codes against a short-lived in-memory entry. Offline SMS codes remain in `data/last-sms-code.txt`. Use fictional contact details for this offline mode.
- To deliver real emails, configure `RESEND_API_KEY` and a verified sender in `AUTH_EMAIL_FROM`. [Resend Send Email](https://resend.com/docs/api-reference/emails/send-email)
- To deliver real SMS messages for optional phone binding, configure `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, and `AUTH_SMS_FROM`. [Twilio Messages](https://www.twilio.com/docs/messaging/api/message-resource)
- Set `AUTH_REQUIRE_DELIVERY=1` to disable offline verification delivery. For HTTPS, set `AUTH_SECURE_COOKIES=1`. Keep delivery keys out of source control.

Passwords use salted scrypt hashes. Trusted browsers use revocable, expiring cookies and the server stores only token digests. [Node.js crypto](https://nodejs.org/api/crypto.html#cryptoscryptpassword-salt-keylen-options-callback)

## Walkthrough

1. Open **Explore offline demo**, select **Administrator**, and open **Patients** to register a fictional patient. Each registration receives a tenant-specific medical record number.
2. Use **Patient flow** to check the patient in as a walk-in, or check a booked appointment in from **Appointments**. Move the patient from waiting into care.
3. Use **Order** to request a laboratory, imaging, or referral work item. Process the request in **Orders**.
4. Admit the patient to a ready bed. Transfer or discharge them and observe the previous bed move to cleaning. Mark the bed ready in **Beds & wards**.
5. Add a department shift under **Staff roster**, then try saving an overlapping shift for the same employee.
6. Open a patient from **Care records**. File a care note and optionally link it to an encounter. A discharge summary is available once the encounter is complete.
7. Use **Handoffs** to assign a patient follow-up with a deadline, acknowledge it, and complete it. The queue distinguishes overdue handoffs and can filter by assignee.
8. Open **Supplies** to look up stock by department, code, or name. Receive stock, issue it for department use or a linked encounter, and review the movement ledger.
9. Review department census, pending handoffs, low stock, audit history, reminders, and simulated payments. Switch the hospital and role to compare access.

## Patient portal walkthrough

![Patient portal overview](docs/patient-portal.png)

1. Select **Client** to see upcoming visits, notifications, and portal activity. Save a visit to a calendar with the offline ICS download. Use **Prepare for visit** to request support such as an interpreter.
2. Open **Service requests** and submit a question, repeat prescription request, referral enquiry, or appointment change. Switch to Staff to review and reply to the request. Repeat prescription requests track administrative status in the demo.
3. Request an earlier time from an upcoming visit. Staff can enter a proposed time. Switch back to Client to accept it. Acceptance checks availability again and keeps the original appointment ID, payment state, and visit preparation.
4. As Staff, create a draft document for **Demo Client**, then publish it. As Client, open or print the document, or create a read-only link that works on the same computer and expires in 24 hours. Use **Shared links** to revoke it. Guest views and document changes appear in the patient activity history.

## Hospital contact directory

Select **Contact** at the bottom of the sidebar. Patients can start a non-urgent support conversation. Staff can reply in the support inbox. The department directory shows active shifts, their end times, and the department duty line.

Administrators can configure each hospital’s emergency line and departmental phone numbers. A configured direct number opens the device’s dialer through a telephone link. Demo extensions are shown when no direct number is configured. Support messages stay inside the offline demo.

## International feature benchmark

| Market and service | Evidence and relevance |
| --- | --- |
| United Kingdom · NHS App | In its pilot follow-up, 87% found repeat prescription ordering easy and convenient. Participants ranked renewal ordering and viewing records as the most useful services. [NHS pilot research](https://digital.nhs.uk/services/nhs-app/nhs-app-pilot-research-report/what-we-learned-from-users) |
| Canada · Ontario Health Central eReferral | In a survey of 3,387 respondents, 90% said email notifications helped them track their referral. The demo translates that pattern into an offline status timeline and inbox. [Ontario eReferral survey](https://ehealthce.ca/userContent/documents/eReferral/eReferral%20Central%20Patient%20Experience%20Survey_Final.pdf) |
| United States · Epic MyChart | The App Store records an overall 4.6 rating. Epic lists visit summaries, appointment management, pre-visit check-in, and notifications. [MyChart App Store listing](https://apps.apple.com/us/app/mychart/id382952264) |
| New Zealand · Manage My Health | The portal provider documents appointment booking, repeat requests, questions about reports, and private messaging. [Manage My Health](https://managemyhealth.co.nz/faqs/) |
| Australia · My Health Record | Patients can check who accessed their information and when. [Australian Digital Health Agency](https://www.digitalhealth.gov.au/initiatives-and-programs/my-health-record/manage-your-record/privacy-and-access/access-history) |
| France · Mon espace santé | Early users reported liking receipt of documents and follow-up information in the messaging service. The service also provides an activity history. [Assurance Maladie](https://www.assurance-maladie.ameli.fr/presse/2022-02-03-cp-lancement-mon-espace-sante) |
| Germany · ePA | Patients can see a log of accesses and use the ePA to review health documents. [gematik ePA FAQ](https://www.gematik.de/anwendungen/epa-fuer-alle/faq?faqs=Privat) |
| Spain · Carpeta Ciudadana | Patients can access clinical reports through the national digital health record; the service supports visibility into access to records. [Spanish Ministry of Health](https://www.sanidad.gob.es/areas/saludDigital/historiaClinicaSNS/) |
| Japan · Myna Portal | The Digital Agency documents patient access to health check and other health information. [Japan Digital Agency](https://developers.digital.go.jp/documents/mynaportal-api/specification/medicalexaminfo/) |
| Taiwan · My Health Bank | The insurer documents access to personal reports and consent-based family access. The demo adapts this pattern to an expiring link for one document. [Taiwan National Health Insurance Administration](https://www.nhi.gov.tw/ch/cp-19998-4d201-3255-1.html) |

The first three rows use a feature study, a referral survey, and an overall app rating respectively. The other rows use provider documentation or pilot feedback. The demo uses fictional identity and local storage. It includes no live prescription issuance, external messaging, national records exchange, or real proxy identity.

## Architecture

```mermaid
flowchart LR
  Browser -->|Local HTTP and demo role session| API[TypeScript HTTP server]
  API --> Booking[Outpatient booking and payments]
  API --> Ops[Hospital operations]
  API --> Care[Care records, handoffs and supplies]
  API --> Portal[Patient portal and document sharing]
  Booking --> DB[(SQLite)]
  Ops --> DB
  Care --> DB
  Portal --> DB
  Worker[Reminder worker] --> DB
```

Tenant access comes from the server session. Write transactions cover appointment collisions, encounter transitions, bed assignment and turnaround, shift overlap, handoff transitions, stock balance updates, portal status changes, and earlier appointment acceptance. The audit row is written in the same transaction as its change. Existing data stays in its original tables when new operational tables are created. Each hospital starts with 12 fictional supply items and examples of care notes, handoffs, and stock movements. New notes, handoff work and inventory activity are saved locally. The reminder worker processes a persistent outbox.

The hospitals and patients are fictional, the sample workspace uses demo role selection, and payments and email are simulated. Orders track work status and contain no clinical results. The care records show an operational notes timeline. Clinical results, medication prescribing, payer claims, and interoperability are outside the demo scope.

## Tests and CI

Run `node --test`. GitHub Actions runs the same command on pushes and pull requests. Tests cover appointment conflicts, role and tenant scoping, payment transitions, encounter and bed workflows, diagnostic worklists, staff scheduling, restart persistence, role-gated care charts, handoff transitions, concurrent stock issues, conflict checks when accepting offers, and document sharing permissions.
