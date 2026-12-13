// Sends sample inquiries (fictional people) to the running server, and makes the mock CRM
// fail twice first so the retry path is visible on the dashboard.
const BASE = process.env.BASE_URL || 'http://localhost:4000';
const CRM = process.env.CRM_URL || 'http://localhost:4010';

const samples = [
  { name: 'Sara Haddad', email: 'sara@example-bakery.com', company: 'Example Bakery', source: 'website_form',
    message: 'Hi, we need a mobile ordering app for our 3 branches with loyalty points. Budget around $4,000 and we want to launch within 6 weeks. Can you send a quote?' },
  { name: 'Omar Nasser', email: 'omar.n@example.org', source: 'contact_page',
    message: 'URGENT: the checkout page shows an error and customers cannot pay since this morning. Please help asap.' },
  { name: 'Lena Fischer', email: 'lena@example-agency.de', company: 'Example Agency', source: 'linkedin',
    message: 'We are a design agency looking for a white-label development partner for Flutter projects. Interested in a partnership?' },
  { name: 'Promo Bot', email: 'promo@example-spam.net', source: 'website_form',
    message: 'Cheap SEO backlinks and guest post packages! Click here for crypto bonus.' },
  { name: 'Yusuf Kaya', email: 'yusuf@example-clinic.com', company: 'Example Clinic', source: 'website_form',
    message: 'Looking for someone to build an AI assistant that answers patient questions from our FAQ documents. Need it by the end of March.' },
];

await fetch(`${CRM}/_fail`, { method: 'POST', body: JSON.stringify({ count: 2 }) });
for (const s of samples) {
  const r = await fetch(`${BASE}/webhook/inquiry`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(s) });
  console.log(r.status, await r.text());
}
// Duplicate delivery (webhook providers retry): must not create a second lead.
const dup = await fetch(`${BASE}/webhook/inquiry`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(samples[0]) });
console.log('duplicate ->', dup.status, await dup.text());
// Invalid payload: must be rejected with field-level errors.
const bad = await fetch(`${BASE}/webhook/inquiry`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: '', email: 'nope' }) });
console.log('invalid ->', bad.status, await bad.text());
