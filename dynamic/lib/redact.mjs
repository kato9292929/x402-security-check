/** Keeps signatures, payment headers and keys out of logs and result files. */

const SECRET_HEADERS = /^(payment-signature|x-payment|authorization|x-payment-refetch|poppy-session|cookie)$/i;

/** First 8 characters, then the length. */
export function short(value) {
  const s = String(value ?? "");
  if (s.length <= 8) return s;
  return `${s.slice(0, 8)}…(${s.length})`;
}

export function redactHeaders(headers = {}) {
  const out = {};
  for (const [k, v] of Object.entries(headers)) out[k] = SECRET_HEADERS.test(k) ? short(v) : String(v);
  return out;
}

/** Removes every occurrence of the given secret strings (and their common encodings) from text. */
export function scrub(text, secrets = []) {
  let t = String(text ?? "");
  for (const s of secrets) {
    if (!s || s.length < 8) continue;
    const forms = new Set([s, JSON.stringify(s).slice(1, -1), Buffer.from(s).toString("base64")]);
    for (const f of forms) t = t.split(f).join("[redacted]");
  }
  return t;
}
