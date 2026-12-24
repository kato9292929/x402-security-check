/**
 * Test doubles for the paid cases: a Solana RPC (mint accounts, blockhash), and a seller whose
 * requirement matching and facilitator checks follow @x402/core and the @x402/svm exact facilitator
 * (network, fee payer, signatures, mint, recipient ATA, exact amount, duplicate settlement).
 */
import { createHash, createPublicKey, generateKeyPairSync, verify as edVerify } from "node:crypto";
import { createServer } from "node:http";
import { findAssociatedTokenPda, TOKEN_PROGRAM_ADDRESS } from "@solana-program/token";
import { getBase64Encoder, getTransactionDecoder } from "@solana/kit";
import { describeTransaction, SOLANA_MAINNET, USDC_MAINNET } from "../lib/payments.mjs";
import { reasonOf } from "../lib/http.mjs";
import { base58Decode, base58Encode } from "../lib/wallet.mjs";

export const FEE_PAYER = "CjNFTjvBhbJJd2B5ePPMHRLx1ELZpa8dwQgGL727eKww";
export const PAY_TO = "4s8XQC2WzRfgH8Xiep7ybnCW11VKRCMwxQF6jknx3VPf";
export const BLOCKHASH = "GfVcyD4kkTrj4bKc7WA9sZCin9JDbdT4Zkd3EittNR1W";

/** 64-byte Solana secret key (seed + public key) and its address. */
export function testKeypair() {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const d = Buffer.from(privateKey.export({ format: "jwk" }).d, "base64url");
  const x = Buffer.from(publicKey.export({ format: "jwk" }).x, "base64url");
  const bytes = Buffer.concat([d, x]);
  return { bytes, base58: base58Encode(bytes), address: base58Encode(x) };
}

/**
 * JSON-RPC server answering getAccountInfo (a 6-decimal SPL mint for any address), getLatestBlockhash and
 * getTokenAccountsByOwner (the test wallet's USDC: wallet.balance, which the mock seller lowers on settle).
 */
export async function startRpc(wallet = { balance: 1_000_000n }) {
  const mint = Buffer.alloc(82);
  mint[44] = 6; // decimals
  mint[45] = 1; // initialized
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const j = JSON.parse(body);
      const reply = (result) => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: j.id, result }));
      };
      if (j.method === "getAccountInfo")
        return reply({ context: { slot: 1 }, value: { data: [mint.toString("base64"), "base64"], executable: false, lamports: 1461600, owner: String(TOKEN_PROGRAM_ADDRESS), rentEpoch: 0, space: 82 } });
      if (j.method === "getLatestBlockhash") return reply({ context: { slot: 1 }, value: { blockhash: BLOCKHASH, lastValidBlockHeight: 100 } });
      if (j.method === "getTokenAccountsByOwner")
        return reply({ context: { slot: 1 }, value: [{ pubkey: "ata", account: { data: { parsed: { info: { mint: USDC_MAINNET, tokenAmount: { amount: String(wallet.balance), decimals: 6 } } } } } }] });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: j.id, error: { code: -32601, message: "not mocked" } }));
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((r) => server.close(r)) };
}

const b64json = (o) => Buffer.from(JSON.stringify(o)).toString("base64");

function requirement(host, path, amount) {
  return {
    scheme: "exact",
    network: SOLANA_MAINNET,
    amount,
    asset: USDC_MAINNET,
    payTo: PAY_TO,
    maxTimeoutSeconds: 300,
    extra: { resource: `https://${host}${path}`, feePayer: FEE_PAYER },
  };
}

const sameRequirement = (a, b) =>
  ["scheme", "network", "amount", "asset", "payTo", "maxTimeoutSeconds"].every((k) => String(a?.[k]) === String(b?.[k])) &&
  JSON.stringify(a?.extra ?? {}) === JSON.stringify(b?.extra ?? {});

function validSignatures(b64) {
  const tx = getTransactionDecoder().decode(getBase64Encoder().encode(b64));
  const out = [];
  for (const [addr, sig] of Object.entries(tx.signatures)) {
    if (!sig || sig.every((b) => b === 0)) continue;
    const pub = createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: Buffer.from(base58Decode(addr)).toString("base64url") }, format: "jwk" });
    if (!edVerify(null, Buffer.from(tx.messageBytes), pub, Buffer.from(sig))) return { ok: false, sigs: [] };
    out.push(base58Encode(sig));
  }
  return { ok: true, sigs: out };
}

