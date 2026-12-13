import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { openDb } from '../src/db.js';
import { validateInquiry } from '../src/validate.js';
import { createAnalyzer, localAnalyze, checkAnalysis } from '../src/ai.js';
import { createPipeline } from '../src/pipeline.js';
import { createApp, verifySignature } from '../src/server.js';
import { startMockCrm } from '../src/mock-crm.js';
import { createCrmAdapter } from '../src/integrations.js';

const lead = (message, extra = {}) => ({ name: 'Test Person', email: 'test@example.com', message, ...extra });

function setup({ crm = async () => 'crm_1', notify = async () => {} } = {}) {
  return createPipeline({ db: openDb(), analyze: createAnalyzer({}), pushToCrm: crm, notify, backoffBaseMs: 0 });
}

test('validation rejects missing and malformed fields with field-level errors', () => {
  const r = validateInquiry({ name: '', email: 'not-an-email' });
  assert.equal(r.ok, false);
  assert.deepEqual(r.errors, ['name is required', 'email is not a valid address', 'message is required']);
  assert.equal(validateInquiry([]).ok, false);
  const ok = validateInquiry(lead('hello', { email: ' Test@Example.COM ' }));
  assert.equal(ok.value.email, 'test@example.com');
});

test('local analyzer classifies and extracts only stated facts', () => {
  const a = localAnalyze(lead('We need a booking app. Budget $3,000 and launch within 4 weeks.'));
  assert.equal(a.category, 'sales_inquiry');
  assert.equal(a.budget, '$3,000');
  assert.equal(a.timeline, 'within 4 weeks');
  assert.deepEqual(checkAnalysis(a), []);
  const b = localAnalyze(lead('Hello, just saying hi.'));
  assert.equal(b.budget, null);
  assert.equal(b.timeline, null);
  assert.equal(localAnalyze(lead('URGENT the app crashes on login')).urgency, 'high');
  assert.equal(localAnalyze(lead('cheap seo backlinks click here')).category, 'spam');
});

test('Claude provider: structured tool output is used when valid', async () => {
  const fakeFetch = async (url, init) => {
    const req = JSON.parse(init.body);
    assert.equal(req.tool_choice.name, 'record_analysis');
    assert.equal(init.headers['anthropic-version'], '2023-06-01');
    return new Response(JSON.stringify({ content: [{ type: 'tool_use', name: 'record_analysis', input: {
      category: 'partnership', urgency: 'low', intent_summary: 'Wants a partnership.', budget: null, timeline: null,
      suggested_reply: 'Thanks, tell us more.' } }] }), { status: 200 });
  };
  const analyze = createAnalyzer({ ANTHROPIC_API_KEY: 'test-key' }, { fetch: fakeFetch });
  const r = await analyze(lead('anything'));
  assert.equal(r.provider, 'anthropic:claude-haiku-5-5');
  assert.equal(r.analysis.category, 'partnership');
});

test('Claude provider: invalid output or API error falls back to local rules', async () => {
  const badOutput = async () => new Response(JSON.stringify({ content: [{ type: 'tool_use', input: { category: 'made_up' } }] }));
  const r1 = await createAnalyzer({ ANTHROPIC_API_KEY: 'k' }, { fetch: badOutput })(lead('Need a quote for an app'));
  assert.equal(r1.provider, 'local-fallback');
  assert.equal(r1.analysis.category, 'sales_inquiry');
  const down = async () => new Response('overloaded', { status: 529 });
  const r2 = await createAnalyzer({ ANTHROPIC_API_KEY: 'k' }, { fetch: down })(lead('Need a quote'));
  assert.equal(r2.provider, 'local-fallback');
});

