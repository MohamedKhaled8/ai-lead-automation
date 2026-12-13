// AI layer: one contract, two providers.
//  - "anthropic": Claude via the Messages API, forced tool call => structured JSON.
//  - "local": deterministic rules, so the demo and the tests run with no paid key.
// Whatever the provider returns is checked against the same schema before it is saved.

export const CATEGORIES = ['sales_inquiry', 'support_request', 'partnership', 'job_application', 'spam', 'other'];
export const URGENCIES = ['high', 'medium', 'low'];

const ANALYSIS_SCHEMA = {
  type: 'object',
  properties: {
    category: { type: 'string', enum: CATEGORIES },
    urgency: { type: 'string', enum: URGENCIES },
    intent_summary: { type: 'string', description: 'One sentence: what the person wants.' },
    budget: { type: ['string', 'null'], description: 'Budget only if explicitly stated, else null.' },
    timeline: { type: ['string', 'null'], description: 'Deadline/timeline only if stated, else null.' },
    suggested_reply: { type: 'string', description: 'Short, polite draft reply for a human to review. Never promise prices or dates.' },
  },
  required: ['category', 'urgency', 'intent_summary', 'budget', 'timeline', 'suggested_reply'],
};

export function checkAnalysis(a) {
  const errs = [];
  if (!a || typeof a !== 'object') return ['analysis is not an object'];
  if (!CATEGORIES.includes(a.category)) errs.push(`bad category: ${a.category}`);
  if (!URGENCIES.includes(a.urgency)) errs.push(`bad urgency: ${a.urgency}`);
  for (const k of ['intent_summary', 'suggested_reply']) {
    if (typeof a[k] !== 'string' || !a[k].trim()) errs.push(`${k} missing`);
  }
  for (const k of ['budget', 'timeline']) {
    if (a[k] !== null && typeof a[k] !== 'string') errs.push(`${k} must be string or null`);
  }
  return errs;
}

// ---------- local deterministic provider ----------
const RULES = [
  ['spam', /\b(crypto|casino|seo backlinks?|guest post|viagra|lottery|click here)\b/i],
  ['job_application', /\b(cv|resume|job|position|hiring|internship|apply(ing)?)\b/i],
  ['partnership', /\b(partner(ship)?|collaborat\w*|reseller|affiliate|white[- ]label)\b/i],
  ['support_request', /\b(bug|error|broken|not working|crash\w*|issue|refund|can'?t log ?in|help with my (order|account))\b/i],
  ['sales_inquiry', /\b(quote|pricing|price|cost|budget|hire|build|develop|proposal|interested in|need (a|an)|looking for)\b/i],
];

function localAnalyze(lead) {
  const text = `${lead.message}`;
  const category = (RULES.find(([, re]) => re.test(text)) || ['other'])[0];
  const urgent = /\b(urgent|asap|immediately|today|tomorrow|down|outage|critical)\b/i.test(text);
  const urgency = category === 'spam' ? 'low' : urgent ? 'high' : category === 'sales_inquiry' || category === 'support_request' ? 'medium' : 'low';
  const budgetMatch = text.match(/(?:\$|usd\s?|€|eur\s?)\s?\d[\d,.]*\s?(?:k)?(?:\s?(?:-|to)\s?(?:\$|€)?\s?\d[\d,.]*\s?k?)?/i);
  const timelineMatch = text.match(/\b(?:within|in|by|before)\s+(?:\d+\s+(?:days?|weeks?|months?)|next\s+\w+|the end of \w+|(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)\w*(?:\s+\d{1,2})?)\b/i);
  const firstSentence = text.split(/(?<=[.!?])\s+/)[0].slice(0, 160);
  const first = lead.name.split(/\s+/)[0];
  const replies = {
    sales_inquiry: `Hi ${first}, thanks for reaching out. I'd like to understand your project a little better: could you share your current setup and what a successful result looks like for you? Once I have that, I'll come back with a clear scope and next steps.`,
    support_request: `Hi ${first}, thanks for letting us know, and sorry for the trouble. We've logged your request and someone from the team will look into it. If you can, please reply with any error message or screenshot you saw.`,
    partnership: `Hi ${first}, thanks for the partnership idea. Could you share a bit more about your company and what you have in mind? We'll review it and get back to you.`,
    job_application: `Hi ${first}, thank you for your interest. We've received your message and will be in touch if there's a suitable opening.`,
    spam: `(No reply recommended — message looks like spam.)`,
    other: `Hi ${first}, thanks for your message. We've received it and will get back to you shortly.`,
  };
  return {
    category,
    urgency,
    intent_summary: firstSentence,
    budget: budgetMatch ? budgetMatch[0].trim() : null,
    timeline: timelineMatch ? timelineMatch[0].trim() : null,
    suggested_reply: replies[category],
  };
}

// ---------- Claude provider ----------
async function anthropicAnalyze(lead, { apiKey, model, fetchImpl = fetch, timeoutMs = 20000 }) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetchImpl('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      signal: ctrl.signal,
      headers: {
        'content-type': 'application/json',
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model,
        max_tokens: 800,
        system:
          'You triage inbound business inquiries. Classify, extract only facts that are explicitly stated, ' +
          'and draft a short reply for a human to review. Never invent budgets, dates or commitments.',
        tools: [{ name: 'record_analysis', description: 'Record the inquiry analysis.', input_schema: ANALYSIS_SCHEMA }],
        tool_choice: { type: 'tool', name: 'record_analysis' },
        messages: [
          {
            role: 'user',
            content: `Inquiry from ${lead.name}${lead.company ? ` (${lead.company})` : ''} via ${lead.source}:\n\n<message>\n${lead.message}\n</message>`,
          },
        ],
      }),
    });
    if (!res.ok) {
      const err = new Error(`Anthropic API ${res.status}: ${(await res.text()).slice(0, 300)}`);
      err.retryable = res.status === 429 || res.status >= 500;
      throw err;
    }
    const data = await res.json();
    const block = (data.content || []).find((b) => b.type === 'tool_use');
    if (!block) throw new Error('Model did not return a tool_use block');
    return block.input;
  } finally {
    clearTimeout(t);
  }
}

export function createAnalyzer(env = process.env, deps = {}) {
  const apiKey = env.ANTHROPIC_API_KEY;
  const model = env.AI_MODEL || 'claude-haiku-5-5';
  const useClaude = Boolean(apiKey) && env.AI_PROVIDER !== 'local';

  return async function analyze(lead) {
    if (useClaude) {
      try {
        const a = await anthropicAnalyze(lead, { apiKey, model, fetchImpl: deps.fetch });
        const errs = checkAnalysis(a);
        if (!errs.length) return { analysis: a, provider: `anthropic:${model}` };
        deps.log?.(`AI output failed schema check (${errs.join('; ')}), using local fallback`);
      } catch (e) {
        deps.log?.(`AI call failed (${e.message}), using local fallback`);
      }
      return { analysis: localAnalyze(lead), provider: 'local-fallback' };
    }
    return { analysis: localAnalyze(lead), provider: 'local' };
  };
}

export { localAnalyze };