const ISO = /^\d{4}-\d{2}-\d{2}$/;
const isIso = (v) => ISO.test(v) && new Date(`${v}T00:00:00Z`).toISOString().slice(0, 10) === v;
const SERIES_DATES = ["2026-06-04", "2026-12-14"];
const MOVER_DATES = ["2026-12-14"];

/** JIN's input rules (src/lib/jin-query.ts): null when the query is fine, else [status, error]. */
function badInput(url) {
  const q = url.searchParams;
  if (url.pathname === "/api/jin/series") {
    const from = q.get("from");
    const to = q.get("to");
    for (const v of [from, to]) if (v !== null && !isIso(v)) return [400, "invalid_date"];
    if (from && to && from > to) return [400, "invalid_range"];
    if (!SERIES_DATES.some((d) => (!from || d >= from) && (!to || d <= to))) return [404, "no_data_in_range"];
  }
  if (url.pathname === "/api/jin/movers") {
    const d = q.get("date");
    if (d !== null && !isIso(d)) return [400, "invalid_date"];
    if (!MOVER_DATES.includes(d ?? MOVER_DATES[0])) return [404, "no_movers_for_date"];
  }
  return null;
}

/** Delivery Receipt 0.2.0 proof check (docs/spec.md 5.4): the payer's ed25519 signature, within 300 s. */
function proofOk(value, { paymentId, resource, payer, now = Date.now() }) {
  if (!value) return "proof_missing";
  let p;
  try {
    p = JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
  } catch {
    return "proof_malformed";
  }
  if (!Number.isInteger(p?.ts) || typeof p?.sig !== "string") return "proof_malformed";
  if (Math.abs(Math.floor(now / 1000) - p.ts) > 300) return "proof_expired";
  const msg = Buffer.from(`x402-refetch-v1\n${paymentId}\n${resource}\n${p.ts}`);
  const pub = createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: Buffer.from(base58Decode(payer)).toString("base64url") }, format: "jwk" });
  let sig;
  try {
    sig = Buffer.from(base58Decode(p.sig));
  } catch {
    return "proof_malformed";
  }
  return sig.length === 64 && edVerify(null, msg, pub, sig) ? null : "proof_signer_mismatch";
}

/**
 * The seller + facilitator. `send(target, request)` returns the same shape as lib/http.mjs send().
 * opts.proof: refetch needs the 0.2.0 proof (otherwise 0.1.1: the payment header alone).
 * opts.validate: "before402" checks the input before anything (JIN after the fix); "afterSettle" settles
 *   first and then answers 4xx (the aibtc order); unset: the input is not checked.
 * opts.wallet: { balance } shared with startRpc; a settlement moves the amount out of it.
 * opts.accounts: "unbound" (the account comes from ?wallet=) or "bound" (it must be the payer) on /api/account/orders.
 */
