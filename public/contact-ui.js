export function createContactView(ui) {
  const { el, t, button, actions, table, edit, field, mutate, content, toolbar, textDate, setNotice } = ui;

  function changeNumber(record) {
    edit('Edit contact number', 'Save', [
      field('text', 'extension', 'Internal extension', null, record.extension, 8),
      { ...field('tel', 'phone', 'Direct phone number', null, record.phone?.display, 48), optional: true },
    ], (values) => mutate('/contacts', { destination: record.destination, ...values }, 'Contact number saved.'));
  }

  function dialLink(phone, label, primary = false) {
    const link = el('a', primary ? t(label) : phone.display, primary ? 'contact-link primary' : 'contact-link');
    link.href = 'tel:' + phone.dial;
    link.setAttribute('aria-label', t(label) + ' · ' + phone.display);
    return link;
  }

  function contactNumber(record, clickable = true) {
    const box = el('div', null, 'contact-number');
    if (record.phone) box.append(clickable ? dialLink(record.phone, record.destination) : el('span', record.phone.display));
    box.append(el('span', t('Extension {extension}', { extension: record.extension })));
    return box;
  }

  function card(title, className) {
    const section = el('section', null, 'panel contact-card ' + className);
    section.append(el('h2', t(title)));
    return section;
  }

  function copyExtension(record) {
    return button('Copy extension', async () => {
      try {
        await navigator.clipboard.writeText(record.extension);
        setNotice('Extension copied.');
      } catch {
        setNotice('Select and copy the displayed extension.');
      }
    }, 'quiet');
  }

  function show() {
    const { contacts, dashboard, portal } = ui.session();
    const client = dashboard.role === 'client';
    const admin = dashboard.role === 'admin';
    const emergency = contacts.emergency;
    const support = card('Online support', '');
    const active = portal.cases.filter((item) => item.kind === 'Online support' && ['submitted', 'in_review'].includes(item.status)).length;
    support.append(
      el('p', t(client ? 'Send a non-urgent question to hospital support.' : 'Review and reply to patient support messages.')),
      el('p', t('Open support conversations: {count}', { count: ui.formatNumber(active) }), 'contact-count'),
      actions(client && button('Start support conversation', ui.newSupport, 'primary'),
        button(client ? 'View support messages' : 'Open support inbox', ui.openSupport)),
    );

    const urgent = card('Hospital emergency line', 'urgent-contact');
    urgent.append(
      el('p', t('Use this contact for urgent hospital assistance.')),
      contactNumber(emergency, false),
      actions(emergency.phone && dialLink(emergency.phone, 'Call hospital emergency line', true),
        !emergency.phone && copyExtension(emergency),
        admin && button('Edit contact number', () => changeNumber(emergency), 'quiet')),
    );
    if (!emergency.phone) urgent.append(el('p', t('Internal demo extension only. No external number has been configured.')));
    const cards = el('div', null, 'contact-cards');
    cards.append(support, urgent);
    content.append(cards);

    const columns = ['Department', 'On-duty staff', 'Ends', 'Duty phone'];
    if (admin) columns.push('Actions');
    const rows = contacts.departments.map((item) => {
      const staff = item.onDuty.length ? el('ul', null, 'contact-shifts') : t('Department desk');
      const ends = item.onDuty.length ? el('ul', null, 'contact-shifts') : '—';
      for (const shift of item.onDuty) {
        staff.append(el('li', shift.staff));
        ends.append(el('li', textDate(shift.ends)));
      }
      const values = [t(item.destination), staff, ends, contactNumber(item)];
      if (admin) values.push(button('Edit contact number', () => changeNumber(item), 'quiet'));
      return values;
    });
    const directory = table('Department duty directory', columns, rows,
      t('Roster as of {time}', { time: textDate(contacts.asOf) }));
    directory.classList.add('contact-directory');
    content.append(directory);
    if (admin) toolbar.append(el('p', t('Configure direct lines per hospital.'), 'contact-admin'));
  }

  return { show };
}
