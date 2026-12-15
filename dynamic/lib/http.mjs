/** One request to a listed target. Redirects are returned, not followed. */
import { targetUrl } from "./targets.mjs";

export const BODY_HEAD = 160;
export const MAX_BODY = 4_000_000;

function decodeB64Json(v) {
  if (!v) return undefined;
  try {
    return JSON.parse(Buffer.from(String(v).trim(), "base64").toString("utf8"));
  } catch {
    return { raw: String(v).slice(0, 200) };
  }
}

/** The error / invalidReason the response carries, if any. */
export function reasonOf(res) {
  const out = [];
  const pr = res.paymentRequired;
  if (pr?.error) out.push(String(pr.error));
  const pres = res.paymentResponse;
  if (pres?.errorReason) out.push(String(pres.errorReason));
  if (res.headers["x-l402-error"]) out.push(`L402: ${res.headers["x-l402-error"]}`);
  try {
    const j = JSON.parse(res.body);
    for (const k of ["invalidReason", "errorReason", "error", "detail", "message"]) if (typeof j?.[k] === "string") out.push(j[k]);
    if (j?.error && typeof j.error === "object" && typeof j.error.message === "string") out.push(j.error.message);
  } catch {
    /* not JSON */
  }
  return [...new Set(out)].join(" / ");
}

export async function send(target, { method = "GET", path, headers = {}, body, timeoutMs = 30_000 }) {
  const url = targetUrl(target, path);
  const started = Date.now();
  let res;
  try {
    res = await fetch(url, { method, headers, body, redirect: "manual", signal: AbortSignal.timeout(timeoutMs) });
  } catch (e) {
    return { url, method, status: 0, headers: {}, body: "", error: String(e?.cause?.code ?? e?.message ?? e), ms: Date.now() - started };
  }
  const buf = Buffer.from(await res.arrayBuffer());
  const text = buf.subarray(0, MAX_BODY).toString("utf8");
  const h = {};
  res.headers.forEach((v, k) => (h[k.toLowerCase()] = v));
  const out = {
    url,
    method,
    status: res.status,
    headers: h,
    body: text,
    bodyBytes: buf.length,
    ms: Date.now() - started,
    paymentRequired: decodeB64Json(h["payment-required"]),
    paymentResponse: decodeB64Json(h["payment-response"] ?? h["x-payment-response"]),
  };
  out.reason = reasonOf(out);
  return out;
}
