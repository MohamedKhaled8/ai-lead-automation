import { DatabaseSync } from 'node:sqlite';

// SQLite keeps the demo self-contained. The schema maps 1:1 to Postgres
// (Supabase) or Firestore documents if a client needs a hosted database.
export function openDb(file = ':memory:') {
  const db = new DatabaseSync(file);
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS leads (
      id               INTEGER PRIMARY KEY AUTOINCREMENT,
      idempotency_key  TEXT UNIQUE NOT NULL,
      received_at      TEXT NOT NULL,
      source           TEXT NOT NULL,
      name             TEXT NOT NULL,
      email            TEXT NOT NULL,
      phone            TEXT,
      company          TEXT,
      message          TEXT NOT NULL,
      category         TEXT,
      urgency          TEXT,
      intent_summary   TEXT,
      budget           TEXT,
      timeline         TEXT,
      suggested_reply  TEXT,
      ai_provider      TEXT,
      status           TEXT NOT NULL DEFAULT 'received',
      crm_id           TEXT,
      last_error       TEXT
    );
    CREATE TABLE IF NOT EXISTS jobs (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      lead_id      INTEGER NOT NULL REFERENCES leads(id),
      type         TEXT NOT NULL,           -- 'crm_sync' | 'notify'
      attempts     INTEGER NOT NULL DEFAULT 0,
      max_attempts INTEGER NOT NULL DEFAULT 5,
      run_after    INTEGER NOT NULL,        -- epoch ms
      state        TEXT NOT NULL DEFAULT 'pending', -- pending | done | dead
      last_error   TEXT,
      UNIQUE (lead_id, type)
    );
  `);
  return db;
}

export const leadRepo = (db) => ({
  findByKey: (key) => db.prepare('SELECT * FROM leads WHERE idempotency_key = ?').get(key),
  get: (id) => db.prepare('SELECT * FROM leads WHERE id = ?').get(id),
  list: (limit = 50) => db.prepare('SELECT * FROM leads ORDER BY id DESC LIMIT ?').all(limit),
  insert(lead) {
    const r = db
      .prepare(
        `INSERT INTO leads (idempotency_key, received_at, source, name, email, phone, company, message)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(lead.idempotency_key, new Date().toISOString(), lead.source, lead.name, lead.email,
        lead.phone, lead.company, lead.message);
    return Number(r.lastInsertRowid);
  },
  saveAnalysis(id, a, provider) {
    db.prepare(
      `UPDATE leads SET category=?, urgency=?, intent_summary=?, budget=?, timeline=?,
         suggested_reply=?, ai_provider=?, status='analyzed' WHERE id=?`
    ).run(a.category, a.urgency, a.intent_summary, a.budget, a.timeline, a.suggested_reply, provider, id);
  },
  setStatus: (id, status, extra = {}) =>
    db.prepare('UPDATE leads SET status=?, crm_id=COALESCE(?, crm_id), last_error=? WHERE id=?')
      .run(status, extra.crm_id ?? null, extra.error ?? null, id),
});

export const jobRepo = (db) => ({
  enqueue: (leadId, type, maxAttempts = 5) =>
    db.prepare(
      `INSERT OR IGNORE INTO jobs (lead_id, type, max_attempts, run_after) VALUES (?, ?, ?, ?)`
    ).run(leadId, type, maxAttempts, Date.now()),
  due: (now = Date.now()) =>
    db.prepare(`SELECT * FROM jobs WHERE state='pending' AND run_after <= ? ORDER BY id`).all(now),
  forLead: (leadId) => db.prepare('SELECT * FROM jobs WHERE lead_id=? ORDER BY id').all(leadId),
  dead: () => db.prepare(`SELECT * FROM jobs WHERE state='dead'`).all(),
  markDone: (id) => db.prepare(`UPDATE jobs SET state='done', attempts=attempts+1, last_error=NULL WHERE id=?`).run(id),
  markFailed(job, error, backoffMs) {
    const attempts = job.attempts + 1;
    const state = attempts >= job.max_attempts ? 'dead' : 'pending';
    db.prepare(`UPDATE jobs SET attempts=?, state=?, last_error=?, run_after=? WHERE id=?`)
      .run(attempts, state, String(error), Date.now() + backoffMs, job.id);
    return state;
  },
});
