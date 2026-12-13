import { createHash } from 'node:crypto';
import { validateInquiry } from './validate.js';
import { leadRepo, jobRepo } from './db.js';

// The pipeline has two halves:
//  1. ingest(): synchronous with the webhook request. Validate, de-duplicate, store, run AI,
//     queue side effects. The caller gets a 202 quickly and never waits on the CRM.
//  2. runDueJobs(): the worker. Executes queued side effects (CRM sync, notification) with
//     exponential backoff; a job that keeps failing goes to the dead-letter state
//     instead of being retried forever or silently dropped.

export function createPipeline({ db, analyze, pushToCrm, notify, log = () => {}, backoffBaseMs = 1000 }) {
  const leads = leadRepo(db);
  const jobs = jobRepo(db);

  async function ingest(body, { idempotencyKey } = {}) {
    const v = validateInquiry(body);
    if (!v.ok) return { status: 422, body: { error: 'validation_failed', details: v.errors } };

    const key = idempotencyKey || createHash('sha256').update(`${v.value.email}\n${v.value.message}`).digest('hex').slice(0, 32);
    const existing = leads.findByKey(key);
    if (existing) return { status: 200, body: { id: existing.id, duplicate: true, status: existing.status } };

    const id = leads.insert({ ...v.value, idempotency_key: key });
    const { analysis, provider } = await analyze(v.value);
    leads.saveAnalysis(id, analysis, provider);

    if (analysis.category === 'spam') {
      leads.setStatus(id, 'discarded_spam');
    } else {
      jobs.enqueue(id, 'crm_sync');
      jobs.enqueue(id, 'notify', 3);
      leads.setStatus(id, 'queued');
    }
    log(`lead #${id} ${analysis.category}/${analysis.urgency} via ${provider}`);
    return { status: 202, body: { id, category: analysis.category, urgency: analysis.urgency, provider } };
  }

  async function runDueJobs(now = Date.now()) {
    const results = [];
    for (const job of jobs.due(now)) {
      const lead = leads.get(job.lead_id);
      try {
        if (job.type === 'crm_sync') {
          const crmId = await pushToCrm(lead);
          leads.setStatus(lead.id, 'synced', { crm_id: crmId });
        } else if (job.type === 'notify') {
          await notify(lead);
        }
        jobs.markDone(job.id);
        results.push({ job: job.id, type: job.type, ok: true });
      } catch (e) {
        const backoff = backoffBaseMs * 2 ** job.attempts; // 1s, 2s, 4s, 8s ...
        const state = jobs.markFailed(job, e.message, backoff);
        if (state === 'dead' && job.type === 'crm_sync') leads.setStatus(lead.id, 'needs_attention', { error: e.message });
        log(`job #${job.id} ${job.type} failed (attempt ${job.attempts + 1}): ${e.message}${state === 'dead' ? ' -> dead letter' : ''}`);
        results.push({ job: job.id, type: job.type, ok: false, state });
      }
    }
    return results;
  }

  return { ingest, runDueJobs, leads, jobs };
}
