# AI Lead Automation

> **Independent demo project.** I built this to show how I work. It isn't client work, and every name and company in the sample data is fictional.

![Lead inbox](docs/lead-inbox.png)

## The problem
Inquiries arrive from forms, landing pages and ads. Someone has to read each one, work out whether it's a sales lead, a support issue or spam, copy the details into the CRM, and tell the right person. It's slow, it gets skipped on busy days, and when the CRM is briefly down, leads are lost.

## What this does
1. **Receives** inquiries on a webhook (`POST /webhook/inquiry`), with optional HMAC signature verification.
2. **Validates** the payload and rejects bad input with field-level errors (`422`).
3. **De-duplicates:** if a provider retries the same webhook, it doesn't create a second lead (idempotency key).
4. **Classifies with AI:** category, urgency, one-line intent, plus budget and deadline **only if stated**. Claude returns structured JSON through a forced tool call, and the output is checked against a schema before it's saved.
5. **Saves** everything to a database (SQLite here; the same schema works in Postgres or Firestore).
6. **Syncs to a CRM** from a background job queue. Failures retry with exponential backoff (1s, 2s, 4s…). After 5 failures the job moves to a dead-letter state and the lead is flagged "needs attention", so nothing is silently lost.
7. **Drafts a reply** for a human to review. It never promises prices or dates.
8. **Notifies the team** through a Slack-compatible webhook.
9. **Filters spam:** it's stored for audit but never pushed to the CRM.

If the AI provider is down or returns something invalid, the pipeline falls back to deterministic rules and records which provider was used.

## Architecture
```
webhook ──► validate ──► dedupe ──► AI analyze ──► SQLite ──► job queue ──► CRM adapter   (retry → dead letter)
                                    (Claude │ local rules)              └──► notifier      (Slack/console)
```
| File | Role |
|---|---|
| `src/server.js` | HTTP server, signature check, body-size limit, dashboard |
| `src/validate.js` | Input rules |
| `src/ai.js` | Claude provider (tool-forced JSON), local fallback, schema check |
| `src/pipeline.js` | Ingest + worker with backoff and dead-letter queue |
| `src/db.js` | Schema and repositories |
| `src/integrations.js` | CRM and notification adapters (swap for HubSpot, Pipedrive, Airtable…) |
| `src/mock-crm.js` | Local CRM stand-in that can simulate outages |

## Run it
Requires Node.js 22.13 or later. No npm dependencies.
```bash
npm start           # server on :4000, mock CRM on :4010, open http://localhost:4000
npm run demo        # sends 5 sample inquiries + a duplicate + an invalid payload; CRM fails twice first
npm test            # 10 tests
```
Optional environment variables:
| Variable | Effect |
|---|---|
| `ANTHROPIC_API_KEY` | Use Claude for analysis (otherwise local rules) |
| `AI_MODEL` | Default `claude-haiku-5-5` |
| `WEBHOOK_SECRET` | Require an `X-Signature: sha256=<hmac>` header |
| `CRM_URL`, `CRM_TOKEN` | Real CRM endpoint instead of the mock |
| `NOTIFY_WEBHOOK_URL` | Slack (or compatible) incoming webhook |
| `DB_FILE` | SQLite file path |

## Tested behaviour (`npm test`, 10 passing on 13 Dec 2026)
- Validation errors per field; email normalisation
- Local classification and fact extraction (no invented budget or deadline)
- Claude path: tool-forced output is used when valid; invalid output or HTTP 529 falls back
- Duplicate webhook → one lead
- Spam never reaches the CRM
- CRM fails twice → retried → synced
- CRM always fails → dead letter + lead flagged
- HMAC signatures checked in constant time
- End to end over HTTP against the mock CRM

## Tech
Node.js (built-in `http`, `crypto`, `node:sqlite`, `node:test`) · Anthropic Messages API · SQLite · plain HTML dashboard.