test('ingest stores, analyzes and queues side effects; duplicates are idempotent', async () => {
  const p = setup();
  const r = await p.ingest(lead('Please send pricing for a Flutter app'));
  assert.equal(r.status, 202);
  const stored = p.leads.get(r.body.id);
  assert.equal(stored.status, 'queued');
  assert.equal(p.jobs.forLead(r.body.id).length, 2);
  const again = await p.ingest(lead('Please send pricing for a Flutter app'));
  assert.equal(again.status, 200);
  assert.equal(again.body.duplicate, true);
  assert.equal(p.leads.list().length, 1);
});

test('spam is stored for audit but never pushed to the CRM', async () => {
  let crmCalls = 0;
  const p = setup({ crm: async () => { crmCalls++; return 'x'; } });
  const r = await p.ingest(lead('Buy crypto now, click here'));
  assert.equal(p.leads.get(r.body.id).status, 'discarded_spam');
  await p.runDueJobs();
  assert.equal(crmCalls, 0);
});

test('CRM failures are retried with backoff and succeed when the CRM recovers', async () => {
  let calls = 0;
  const p = setup({ crm: async () => { if (++calls < 3) throw new Error('503'); return 'crm_42'; } });
  const { body } = await p.ingest(lead('Need a quote for an API integration'));
  for (let i = 0; i < 3; i++) await p.runDueJobs(Date.now() + 60_000);
  const l = p.leads.get(body.id);
  assert.equal(l.status, 'synced');
  assert.equal(l.crm_id, 'crm_42');
  const job = p.jobs.forLead(body.id).find((j) => j.type === 'crm_sync');
  assert.equal(job.attempts, 3);
  assert.equal(job.state, 'done');
});

test('a job that keeps failing ends in the dead-letter state and flags the lead', async () => {
  const p = setup({ crm: async () => { throw new Error('CRM down'); } });
  const { body } = await p.ingest(lead('Need a quote'));
  for (let i = 0; i < 6; i++) await p.runDueJobs(Date.now() + 10 ** 9);
  assert.equal(p.jobs.dead().length, 1);
  assert.equal(p.leads.get(body.id).status, 'needs_attention');
});

test('HMAC webhook signatures are verified in constant time', () => {
  const raw = '{"a":1}';
  const sig = 'sha256=' + createHmac('sha256', 's3cret').update(raw).digest('hex');
  assert.equal(verifySignature(raw, sig, 's3cret'), true);
  assert.equal(verifySignature(raw, sig.replace(/.$/, '0'), 's3cret'), false);
  assert.equal(verifySignature(raw, undefined, 's3cret'), false);
});

test('end to end over HTTP with the mock CRM', async (t) => {
  const crm = await startMockCrm(0);
  const crmUrl = `http://localhost:${crm.address().port}`;
  const p = createPipeline({ db: openDb(), analyze: createAnalyzer({}), pushToCrm: createCrmAdapter({ url: crmUrl }),
    notify: async () => {}, backoffBaseMs: 0 });
  const app = createApp({ pipeline: p });
  await new Promise((r) => app.listen(0, r));
  t.after(() => { app.close(); crm.close(); });
  const base = `http://localhost:${app.address().port}`;

  await fetch(`${crmUrl}/_fail`, { method: 'POST', body: '{"count":1}' });
  const res = await fetch(`${base}/webhook/inquiry`, { method: 'POST', body: JSON.stringify(lead('Looking for a quote on a CRM integration')) });
  assert.equal(res.status, 202);
  assert.equal((await fetch(`${base}/webhook/inquiry`, { method: 'POST', body: '{bad json' })).status, 400);
  assert.equal((await fetch(`${base}/webhook/inquiry`, { method: 'POST', body: '{}' })).status, 422);

  await p.runDueJobs(Date.now() + 1000); // first CRM attempt fails (503)
  await p.runDueJobs(Date.now() + 1000); // retry succeeds
  const contacts = await fetch(`${crmUrl}/contacts`).then((r) => r.json());
  assert.equal(contacts.length, 1);
  assert.equal(contacts[0].stage, 'new_opportunity');
  const leads = await fetch(`${base}/api/leads`).then((r) => r.json());
  assert.equal(leads[0].status, 'synced');
});
