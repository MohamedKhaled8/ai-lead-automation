import http from 'node:http';

// A stand-in CRM so the demo needs no third-party account. It behaves like a real one in the
// ways that matter here: it de-duplicates on external_id, and it can be switched into a
// failure mode (POST /_fail { "count": n }) to show the retry and dead-letter logic.
export function startMockCrm(port = 4010) {
  const contacts = new Map();
  let failNext = 0;
  const server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    const send = (code, obj) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };

    if (req.method === 'POST' && req.url === '/_fail') { failNext = JSON.parse(raw || '{}').count ?? 1; return send(200, { failNext }); }
    if (req.method === 'GET' && req.url === '/contacts') return send(200, [...contacts.values()]);
    if (req.method === 'POST' && req.url === '/contacts') {
      if (failNext > 0) { failNext--; return send(503, { error: 'CRM temporarily unavailable' }); }
      const body = JSON.parse(raw);
      const existing = [...contacts.values()].find((c) => c.external_id === body.external_id);
      if (existing) return send(200, existing);
      const contact = { id: `crm_${contacts.size + 1}`, created_at: new Date().toISOString(), ...body };
      contacts.set(contact.id, contact);
      return send(201, contact);
    }
    send(404, { error: 'not found' });
  });
  return new Promise((resolve) => server.listen(port, () => resolve(server)));
}
