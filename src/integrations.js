// Outbound integrations. Each adapter is a plain async function so it can be swapped
// for HubSpot, Pipedrive, Airtable, Slack, Telegram, email... without touching the pipeline.

// CRM: POSTs a contact/deal to CRM_URL. In the demo, CRM_URL points at the mock CRM
// bundled in src/mock-crm.js, which can be told to fail to show retries working.
export function createCrmAdapter({ url, token, fetchImpl = fetch }) {
  return async function pushToCrm(lead) {
    const res = await fetchImpl(`${url}/contacts`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify({
        external_id: lead.idempotency_key, // lets the CRM de-duplicate retried calls
        name: lead.name,
        email: lead.email,
        phone: lead.phone,
        company: lead.company,
        stage: lead.category === 'sales_inquiry' ? 'new_opportunity' : 'contact',
        priority: lead.urgency,
        notes: lead.intent_summary,
      }),
    });
    if (!res.ok) throw new Error(`CRM responded ${res.status}`);
    const body = await res.json();
    return body.id;
  };
}

// Notification: Slack-compatible incoming webhook payload ({ text }).
// Without NOTIFY_WEBHOOK_URL the message is written to the console instead.
export function createNotifier({ webhookUrl, fetchImpl = fetch, log = console.log }) {
  return async function notify(lead) {
    const icon = { high: '🔴', medium: '🟠', low: '⚪' }[lead.urgency] || '';
    const text =
      `${icon} New ${lead.category?.replace('_', ' ')} from ${lead.name} <${lead.email}>\n` +
      `> ${lead.intent_summary}\n` +
      (lead.budget ? `Budget: ${lead.budget}  ` : '') +
      (lead.timeline ? `Timeline: ${lead.timeline}` : '');
    if (!webhookUrl) {
      log(`[notify] ${text.replace(/\n/g, ' | ')}`);
      return;
    }
    const res = await fetchImpl(webhookUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text }),
    });
    if (!res.ok) throw new Error(`Notification webhook responded ${res.status}`);
  };
}
