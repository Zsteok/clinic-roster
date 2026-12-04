export function createPortalViews(ui) {
  const { el, t, button, quick, actions, table, metrics, tag, field, select, edit,
    content, toolbar, api, mutate, setNotice, human, localInput, textDate, auditSubject } = ui;
  let scope;
  let selectedCase;
  let selectedDocument;
  let requestFilter = '';

  function context() {
    const session = ui.session();
    const key = ui.scope();
    if (key !== scope) {
      scope = key;
      selectedCase = selectedDocument = undefined;
      requestFilter = '';
    }
    return session;
  }

  const upcoming = ({ dashboard }) => dashboard.appointments
    .filter((item) => item.status === 'booked' && !item.checked_in && Date.parse(item.starts) > Date.now());

  function downloadCalendar(item) {
    const stamp = (value) => new Date(value).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
    const lines = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Clinic Roster//Offline Demo//EN',
      'BEGIN:VEVENT', 'UID:' + ui.scope().split(':')[0] + '-' + item.id + '@clinic-roster.local',
      'DTSTAMP:' + stamp(new Date()), 'DTSTART:' + stamp(item.starts), 'DTEND:' + stamp(item.ends),
      'SUMMARY:' + t('Hospital appointment').replace(/[\\,;]/g, '\\$&'), 'END:VEVENT', 'END:VCALENDAR', ''];
    const url = URL.createObjectURL(new Blob([lines.join('\r\n')], { type: 'text/calendar;charset=utf-8' }));
    const link = el('a');
    link.href = url;
    link.download = 'clinic-roster-appointment.ics';
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function home() {
    const session = context();
    const { portal } = session;
    const visits = upcoming(session);
    const unread = portal.events.filter((item) => item.notification && !item.read_at);
    const active = portal.cases.filter((item) => ['submitted', 'in_review'].includes(item.status));
    content.append(metrics([
      ['Upcoming appointments', visits.length], ['Active requests', active.length],
      ['Shared documents', portal.documents.length], ['Unread notifications', portal.unread],
    ]));
    if (portal.unread) toolbar.append(quick('Mark notifications as read', '/portal/read-notifications', {}, 'Notifications marked as read.'));
    const next = visits.slice(0, 5).map((item) => [
      item.staff, textDate(item.starts),
      actions(button('Prepare for visit', () => submitIntake(item.id)),
        button('Add to calendar', () => downloadCalendar(item)),
        button('Request earlier time', () => newRequest('Earlier appointment', item.id))),
    ]);
    content.append(table('Upcoming appointments', ['Staff member', 'Start time', 'Actions'], next),
      table('Notifications', ['Activity', 'Record', 'Time', 'Status'],
        unread.map((item) => [t(item.action), auditSubject(localeForPage(), item.subject), textDate(item.created), tag('unread')])),
      table('Portal activity', ['Activity', 'Record', 'Role', 'Time'],
        portal.events.map((item) => [t(item.action), auditSubject(localeForPage(), item.subject), t(human(item.actor)), textDate(item.created)])));
  }

  function localeForPage() {
    return document.documentElement.lang;
  }

  function newRequest(kind, appointment, support = false) {
    const session = context();
    const visits = upcoming(session).map((item) => [item.id, textDate(item.starts) + ' · ' + item.staff]);
    const fields = support ? [] : [
      select('kind', 'Request type', session.portal.requestTypes, kind),
      select('department', 'Department', session.portal.departments, 'Outpatients'),
      select('appointment', 'Linked appointment', [['', t('No linked appointment')], ...visits], appointment),
    ];
    edit(support ? 'Start support conversation' : 'New service request', 'Submit request', [
      ...fields,
      field('text', 'subject', 'Subject', null, null, 100),
      field('textarea', 'text', 'Message', null, null, 1500),
    ], (values) => mutate('/portal/request', {
      ...values, kind: support ? 'Online support' : values.kind,
      department: support ? 'Outpatients' : values.department,
      appointment: values.appointment ? Number(values.appointment) : null,
    }, 'Request submitted.'));
  }

  function reply(id) {
    edit('Reply to request', 'Send reply', [field('textarea', 'text', 'Message', null, null, 1500)],
      (values) => mutate('/portal/reply', { id, ...values }, 'Reply sent.'));
  }

  function offerTime(item) {
    const appointment = ui.session().dashboard.appointments.find(({ id }) => id === item.appointment);
    const suggested = appointment ? new Date(Date.parse(appointment.starts) - 86_400_000) : new Date();
    const value = suggested.getTime() > Date.now() ? localInput(suggested) : null;
    edit('Offer earlier time', 'Send offer', [field('datetime-local', 'start', 'Start time', null, value)],
      (values) => mutate('/portal/offer', { id: item.id, start: new Date(values.start).toISOString() }, 'Earlier appointment offered.'));
  }

  function panel(title) {
    const section = el('section', null, 'panel portal-panel');
    const header = el('header', null, 'panel-heading');
    const heading = el('h2', title);
    heading.tabIndex = -1;
    header.append(heading);
    section.append(header);
    return { section, heading };
  }

  function selectSupport() {
    context();
    requestFilter = 'Online support';
    selectedCase = undefined;
  }

  function requests() {
    const { portal, token, dashboard } = context();
    const client = dashboard.role === 'client';
    if (client) toolbar.append(button('New service request', () => newRequest(), 'primary'));
    const detail = el('div');
    async function open(id, focus = false) {
      selectedCase = id;
      detail.replaceChildren();
      detail.setAttribute('aria-busy', 'true');
      try {
        const { row, messages } = await api('/portal/case/' + id, token);
        if (!detail.isConnected || id !== selectedCase) return;
        const { section, heading } = panel(row.demo ? t(row.subject) : row.subject);
        const controls = el('div', null, 'portal-controls');
        const active = ['submitted', 'in_review'].includes(row.status);
        const update = (label, status) => quick(label, '/portal/case-status', { id, status }, 'Request status updated.');
        controls.append(tag(row.status), actions(
          active && button('Reply', () => reply(id)),
          active && client && update('Withdraw request', 'withdrawn'),
          row.status === 'submitted' && !client && update('Start review', 'in_review'),
          active && !client && update('Resolve request', 'resolved'),
          active && !client && row.kind === 'Earlier appointment' && button('Offer earlier time', () => offerTime(row)),
        ));
        section.append(controls);
        if (row.offer_start) {
          const live = Date.parse(row.offer_until) > Date.now();
          const offer = el('section', null, 'portal-offer');
          offer.append(el('h3', t(live ? 'Earlier appointment offer' : 'Offer expired')),
            el('p', textDate(row.offer_start)),
            el('p', t('Respond by') + ' · ' + textDate(row.offer_until)));
          if (client && live) offer.append(actions(
            quick('Accept offer', '/portal/offer-response', { id, response: 'accept' }, 'Appointment rescheduled.'),
            quick('Decline offer', '/portal/offer-response', { id, response: 'decline' }, 'Offer declined.'),
          ));
          section.append(offer);
        }
        for (const message of messages) {
          const card = el('article', null, 'portal-message');
          card.append(el('h3', t(message.author === 'client' ? 'Patient' : 'Hospital team')),
            el('small', textDate(message.created)),
            el('p', message.demo ? t(message.body) : message.body, 'entered-text'));
          section.append(card);
        }
        detail.replaceChildren(section);
        if (focus) heading.focus();
      } catch (error) {
        if (detail.isConnected && id === selectedCase) setNotice(error);
      } finally {
        if (id === selectedCase) detail.setAttribute('aria-busy', 'false');
      }
    }
    const filter = el('div', null, 'filter');
    const filterLabel = el('label', t('Request type'));
    const picker = el('select');
    picker.append(new Option(t('All request types'), ''),
      ...portal.requestTypes.map((kind) => new Option(t(kind), kind)));
    picker.value = requestFilter;
    filterLabel.append(picker);
    filter.append(filterLabel);
    const queue = el('div');
    function drawQueue() {
      const rows = portal.cases.filter((row) => !requestFilter || row.kind === requestFilter).map((row) => [
        row.name, t(row.kind), row.demo ? t(row.subject) : row.subject, t(row.department),
        tag(row.status), textDate(row.updated), button('Open request', () => open(row.id, true)),
      ]);
      queue.replaceChildren(table('Service request queue', ['Patient', 'Request type', 'Subject', 'Department', 'Status', 'Updated', 'Actions'], rows));
    }
    picker.addEventListener('change', () => {
      requestFilter = picker.value;
      selectedCase = undefined;
      detail.removeAttribute('aria-busy');
      detail.replaceChildren();
      drawQueue();
    });
    content.append(filter, queue, detail);
    drawQueue();
    if (portal.cases.some((item) => item.id === selectedCase && (!requestFilter || item.kind === requestFilter))) open(selectedCase);
  }

  function writeDocument() {
    const session = context();
    edit('Draft document', 'Save draft', [
      select('patient', 'Patient', session.operations.patients.map((item) => [item.id, item.name + ' · ' + item.reference])),
      select('kind', 'Document type', session.portal.documentTypes),
      field('text', 'title', 'Document title', null, null, 100),
      field('textarea', 'text', 'Document text', null, null, 3000),
    ], (values) => mutate('/portal/document', { ...values, patient: Number(values.patient) }, 'Document draft saved.'));
  }

  function printDocument(article) {
    article.classList.add('portal-print');
    document.body.classList.add('printing-portal');
    try {
      window.print();
    } finally {
      document.body.classList.remove('printing-portal');
      article.classList.remove('portal-print');
    }
  }

  async function shareDocument(id) {
    const result = await mutate('/portal/share-document', { id }, 'Document link created.');
    if (!result) return;
    const editor = el('dialog', null, 'portal-share-dialog');
    editor.setAttribute('aria-label', t('Share document'));
    const title = el('h2', t('Share document'));
    const note = el('p', t('This read-only link works on this computer and expires after 24 hours.'));
    const label = el('label', t('Document link'));
    const link = el('input');
    link.readOnly = true;
    link.value = location.origin + '/#share=' + encodeURIComponent(result.token);
    label.append(link);
    const close = button('Close dialog', () => editor.close(), 'primary');
    editor.append(title, note, label, actions(close));
    editor.addEventListener('close', () => editor.remove(), { once: true });
    document.body.append(editor);
    editor.showModal();
    link.select();
  }

  function guest(item) {
    document.title = t('Shared document') + ' · Clinic Roster';
    document.querySelector('#view-title').textContent = t('Shared document');
    document.querySelector('#view-description').textContent = t('Read-only document shared by a patient.');
    const { section } = panel(item.demo ? t(item.title) : item.title);
    section.append(el('p', t(item.kind), 'portal-controls'),
      el('p', item.demo ? t(item.body) : item.body, 'portal-message entered-text'),
      actions(button('Print document', () => printDocument(section), 'quiet')));
    const detail = el('div');
    detail.append(section);
    content.replaceChildren(detail);
  }

  function documents() {
    const { portal, token, dashboard } = context();
    const client = dashboard.role === 'client';
    if (!client) toolbar.append(button('Draft document', writeDocument, 'primary'));
    const detail = el('div');
    async function open(id) {
      selectedDocument = id;
      detail.replaceChildren();
      detail.setAttribute('aria-busy', 'true');
      try {
        const item = await api('/portal/document/' + id, token);
        if (!detail.isConnected || selectedDocument !== id) return;
        const { section, heading } = panel(item.demo ? t(item.title) : item.title);
        section.append(el('p', t(item.kind), 'portal-controls'), el('p', item.demo ? t(item.body) : item.body, 'portal-message entered-text'));
        section.append(actions(button('Print document', () => printDocument(section), 'quiet')));
        detail.replaceChildren(section);
        heading.focus();
      } catch (error) {
        if (detail.isConnected && selectedDocument === id) setNotice(error);
      } finally {
        if (selectedDocument === id) detail.setAttribute('aria-busy', 'false');
      }
    }
    const update = (label, id, status, success) => quick(label, '/portal/document-status', { id, status }, success);
    const rows = portal.documents.map((item) => [
      item.name, t(item.kind), item.demo ? t(item.title) : item.title, tag(item.status), textDate(item.updated),
      actions(button('Open document', () => open(item.id)),
        client && button('Share document', () => shareDocument(item.id).catch(setNotice)),
        !client && item.status === 'draft' && update('Publish', item.id, 'shared', 'Document published.'),
        !client && item.status === 'shared' && update('Revoke access', item.id, 'revoked', 'Document access revoked.')),
    ]);
    content.append(table('Patient documents', ['Patient', 'Document type', 'Document title', 'Status', 'Updated', 'Actions'], rows), detail);
    if (client) {
      content.append(table('Shared links', ['Document title', 'Expires', 'Status', 'Actions'], portal.shares.map((item) => {
        const status = item.revoked || item.status !== 'shared' ? 'revoked' : Date.parse(item.expires) > Date.now() ? 'active' : 'expired';
        return [item.demo ? t(item.title) : item.title, textDate(item.expires), tag(status),
          status === 'active' ? quick('Revoke access', '/portal/revoke-share', { id: item.id }, 'Document link revoked.') : null];
      })));
    }
  }

  function submitIntake(id) {
    const session = context();
    const known = session.portal.intake.find((item) => item.appointment === id);
    edit('Prepare for visit', 'Send preparation', [
      select('assistance', 'Visit assistance', session.portal.arrivalOptions, known?.assistance ?? 'No assistance requested'),
      { ...field('textarea', 'details', 'Preparation notes', null, known?.details, 500), optional: true },
    ], (values) => mutate('/portal/intake', { ...values, appointment: id }, 'Visit preparation sent.'));
  }

  function preparation() {
    const session = context();
    const client = session.dashboard.role === 'client';
    const rows = client ? upcoming(session).map((item) => {
      const preparation = session.portal.intake.find(({ appointment }) => item.id === appointment);
      return [item.client, textDate(item.starts), preparation ? t(preparation.assistance) : null, preparation?.details,
        tag(preparation?.status ?? 'not_started'), button('Prepare for visit', () => submitIntake(item.id))];
    }) : session.portal.intake.map((item) => [
      item.name, textDate(item.starts), t(item.assistance), el('p', item.details, 'entered-text'), tag(item.status),
      item.status === 'submitted' ? quick('Review preparation', '/portal/intake-review',
        { id: item.appointment }, 'Preparation reviewed.') : null,
    ]);
    content.append(table('Visit preparation queue', ['Patient', 'Start time', 'Visit assistance', 'Preparation notes', 'Status', 'Actions'], rows));
  }

  return { home, requests, documents, preparation, downloadCalendar, guest, selectSupport,
    newSupport: () => newRequest('Online support', null, true) };
}
