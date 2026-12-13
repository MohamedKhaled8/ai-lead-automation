import http from 'node:http';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';
import { openDb } from './db.js';
import { createAnalyzer } from './ai.js';
import { createCrmAdapter, createNotifier } from './integrations.js';
import { createPipeline } from './pipeline.js';
import { startMockCrm } from './mock-crm.js';

const MAX_BODY = 64 * 1024;

export function verifySignature(raw, header, secret) {
  if (!secret) return true; // signing disabled (local demo)
  if (!header) return false;
  const expected = 'sha256=' + createHmac('sha256', secret).update(raw).digest('hex');
  const a = Buffer.from(expected), b = Buffer.from(header);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function createApp({ pipeline, secret }) {
  const dashboard = readFileSync(new URL('./dashboard.html', import.meta.url), 'utf8');

  return http.createServer(async (req, res) => {
    const send = (code, obj, type = 'application/json') => {
      res.writeHead(code, { 'content-type': type });
      res.end(type === 'application/json' ? JSON.stringify(obj) : obj);
    };
    try {
      if (req.method === 'GET' && req.url === '/') return send(200, dashboard, 'text/html; charset=utf-8');
      if (req.method === 'GET' && req.url === '/health') return send(200, { ok: true });
      if (req.method === 'GET' && req.url === '/api/leads') {
        return send(200, pipeline.leads.list().map((l) => ({ ...l, jobs: pipeline.jobs.forLead(l.id) })));
      }
      if (req.method === 'POST' && req.url === '/webhook/inquiry') {
        let raw = '';
        for await (const chunk of req) {
          raw += chunk;
          if (raw.length > MAX_BODY) return send(413, { error: 'payload_too_large' });
        }
        if (!verifySignature(raw, req.headers['x-signature'], secret)) return send(401, { error: 'bad_signature' });
        let body;
        try { body = JSON.parse(raw); } catch { return send(400, { error: 'invalid_json' }); }
        const r = await pipeline.ingest(body, { idempotencyKey: req.headers['idempotency-key'] });
        return send(r.status, r.body);
      }
      send(404, { error: 'not_found' });
    } catch (e) {
      console.error(e);
      send(500, { error: 'internal_error' });
    }
  });
}

// ---- entry point: `npm start` ----
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT || 4000);
  let crmUrl = process.env.CRM_URL;
  if (!crmUrl) {
    await startMockCrm(4010);
    crmUrl = 'http://localhost:4010';
    console.log('Mock CRM on http://localhost:4010 (set CRM_URL to use a real one)');
  }
  const log = (m) => console.log(`[${new Date().toISOString()}] ${m}`);
  const pipeline = createPipeline({
    db: openDb(process.env.DB_FILE || 'leads.db'),
    analyze: createAnalyzer(process.env, { log }),
    pushToCrm: createCrmAdapter({ url: crmUrl, token: process.env.CRM_TOKEN }),
    notify: createNotifier({ webhookUrl: process.env.NOTIFY_WEBHOOK_URL, log }),
    log,
  });
  setInterval(() => pipeline.runDueJobs().catch((e) => log(`worker error: ${e.message}`)), 1000);
  createApp({ pipeline, secret: process.env.WEBHOOK_SECRET }).listen(port, () =>
    log(`Lead automation on http://localhost:${port}  (AI: ${process.env.ANTHROPIC_API_KEY ? 'Claude' : 'local rules'})`)
  );
}