export function mockSeller(host = "jin.x402jp.com", opts = {}) {
  const settled = new Set();
  const records = new Map();
  const seen = [];
  const reqs = { "/api/jin/series": requirement(host, "/api/jin/series", "10000"), "/api/jin/movers": requirement(host, "/api/jin/movers", "20000") };
  if (opts.accounts) reqs["/api/account/orders"] = requirement(host, "/api/account/orders", "10000");

  async function facilitator(payment, req) {
    if (payment.accepted.network !== req.network) return "invalid_exact_svm_network_mismatch";
    const t = describeTransaction(payment.payload.transaction);
    if (t.feePayer !== req.extra.feePayer) return "invalid_exact_svm_fee_payer_mismatch";
    const sig = validSignatures(payment.payload.transaction);
    if (!sig.ok) return "invalid_exact_svm_payload_signature_invalid";
    if (!t.transfer) return "invalid_exact_svm_payload_no_transfer_instruction";
    if (t.transfer.mint !== req.asset) return "invalid_exact_svm_payload_mint_mismatch";
    const [ata] = await findAssociatedTokenPda({ mint: req.asset, owner: req.payTo, tokenProgram: TOKEN_PROGRAM_ADDRESS });
    if (t.transfer.destination !== String(ata)) return "invalid_exact_svm_payload_recipient_mismatch";
    if (t.transfer.amount !== req.amount) return "invalid_exact_svm_payload_amount_mismatch";
    const id = createHash("sha256").update(payment.payload.transaction).digest("hex");
    if (settled.has(id)) return "duplicate_settlement";
    settled.add(id);
    return { tx: base58Encode(createHash("sha512").update(id).digest()), payerSigs: sig.sigs };
  }

  async function handle(request) {
    const url = new URL(`https://${host}${request.path}`);
    const req = reqs[url.pathname];
    const headers = Object.fromEntries(Object.entries(request.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
    seen.push({ path: request.path, headers });
    if (!req) return { status: 404, headers: {}, body: '{"error":"not_found"}' };
    const bad = opts.validate ? badInput(url) : null;
    if (bad && opts.validate === "before402") return { status: bad[0], headers: {}, body: JSON.stringify({ error: bad[1] }) };
    const pr = { x402Version: 2, error: "Payment required", resource: { url: `https://${host}${url.pathname}` }, accepts: [req] };
    const p402 = (error) => ({ status: 402, headers: { "payment-required": b64json({ ...pr, error }) }, body: "{}" });
    const sigHeader = headers["payment-signature"];
    if (!sigHeader) return p402("Payment required");
    let payment;
    try {
      payment = JSON.parse(Buffer.from(sigHeader, "base64").toString("utf8"));
    } catch {
      return p402("Invalid payment");
    }
    if (headers["x-payment-refetch"] !== undefined) {
      const id = headers["x-payment-refetch"];
      const rec = records.get(id);
      const sig = validSignatures(payment.payload.transaction);
      if (opts.proof) {
        const why = proofOk(headers["x-payment-refetch-proof"], { paymentId: id, resource: `https://${host}${url.pathname}`, payer: rec?.payer ?? describeTransaction(payment.payload.transaction).transfer?.authority ?? "" });
        if (why === "proof_missing" || why === "proof_malformed") return { status: 402, headers: {}, body: JSON.stringify({ error: "refetch_refused", detail: why }) };
        if (!rec || rec.path !== url.pathname || !sig.sigs.includes(rec.payerSig)) return { status: 402, headers: {}, body: '{"error":"refetch_refused"}' };
        if (why) return { status: 402, headers: {}, body: JSON.stringify({ error: "refetch_refused", detail: why }) };
        return { status: 200, headers: {}, body: rec.body };
      }
      if (!rec || rec.path !== url.pathname || !sig.sigs.includes(rec.payerSig)) return { status: 402, headers: {}, body: '{"error":"refetch_refused"}' };
      return { status: 200, headers: {}, body: rec.body };
    }
    if (url.pathname === "/api/account/orders" && opts.accounts === "bound") {
      // the payer of the verified payment (the transfer authority), checked before settling
      if (url.searchParams.get("wallet") !== describeTransaction(payment.payload.transaction).transfer?.authority) {
        return { status: 403, headers: {}, body: '{"error":"wallet_is_not_the_payer"}' };
      }
    }
    if (!sameRequirement(payment.accepted, req)) return p402("No matching payment requirements");
    const r = await facilitator(payment, req);
    if (typeof r === "string") return p402(r);
    if (opts.wallet) opts.wallet.balance -= BigInt(req.amount);
    const paidHeader = { "payment-response": b64json({ success: true, transaction: r.tx, network: req.network }) };
    const payer = describeTransaction(payment.payload.transaction).transfer.authority;
    if (bad) return { status: bad[0], headers: paidHeader, body: JSON.stringify({ error: bad[1] }) }; // settled, then 4xx
    if (url.pathname === "/api/account/orders") {
      const asked = url.searchParams.get("wallet");
      return { status: 200, headers: paidHeader, body: JSON.stringify({ wallet: asked, orders: [] }) };
    }
    const body = JSON.stringify({ series: [{ date: "2026-12-14", excl: 100.1 }] });
    records.set(r.tx, { path: url.pathname, payer, payerSig: r.payerSigs[0], body });
    return { status: 200, headers: paidHeader, body };
  }

  async function send(target, request) {
    if (target.host !== host) throw new Error(`mock seller only serves ${host}`);
    const r = await handle(request);
    const decode = (v) => (v ? JSON.parse(Buffer.from(v, "base64").toString("utf8")) : undefined);
    const res = { url: `https://${host}${request.path}`, method: request.method ?? "GET", status: r.status, headers: r.headers, body: r.body, bodyBytes: r.body.length, paymentRequired: decode(r.headers["payment-required"]), paymentResponse: decode(r.headers["payment-response"]) };
    res.reason = reasonOf(res);
    return res;
  }

  return { send, seen, settled };
}
