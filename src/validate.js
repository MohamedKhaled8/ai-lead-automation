// Input validation for incoming inquiries. No dependencies on purpose:
// the rules are small and explicit, and every rejection says which field failed.

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const MAX_MESSAGE = 5000;

export function validateInquiry(body) {
  const errors = [];
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { ok: false, errors: ['Body must be a JSON object'] };
  }

  const str = (v) => (typeof v === 'string' ? v.trim() : '');
  const name = str(body.name);
  const email = str(body.email).toLowerCase();
  const message = str(body.message);
  const phone = str(body.phone);
  const company = str(body.company);
  const source = str(body.source) || 'website_form';

  if (!name) errors.push('name is required');
  if (name.length > 120) errors.push('name must be at most 120 characters');
  if (!email) errors.push('email is required');
  else if (!EMAIL_RE.test(email)) errors.push('email is not a valid address');
  if (!message) errors.push('message is required');
  if (message.length > MAX_MESSAGE) errors.push(`message must be at most ${MAX_MESSAGE} characters`);
  if (phone && !/^[+()\d\s-]{6,25}$/.test(phone)) errors.push('phone has invalid characters');

  if (errors.length) return { ok: false, errors };
  return {
    ok: true,
    value: { name, email, message, phone: phone || null, company: company || null, source },
  };
}
